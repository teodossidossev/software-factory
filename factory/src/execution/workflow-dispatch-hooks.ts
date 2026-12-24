// What the workflow's gate (src/execution/workflow-dispatch-steps.ts) reads of an ending step before
// it completes it: the unified result its classic step published (discoverResult, which the gate
// binds), a review round's reviewers each from its own record (roundReviewers), and the step's after
// hooks with the effective result routing takes (completeHooked, src/execution/workflow-hooks.ts).
//
// After hooks: once the attempt's result is bound, its original (the result as the checkpoint keeps
// it, scrubbed, with the bound sidecar's own evidence) and the exact bound reference are staged
// (stageResult) before any hook runs; the staged, scrubbed original is the hooks' input. The sidecar
// is read back in evidence mode (readBoundResult: its canonical path through directories of the
// job's own, a single-link regular file, its digest, and the step, iteration and attempt it was
// launched for); an absent sidecar offers no evidence, nor does one of another attempt than the one
// bound; one there that does not read back verified stops the job (invalid recovery data) before any
// after hook runs. A reuse (a reused pass, reused_from; a reused proof, command_proof.source; a carried check,
// sourceRef; a Design review's is no proof: ownReview) and a step that never ran or counts as not run (skipped: a reviewer that failed beside a Fix too; unpublished) run no hook at all. The hooks run in
// order with the operation lock given up; their receipts, the effective result
// (src/workflow-hook-checkpoint.ts's effectiveResult over the attempt's ok receipts, before, during
// and after) and a failure's request are persisted by the completion itself (completeAttempt,
// completeChild), in one replacement.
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

// The result steps a gate completes in passing: their classic step ran before their attempt began.
const PASSING: readonly string[] = ['simplify', 'last_review'];

// What bindStep (src/execution/workflow-gate-reads.ts) records for an attempt: the unified result its classic step published for
// the job's iteration, found as the newest sidecar of the step at its canonical path whose result
// names the step and the iteration, with its lowercase SHA-256 and a reuse's source (a check's
// attachment). null when there is nothing to bind (a step that publishes none: Clean, the evidence
// check; an attempt bound already); undefined when no readable sidecar started inside the attempt's
// start-time bound (the caller fails closed). published: the attempt id the classic step says it
// published (the dashboard's capture), found only as that one. A last review that passed is bound
// only as the publication its record saved (result_attempt), read as proof (readLastReviewResult: a
// single-link file, its digest from the bytes parsed); a Retry's run of the same iteration saves its
// own, bound to the new attempt.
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
  // The paired screenshots and the Design review publish under the checkpoint's own attempt: only that exact attempt binds.
  const known = step === 'commit' || step === 'handover' || step === 'visual' || step === 'design_review' ? attempt : step === 'dashboard_screenshots' ? published : saved !== undefined ? saved
    : typeof attached?.attempt === 'string' && ATTEMPT_ID.test(attached.attempt) ? attached.attempt : undefined;
  const sample = canonicalResultPath(step, iteration, 'X')!;
  const dir = join(jobDir, dirname(sample));
  const prefix = basename(sample).slice(0, basename(sample).indexOf('X'));
  // A step binds only a result that started inside its start-time bound, never an earlier run's (an
  // attempt id's first 19 characters are its start, sortable): a step begun before its classic step
  // ran, its own attempt's start; a step completed in passing (the simplification pass, the last
  // review), whose classic step ran before its attempt began, the start of the attempt whose
  // decision led to it (Clean's, MR preparation's), which began before that classic step ran.
  const boundFrom = PASSING.includes(step) ? checkpoint.decisions.last?.decision.source.attempt ?? null : attempt;
  const since = (checkpoint.attempts[boundFrom ?? attempt] ?? checkpoint.attempts[attempt]!).startedAt.replace(/[-:.]/g, '').slice(0, 19);
  // A known id (a check's attached result, a delivery step's own attempt) is held to the same bound.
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
    if (result === undefined || (step === 'design_review' && !freshJudgment(result))) { // a reused judgment proves nothing of this tree
      continue;
    }
    const source = attached?.source === undefined ? undefined : readSource(attached.source);
    return { adapterAttempt: id, resultRef, ...(source !== undefined ? { sourceRef: source } : {}) };
  }
  return undefined;
}

// A child's settlement: its outcome and usage.
export type Settled = { outcome: StepOutcome; usage: Usage };

// A finding of a reviewer's item, as the result keeps it.
const itemFinding = (item: { severity?: string; path?: string | null; problem?: string }, source: string): ResultFinding => ({
  severity: item.severity === 'blocker' || item.severity === 'major' || item.severity === 'nit' ? item.severity : 'major', path: item.path ?? null, line: null, text: item.problem ?? '', source,
});

// A reviewer's record of the iteration as a step's outcome: clean is a pass, a Fix its items as
// findings, a failure (no verdict) fails; with its usage (Claude USD, Codex input plus output tokens).
function reviewerOutcome(record: ReviewRecord | GateRecord | undefined, source: string): Settled {
  if (record === undefined || !('verdict' in record)) {
    return { outcome: { status: 'fail' }, usage: {} };
  }
  const acted = actedVerdict(withoutDropped(record));
  const items = withoutDropped(record).items;
  const usage: Usage = 'tokens' in record && record.tokens !== undefined ? { codex: record.tokens.input + record.tokens.output } : { claude: (record as { cost_usd?: number | null }).cost_usd ?? null };
  return { outcome: acted === 'clean' ? { status: 'pass' } : { status: 'findings', findings: items.map((item) => itemFinding(item, source)) }, usage };
}

// A gate that never ran in the round: its gate level skipped it, or its token budget held it. It
// published no result to bind, and its usage is a proven zero.
const GATE_NEVER_RAN: Settled = { outcome: { status: 'pass', unpublished: true }, usage: { codex: 0 } };

// The gate its token budget held. gate.json is not read: a failed one of the iteration does not count.
// A run this very attempt already made is still charged (a gate that failed over the budget before its
// runner ended, the attempt kept by the pickup), one without a reading as unknown.
async function heldGate(jobs: JobStore, job: Job, attempt: AttemptRecord): Promise<Settled> {
  const tokens = unsettled(attempt, (await attemptSessions(jobs, job, 'codex_gate', attempt, true)) ?? []).map((session) => session.readings.codex ?? null);
  return { ...GATE_NEVER_RAN, usage: tokens.includes(null) ? {} : { codex: tokens.reduce<number>((sum, used) => sum + (used ?? 0), 0) } };
}

// A planned reviewer's outcome from its own record of the iteration.
async function reviewer(jobs: JobStore, job: Job, childId: string): Promise<Settled> {
  const gate = childId === 'codex_gate';
  const record = gate ? await jobs.readGate(job.workspace, job.ticket, job.iteration).catch(() => undefined) : await jobs.readReview(job.workspace, job.ticket, job.iteration).catch(() => undefined);
  if (gate && record === undefined && (await gateSkipped(jobs, job))) {
    return GATE_NEVER_RAN; // the iteration's gate-level record says why
  }
  return reviewerOutcome(record, gate ? 'codex' : 'claude');
}

// A reviewer's status in a round that asks for a Fix: one that failed counts as not run (skipped, no
// after hook), so the joined result is the other's findings.
export const failedAsSkipped = (status: StepOutcome['status']): StepOutcome['status'] => (status === 'fail' ? SKIPPED : status);

// The round's own Fix item, for a reviewer that carries the round's Fix without a blocking finding of its own.
const ROUND_FIX: ResultFinding = { severity: 'major', path: null, line: null, text: 'The review round asked for a Fix (the factory\'s own items or the ledger\'s open entries).', source: 'factory' };

// The outcome a finished reviewer completes with while its round waits for the other one's usage limit,
// as the round reads its verdict (standingFix). A completed child is not settled again after the reset,
// so the Fix the verdict asks for (an unaccepted marked path included) goes into its findings now. own
// (the outcome from its record alone) stands when the round holds no verdict of this reviewer.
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

// The round's planned reviewers still active, each from its own record (its verdict, items and
// usage, ranReviewer: a failed record's measured usage, else its published result's), aligned with the round's decision as the classic round made it (the status reviews.ts
// passes): a stop makes each needs_human; a clean round leaves none blocking (each a pass, its
// findings kept); a Fix round with no blocking reviewer (the factory's own items, the ledger's
// pending fixes) gives the first planned reviewer that did not fail the round's Fix item, so the join
// takes review_fix.
// The gate of a round its token budget held (outcome.gateHeld): heldGate.
export async function roundReviewers(jobs: JobStore, job: Job, checkpoint: WorkflowCheckpointV1, join: JoinRecord, outcome: StepOutcome): Promise<Map<string, Settled>> {
  const reviewers = new Map<string, Settled>();
  for (const childId of join.plan.childIds) {
    const attempt = checkpoint.attempts[join.childAttempts[childId]!];
    if (attempt?.disposition !== 'active') {
      continue;
    }
    const own = childId === 'codex_gate' && outcome.gateHeld === true ? await heldGate(jobs, job, attempt) : await ranReviewer(jobs, job, childId, undefined); // a failed record's measured usage kept, a skipped gate a proven zero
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

// A review round whose reviewer's after hook was held (its guarded hold): the hold's rerun reviews
// anew (agent-holds.ts's rerunHeldRound), so every reviewer gets a new attempt now, before that rerun
// starts, which its new results bind to (a result binds only to an attempt begun before it): an
// active one interrupted with what its own record measured (the held one's run included), a completed
// one kept as it ended; the join's completions cleared, so the rerun's results alone decide. Once the
// hold is published (its refusal names the attempts as they were). Only under the operation lock.
// since: the hold's time (agent-holds.ts's heldAt), for the rerun's own call (rerunHeldRound), which
// finishes what a stop cut short: only a child whose attempt began before since is replaced (one
// replaced at the hold already keeps its attempt and is charged once); the completions are cleared
// only in a call that replaced a child, and a call that replaces none writes nothing. Without since
// (the hold's own call, #halted) every child is replaced.
// Each new attempt passes the final budget admission under the checkpoint's ownership (replaceChild's,
// admitBudget here); a refusal leaves the round's hold as published, the attempts as far as they got,
// and its rerun's own launches refused (src/execution/workflow-stock-launch.ts), which publish the stop.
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
    join.completions = [];
    return true;
  });
}

// An admitted reviewer that ran, as this attempt left it (end: its end in the round). The iteration's
// record is this attempt's only when it names end's attempt (or end names none): a retry's earlier
// record is not. Its verdict and measured usage: the own record's (its verdict, else a failure; the
// review's cost_usd, the gate's input plus output tokens, a failed gate's included), else the
// attempt's published result's (a usage-limited end writes no record: its status, findings and
// metrics); a reading neither gives is unknown, all-zero gate tokens too (a launch that reported
// nothing, not a proven zero). Without a record or a result: as reviewer() reads it (a gate its level
// skipped: a proven zero).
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
  // All-zero counts are no measurement (a launched gate that failed before it reported usage): unknown.
  const counted = (value: { input: number; cached_input: number; output: number } | null | undefined): typeof value => (value !== null && value !== undefined && value.input + value.cached_input + value.output > 0 ? value : undefined);
  const tokens = counted(own !== undefined && 'tokens' in own ? own.tokens : undefined) ?? counted(published?.metrics.tokens);
  const cost = own !== undefined && typeof (own as { cost_usd?: unknown }).cost_usd === 'number' ? (own as { cost_usd: number }).cost_usd : published?.metrics.cost_usd;
  const usage: Usage = gate ? (tokens === null || tokens === undefined ? {} : { codex: tokens.input + tokens.output }) : (typeof cost === 'number' ? { claude: cost } : {});
  if (own !== undefined) {
    return { outcome: reviewerOutcome(own, gate ? 'codex' : 'claude').outcome, usage };
  }
  return { outcome: { status: published!.status, findings: [...published!.findings] }, usage };
}

// The reviewers of the cursor's round that ran beside one whose launch the budget fuse refused
// (src/execution/workflow-stock-launch.ts settled that one as a proven zero): each child still active
// completed with this attempt's verdict and what it measured (ranReviewer: its own record, else its
// published result; ends: the round's ends by child), its published result bound and its after hooks
// run, so no admitted attempt stays active and no result or usage is dropped. An after hook's guarded
// hold, or a completion gone stale, leaves the child of this run interrupted with what it measured
// instead: the budget stop wins over the hold, the round reruns no reviewer. Before the budget stop is
// published (src/execution/workflow-budget.ts's publishRefusedRound). Only under the operation lock, in
// the runner. seams: a test's (completeHooked's).
// parking: the round parks on a usage limit (reviews.ts's #applyRound) instead: a reviewer that failed
// (the limited one, or a failed one) is replaced, its attempt interrupted with what it measured and
// a new one, admitted afresh, left for the round's rerun after the reset; one that finished completes
// as above, its result kept for the join, with the Fix its verdict asks for in the round (parking.round:
// what the round read; parkedOutcome). A run pinned to classic, and one without a checkpoint, are
// left as they are. hookFailed: an after hook failed for good (its receipt, the run's durable stop):
// every child still settled with its usage, the caller publishes the hook stop, never a park.
export async function settleRanReviewers(ports: WorkflowPorts, job: Job, ends: Partial<Record<string, SessionEnd>> = {}, seams: HookSeams = {}, parking?: { round: RoundInput | undefined }): Promise<{ hookFailed: boolean }> {
  const store = await checkpointStore(ports, job);
  const snapshot = await store.snapshot();
  let checkpoint = await store.load();
  const group = checkpoint?.position.attempt ?? null;
  const join = group === null ? undefined : checkpoint?.joins?.[group];
  let hookFailed = false;
  if (snapshot === undefined || checkpoint === undefined || checkpoint.superseded !== undefined || group === null || join === undefined) {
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
      // Its usage settled, and a new attempt for the rerun after the reset, admitted afresh; refused
      // past the cap, the child stays interrupted and Resume or the reset publishes the budget stop.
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
    // Held or stale: the child of this run, still active, interrupted with what it measured (another
    // run's checkpoint is refused on read, and left as it is).
    const now = await store.load().catch(() => undefined);
    if (now?.attempts[child]?.disposition === 'active') {
      checkpoint = await store.interruptAttempt(child, usage);
    }
  }
  return { hookFailed };
}

// What an ending attempt completes with once its after hooks ran: the effective result, the receipts
// and the request a failure stages (both persisted by the completion), a Design review's proof of that
// result (persisted with them), and whether a hook failed (the run's durable stop: nothing routes on it).
export interface Hooked {
  result: WorkflowResult;
  receipts: HookReceiptV1[];
  designProof?: DesignProofV1;
  request?: WorkflowDecisionRequestV1;
  failed: boolean;
}

// The bound result of an attempt read back in evidence mode (its own attempt's), and whether it is a
// reuse (a reused pass, reused_from; a reused proof, command_proof.source), whose run was not this
// attempt's: no hook runs on it, nor may one cite its evidence. none: no sidecar to read. unverified:
// the bound reference names a sidecar that is there (or cannot be looked at) but does not read back
// verified (changed, unreadable, invalid): the hooks must not run on empty evidence (fail closed).
async function boundOf(jobDir: string, checkpoint: WorkflowCheckpointV1, attempt: string): Promise<{ result: ReviewResult | undefined; reused: boolean; unverified: boolean }> {
  const record = checkpoint.attempts[attempt];
  const ref = record?.resultRef;
  if (ref === undefined || record!.adapterAttempt !== ref.attempt) {
    return { result: undefined, reused: record?.sourceRef !== undefined, unverified: false };
  }
  const read = await readBoundResult(jobDir, ref, { evidence: true });
  // Only an absent sidecar (its path missing) offers no evidence; anything else unverified fails closed.
  const unverified = read === undefined && (await lstatOrMissing(join(jobDir, ref.path)).then((found) => found !== undefined, () => true));
  const result = read?.result as ReviewResult | undefined;
  const reused = record!.sourceRef !== undefined || (result !== undefined && (result.reused_from !== null || result.command_proof?.source !== undefined));
  return { result: result === undefined || result.attempt !== ref.attempt || reused ? undefined : result, reused, unverified };
}

// The after hooks running now, by their job's folder, cancelled when that job's runner stops
// (cancelAfterHooks: WorkflowDispatch.stop, the Abort's drain): each then records nothing. Another
// job's hooks go on.
const running = new Map<string, Set<AbortController>>();
export function cancelAfterHooks(jobDir: string): void {
  for (const controller of running.get(jobDir) ?? []) {
    controller.abort();
  }
}

// How a hooked completion ended: done (the checkpoint after the completion, the effective result
// routed, whether a hook failed or a sibling's failure was recorded while these hooks ran: the run's
// durable stop, nothing routes); held (an after hook's sandbox stopped: the
// step's guarded hold, nothing completed); stale (the run, the attempt or its staged original changed
// while the lock was given up, or the hooks were cancelled: nothing completed, nothing routes).
export type Completion = { kind: 'done'; checkpoint: WorkflowCheckpointV1; result: WorkflowResult; failed: boolean } | { kind: 'held'; held: HookHeld } | { kind: 'stale' };

// A completion's metadata of a hooked result: the facts, the receipts, a failure's request and a Design review's proof.
export const completion = (hooked: Hooked, facts?: Readonly<Record<string, boolean>>): CompletionMetadata => ({
  ...(facts !== undefined ? { facts } : {}), receipts: hooked.receipts, ...(hooked.request !== undefined ? { request: hooked.request } : {}), ...(hooked.designProof !== undefined ? { designProof: hooked.designProof } : {}),
});

// A test's seams: the settings root, the guarded run and the path denials of the hooks' site.
export type HookSeams = Partial<Pick<HookSite, 'root' | 'run' | 'hidden'>>;

// Whether the run's recovery data is missing or does not read back (validateRecovery's refusal).
const recoveryLost = (ports: WorkflowPorts, job: Job): Promise<boolean> => validateRecovery(ports, job).then(() => false, (error: unknown) => {
  if (error instanceof FactoryError && error.code === RECOVERY_INVALID) {
    return true;
  }
  throw error;
});

// An ending attempt completed after its after hooks (the file's header): complete persists the
// effective result, the receipts and a failure's request in one write (completeAttempt or
// completeChild). ran: the adapter really ran; a skipped or unpublished step, and a reuse, run no
// hook and complete as they are. The original and its bound reference are staged under the
// operation lock; the hooks run with it given up (locks.unlocked), cancellable; once it is taken
// again the run, the attempt (still running) and the staged original are checked before the
// completion; recovery data lost meanwhile in the job's same MR preparation stops the job
// (workflow_recovery_invalid). A step without hooks completes with its before and during additions.
export async function completeHooked(ports: WorkflowPorts, job: Job, store: WorkflowCheckpointStore, attempt: string, plain: WorkflowResult, ran: boolean, complete: (hooked: Hooked) => Promise<WorkflowCheckpointV1>, seams: HookSeams = {}): Promise<Completion> {
  // A failure's request is staged in the completion's own write under the job's decision lock (withRequest); a Design review's proof is of the effective result it completes with.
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
  // A bound sidecar there but not verified: the job stops as invalid recovery data before any after
  // hook runs; nothing completes, nothing routes. A Design review's is a lost proof instead, as is one
  // that is not the attempt's own: it completes without a judgment, as unavailable, and holds the delivery.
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
  // The scrubbed original as kept: the hooks' input and the effective result's base.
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
  // The same MR preparation, its recovery data lost while the hooks ran: no other step would stop the job, so it stops here.
  if (!controller.signal.aborted && now?.created_at === job.created_at && now.state === 'preparing_mr' && now.iteration === job.iteration && now.mr_attempts === job.mr_attempts && (await recoveryLost(ports, now))) {
    await stopInvalidRecovery(ports, now);
    return { kind: 'stale' };
  }
  if (controller.signal.aborted || now?.created_at !== job.created_at || again?.attempts[attempt]?.disposition !== 'active' || canonical(again.hook_results?.[attempt]) !== canonical(staged)) {
    return { kind: 'stale' };
  }
  // runHooks starts no hook once the run has a durable stop (it ends cancelled then): the stop wins below.
  if (hookStopOf(again) !== undefined) {
    // A sibling's durable stop recorded while the hooks ran wins (the gate's own check at a boundary):
    // the attempt drains with its published original (as staged: its verified evidence kept) and
    // usage, no addition or receipt of these hooks, and ends as the run's stop (failed), so its caller
    // evaluates no join or edge and publishes the stop.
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
