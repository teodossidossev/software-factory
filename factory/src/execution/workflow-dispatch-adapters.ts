// The classic steps both engines run as they are, shared by the classic parts and the workflow's dispatch:
// the simplification pass's material (simplifyInput, ReviewsPart's) and the end of MR preparation, the
// branch ready for the user's review (readyStep, MrPart's). Each does exactly what the classic step did; the
// classic parts call them where the step was. The step helpers both sides read (stepHandler, isDeliveryStep, usageKeysOf).
//
// And the workflow's proofs at the classic boundaries (the unified result a gate binds to an attempt,
// discoverResult, is src/execution/workflow-dispatch-hooks.ts's): a declared Accept's authorization over a proved check failure (authorizedAccept),
// a Retry's verified unavailability (verifiedUnavailable), and classic.yaml's command edges: the
// stock edges (STOCK_EDGES, stockEdge), the facts a command is evaluated with (commandFacts: the
// original stop, the check planned, the Implementer step that owns the change), the proof of the
// attempt a stock edge leaves (attemptProved), and its continuation: applied at the classic handler's
// first change (applyContinuation), settled once the handler ends (settleContinuation), carried on by
// the same command again (openContinuation) and picked up after a cut (pickUpContinuations).
import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { sitsOnPart } from '../builds-on.js';
import { handoffOffNotice } from '../config.js';
import { readOwnBytes, readOwnEvidence } from '../decision-settings.js';
import { FactoryError } from '../errors.js';
import { simplifyFixRows } from '../fix-history.js';
import { targetBranch } from '../continues.js';
import { runGit } from '../git.js';
import { handoffSensitive, partHandoffSensitive } from '../handoff-sensitive.js';
import { type FileChange, type Job, type JobStore, now, TERMINAL_STATES } from '../jobs.js';
import { readBoundResult, readReviewerResult } from '../review-result-store.js';
import { iterationPath } from '../decision-records.js';
import { type ReviewRoundInputV1, reviewParallelInput } from '../workflow-review-input.js';
import { type DeliveryResult, type ReviewResult } from '../review-results.js';
import { canonicalStop } from '../stops.js';
import type { TestsRecord } from '../test-command.js';
import { type AcceptRecord, type AttemptRecord, type BoundResultRef, CHECKPOINT_FILE, type ContinuationAction, type ContinuationRecord, type WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { confirmedMemberKey, pendingRequests } from '../workflow-decision-records.js';
import { existsSync } from 'node:fs';
import { type CommandKind, evaluateCommand, evaluateSequential, isCommandEdge, type Transition, type WorkflowContext, type WorkflowDecision, type WorkflowResult } from '../workflow-evaluator.js';
import { jobEngine, runEngine } from './workflow-dispatch.js';
import { isStockTransition, OWNERSHIP_FACTS, place, STOCK_EDGES } from '../workflow-graph.js';
import { isGroup } from '../workflow-schema.js';
import type { VerifiedSnapshot } from '../workflow-snapshot.js';
import type { EffectiveWorkflow } from '../workflow.js';
import { messageEntry, retireSource, settleAnsweredSay, withdrawStaged } from './workflow-command.js';
import { type Check, comparisonStop, FLOOR_UNMET, floorRetry, floorRetryAsked } from './workflow-command-adapters.js';
import { handedSays, heldSay, owedSays, requeueSay, retireSay, type RunnerRequest, sayDelivered, sayScope } from '../runner.js';
import { atOriginalStop, repairEffects, settleDecisionJournals, settleJournal } from './continuation-effects.js';
import { journalDone } from './continuation-journal.js';
export { journalPublishes } from './continuation-journal.js';
import { positionOf } from '../workflow-checkpoint.js';
import { budgetOf } from '../workflow-checkpoint-budget.js';
import { admittedOrStopped } from './workflow-budget.js';
import { planParallel } from '../workflow-parallel.js';
import { checkpointStore, contextOf, validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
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
import { pinClassic } from './workflow-dispatch-recovery.js';
import { builtinRefusalStop } from './workflow-guarded-decisions.js';
import { completeHooked, completion } from './workflow-dispatch-hooks.js';
import { publishHalted } from './workflow-hook-holds.js';
import { SETTLE_KEY, settlementOutstanding } from './workflow-dispute-settlement.js';
import { triageOutstanding } from './workflow-last-review-triage.js';
import type { WorkflowSteps } from './workflow-dispatch-steps.js';
import type { JobStorePort, LivePort, LockPort, SettingsPort } from './ports.js';

// The material of the simplification pass: the factory's copy of the Task file, the final Patch, the
// ledger and, per Fix section N the job appended, the files iteration N+1 changed against iteration N
// (their Patches compared). Its Fixes are its saved ones (src/fix-history.ts), those the Task file no
// longer points to included, the legacy ones with files unknown; a job without them reads the Task copy's Fix headings.
export async function simplifyInput(jobs: JobStore, job: Job): Promise<SimplifyInput> {
  const { workspace, ticket, iteration } = job;
  const { patch } = await jobs.readIteration(workspace, ticket, iteration);
  const meta = await jobs.readMeta(workspace, ticket, iteration);
  const task = await jobs.readReviewTask(workspace, ticket);
  if (task === undefined) {
    throw new Error(`the job has no copy of ${TASK_DIR}/${ticket}.md`);
  }
  const fixes: FixFiles[] = [];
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
      } catch { // an iteration that cannot be read: its files are unknown
        files = undefined;
      }
    }
    fixes.push({ fix, files });
  }
  return { ticket, iteration, task, patch, patchTruncated: meta.patch_truncated, ledger: await jobs.readLedger(workspace, ticket), fixes };
}

// A full Git object ID: 40 (SHA-1) or 64 (SHA-256) lowercase hexadecimal characters.
const FULL_OID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

// The recorded commits an explicit Approve or Create MR pushes from (MrPart's #approve, before the
// send): the push target, the prepared commit and the hand-over's saved commit, each when there is
// one, must be full object IDs; refused (invalid_state) otherwise, before anything is sent or recorded.
export function checkPushOids(job: Pick<Job, 'prepared_commit' | 'handover'>, target: string): void {
  for (const oid of [target, job.prepared_commit, job.handover?.saved]) {
    if (oid !== null && oid !== undefined && !FULL_OID.test(oid)) {
      throw new FactoryError('invalid_state', 'The recorded commit is not a full object id.');
    }
  }
}

// What readyStep uses of MrPart's ports and peers.
export interface ReadyPorts {
  store: JobStorePort;
  sessions: Pick<LivePort, 'live'>;
  settings: Pick<SettingsPort, 'config' | 'resolve'> & Partial<Pick<SettingsPort, 'engine'>>;
  lastFiles(job: Job): Promise<FileChange[] | undefined>;
  handOver(job: Job, workspace: Workspace, content: MrContent, attempt?: DeliveryAttempt): Promise<{ ok: true; job: Job } | { ok: false; job: Job; error: { code: string; message: string } }>;
  // The workflow's gates (workflow-dispatch-steps.ts): the commit's and the hand-over's.
  steps?: Pick<WorkflowSteps, 'gate'>;
}

// The branch holds the one commit on top of the target. With hand-over on (the workspace's
// handoff in workspaces.json, else SF_HANDOFF) the factory hands it over to the workspace's
// checkout at once (handed_over); a refusal leaves it in ready_for_human_review with the reason
// (handoff_skipped), and so do hand-over off, naming the setting, and a change to a file the
// user's IDE or tools run (handoff_sensitive), which a person hands over; for a part on a part,
// counted from the protected base, so the parts below count too. The worktree stays.
// A quick fix's record goes here, either way; one from handed_over hands over again whatever those settings say: the user had this change in the checkout, and the fix added no sensitive path.
// A branch the automatic landing recovers (landing_recovery) is never handed over: it is ready again,
// with a fresh readiness, for the landing's next pass (handoff_skipped landing_recovery).
export async function readyStep(ports: ReadyPorts, job: Job, cwd: string, workspace: Workspace, mrText: string): Promise<void> {
  // core: the job store port Core implements (the call form the transitions test finds).
  const { store: core, settings } = ports;
  const tip = (await runGit(cwd, ['rev-parse', '--verify', `refs/heads/${job.branch}`])).stdout.toString('utf8').trim();
  const content = mrMessage(mrText);
  await endSession(ports.sessions.live, `${job.workspace}/${job.ticket}`);
  const unproved = await deliveryRefusal(core.jobs, { ...job, prepared_commit: tip }, tip, cwd, true); // the commit's attempt completes at its gate, below
  if (unproved !== undefined) {
    const { job: left } = (await ports.steps?.gate(job, 'commit', { status: 'fail' })) ?? { job }; // the delivery's stop: the run pinned, nothing prepared
    // from: preparing_mr (mrIdle, the move)
    await core.transition(left, 'needs_human', 'ready', { code: unproved.code, message: unproved.message });
    return;
  }
  const lines = [content.title, notificationLine((await ports.lastFiles(job)) ?? [])];
  let ready: Job = { ...withoutQuickFix(job), base_commit: job.target_commit, prepared_commit: tip };
  // The registry as it is now (its handoff may have changed while the job ran); when it cannot be
  // read, the setting from the job's start (the hand-over then answers the checkout's problem).
  const own = (await settings.resolve(job.workspace).catch(() => workspace)).handoff;
  // A branch the automatic landing recovers is ready for its next landing, fresh, never handed over
  // (src/execution/auto-land-recovery.ts): its push goes on top of what was pushed.
  const skip = job.landing_recovery !== undefined ? { code: 'landing_recovery', message: 'The automatic landing pushes the recovered branch; it is not handed over.' }
    : job.quick_fix?.from === 'handed_over' ? undefined
    : handoffOffNotice(own, settings.config.handoff, job.ticket) ?? (sitsOnPart(job) ? await partHandoffSensitive(cwd, targetBranch(job), tip, settings.config.sensitivePaths)
      : await handoffSensitive(cwd, job.target_commit!, tip, settings.config.sensitivePaths));
  // A workflow job's gate: the commit settled, the hand-over begun when due (its attempt recorded by it).
  const committed = await ports.steps?.gate(job, 'commit', { status: 'pass' }, { handoverDue: skip === undefined, expect: ['handover'] });
  if (committed?.go === false) return;
  if (skip !== undefined) {
    ready = { ...ready, handoff_skipped: skip };
  } else {
    const outcome = await ports.handOver(ready, workspace, content, committed?.attempt);
    // The hand-over's outcome: a pass ends the flow; a refusal or a failure goes the classic way. The
    // classic outcome stands whatever the gate answers (ADR 0006's delivery exception): a pass whose
    // result cannot be bound pins the run (delivery) on the job as the hand-over left it, its record kept,
    // and so does any answer other than go (a stop, recovery data that no longer matches), so nothing
    // of the workflow goes on from the checkpoint; the classic state change below publishes the outcome. A guarded builtin's refusal (builtinRefusalStop) settles no gate and pins nothing: it stops the job at its own stop, below.
    const settled = !outcome.ok && builtinRefusalStop(outcome.error) ? undefined : await ports.steps?.gate(outcome.ok ? outcome.job : job, 'handover', { status: handoverOutcome(outcome.ok ? undefined : outcome.error.code).status });
    if (settled?.go === false) {
      // readyStep runs under the operation lock; the pin takes no other.
      await pinClassic({ store: core, settings, locks: { locked: (work) => work(), gitLocked: (_workspace, work) => work() } }, settled.job, 'delivery');
    }
    if (outcome.ok) {
      // from: preparing_mr (mrIdle; handOver writes the job in the same state)
      await core.transition(outcome.job, 'handed_over', 'ready', undefined, lines);
      console.log(`${job.workspace}/${job.ticket}: branch ${job.branch} ready (${content.title}), in the checkout`);
      return;
    }
    if (outcome.error.code === 'handover_interrupted' || outcome.error.code === DESIGN_PROOF_REQUIRED || builtinRefusalStop(outcome.error)) {
      // from: preparing_mr (mrIdle; handOver writes the job in the same state)
      await core.transition(outcome.job, 'needs_human', 'ready', outcome.error);
      return;
    }
    ready = { ...outcome.job, handoff_skipped: outcome.error };
  }
  // from: preparing_mr (mrIdle; handOver writes the job in the same state)
  await core.transition(ready, 'ready_for_human_review', 'ready', undefined, lines);
  console.log(`${job.workspace}/${job.ticket}: branch ${job.branch} ready (${content.title})`);
}

// The unified result step each action handler's classic step publishes.
export const RESULT_STEP: Readonly<Record<string, BoundResultRef['step']>> = {
  implement: 'implementer', fix: 'implementer', claude_review: 'claude_review', codex_gate: 'codex_gate', simplify: 'simplify',
  tests: 'tests', e2e: 'e2e', dashboard_screenshots: 'dashboard_screenshots', mr_text: 'mr_text', last_review: 'last_review', design_review: 'design_review', commit: 'commit', handover: 'handover', visual: 'visual',
};

// The delivery builtins that go the classic way on both engines (ADR 0006): commit, hand-over, push.
const DELIVERY_HANDLERS: readonly string[] = ['commit', 'handover', 'push'];

// Whether a node is a delivery step: its action's handler is one of the delivery builtins.
export const isDeliveryStep = (workflow: EffectiveWorkflow, stepId: string): boolean => DELIVERY_HANDLERS.includes(stepHandler(workflow, stepId) ?? '');

// The providers a step's attempt reports usage for: its agent executor's handler.
export function usageKeysOf(workflow: EffectiveWorkflow, stepId: string): ('claude' | 'codex')[] {
  const node = place(workflow.flow).find((placed) => placed.node.id === stepId)?.node;
  const executors = workflow.bindings.executors ?? {};
  if (node === undefined || isGroup(node) || !Object.hasOwn(executors, node.executor)) return [];
  const executor = executors[node.executor]!;
  return executor.kind === 'agent' && (executor.handler === 'claude' || executor.handler === 'codex') ? [executor.handler] : [];
}

// A step's action handler (undefined for a group or an unknown node).
export function stepHandler(workflow: EffectiveWorkflow, stepId: string): string | undefined {
  const node = place(workflow.flow).find((placed) => placed.node.id === stepId)?.node;
  const actions = workflow.bindings.actions ?? {};
  return node === undefined || isGroup(node) || !Object.hasOwn(actions, node.action) ? undefined : actions[node.action]!.handler;
}

// A check's classic record of the job's iteration (undefined when it cannot be read).
const checkRecord = (jobs: Pick<JobStore, 'readTests'>, job: Job, step: Check): Promise<TestsRecord | undefined> => jobs.readTests(job.workspace, job.ticket, job.iteration, step).catch(() => undefined);

// The check an Accept of a stop credits, by the stop's code: its handler (the step's action).
const ACCEPT_CHECKS: Readonly<Record<string, Check>> = { tests_failed: 'tests', e2e_failed: 'e2e' };

// The current preparation attempt's completed child of a check (the cursor's join), with its bound
// result read back and verified; undefined when there is none.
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

// A declared Accept authorized: only over the check the stop names (tests_failed: the tests child,
// e2e_failed: the e2e child) of the current preparation attempt (the cursor's join), completed, its
// bound result read back and verified, of that same check (its step), a proved failure (a fail whose
// command_proof's outcome is failed, never an unavailable run's needs_human) of the job's iteration
// on the delivered tree: the tree the factory would commit now (worktreeProofTree, under the
// workspace's Git lock) is the one the command saw, or, for a run on the merge, the iteration's
// commit_tree on the job's base that merge was built from. Anything else refuses (invalid_state)
// before anything is written. code: the stop answered (the job's own by default).
export async function authorizedAccept(ports: { store: Pick<JobStorePort, 'jobs'>; locks: Pick<LockPort, 'gitLocked'> }, job: Job, checkpoint: WorkflowCheckpointV1, workflow: EffectiveWorkflow, code = job.error?.code): Promise<AcceptRecord> {
  const refused = new FactoryError('invalid_state', 'An Accept counts only over a proved failure of the current step; run it again with sf retry.');
  const check = code === undefined || !Object.hasOwn(ACCEPT_CHECKS, code) ? undefined : ACCEPT_CHECKS[code];
  if (check === undefined) throw refused;
  const { jobs } = ports.store;
  const found = await checkChild(jobs.dir(job.workspace, job.ticket), checkpoint, workflow, check);
  const verified = found?.result;
  // The bound result itself is the stop's check (a tests child bound to an e2e result credits nothing).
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
    // A run on the merge saw the merge's tree: built from the iteration's commit_tree on the job's base.
    const [tests, meta] = await Promise.all([checkRecord(jobs, job, check), jobs.readMeta(job.workspace, job.ticket, job.iteration).catch(() => undefined)]);
    const merged = tests?.merged_into;
    if (merged === undefined || tests!.tree !== proof.tree || merged.base !== job.base_commit || meta?.base_commit !== job.base_commit || meta.commit_tree !== delivered) {
      throw refused;
    }
  }
  return { at: now(), code: code!, targetAttempt: found.record.adapterAttempt! };
}

// A Retry over a check that could not run, verified: the stop's check (tests_unavailable: the tests
// child, e2e_unavailable: the e2e child) of the current preparation attempt, completed, its bound
// result read back of that check and the job's iteration, at needs_human with the command_proof's
// outcome unavailable, or the iteration's record an Accept over an unavailable run
// (readCommandCheck's accepted_unavailable). An e2e_unavailable stop of a failed run's comparison
// with the job's frozen target is verified on the originating e2e attempt instead (comparisonStop):
// the child's, or a standalone e2e step's own. Refused (invalid_state) otherwise, before anything is written.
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

// The stops a stock command edge reads as facts (the classic stop codes, each true only for the job's
// own stop), and the check each check fact needs planned in the preparation attempt.
export const STOP_FACTS = ['gate_rounds', 'gate_budget', 'gate_failed', 'review_churn', 'review_disputed', 'iteration_limit', 'simplify_offered', 'tests_failed', 'e2e_failed', 'tests_unavailable', 'e2e_unavailable', 'escalated', 'mr_conflict'] as const;
const CHECK_FACTS: Readonly<Record<string, Check>> = { tests_failed: 'tests', e2e_failed: 'e2e', tests_unavailable: 'tests', e2e_unavailable: 'e2e' };
// The ownership facts, by the handler of the Implementer step whose bound attempt is the newest; the quality floor's Retry (WorkflowRecovery.command).
export { floorRetry, floorRetryAsked, OWNERSHIP_FACTS, STOCK_EDGES };

// Whether the workflow routes a command at the checkpoint's position by an edge it declares, as
// WorkflowRecovery.command evaluates it (the original stop's facts), with nothing written: a miss is its
// fallback, which the dispatch refuses for the arbiter's classic-route answer, checked before that answer is consumed.
// from: the result the command's edges are matched on in place of the position's (comparisonRetryFrom).
export function commandRouted(snapshot: Pick<VerifiedSnapshot['payload'], 'template_id' | 'workflow'>, checkpoint: WorkflowCheckpointV1, kind: CommandKind, stopCode: string, context: WorkflowContext, from?: WorkflowResult): boolean {
  const facts = snapshot.template_id === 'classic' ? commandFacts(checkpoint, snapshot.workflow, stopCode) : {};
  return (snapshot.workflow.transitions ?? []).some((transition) => isCommandEdge(transition, kind))
    && evaluateCommand(snapshot.workflow, positionOf(checkpoint), kind, { ...context, facts: { ...context.facts, ...facts } }, from).kind === 'decision';
}

// The result a Retry or a Say at an inconclusive E2E comparison's stop is matched on (evaluateCommand's
// from), for WorkflowRecovery.command and the arbiter's route admission alike: the position's own failed
// result projected as needs_human (the e2e check that could not run), when the stop is e2e_unavailable
// and comparisonStop verifies it on the originating e2e attempt; undefined otherwise (the edges match
// the position's result as it is). An Accept is never projected: its authority is the failed result.
export async function comparisonRetryFrom(jobDir: string, job: Job, checkpoint: WorkflowCheckpointV1, workflow: EffectiveWorkflow, kind: CommandKind, stopCode: string | undefined): Promise<WorkflowResult | undefined> {
  const position = checkpoint.position;
  const atPosition = position.attempt === null ? undefined : checkpoint.results[position.stepId];
  if ((kind !== 'retry' && kind !== 'say') || stopCode !== 'e2e_unavailable' || atPosition === undefined || atPosition.attempt !== position.attempt || atPosition.status !== 'fail') {
    return undefined;
  }
  return (await comparisonStop(jobDir, job, checkpoint, workflow)) ? { ...atPosition, status: 'needs_human', findings: [] } : undefined;
}

// The stock edge a decision takes: its rule's edge, in a run frozen from the classic template, exactly one
// of STOCK_EDGES (src/workflow-graph.ts's isStockTransition); undefined for any other (a custom workflow's declared command).
export function stockEdge(snapshot: Pick<VerifiedSnapshot['payload'], 'template_id' | 'workflow'>, decision: WorkflowDecision): Transition | undefined {
  const rule = decision.kind === 'advance' || decision.kind === 'back' || decision.kind === 'retry' ? decision.rule : undefined;
  const edge = rule?.kind === 'edge' ? snapshot.workflow.transitions?.[rule.edgeIndex] : undefined;
  return edge !== undefined && isStockTransition(snapshot.template_id, edge) ? edge : undefined;
}

// The stop a command answers, as the job was published: its classic code (canonicalStop, a held
// decision request's own stop_code; the quality floor's own code, which has no row) and message; undefined off needs_human.
export function originalStop(job: Job, checkpoint: WorkflowCheckpointV1): { code: string; message: string } | undefined {
  if (job.state !== 'needs_human' || job.error === undefined) {
    return undefined;
  }
  if (job.error.code === 'decision_requested') {
    // The request the job holds for: the unanswered one, else one consumed whose continuation has not run.
    const open = Object.values(checkpoint.decision_requests ?? {}).filter((entry) => !entry.continued);
    const held = pendingRequests(checkpoint.decision_requests)[0] ?? open.find((entry) => entry.consumed !== null);
    return held === undefined ? undefined : { code: held.request.stop_code, message: job.error.message };
  }
  return { code: job.error.code === FLOOR_UNMET ? FLOOR_UNMET : canonicalStop(job.error.code, job.error.message, new Date()), message: job.error.message };
}

// The facts a command is evaluated with (src/workflow-evaluator.ts's evaluateCommand), from the
// original stop (STOP_FACTS: only the job's own true; a check's only when its check is configured,
// the gate's <check>_configured fact, and planned in the cursor's preparation attempt: an unconfigured
// check keeps its classic handler), the bound Implementer attempt (OWNERSHIP_FACTS: the newest of
// implement's and fix's, mutually exclusive) and fix_due, true, so a Fix destination is eligible.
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

// The action a stock edge's continuation carries out, by its command and the edge (a Skip is the simplification's Accept).
export function continuationAction(kind: CommandKind, edge: Transition): ContinuationAction {
  return kind === 'accept' && edge.from.node === 'simplify' ? 'skip' : kind as ContinuationAction;
}

// The iteration's latest review-round capture (execution/review-round.ts's review-round-<id>.json:
// ReviewRoundInputV1) of this run, read through no link, with its job-relative path and SHA-256, and
// the reviewer results it cites read back verified (readReviewerResult: the step, iteration, attempt
// and status it names); complete: every eligible reviewer's result among them (else a publication is
// missing). undefined without one, or when a cited result does not read back. only: that capture file alone.
export async function latestRound(jobs: JobStore, job: Job, only?: string): Promise<{ round: ReviewRoundInputV1; path: string; sha256: string; cited: Record<string, ReviewResult>; citedPaths: Record<string, string>; complete: boolean } | undefined> {
  const dir = jobs.iterationDir(job.workspace, job.ticket, job.iteration);
  const names = (await readdir(dir).catch(() => [] as string[])).filter((name) => /^review-round-\d{8}T\d{9}Z-[0-9a-f]{8}\.json$/.test(name) && (only === undefined || name === only)).sort().reverse();
  for (const name of names) {
    const bytes = await readOwnBytes(join(dir, name)).catch(() => undefined);
    let round: ReviewRoundInputV1 | undefined;
    try {
      round = bytes === undefined ? undefined : JSON.parse(bytes.toString('utf8')) as ReviewRoundInputV1;
    } catch { // a capture that is not JSON proves nothing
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

// A gate_budget stop after a review (classifyNative's): the snapshot's frozen gate_token_budget
// (tokens_per_block per started changed_lines_per_block of the captured changed lines, one block at
// least), the round's gate tokens that reached it, and the complete capture with each fresh reviewer
// result it cites, verified. Undefined otherwise (no frozen budget, an important job, a prelaunch hold).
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

// The review join's inputs from the round the classic execution captured (reviewParallelInput over
// latestRound's capture and the results it cites): by reviewer step, its result for the join and the
// binding of the capture's attempt (capture IDs mapped to the checkpoint's child attempts by step);
// and the classic stalled-Fix cap the round was judged under (null: none). Disabled, skipped and
// budget-held reviewers need no sidecar; undefined when the capture withholds the inputs (a gap, a budget hold) or there is none.
export async function roundJoin(jobs: JobStore, job: Job): Promise<{ results: Map<string, { result: WorkflowResult; bind: { adapterAttempt: string; resultRef: BoundResultRef } }>; cap: number | null; stalled: number } | undefined> {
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
  return { results, cap: captured.round.policy.max_iterations, stalled: captured.round.policy.stalled_fixes };
}

// The simplification's verified offer settled before it is published (ReviewsPart.#offerSimplify), on
// a workflow job whose cursor stands at Clean, begun by the review round's gate: Clean completed (a
// pass, the simplification due), the decision to the simplify step staged, applied and its attempt
// begun, then that attempt bound to the offer's published result (SimplifyRecord.result_attempt,
// read back verified) and completed at needs_human; the stock edges at simplify (Skip, Simplify, Say)
// take it. Each completion after its after hooks (completeHooked); a hook that stopped the run (its
// durable stop, its sandbox's hold, or a run that moved on while the lock was given up) is published
// here (publishHalted) and true returned: the offer is not. Nothing for a classic or pinned run,
// without a published result, or a cursor elsewhere. Only under the operation lock, in the runner.
export async function settleSimplifyOffer(ports: WorkflowPorts, job: Job, ref: { id: string; path: string } | undefined): Promise<boolean> {
  if (ref === undefined || job.workflow_superseded !== undefined || runEngine(ports.settings.engine ?? jobEngine, job) !== 'workflow') {
    return false;
  }
  const { snapshot, store, checkpoint } = await validateRecovery(ports, job);
  const workflow = snapshot.payload.workflow;
  let current = checkpoint;
  const active = (at: WorkflowCheckpointV1 | undefined): string | undefined => (at?.position.attempt != null && at.attempts[at.position.attempt]?.disposition === 'active' ? at.position.attempt : undefined);
  const clean = active(current);
  if (current === undefined || current.superseded !== undefined || clean === undefined) {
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
      return true; // refused by the final admission: its budget stop published instead of the offer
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
  // The pass's measured Claude cost settles the attempt once (null: unknown, its total incomplete).
  const usage = { claude: 'metrics' in bound ? bound.metrics.cost_usd : null };
  const done = await completeHooked(ports, job, store, attempt, { stepId: current.position.stepId, attempt, status: 'needs_human', findings: [] }, true, (hooked) => store.completeAttempt(hooked.result, usage, completion(hooked)));
  return done.kind !== 'done' || done.failed ? publishHalted(ports, job, done) : false;
}

// Every bound result of the cursor's attempt and of its joined children reads back verified: the
// proof a stock edge's decision is matched on.
export async function attemptProved(jobDir: string, checkpoint: WorkflowCheckpointV1): Promise<boolean> {
  const attempt = checkpoint.position.attempt;
  const children = attempt === null ? [] : checkpoint.joins?.[attempt]?.completions.flatMap((done) => [done.result, ...done.descendantResults].map((result) => result.attempt)) ?? [];
  for (const each of attempt === null ? [] : [attempt, ...children]) {
    const ref = checkpoint.attempts[each]?.resultRef;
    if (ref !== undefined && (await readBoundResult(jobDir, ref)) === undefined) {
      return false;
    }
  }
  return true;
}

// A stock command edge's continuation (src/execution/workflow-dispatch-recovery.ts's command stages
// it with its decision in one write; the classic handler is its adapter, Core.continueOnFirstChange):
// at the handler's first change its decision is applied (charging nothing: a command edge), the
// destination's attempt begun at the cursor (a parallel group with its frozen plan) and recorded
// as its destination_attempt; inert once recorded. A message's entry (workflow-command.ts), while it is
// the staged decision, proves its request and its source again and closes what its stop left running
// first (retireSource). Only in the runner, as the lock's owner.
export async function applyContinuation(ports: WorkflowPorts, job: Job, key: string): Promise<void> {
  const { snapshot, store, checkpoint } = await validateRecovery(ports, job);
  const record = checkpoint?.continuations?.[key];
  if (checkpoint === undefined || record?.route !== 'workflow' || record.destination_attempt !== null || record.continued_at !== null) {
    return;
  }
  const workflow = snapshot.payload.workflow;
  const applied = checkpoint.decisions.applied.includes(key);
  await (checkpoint.decisions.pending?.id === key && messageEntry(record) ? retireSource(ports, job, store, workflow, record) : undefined);
  let current = applied ? checkpoint : await store.applyDecision(key);
  const decision = record.decision;
  if (decision.kind === 'needs_human' || decision.kind === 'wait' || decision.to === null || current.position.stepId !== decision.to) {
    return;
  }
  const at = new Date().toISOString();
  current = current.position.attempt === null ? await store.beginAttempt(positionOf(current), at, usageKeysOf(workflow, decision.to)) : current;
  const node = place(workflow.flow).find((placed) => placed.node.id === decision.to)?.node;
  // A parallel destination's join, begun with it; completed here when a cut came between the two.
  if (node !== undefined && isGroup(node) && node.kind === 'parallel' && current.joins?.[current.position.attempt!] === undefined) {
    current = await store.beginJoin(planParallel(workflow, { ...positionOf(current), attempt: current.position.attempt! }, contextOf(current, Date.now(), budgetOf(snapshot))), at, (childId) => usageKeysOf(workflow, childId));
  }
  await store.setContinuationDestination(key, current.position.attempt!);
}

// A continuation once its classic handler ended (ok: it returned): dropped with its staged decision
// and Accept when no change happened (the handler refused, or changed nothing: withdrawStaged); left open when the
// handler failed after its first change (pickUpContinuations replays it, making only the effects
// still missing); carried out (continued_at) when the handler returned, a Say's only once its message
// reached the Implementer (sayDelivered; until then the pickup leaves it to this process). Only in the runner, as the lock's owner.
export async function settleContinuation(ports: WorkflowPorts, job: Job, key: string, ok: boolean): Promise<void> {
  const current = (await ports.store.jobs.read(job.workspace, job.ticket)) ?? job;
  const { store, checkpoint } = await validateRecovery(ports, current);
  const record = checkpoint?.continuations?.[key];
  if (checkpoint === undefined || record === undefined || record.continued_at !== null) {
    return;
  }
  const dir = ports.store.jobs.dir(job.workspace, job.ticket);
  if (!checkpoint.decisions.applied.includes(key)) {
    await withdrawStaged(store, dir, key, record.input);
  } else if (!ok) {
    // Failed after its first change: effects of it may be missing, so it stays open for the pickup's
    // replay; a Say's held request is owed, kept held (runner.ts's owedSays).
    if (record.input !== undefined) {
      owedSays.add(record.input.request_id);
    }
  } else if (record.intent !== undefined) {
    // Journaled: finalized once every effect has its proof (a Say's once delivered; until then held, handed on here); else left open for the gate barrier or the pickup.
    if (record.input !== undefined) {
      owedSays.delete(record.input.request_id);
      handedSays.add(record.input.request_id);
    }
    // A settlement that fails (a repair's write) is logged and leaves it open, as the legacy repair's.
    await settleJournal(ports, current, store, checkpoint, key).catch((error: unknown) => console.error(error));
  } else if (record.input !== undefined) {
    // Handed on in this process: never put back on the queue while its turn may still start.
    owedSays.delete(record.input.request_id);
    handedSays.add(record.input.request_id);
    if (await sayDelivered(dir, record.input.request_id, { sha256: record.input.sha256, continuation: key })) {
      await store.markContinuation(key, now());
      await retireSay(dir, record.input.request_id);
    }
  } else if (await repairEffects(ports, current, key, record, true).then((done) => done, (error: unknown) => (console.error(error), false))) {
    // Carried out once every keyed effect is there (a best-effort write that failed made now); a
    // repair that fails leaves it open for the gate barrier or the pickup.
    await store.markContinuation(key, now());
  }
}

// The keys of a checkpoint's stock command continuations not reconciled yet: applied, not carried out;
// a dispute's settlement (SETTLE_KEY) from its staging on, its projected ledger saved with it.
const openKeys = (checkpoint: WorkflowCheckpointV1): string[] => Object.entries(checkpoint.continuations ?? {})
  .filter(([key, record]) => key.startsWith('command:') && record.route === 'workflow' && record.continued_at === null && (key.startsWith(SETTLE_KEY) || checkpoint.decisions.applied.includes(key))).map(([key]) => key);

// The job's unreconciled stock continuations (openKeys), wherever the cursor went since: the guards
// of their stop (refusePendingDecision) hold until the runner reconciles them (pickUpContinuations,
// reconcileAtGate), a Say's only until its delivery is proved (sayDelivered; records: its record
// too, what a pickup still carries out). None for a classic run or a job without a checkpoint; a run pinned since keeps its journaled ones,
// and records counts each consumed decision's journal not finalized too (an aborted job's among them), and a message's entry cut off
// between its staging and its first change (its job still at its stop): sf serve's pickup starts its runner.
export async function unreconciled(ports: WorkflowPorts, job: Job, records = false): Promise<string[]> {
  if ((ports.settings.engine ?? jobEngine)(job) !== 'workflow' || !existsSync(join(ports.store.jobs.dir(job.workspace, job.ticket), CHECKPOINT_FILE))) {
    return [];
  }
  const { checkpoint, snapshot } = await validateRecovery(ports, job);
  const pinned = job.workflow_superseded !== undefined || checkpoint?.superseded !== undefined;
  const decisions = Object.entries(checkpoint?.continuations ?? {}).filter(([key, record]) => records && key.startsWith('decision:') && record.intent !== undefined && record.continued_at === null).map(([key]) => key);
  const entries = Object.entries(checkpoint?.continuations ?? {}).filter(([key, record]) => records && !pinned && messageEntry(record) && record.intent !== undefined && record.continued_at === null
    && checkpoint!.decisions.pending?.id === key && atOriginalStop(job, checkpoint!, record, key)).map(([key]) => key);
  const keys = [...(checkpoint === undefined || TERMINAL_STATES.includes(job.state) ? [] : openKeys(checkpoint)).filter((key) => !pinned || checkpoint!.continuations![key]!.intent !== undefined), ...decisions, ...entries];
  // A legacy Say's record alone waits once delivered (for the turn's gate or a pickup): it guards nothing more. A journaled continuation guards until it is finalized,
  // whatever its recorded effects show (a journal staged a moment ago, or a marked prefix, is unfinished); only a Say handed on in this process is free (its turn can run here; a cut leaves it to the pickup).
  const delivered = await Promise.all(keys.map(async (key) => {
    const { input, intent } = checkpoint!.continuations![key]!;
    return !records && input !== undefined && (intent !== undefined ? handedSays.has(input.request_id) : await sayDelivered(ports.store.jobs.dir(job.workspace, job.ticket), input.request_id, { sha256: input.sha256, continuation: key }));
  }));
  // records: the triage work its runner's pickup still has (a consumed answer not carried out, an answer-time budget stop not fully published) too, and a
  // settlement's (settlementOutstanding: a settle event the log lacks, an answered stop not carried out).
  return [...keys.filter((_key, index) => !delivered[index]), ...(records ? [...await triageOutstanding(ports, job, checkpoint), ...await settlementOutstanding(ports, job, { snapshot, checkpoint })] : [])];
}

// The gate barrier's reconciliation, at every boundary: each open continuation (openKeys) but the one
// whose handler runs here (inFlight) is carried out when it can be: a Say once delivered (its request
// retired), any other once the job left its original stop, its missing keyed effects made first
// (repairEffects). Returns the keys still open: they hold the gate as an open decision request does.
export async function reconcileAtGate(ports: WorkflowPorts, job: Job, checkpoint: WorkflowCheckpointV1, inFlight: string | undefined): Promise<string[]> {
  await settleDecisionJournals(ports, job, checkpoint); // the consumed decisions' journals first (their requests then continued)
  const dir = ports.store.jobs.dir(job.workspace, job.ticket);
  const open: string[] = [];
  for (const key of openKeys(checkpoint).filter((each) => each !== inFlight)) {
    const record = checkpoint.continuations![key]!;
    const request = record.input?.request_id;
    if (record.intent !== undefined) {
      // Journaled: reconciled and finalized by its journal once the job left its stop; until then it holds the gate. Only a Say proved delivered (the
      // journal's evidence) with every effect proved goes on when its finalization alone failed (the pickup makes it): a delivered Say guards nothing more.
      const store = await checkpointStore(ports, job);
      const said = async (): Promise<boolean> => request !== undefined && journalDone((await store.load())?.continuations?.[key]) && (await sayDelivered(dir, request, { sha256: record.input!.sha256, continuation: key, journal: true }));
      if (atOriginalStop(job, checkpoint, record, key) || (!(await settleJournal(ports, job, store, checkpoint, key).catch((error: unknown) => (console.error(error), false))) && !(await said()))) {
        open.push(key);
      }
      continue;
    }
    if (request !== undefined ? !(await sayDelivered(dir, request, { sha256: record.input!.sha256, continuation: key })) : atOriginalStop(job, checkpoint, record, key) || !(await repairEffects(ports, job, key, record, true))) {
      open.push(key);
      continue;
    }
    await (await checkpointStore(ports, job)).markContinuation(key, now());
    if (request !== undefined) {
      await retireSay(dir, request);
      handedSays.delete(request);
      owedSays.delete(request);
    }
  }
  return open;
}

// The command a continuation's action answers (a Skip is the simplification's Accept).
const commandOfAction = (action: string): string => (action === 'skip' ? 'accept' : action);

// A command's unfinished stock continuation, carried on instead of staging another (the command again
// after a runner that ended mid-handler, or the pickup's Say put back on the queue): an applied one
// not carried out, of the same command at the same original stop; a Say's only for its own held
// request, whose bytes must still be those bound (else refused, invalid_state). A staged one whose
// decision was never applied (no change happened) is withdrawn first, on the same condition
// (withdrawStaged). Undefined when there is none.
export async function openContinuation(ports: WorkflowPorts, job: Job, checkpoint: WorkflowCheckpointV1, kind: string, stop: { code: string } | undefined, requestId: string | undefined): Promise<string | undefined> {
  const store = await checkpointStore(ports, job);
  for (const [key, record] of Object.entries(checkpoint.continuations ?? {})) {
    if (record.continued_at !== null || record.route !== 'workflow' || key.startsWith(SETTLE_KEY) || (record.intent === undefined && confirmedMemberKey(checkpoint, key))) { // a confirmed batch member's is its replay's, a settlement its pickup's
      continue;
    }
    if (!checkpoint.decisions.applied.includes(key)) {
      await withdrawStaged(store, ports.store.jobs.dir(job.workspace, job.ticket), key, record.input, requestId);
      continue;
    }
    if (commandOfAction(record.action) !== kind || (record.input === undefined ? record.original_stop.code !== stop?.code : record.input.request_id !== requestId)) {
      continue;
    }
    if (record.input !== undefined && (await ownedRequest(ports.store.jobs.dir(job.workspace, job.ticket), requestId))?.sha256 !== record.input.sha256) {
      throw new FactoryError('invalid_state', 'The message this continuation delivers is no longer the one it was staged with.');
    }
    return key;
  }
  return undefined;
}

// A Say's held queue request (src/runner.ts's heldSay) as a continuation binds it: its ID and the
// SHA-256 of its bytes; undefined without one.
export async function ownedRequest(jobDir: string, requestId: string | undefined): Promise<{ request_id: string; sha256: string } | undefined> {
  const held = requestId === undefined ? undefined : await heldSay(jobDir, requestId);
  return held === undefined ? undefined : { request_id: held.request_id, sha256: held.sha256 };
}

// Runs a continuation's classic handler again as its adapter (Core.continueOnFirstChange with the
// classic command: the runner's), outside the operation lock, which the handler takes itself.
export type ReplayContinuation = (job: Job, key: string, request: Exclude<RunnerRequest, { kind: 'turn' }>) => Promise<unknown>;

// The native command a continuation's action re-issues (a Say with its own held message).
function replayRequest(record: ContinuationRecord, held: { message: string } | undefined): Exclude<RunnerRequest, { kind: 'turn' }> | undefined {
  if (record.action === 'say') {
    return held === undefined ? undefined : { kind: 'say', message: held.message };
  }
  return record.action === 'accept' || record.action === 'skip' ? { kind: 'accept' } : record.action === 'simplify' || record.action === 'retry' ? { kind: record.action } : undefined;
}

// The pickup's continuations, at any state, before any replay of the checkpoint and outside the
// operation lock (sf serve's runner after a cut):
// - staged, its decision never applied: dropped (with its staged Accept); nothing of it happened;
// - applied, never withdrawn while an effect of it may be missing: while the job is still at its
//   original stop (the publication not made), its classic handler runs again under the continuation
//   (replay): every effect it writes is found by the continuation's key and only the missing ones are
//   made (the waiver, the Skip and its record, the Fix section, fix_added, their events; the
//   destination launched once per destination_attempt), then the publication. A Say re-issues its own held message;
// - applied, the job moved on (the publication made): carried out once (continued_at); a Say's only
//   once the message of its own request (held or retired, its ID and SHA-256 those bound) reached the
//   Implementer (sayDelivered), else replayed with its held message (never one this process handed on:
//   handedSays, which runJob honours too); a request missing or changed proves nothing: left open (refuseLostSay).
// A replay that fails leaves the continuation open (logged): the next pickup, or the same command
// again (openContinuation), carries it on. journaledOnly (a run pinned since): only journaled ones. Only in the runner, as the lock's owner.
export async function pickUpContinuations(ports: WorkflowPorts, job: Job, checkpoint: WorkflowCheckpointV1, replay?: ReplayContinuation, journaledOnly = false): Promise<void> {
  const store = await checkpointStore(ports, job);
  const dir = ports.store.jobs.dir(job.workspace, job.ticket);
  for (const [key, record] of Object.entries(checkpoint.continuations ?? {})) {
    // A confirmed batch member's applied in place (no journal) is left to the batch's replay (confirmedMemberKey), which applies it once; a dispute's settlement to its own pickup (resumeSettlements).
    if (record.continued_at !== null || record.route !== 'workflow' || key.startsWith(SETTLE_KEY) || (record.intent === undefined && (journaledOnly || confirmedMemberKey(checkpoint, key)))) {
      continue;
    }
    // A Say its journal proves delivered is carried out, never replayed, at a stop of the same code too (workflow-command.ts's settleAnsweredSay).
    if (await settleAnsweredSay(ports, (await ports.store.jobs.read(job.workspace, job.ticket)) ?? job, store, checkpoint, key)) continue;
    const request = record.input?.request_id;
    const held = request === undefined ? undefined : await heldSay(dir, request);
    const owned = held !== undefined && held.sha256 === record.input!.sha256 ? held : undefined;
    // A journaled one cut before its first change is no refusal: replayed while the job is at its stop.
    const cutBefore = record.intent !== undefined && atOriginalStop((await ports.store.jobs.read(job.workspace, job.ticket)) ?? job, checkpoint, record, key);
    const applied = checkpoint.decisions.applied.includes(key);
    // A request whose bytes are not proved those bound (changed, unreadable, another kind of request) stays held (owed): never queued as a request of its own.
    if ((applied || cutBefore) && request !== undefined && owned === undefined) owedSays.add(request);
    if (!applied && !cutBefore) {
      await withdrawStaged(store, dir, key, record.input);
      if (owned !== undefined) {
        handedSays.delete(request!);
        owedSays.delete(request!);
        await requeueSay(dir, request!);
      }
      continue;
    }
    const current = (await ports.store.jobs.read(job.workspace, job.ticket)) ?? job;
    // Journaled and published: its journal reconciled and finalized; a Say not proved delivered is
    // delivered again below, any other effect without its proof left open (its guards hold).
    if (record.intent !== undefined && !atOriginalStop(current, checkpoint, record, key)) {
      if ((await settleJournal(ports, current, store, checkpoint, key).catch((error: unknown) => (console.error(error), false))) || request === undefined) {
        continue;
      }
    } else if (!atOriginalStop(current, checkpoint, record, key) && (request === undefined || (await sayDelivered(dir, request, { sha256: record.input!.sha256, continuation: key })))) {
      // Published: each keyed effect still missing is made now, by the continuation's key, then it is carried out.
      await repairEffects(ports, current, key, record, true);
      await store.markContinuation(key, now());
      if (request !== undefined) {
        await retireSay(dir, request);
        handedSays.delete(request);
        owedSays.delete(request);
      }
      continue;
    }
    const again = replayRequest(record, owned);
    if (again === undefined || (request !== undefined && handedSays.has(request))) {
      continue;
    }
    if (replay === undefined) {
      if (owned !== undefined) {
        await requeueSay(dir, request!);
      }
      continue;
    }
    await (request === undefined ? replay(current, key, again) : sayScope.run(request, () => replay(current, key, again))).catch((error: unknown) => console.error(error));
  }
}
