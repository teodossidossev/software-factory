// Binds results and settles attempts at a workflow boundary.
// When after hooks run, stage the scrubbed original and its exact result reference first.
// Release the operation lock for the hooks and verify the attempt on return.
// Persist the effective result, hook receipts and any failure request in the same checkpoint write.
import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { readOwnBytes } from '../decision-settings.js';
import { FactoryError } from '../errors.js';
import type { GateRecord, Job, JobStore, ReviewRecord } from '../jobs.js';
import { actedVerdict } from '../review.js';
import { canonicalResultPath, readBoundResult, readLastReviewResult, readReviewerResult } from '../review-result-store.js';
import { type RoundInput, type SessionEnd, standingFix } from '../round.js';
import { ATTEMPT_ID, readSource, type ResultFinding, type ReviewResult } from '../review-results.js';
import { withoutDropped } from '../stops.js';
import type { CommandSource } from '../test-command.js';
import type { CompletionMetadata, WorkflowCheckpointStore } from '../workflow-checkpoint.js';
import { admitBudget, BudgetRefusal } from '../workflow-checkpoint-budget.js';
import { activeJoin, type AttemptRecord, type BoundResultRef, type DesignProofV1, freshAttempt, type JoinRecord, type Usage, type WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { isBlocking, SKIPPED } from '../workflow-conditions.js';
import type { WorkflowDecisionRequestV1 } from '../workflow-decision-records.js';
import type { WorkflowResult } from '../workflow-evaluator.js';
import { attemptReceipts, effectiveResult, type HookReceiptV1, hookStopOf, stageResult } from '../workflow-hook-checkpoint.js';
import { canonical } from '../workflow-snapshot.js';
import type { EffectiveWorkflow } from '../workflow.js';
import { gateSkipped, lstatOrMissing } from './shared.js';
import { designProofOf, foreignReview, freshJudgment } from './workflow-design-proof.js';
import type { StepOutcome } from './workflow-dispatch-steps.js';
import { RESULT_STEP, stepHandler, usageKeysOf } from './workflow-dispatch-adapters.js';
import { checkpointStore, RECOVERY_INVALID, stopInvalidRecovery, validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import { type HookHeld, type HookRun, type HookSite, hookSiteFor, runHooks, withRequest } from './workflow-hooks.js';
import { attemptSessions, unsettled } from './workflow-sessions.js';

const PASSING: readonly string[] = ['simplify', 'last_review'];

// Null means the step publishes no result or the attempt is bound already. Undefined means
// the expected sidecar could not be verified and routing must stop.
// A saved last review reference uses the digest of the bytes checked for a passing result.
export async function discoverResult(jobs: Pick<JobStore, 'readTests' | 'readLastReview'>, job: Job, jobDir: string, workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1, attempt: string, stepId: string, published?: string):
  Promise<{ adapterAttempt: string; resultRef: BoundResultRef; sourceRef?: CommandSource } | null | undefined> {
  const step = RESULT_STEP[stepHandler(workflow, stepId) ?? ''];
  if (step === undefined || checkpoint.attempts[attempt]?.adapterAttempt !== undefined) {
    return null;
  }
  const iteration = job.iteration;
  const record = step === 'tests' || step === 'e2e' ? await jobs.readTests(job.workspace, job.ticket, job.iteration, step).catch(() => undefined) : undefined;
  const attached = record?.workflow_result as { attempt?: unknown; source?: unknown } | undefined;
  const review = step === 'last_review' ? await jobs.readLastReview(job.workspace, job.ticket, iteration).catch(() => undefined) : undefined;
  const saved = review !== undefined && 'comments' in review ? review.result_attempt?.id : undefined;
  // Commit, handover, visual and Design review publish under the checkpoint attempt ID.
  const known = step === 'commit' || step === 'handover' || step === 'visual' || step === 'design_review' ? attempt : step === 'dashboard_screenshots' ? published : saved !== undefined ? saved
    : typeof attached?.attempt === 'string' && ATTEMPT_ID.test(attached.attempt) ? attached.attempt : undefined;
  const sample = canonicalResultPath(step, iteration, 'X')!;
  const dir = join(jobDir, dirname(sample));
  const prefix = basename(sample).slice(0, basename(sample).indexOf('X'));
  // For Simplify and the last review, the work can finish before the workflow attempt begins.
  // Use the source attempt's start as the lower bound. The first 19 ID characters encode the time.
  const boundFrom = PASSING.includes(step) ? checkpoint.decisions.last?.decision.source.attempt ?? null : attempt;
  const since = (checkpoint.attempts[boundFrom ?? attempt] ?? checkpoint.attempts[attempt]!).startedAt.replace(/[-:.]/g, '').slice(0, 19);
  // With an exact result ID, reject a stale or missing file instead of binding a different run.
  const names = (known !== undefined ? [`${prefix}${known}.json`] : (await readdir(dir).catch(() => [] as string[])))
    .filter((name) => name.startsWith(prefix) && name.endsWith('.json') && name.slice(prefix.length, prefix.length + 19) >= since).sort().reverse();
  for (const name of names) {
    const id = name.slice(prefix.length, -'.json'.length);
    const path = canonicalResultPath(step, iteration, id);
    const proof = saved !== undefined ? await readLastReviewResult(jobDir, iteration, id) : undefined;
    const bytes = path === undefined || !ATTEMPT_ID.test(id) ? undefined : saved !== undefined ? proof?.bytes : await readOwnBytes(join(jobDir, path)).catch(() => undefined);
    if (bytes === undefined) {
      continue;
    }
    const resultRef = { attempt: id, path: path!, step, iteration, sha256: proof?.sha256 ?? createHash('sha256').update(bytes).digest('hex') };
    const result = await readBoundResult(jobDir, resultRef);
    // A reused Design review judgment cannot prove this tree.
    if (result === undefined || (step === 'design_review' && !freshJudgment(result))) {
      continue;
    }
    const source = attached?.source === undefined ? undefined : readSource(attached.source);
    return { adapterAttempt: id, resultRef, ...(source !== undefined ? { sourceRef: source } : {}) };
  }
  return undefined;
}

export type Settled = { outcome: StepOutcome; usage: Usage };

const itemFinding = (item: { severity?: string; path?: string | null; problem?: string }, source: string): ResultFinding => ({
  severity: item.severity === 'blocker' || item.severity === 'major' || item.severity === 'nit' ? item.severity : 'major', path: item.path ?? null, line: null, text: item.problem ?? '', source,
});

// Usage is in USD for Claude and input plus output tokens for Codex.
function reviewerOutcome(record: ReviewRecord | GateRecord | undefined, source: string): Settled {
  if (record === undefined || !('verdict' in record)) {
    return { outcome: { status: 'fail' }, usage: {} };
  }
  const acted = actedVerdict(withoutDropped(record));
  const items = withoutDropped(record).items;
  const usage: Usage = 'tokens' in record && record.tokens !== undefined ? { codex: record.tokens.input + record.tokens.output } : { claude: (record as { cost_usd?: number | null }).cost_usd ?? null };
  return { outcome: acted === 'clean' ? { status: 'pass' } : { status: 'findings', findings: items.map((item) => itemFinding(item, source)) }, usage };
}

// A gate that never ran has proven zero usage and nothing to bind.
const GATE_NEVER_RAN: Settled = { outcome: { status: 'pass', unpublished: true }, usage: { codex: 0 } };

// Ignore the iteration's gate record at a budget stop. It can contain an unrelated failure.
// Charge unsettled sessions of this attempt. A session without a reading leaves usage unknown.
async function heldGate(jobs: JobStore, job: Job, attempt: AttemptRecord): Promise<Settled> {
  const tokens = unsettled(attempt, (await attemptSessions(jobs, job, 'codex_gate', attempt, true)) ?? []).map((session) => session.readings.codex ?? null);
  return { ...GATE_NEVER_RAN, usage: tokens.includes(null) ? {} : { codex: tokens.reduce<number>((sum, used) => sum + (used ?? 0), 0) } };
}

async function reviewer(jobs: JobStore, job: Job, childId: string): Promise<Settled> {
  const gate = childId === 'codex_gate';
  const record = gate ? await jobs.readGate(job.workspace, job.ticket, job.iteration).catch(() => undefined) : await jobs.readReview(job.workspace, job.ticket, job.iteration).catch(() => undefined);
  if (gate && record === undefined && (await gateSkipped(jobs, job))) {
    return GATE_NEVER_RAN;
  }
  return reviewerOutcome(record, gate ? 'codex' : 'claude');
}

// A failed reviewer counts as skipped beside a Fix so its failure cannot block the join.
export const failedAsSkipped = (status: StepOutcome['status']): StepOutcome['status'] => (status === 'fail' ? SKIPPED : status);

const ROUND_FIX: ResultFinding = { severity: 'major', path: null, line: null, text: 'The review round asked for a Fix (the factory\'s own items or the ledger\'s open entries).', source: 'factory' };

// Keep the round's Fix findings before parking. The completed child will not be settled again
// after the usage reset.
function parkedOutcome(round: RoundInput | undefined, childId: string, own: StepOutcome): StepOutcome {
  const side = childId === 'codex_gate' ? 'gate' : 'claude';
  const record = round?.[side]?.record;
  if (round === undefined || record === undefined || !('verdict' in record)) {
    return own;
  }
  const fix = standingFix(round, side);
  if (fix === undefined) {
    return { status: 'pass' };
  }
  const findings = [...fix.items.map((item) => itemFinding(item, side === 'gate' ? 'codex' : 'claude')), ...fix.extra.map((item) => itemFinding(item, 'factory'))];
  return { status: 'findings', findings: isBlocking({ status: 'findings', findings }) ? findings : [...findings, ROUND_FIX] };
}

// When the round asks for a Fix without a blocking reviewer result, attach the round's finding
// to the first reviewer that did not fail. The join then takes review_fix.
export async function roundReviewers(jobs: JobStore, job: Job, checkpoint: WorkflowCheckpointV1, join: JoinRecord, outcome: StepOutcome): Promise<Map<string, Settled>> {
  const reviewers = new Map<string, Settled>();
  for (const childId of join.plan.childIds) {
    const attempt = checkpoint.attempts[join.childAttempts[childId]!];
    if (attempt?.disposition !== 'active') {
      continue;
    }
    const own = childId === 'codex_gate' && outcome.gateHeld === true ? await heldGate(jobs, job, attempt) : await ranReviewer(jobs, job, childId, undefined);
    const status = outcome.status === 'needs_human' ? 'needs_human' : outcome.status === 'pass' ? 'pass' : failedAsSkipped(own.outcome.status);
    reviewers.set(childId, { ...own, outcome: { ...own.outcome, status } });
  }
  const blocking = [...reviewers.values()].some((each) => isBlocking({ status: each.outcome.status, findings: each.outcome.findings ?? [] }));
  const first = [...reviewers].find(([, each]) => each.outcome.status !== SKIPPED)?.[0];
  if (outcome.status === 'findings' && !blocking && first !== undefined) {
    const own = reviewers.get(first)!;
    reviewers.set(first, { ...own, outcome: { ...own.outcome, status: 'findings', findings: [...(own.outcome.findings ?? []), ROUND_FIX] } });
  }
  return reviewers;
}

// Hold the operation lock and publish the hold first so it names the original attempts.
// On retry, renew only active or completed attempts older than the hold.
// Renew before rerunning so new results can bind. A budget refusal can leave partial renewal.
export async function rerunRound(ports: WorkflowPorts, job: Job, group: string, since?: string): Promise<WorkflowCheckpointV1> {
  const store = await checkpointStore(ports, job);
  try {
    return await renewRound(ports, job, store, group, since);
  } catch (error) {
    if (error instanceof BudgetRefusal) {
      return (await store.load())!;
    }
    throw error;
  }
}

async function renewRound(ports: WorkflowPorts, job: Job, store: WorkflowCheckpointStore, group: string, since?: string): Promise<WorkflowCheckpointV1> {
  const at = new Date().toISOString();
  const snapshot = (await store.snapshot())!;
  const workflow = snapshot.payload.workflow;
  const start = (await store.load())!;
  const stale = (checkpoint: WorkflowCheckpointV1, attempt: string): boolean => since === undefined || (checkpoint.attempts[attempt]?.startedAt ?? since) < since;
  const toReplace = (checkpoint: WorkflowCheckpointV1, disposition: 'active' | 'completed'): Array<[string, string]> => Object.entries(activeJoin(checkpoint, group).childAttempts)
    .filter(([, attempt]) => checkpoint.attempts[attempt]?.disposition === disposition && stale(checkpoint, attempt));
  const active = toReplace(start, 'active');
  if (since !== undefined && active.length === 0 && toReplace(start, 'completed').length === 0) {
    return start;
  }
  for (const [childId] of active) {
    await store.replaceChild(group, childId, at, (await reviewer(ports.store.jobs, job, childId)).usage, usageKeysOf(workflow, childId));
  }
  return store.amend((next) => {
    admitBudget(next, snapshot);
    const join = activeJoin(next, group);
    for (const [childId, attempt] of Object.entries(join.childAttempts)) {
      if (next.attempts[attempt]?.disposition === 'completed' && stale(next, attempt)) {
        const id = freshAttempt(next, at);
        next.attempts[id] = { stepId: childId, startedAt: at, usageKeys: [...new Set(usageKeysOf(workflow, childId))], disposition: 'active', artifacts: [] };
        join.childAttempts = { ...join.childAttempts, [childId]: id };
      }
    }
    // Drop the old completions so the join waits for the rerun's results.
    join.completions = [];
    return true;
  });
}

// Use the session's result reference to reject records left by an earlier attempt.
// A usage-limited reviewer can publish a sidecar without writing its iteration record.
async function ranReviewer(jobs: JobStore, job: Job, childId: string, end: SessionEnd | undefined): Promise<Settled> {
  const gate = childId === 'codex_gate';
  const record: ReviewRecord | GateRecord | undefined = gate ? await jobs.readGate(job.workspace, job.ticket, job.iteration).catch(() => undefined) : await jobs.readReview(job.workspace, job.ticket, job.iteration).catch(() => undefined);
  const ref = end?.result_attempt ?? undefined;
  const own = ref === undefined || ref === null || record?.result_attempt?.id === ref.id ? record : undefined;
  const at = ref ?? own?.result_attempt;
  const published = at === undefined || at === null ? undefined : await readReviewerResult(jobs, job, gate ? 'codex_gate' : 'claude_review', job.iteration, at).catch(() => undefined);
  if (own === undefined && published === undefined) {
    return record === undefined ? reviewer(jobs, job, childId) : { outcome: { status: 'fail' }, usage: {} };
  }
  // All-zero token counts can mean the gate failed before reporting usage. Treat them as unknown.
  const counted = (value: { input: number; cached_input: number; output: number } | null | undefined): typeof value => (value !== null && value !== undefined && value.input + value.cached_input + value.output > 0 ? value : undefined);
  const tokens = counted(own !== undefined && 'tokens' in own ? own.tokens : undefined) ?? counted(published?.metrics.tokens);
  const cost = own !== undefined && typeof (own as { cost_usd?: unknown }).cost_usd === 'number' ? (own as { cost_usd: number }).cost_usd : published?.metrics.cost_usd;
  const usage: Usage = gate ? (tokens === null || tokens === undefined ? {} : { codex: tokens.input + tokens.output }) : (typeof cost === 'number' ? { claude: cost } : {});
  if (own !== undefined) {
    return { outcome: reviewerOutcome(own, gate ? 'codex' : 'claude').outcome, usage };
  }
  return { outcome: { status: published!.status, findings: [...published!.findings] }, usage };
}

// Hold the operation lock. Settle admitted reviewers before publishing a budget stop or parking.
// When parking, replace failed reviewers and keep completed results for the join after reset.
// A durable hook failure takes precedence over budget and usage stops.
export async function settleRanReviewers(ports: WorkflowPorts, job: Job, ends: Partial<Record<string, SessionEnd>> = {}, seams: HookSeams = {}, parking?: { round: RoundInput | undefined }): Promise<{ hookFailed: boolean }> {
  const store = await checkpointStore(ports, job);
  const snapshot = await store.snapshot();
  let checkpoint = await store.load();
  const group = checkpoint?.position.attempt ?? null;
  const join = group === null ? undefined : checkpoint?.joins?.[group];
  let hookFailed = false;
  if (snapshot === undefined || checkpoint === undefined || group === null || join === undefined) {
    return { hookFailed };
  }
  for (const childId of join.plan.childIds) {
    const child = checkpoint.joins![group]!.childAttempts[childId]!;
    if (checkpoint.attempts[child]?.disposition !== 'active') {
      continue;
    }
    const own = await ranReviewer(ports.store.jobs, job, childId, ends[childId]);
    const usage = own.usage;
    if (parking !== undefined && own.outcome.status === 'fail') {
      // Interruption settles usage even if the budget refuses a replacement.
      checkpoint = await store.replaceChild(group, childId, new Date().toISOString(), usage, usageKeysOf(snapshot.payload.workflow, childId))
        .catch(async (error: unknown): Promise<WorkflowCheckpointV1> => {
          if (error instanceof BudgetRefusal) {
            return (await store.load())!;
          }
          throw error;
        });
      continue;
    }
    const found = await discoverResult(ports.store.jobs, job, store.jobDir, snapshot.payload.workflow, checkpoint, child, childId);
    if (found !== null && found !== undefined) {
      checkpoint = await store.bindResult(child, found);
    }
    const outcome = parkedOutcome(parking?.round, childId, own.outcome);
    const plain: WorkflowResult = { stepId: childId, attempt: child, status: outcome.status, findings: outcome.findings ?? [] };
    const done = await completeHooked(ports, job, store, child, plain, own.outcome.unpublished !== true, (hooked) => store.completeChild(group, hooked.result, [], usage, completion(hooked)), seams);
    if (done.kind === 'done') {
      checkpoint = done.checkpoint;
      hookFailed ||= done.failed;
      continue;
    }
    // A pending budget stop wins over a temporary hook hold. Interrupt the child to keep its usage.
    const now = await store.load().catch(() => undefined);
    if (now?.attempts[child]?.disposition === 'active') {
      checkpoint = await store.interruptAttempt(child, usage);
    }
  }
  return { hookFailed };
}

export interface Hooked {
  result: WorkflowResult;
  receipts: HookReceiptV1[];
  designProof?: DesignProofV1;
  request?: WorkflowDecisionRequestV1;
  failed: boolean;
}

// Evidence mode verifies the canonical path, single-link file and digest. A missing sidecar
// supplies no evidence. If it is present or cannot be inspected, failed verification sets
// unverified. Reused results supply no evidence.
async function boundOf(jobDir: string, checkpoint: WorkflowCheckpointV1, attempt: string): Promise<{ result: ReviewResult | undefined; reused: boolean; unverified: boolean }> {
  const record = checkpoint.attempts[attempt];
  const ref = record?.resultRef;
  if (ref === undefined || record!.adapterAttempt !== ref.attempt) {
    return { result: undefined, reused: record?.sourceRef !== undefined, unverified: false };
  }
  const read = await readBoundResult(jobDir, ref, { evidence: true });
  const unverified = read === undefined && (await lstatOrMissing(join(jobDir, ref.path)).then((found) => found !== undefined, () => true));
  const result = read?.result as ReviewResult | undefined;
  const reused = record!.sourceRef !== undefined || (result !== undefined && (result.reused_from !== null || result.command_proof?.source !== undefined));
  return { result: result === undefined || result.attempt !== ref.attempt || reused ? undefined : result, reused, unverified };
}

// Cancel by job folder so stopping a runner leaves other jobs' hooks running.
const running = new Map<string, Set<AbortController>>();
export function cancelAfterHooks(jobDir: string): void {
  for (const controller of running.get(jobDir) ?? []) {
    controller.abort();
  }
}

// Held leaves a sandbox stop to publish. Stale leaves no completed result to route.
// A failed completion can also mean a sibling recorded a durable hook stop.
export type Completion = { kind: 'done'; checkpoint: WorkflowCheckpointV1; result: WorkflowResult; failed: boolean } | { kind: 'held'; held: HookHeld } | { kind: 'stale' };

export const completion = (hooked: Hooked, facts?: Readonly<Record<string, boolean>>): CompletionMetadata => ({
  ...(facts !== undefined ? { facts } : {}), receipts: hooked.receipts, ...(hooked.request !== undefined ? { request: hooked.request } : {}), ...(hooked.designProof !== undefined ? { designProof: hooked.designProof } : {}),
});

export type HookSeams = Partial<Pick<HookSite, 'root' | 'run' | 'hidden'>>;

const recoveryLost = (ports: WorkflowPorts, job: Job): Promise<boolean> => validateRecovery(ports, job).then(() => false, (error: unknown) => {
  if (error instanceof FactoryError && error.code === RECOVERY_INVALID) {
    return true;
  }
  throw error;
});

// Pass ran for an adapter run whose result counts for hooks. Skips and reuses bypass them.
export async function completeHooked(ports: WorkflowPorts, job: Job, store: WorkflowCheckpointStore, attempt: string, plain: WorkflowResult, ran: boolean, complete: (hooked: Hooked) => Promise<WorkflowCheckpointV1>, seams: HookSeams = {}): Promise<Completion> {
  // Keep a failure request in the completion write under the decision lock.
  const finish = async (ended: Hooked): Promise<Completion> => {
    const designProof = await designProofOf(ports, job, store, attempt, ended.result);
    const hooked: Hooked = designProof === undefined ? ended : { ...ended, designProof };
    return { kind: 'done', checkpoint: await withRequest(ports, job, hooked.request, () => complete(hooked)), result: hooked.result, failed: hooked.failed };
  };
  const checkpoint = await store.load();
  if (!ran || checkpoint === undefined || plain.status === SKIPPED) {
    return finish({ result: plain, receipts: [], failed: false });
  }
  const jobDir = ports.store.jobs.dir(job.workspace, job.ticket);
  const bound = await boundOf(jobDir, checkpoint, attempt);
  const earlier = attemptReceipts(checkpoint, attempt);
  const controller = new AbortController();
  const found = bound.reused ? undefined : await hookSiteFor(ports, job, { stepId: plain.stepId, attempt }, ['after'], controller.signal, seams.root);
  if (found === undefined) {
    return finish({ result: effectiveResult(plain, bound.reused ? [] : earlier), receipts: [], failed: false });
  }
  // If after hooks are configured, unverified evidence stops the job before they run.
  // A Design review that needs proof instead completes as unavailable and holds delivery.
  if (bound.unverified || (await foreignReview(store, job, checkpoint, attempt))) {
    if ((await designProofOf(ports, job, store, attempt, plain)) !== undefined) {
      return finish({ result: { ...plain, status: 'needs_human' }, receipts: [], failed: false });
    }
    await stopInvalidRecovery(ports, job);
    return { kind: 'stale' };
  }
  const site: HookSite = { ...found, ...(seams.run !== undefined ? { run: seams.run } : {}), ...(seams.hidden !== undefined ? { hidden: seams.hidden } : {}) };
  const ref = checkpoint.attempts[attempt]?.resultRef ?? null;
  await store.amend((next) => stageResult(next, attempt, { original: { ...plain, evidence: bound.result?.evidence.map((entry) => ({ ...entry })) ?? [] }, ref }, store.scrub));
  // Use the saved, scrubbed original as both the hook input and the base for its changes.
  const staged = (await store.load())!.hook_results![attempt]!;
  const input = { evidence: staged.original.evidence ?? [], bound: bound.result, jobDir, result: staged.original, adapterAttempt: checkpoint.attempts[attempt]?.adapterAttempt ?? attempt };
  const own = running.get(jobDir) ?? new Set<AbortController>();
  running.set(jobDir, own.add(controller));
  let run: HookRun;
  try {
    const work = (): Promise<HookRun> => runHooks(site, 'after', input, true);
    run = await (ports.locks.unlocked === undefined ? work() : ports.locks.unlocked(work));
  } finally {
    own.delete(controller);
    if (own.size === 0 && running.get(jobDir) === own) {
      running.delete(jobDir);
    }
  }
  const now = await ports.store.jobs.read(job.workspace, job.ticket).catch(() => undefined);
  const again = await store.load().catch(() => undefined);
  // Stop the same MR preparation if its recovery data was lost while the lock was released.
  if (!controller.signal.aborted && now?.created_at === job.created_at && now.state === 'preparing_mr' && now.iteration === job.iteration && now.mr_attempts === job.mr_attempts && (await recoveryLost(ports, now))) {
    await stopInvalidRecovery(ports, now);
    return { kind: 'stale' };
  }
  if (controller.signal.aborted || now?.created_at !== job.created_at || again?.attempts[attempt]?.disposition !== 'active' || canonical(again.hook_results?.[attempt]) !== canonical(staged)) {
    return { kind: 'stale' };
  }
  if (hookStopOf(again) !== undefined) {
    // Use the staged result and discard this run of the hooks so the sibling's failure wins.
    return finish({ result: staged.original, receipts: [], failed: true });
  }
  if (run.kind === 'cancelled') {
    return { kind: 'stale' };
  }
  if (run.kind === 'held') {
    return { kind: 'held', held: run.held };
  }
  const receipts = run.kind === 'failed' ? [...run.receipts, run.receipt] : run.receipts;
  return finish({
    result: effectiveResult(staged.original, [...earlier, ...run.receipts]), receipts, ...(run.kind === 'failed' && run.request !== undefined ? { request: run.request } : {}), failed: run.kind === 'failed',
  });
}
