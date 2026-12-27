// Adapters connect workflow steps and command edges to the factory's review and delivery code.
// Accept and Retry use the current attempt's bound evidence to verify the stop they answer.
import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { sitsOnPart } from '../builds-on.js';
import { handoffOffByWorkflow, handoffOffNotice } from '../config.js';
import { readOwnBytes, readOwnEvidence } from '../decision-settings.js';
import { FactoryError } from '../errors.js';
import { simplifyFixRows } from '../fix-history.js';
import { targetBranch } from '../continues.js';
import { runGit } from '../git.js';
import { handoffSensitive, partHandoffSensitive } from '../handoff-sensitive.js';
import { type FileChange, type Job, type JobStore, now } from '../jobs.js';
import { readBoundResult, readReviewerResult } from '../review-result-store.js';
import { iterationPath } from '../decision-records.js';
import { type ReviewRoundInputV1, reviewParallelInput } from '../workflow-review-input.js';
import { type DeliveryResult, type ReviewResult } from '../review-results.js';
import { canonicalStop } from '../stops.js';
import type { TestsRecord } from '../test-command.js';
import type { AcceptRecord, AttemptRecord, BoundResultRef, ContinuationAction, WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { pendingRequests } from '../workflow-decision-records.js';
import { type CommandKind, evaluateCommand, evaluateSequential, isCommandEdge, type Transition, type WorkflowContext, type WorkflowDecision, type WorkflowResult } from '../workflow-evaluator.js';
import { isStockTransition, OWNERSHIP_FACTS, place, STOCK_EDGES } from '../workflow-graph.js';
import { isGroup } from '../workflow-schema.js';
import type { VerifiedSnapshot } from '../workflow-snapshot.js';
import type { EffectiveWorkflow } from '../workflow.js';
import { type Check, comparisonStop, FLOOR_UNMET, floorRetry, floorRetryAsked } from './workflow-command-adapters.js';
export { journalPublishes } from './continuation-journal.js';
import { positionOf } from '../workflow-checkpoint.js';
import { budgetOf } from '../workflow-checkpoint-budget.js';
import { admittedOrStopped } from './workflow-budget.js';
import { contextOf, validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import { worktreeProofTree } from './test-result-hooks.js';
import { mrMessage } from '../mr.js';
import { notificationLine } from '../patch.js';
import { withoutQuickFix } from '../quick-fix.js';
import type { Workspace } from '../registry.js';
import { endSession } from '../session.js';
import { changedBetween, type FixFiles, fixNumbers, type SimplifyInput } from '../simplify.js';
import { TASK_DIR } from '../task-file.js';
import { type DeliveryAttempt, handoverOutcome } from './delivery-effects.js';
import { deliveryRefusal, DESIGN_PROOF_REQUIRED } from './workflow-design-proof.js';
import type { MrContent } from './dto.js';
import { builtinRefusalStop } from './workflow-guarded-decisions.js';
import { completeHooked, completion } from './workflow-dispatch-hooks.js';
import { publishHalted } from './workflow-hook-holds.js';
import type { WorkflowSteps } from './workflow-dispatch-steps.js';
import { reviewRules, stepOff } from './workflow-step-model.js';
import type { JobStorePort, LivePort, LockPort, SettingsPort } from './ports.js';

// Read the saved Task because the Implementer can edit the worktree copy.
// A Fix numbered N is measured by the patch change from iteration N to N+1.
// Without a saved Fix index, use the Task headings. Legacy Fixes have unknown files.
export async function simplifyInput(jobs: JobStore, job: Job): Promise<SimplifyInput> {
  const { workspace, ticket, iteration } = job;
  const { patch } = await jobs.readIteration(workspace, ticket, iteration);
  const meta = await jobs.readMeta(workspace, ticket, iteration);
  const task = await jobs.readReviewTask(workspace, ticket);
  if (task === undefined) {
    throw new Error(`the job has no copy of ${TASK_DIR}/${ticket}.md`);
  }
  const fixes: FixFiles[] = [];
  // Keep recorded Fixes even when their headings are absent from the saved Task.
  const rows = (await simplifyFixRows(jobs, job)) ?? fixNumbers(task).map((fix) => ({ fix, legacy: false }));
  for (const { fix, legacy } of rows) {
    let files: string[] | undefined;
    if (legacy) {
      fixes.push({ fix, files: undefined, legacy: true });
      continue;
    }
    if (fix >= 1 && fix + 1 <= iteration) {
      try {
        const before = (await jobs.readIteration(workspace, ticket, fix)).patch.toString('utf8');
        const after = (await jobs.readIteration(workspace, ticket, fix + 1)).patch.toString('utf8');
        files = changedBetween(before, after);
      } catch { // An unreadable iteration leaves the Fix's files unknown.
        files = undefined;
      }
    }
    fixes.push({ fix, files });
  }
  return { ticket, iteration, task, patch, patchTruncated: meta.patch_truncated, ledger: await jobs.readLedger(workspace, ticket), fixes };
}

const FULL_OID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

// Require full object IDs before a push or its approval can be recorded.
export function checkPushOids(job: Pick<Job, 'prepared_commit' | 'handover'>, target: string): void {
  for (const oid of [target, job.prepared_commit, job.handover?.saved]) {
    if (oid !== null && oid !== undefined && !FULL_OID.test(oid)) {
      throw new FactoryError('invalid_state', 'The recorded commit is not a full object id.');
    }
  }
}

export interface ReadyPorts {
  store: JobStorePort;
  sessions: Pick<LivePort, 'live'>;
  settings: Pick<SettingsPort, 'config' | 'resolve'>;
  lastFiles(job: Job): Promise<FileChange[] | undefined>;
  handOver(job: Job, workspace: Workspace, content: MrContent, attempt?: DeliveryAttempt): Promise<{ ok: true; job: Job } | { ok: false; job: Job; error: { code: string; message: string } }>;
  steps?: Pick<WorkflowSteps, 'gate'>;
}

export async function readyStep(ports: ReadyPorts, job: Job, cwd: string, workspace: Workspace, mrText: string): Promise<void> {
  // Keep the core.transition call form so the transitions test can find it.
  const { store: core, settings } = ports;
  const tip = (await runGit(cwd, ['rev-parse', '--verify', `refs/heads/${job.branch}`])).stdout.toString('utf8').trim();
  const content = mrMessage(mrText);
  await endSession(ports.sessions.live, `${job.workspace}/${job.ticket}`);
  // Check proof before the Commit gate, while its attempt is still active.
  const unproved = await deliveryRefusal(core.jobs, { ...job, prepared_commit: tip }, tip, cwd, true);
  if (unproved !== undefined) {
    const { job: left } = (await ports.steps?.gate(job, 'commit', { status: 'fail' })) ?? { job };
    await core.transition(left, 'needs_human', 'ready', { code: unproved.code, message: unproved.message });
    return;
  }
  const lines = [content.title, notificationLine((await ports.lastFiles(job)) ?? [])];
  let ready: Job = { ...withoutQuickFix(job), base_commit: job.target_commit, prepared_commit: tip };
  // Read the workspace's current handoff setting. If the registry is unreadable, use the saved one.
  const own = (await settings.resolve(job.workspace).catch(() => workspace)).handoff;
  const off = await stepOff(ports, job, 'handover');
  const sensitive = async (): Promise<Job['handoff_skipped']> => {
    const { sensitivePaths } = await reviewRules(ports, job);
    // Check parts against the protected base so sensitive paths from lower parts count too.
    return sitsOnPart(job) ? partHandoffSensitive(cwd, targetBranch(job), tip, sensitivePaths) : handoffSensitive(cwd, job.target_commit!, tip, sensitivePaths);
  };
  // Keep landing recovery ready for the next push. Otherwise a quick fix from handed_over
  // bypasses the hand-over settings because the user already had the change in the checkout.
  const skip = job.landing_recovery !== undefined ? { code: 'landing_recovery', message: 'The automatic landing pushes the recovered branch; it is not handed over.' }
    : job.quick_fix?.from === 'handed_over' ? undefined
    : handoffOffNotice(own, settings.config.handoff, job.ticket) ?? (off ? handoffOffByWorkflow(job.ticket) : undefined) ?? await sensitive();
  const committed = await ports.steps?.gate(job, 'commit', { status: 'pass' }, { handoverDue: skip === undefined, expect: ['handover'] });
  if (committed?.go === false) return;
  if (skip !== undefined) {
    ready = { ...ready, handoff_skipped: skip };
  } else {
    const outcome = await ports.handOver(ready, workspace, content, committed?.attempt);
    // Publish the hand-over outcome even when the gate returns a different outcome.
    // A guarded refusal stops the job without settling the gate.
    // A quick fix can hand over with the step disabled. In that case the workflow ended at Commit.
    await (off || (!outcome.ok && builtinRefusalStop(outcome.error)) ? undefined : ports.steps?.gate(outcome.ok ? outcome.job : job, 'handover', { status: handoverOutcome(outcome.ok ? undefined : outcome.error.code).status }));
    if (outcome.ok) {
      await core.transition(outcome.job, 'handed_over', 'ready', undefined, lines);
      console.log(`${job.workspace}/${job.ticket}: branch ${job.branch} ready (${content.title}), in the checkout`);
      return;
    }
    if (outcome.error.code === 'handover_interrupted' || outcome.error.code === DESIGN_PROOF_REQUIRED || builtinRefusalStop(outcome.error)) {
      await core.transition(outcome.job, 'needs_human', 'ready', outcome.error);
      return;
    }
    ready = { ...outcome.job, handoff_skipped: outcome.error };
  }
  await core.transition(ready, 'ready_for_human_review', 'ready', undefined, lines);
  console.log(`${job.workspace}/${job.ticket}: branch ${job.branch} ready (${content.title})`);
}

export const RESULT_STEP: Readonly<Record<string, BoundResultRef['step']>> = {
  implement: 'implementer', fix: 'implementer', claude_review: 'claude_review', codex_gate: 'codex_gate', simplify: 'simplify',
  tests: 'tests', e2e: 'e2e', dashboard_screenshots: 'dashboard_screenshots', mr_text: 'mr_text', last_review: 'last_review', design_review: 'design_review', commit: 'commit', handover: 'handover', visual: 'visual',
  skill: 'skill', run: 'skill',
};

const DELIVERY_HANDLERS: readonly string[] = ['commit', 'handover', 'push'];

export const isDeliveryStep = (workflow: EffectiveWorkflow, stepId: string): boolean => DELIVERY_HANDLERS.includes(stepHandler(workflow, stepId) ?? '');

export function usageKeysOf(workflow: EffectiveWorkflow, stepId: string): ('claude' | 'codex')[] {
  const node = place(workflow.flow).find((placed) => placed.node.id === stepId)?.node;
  const executors = workflow.bindings.executors ?? {};
  if (node === undefined || isGroup(node) || !Object.hasOwn(executors, node.executor)) return [];
  const executor = executors[node.executor]!;
  return executor.kind === 'agent' && (executor.handler === 'claude' || executor.handler === 'codex') ? [executor.handler] : [];
}

export function stepHandler(workflow: EffectiveWorkflow, stepId: string): string | undefined {
  const node = place(workflow.flow).find((placed) => placed.node.id === stepId)?.node;
  const actions = workflow.bindings.actions ?? {};
  return node === undefined || isGroup(node) || !Object.hasOwn(actions, node.action) ? undefined : actions[node.action]!.handler;
}

const checkRecord = (jobs: Pick<JobStore, 'readTests'>, job: Job, step: Check): Promise<TestsRecord | undefined> => jobs.readTests(job.workspace, job.ticket, job.iteration, step).catch(() => undefined);

const ACCEPT_CHECKS: Readonly<Record<string, Check>> = { tests_failed: 'tests', e2e_failed: 'e2e' };

async function checkChild(jobDir: string, checkpoint: WorkflowCheckpointV1, workflow: EffectiveWorkflow, check: Check): Promise<{ record: AttemptRecord; result: ReviewResult | DeliveryResult } | undefined> {
  const attempt = checkpoint.position.attempt;
  const join = attempt === null ? undefined : checkpoint.joins?.[attempt];
  const child = join === undefined ? undefined : Object.values(join.childAttempts).find((id) => stepHandler(workflow, checkpoint.attempts[id]?.stepId ?? '') === check);
  const record = child === undefined ? undefined : checkpoint.attempts[child];
  if (child === undefined || record?.disposition !== 'completed' || !join!.completions.some((done) => done.result.attempt === child) || record.adapterAttempt === undefined || record.resultRef === undefined) {
    return undefined;
  }
  const result = await readBoundResult(jobDir, record.resultRef);
  return result === undefined ? undefined : { record, result };
}

// Accept requires a proved failure of the named check on the tree that would be committed.
// For a check run on a merge, verify the recorded merge and the iteration tree it was built from.
export async function authorizedAccept(ports: { store: Pick<JobStorePort, 'jobs'>; locks: Pick<LockPort, 'gitLocked'> }, job: Job, checkpoint: WorkflowCheckpointV1, workflow: EffectiveWorkflow, code = job.error?.code): Promise<AcceptRecord> {
  const refused = new FactoryError('invalid_state', 'An Accept counts only over a proved failure of the current step; run it again with sf retry.');
  const check = code === undefined || !Object.hasOwn(ACCEPT_CHECKS, code) ? undefined : ACCEPT_CHECKS[code];
  if (check === undefined) throw refused;
  const { jobs } = ports.store;
  const found = await checkChild(jobs.dir(job.workspace, job.ticket), checkpoint, workflow, check);
  const verified = found?.result;
  // Check the bound result's step as well as the child handler. Either can name a different check.
  if (found === undefined || verified === undefined || verified.step !== check || verified.status !== 'fail' || verified.iteration !== job.iteration) {
    throw refused;
  }
  const proof = verified.command_proof;
  if (proof?.outcome !== 'failed' || proof.tree === undefined) {
    throw refused;
  }
  const delivered = await worktreeProofTree(ports.locks, job, undefined);
  if (delivered === undefined) throw refused;
  if (proof.tree !== delivered) {
    const [tests, meta] = await Promise.all([checkRecord(jobs, job, check), jobs.readMeta(job.workspace, job.ticket, job.iteration).catch(() => undefined)]);
    const merged = tests?.merged_into;
    if (merged === undefined || tests!.tree !== proof.tree || merged.base !== job.base_commit || meta?.base_commit !== job.base_commit || meta.commit_tree !== delivered) {
      throw refused;
    }
  }
  return { at: now(), code: code!, targetAttempt: found.record.adapterAttempt! };
}

// For a check that could not run, its bound result must be needs_human even after Accept.
// For an inconclusive E2E comparison, check the originating attempt, including standalone E2E.
export async function verifiedUnavailable(jobs: Pick<JobStore, 'readTests' | 'dir'>, job: Job, checkpoint: WorkflowCheckpointV1, workflow: EffectiveWorkflow, code: string): Promise<void> {
  if (code === 'e2e_unavailable' && (await comparisonStop(jobs.dir(job.workspace, job.ticket), job, checkpoint, workflow))) {
    return;
  }
  const check: Check | undefined = code === 'tests_unavailable' ? 'tests' : code === 'e2e_unavailable' ? 'e2e' : undefined;
  const found = check === undefined ? undefined : await checkChild(jobs.dir(job.workspace, job.ticket), checkpoint, workflow, check);
  const result = found?.result;
  const outcome = result !== undefined && 'command_proof' in result ? result.command_proof?.outcome : undefined;
  const accepted = check === undefined ? undefined : await checkRecord(jobs, job, check);
  if (result === undefined || result.step !== check || result.iteration !== job.iteration || result.status !== 'needs_human'
    || (outcome !== 'unavailable' && !(accepted?.outcome === 'accepted_failing' && accepted.accepted_from === 'unavailable'))) {
    throw new FactoryError('invalid_state', 'A Retry runs a check again only where it could not run; this stop has no such run.');
  }
}

export const STOP_FACTS = ['gate_rounds', 'gate_budget', 'gate_failed', 'review_churn', 'review_disputed', 'iteration_limit', 'simplify_offered', 'tests_failed', 'e2e_failed', 'tests_unavailable', 'e2e_unavailable', 'escalated', 'mr_conflict'] as const;
const CHECK_FACTS: Readonly<Record<string, Check>> = { tests_failed: 'tests', e2e_failed: 'e2e', tests_unavailable: 'tests', e2e_unavailable: 'e2e' };
export { floorRetry, floorRetryAsked, OWNERSHIP_FACTS, STOCK_EDGES };

// Check the route before consuming an answer, without writing anything.
// When given, from replaces the result at the current position for edge matching.
export function commandRouted(snapshot: Pick<VerifiedSnapshot['payload'], 'template_id' | 'workflow'>, checkpoint: WorkflowCheckpointV1, kind: CommandKind, stopCode: string, context: WorkflowContext, from?: WorkflowResult): boolean {
  const facts = snapshot.template_id === 'classic' ? commandFacts(checkpoint, snapshot.workflow, stopCode) : {};
  return (snapshot.workflow.transitions ?? []).some((transition) => isCommandEdge(transition, kind))
    && evaluateCommand(snapshot.workflow, positionOf(checkpoint), kind, { ...context, facts: { ...context.facts, ...facts } }, from).kind === 'decision';
}

// At e2e_unavailable, Retry and Say match the current failure as needs_human only when the
// originating E2E attempt proves a failed run with an inconclusive or unverified comparison.
// Undefined leaves the original result in use, including for Accept.
export async function comparisonRetryFrom(jobDir: string, job: Job, checkpoint: WorkflowCheckpointV1, workflow: EffectiveWorkflow, kind: CommandKind, stopCode: string | undefined): Promise<WorkflowResult | undefined> {
  const position = checkpoint.position;
  const atPosition = position.attempt === null ? undefined : checkpoint.results[position.stepId];
  if ((kind !== 'retry' && kind !== 'say') || stopCode !== 'e2e_unavailable' || atPosition === undefined || atPosition.attempt !== position.attempt || atPosition.status !== 'fail') {
    return undefined;
  }
  return (await comparisonStop(jobDir, job, checkpoint, workflow)) ? { ...atPosition, status: 'needs_human', findings: [] } : undefined;
}

// Use stock command handling only for a run frozen from classic.yaml and an exact edge match.
export function stockEdge(snapshot: Pick<VerifiedSnapshot['payload'], 'template_id' | 'workflow'>, decision: WorkflowDecision): Transition | undefined {
  const rule = decision.kind === 'advance' || decision.kind === 'back' || decision.kind === 'retry' ? decision.rule : undefined;
  const edge = rule?.kind === 'edge' ? snapshot.workflow.transitions?.[rule.edgeIndex] : undefined;
  return edge !== undefined && isStockTransition(snapshot.template_id, edge) ? edge : undefined;
}

// A decision hold supplies the saved stop code but keeps the job's published message.
export function originalStop(job: Job, checkpoint: WorkflowCheckpointV1): { code: string; message: string } | undefined {
  if (job.state !== 'needs_human' || job.error === undefined) {
    return undefined;
  }
  if (job.error.code === 'decision_requested') {
    const open = Object.values(checkpoint.decision_requests ?? {}).filter((entry) => !entry.continued);
    const held = pendingRequests(checkpoint.decision_requests)[0] ?? open.find((entry) => entry.consumed !== null);
    return held === undefined ? undefined : { code: held.request.stop_code, message: job.error.message };
  }
  return { code: job.error.code === FLOOR_UNMET ? FLOOR_UNMET : canonicalStop(job.error.code, job.error.message, new Date()), message: job.error.message };
}

// Require a check to be configured and planned in this attempt before using it as a stop fact.
// Set fix_due so a command can reach Fix. The latest bound Implementer attempt owns the change.
export function commandFacts(checkpoint: WorkflowCheckpointV1, workflow: EffectiveWorkflow, code: string | undefined): Record<string, boolean> {
  const attempt = checkpoint.position.attempt;
  const planned = attempt === null ? [] : checkpoint.joins?.[attempt]?.plan.childIds ?? [];
  const facts: Record<string, boolean> = { fix_due: true };
  for (const stop of STOP_FACTS) {
    const check = CHECK_FACTS[stop];
    facts[stop] = code === stop && (check === undefined
      || (checkpoint.context.facts[`${check}_configured`] === true && planned.some((childId) => stepHandler(workflow, childId) === check)));
  }
  const owner = Object.entries(checkpoint.attempts)
    .filter(([, record]) => record.resultRef !== undefined && (stepHandler(workflow, record.stepId) === 'implement' || stepHandler(workflow, record.stepId) === 'fix'))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).at(-1);
  const handler = owner === undefined ? undefined : stepHandler(workflow, owner[1].stepId);
  facts[OWNERSHIP_FACTS.implement] = handler === 'implement';
  facts[OWNERSHIP_FACTS.fix] = handler === 'fix';
  return facts;
}

export function continuationAction(kind: CommandKind, edge: Transition): ContinuationAction {
  return kind === 'accept' && edge.from.node === 'simplify' ? 'skip' : kind as ContinuationAction;
}

// Read the newest review-round-<id>.json for this run and iteration. Skip symlinked capture files.
// A bad citation fails the read. An eligible reviewer with no citation makes complete false.
// Pass only to restrict the read to the named file.
export async function latestRound(jobs: JobStore, job: Job, only?: string): Promise<{ round: ReviewRoundInputV1; path: string; sha256: string; cited: Record<string, ReviewResult>; citedPaths: Record<string, string>; complete: boolean } | undefined> {
  const dir = jobs.iterationDir(job.workspace, job.ticket, job.iteration);
  const names = (await readdir(dir).catch(() => [] as string[])).filter((name) => /^review-round-\d{8}T\d{9}Z-[0-9a-f]{8}\.json$/.test(name) && (only === undefined || name === only)).sort().reverse();
  for (const name of names) {
    const bytes = await readOwnBytes(join(dir, name)).catch(() => undefined);
    let round: ReviewRoundInputV1 | undefined;
    try {
      round = bytes === undefined ? undefined : JSON.parse(bytes.toString('utf8')) as ReviewRoundInputV1;
    } catch { // Skip a capture that is not JSON.
      round = undefined;
    }
    if (round?.schema_version !== 1 || round.job_created_at !== job.created_at || round.iteration !== job.iteration || typeof round.children !== 'object') {
      continue;
    }
    const cited: Record<string, ReviewResult> = {};
    const citedPaths: Record<string, string> = {};
    let complete = true;
    for (const step of ['claude_review', 'codex_gate'] as const) {
      const child = round.children[step];
      complete &&= child?.eligibility !== 'eligible' || child.result_attempt !== null;
      if (child?.eligibility !== 'eligible' || child.result_attempt === null) {
        continue;
      }
      const read = await readReviewerResult(jobs, job, step, job.iteration, child.result_attempt);
      if (read === undefined || read.attempt !== child.result_attempt.id || read.status !== child.status) {
        return undefined;
      }
      cited[step] = read;
      citedPaths[step] = child.result_attempt.path;
    }
    return { round, path: iterationPath(job.iteration, name), sha256: createHash('sha256').update(bytes!).digest('hex'), cited, citedPaths, complete };
  }
  return undefined;
}

// Set the token limit per block of changed lines. Round up and count at least one block.
// Prelaunch holds lack a fresh result. Important jobs are exempt from the gate budget.
// The capture's hash comes first so the caller can match it against the policy check.
export async function postReviewBudget(jobs: JobStore, job: Job, frozen: { tokens_per_block: number; changed_lines_per_block: number } | undefined): Promise<{ limit: number; used: number; extra: Array<{ path: string; sha256: string }> } | undefined> {
  const captured = frozen === undefined ? undefined : await latestRound(jobs, job);
  const steps = captured?.round.classic.code !== 'gate_budget' || !captured.complete ? [] : Object.entries(captured.round.children).filter(([step, child]) => child.origin === 'fresh' && captured.citedPaths[step] !== undefined).map(([step]) => step);
  const read = await Promise.all(steps.map(async (step) => ({ path: captured!.citedPaths[step]!, read: await readOwnEvidence(join(jobs.dir(job.workspace, job.ticket), captured!.citedPaths[step]!)).catch(() => undefined) })));
  const policy = captured?.round.policy;
  const limit = policy === undefined ? 0 : frozen!.tokens_per_block * Math.max(1, Math.ceil((policy.changed_lines ?? 0) / frozen!.changed_lines_per_block));
  return policy === undefined || policy.gate_max_rounds === null || policy.gate_tokens < limit || read.length === 0 || read.some((each) => each.read === undefined) ? undefined : {
    limit, used: policy.gate_tokens, extra: [{ path: captured!.path, sha256: captured!.sha256 }, ...read.map((each) => ({ path: each.path, sha256: each.read!.sha256 }))],
  };
}

// Undefined means the capture cannot supply join inputs, including a proof gap or a budget hold.
// Disabled and skipped reviewers need no result file.
export async function roundJoin(jobs: JobStore, job: Job): Promise<{ results: Map<string, { result: WorkflowResult; bind: { adapterAttempt: string; resultRef: BoundResultRef } }> } | undefined> {
  const captured = await latestRound(jobs, job);
  const input = captured === undefined ? undefined : reviewParallelInput(captured.round, captured.cited);
  if (captured === undefined || input?.kind !== 'join') {
    return undefined;
  }
  const results = new Map<string, { result: WorkflowResult; bind: { adapterAttempt: string; resultRef: BoundResultRef } }>();
  for (const completion of input.completions) {
    const step = completion.result.stepId as 'claude_review' | 'codex_gate';
    const path = captured.citedPaths[step]!;
    const read = await readOwnEvidence(join(jobs.dir(job.workspace, job.ticket), path)).catch(() => undefined);
    if (read === undefined) {
      return undefined;
    }
    results.set(step, { result: completion.result, bind: { adapterAttempt: completion.result.attempt, resultRef: { attempt: completion.result.attempt, path, step, iteration: job.iteration, sha256: read.sha256 } } });
  }
  return { results };
}

// Call under the operation lock before publishing the offer. An active Simplify attempt may resume.
// True suppresses the offer after a hook or budget stop, or if the job moved on during a hook.
export async function settleSimplifyOffer(ports: WorkflowPorts, job: Job, ref: { id: string; path: string } | undefined): Promise<boolean> {
  if (ref === undefined) {
    return false;
  }
  const { snapshot, store, checkpoint } = await validateRecovery(ports, job);
  const workflow = snapshot.payload.workflow;
  let current = checkpoint;
  const active = (at: WorkflowCheckpointV1 | undefined): string | undefined => (at?.position.attempt != null && at.attempts[at.position.attempt]?.disposition === 'active' ? at.position.attempt : undefined);
  const clean = active(current);
  if (current === undefined || clean === undefined) {
    return false;
  }
  if (stepHandler(workflow, current.position.stepId) === 'clean') {
    const plain = { stepId: current.position.stepId, attempt: clean, status: 'pass' as const, findings: [] };
    const done = await completeHooked(ports, job, store, clean, plain, true, (hooked) => store.completeAttempt(hooked.result, {}, completion(hooked, { simplify_due: true })));
    if (done.kind !== 'done' || done.failed) {
      return publishHalted(ports, job, done);
    }
    current = done.checkpoint;
    const decision = evaluateSequential(workflow, positionOf(current), done.result, contextOf(current, Date.now(), budgetOf(snapshot)));
    if (decision.kind !== 'advance' || decision.to === null || stepHandler(workflow, decision.to) !== 'simplify') {
      return false;
    }
    await store.stageDecision(`result:${clean}`, decision);
    current = await store.applyDecision(`result:${clean}`);
    const begun = await admittedOrStopped(ports, job, () => store.beginAttempt(positionOf(current!), new Date().toISOString(), usageKeysOf(workflow, decision.to!)));
    if (begun === undefined) {
      return true;
    }
    current = begun;
  }
  const attempt = active(current);
  const sidecar = await readOwnEvidence(join(ports.store.jobs.dir(job.workspace, job.ticket), ref.path)).catch(() => undefined);
  if (attempt === undefined || stepHandler(workflow, current.position.stepId) !== 'simplify' || sidecar === undefined) {
    return false;
  }
  const resultRef: BoundResultRef = { attempt: ref.id, path: ref.path, step: 'simplify', iteration: job.iteration, sha256: sidecar.sha256 };
  const bound = await readBoundResult(ports.store.jobs.dir(job.workspace, job.ticket), resultRef);
  if (bound === undefined) {
    return false;
  }
  await store.bindResult(attempt, { adapterAttempt: ref.id, resultRef });
  // Null means the cost is unknown and makes the usage total incomplete.
  const usage = { claude: 'metrics' in bound ? bound.metrics.cost_usd : null };
  const done = await completeHooked(ports, job, store, attempt, { stepId: current.position.stepId, attempt, status: 'needs_human', findings: [] }, true, (hooked) => store.completeAttempt(hooked.result, usage, completion(hooked)));
  return done.kind !== 'done' || done.failed ? publishHalted(ports, job, done) : false;
}
