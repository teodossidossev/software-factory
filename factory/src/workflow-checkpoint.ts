// Stores the checkpoint for one job run. Reads verify the snapshot and run identity.
// Only the runner that owns runner.pid may write. Stores for the same folder share a queue.
// Each change checks the original bytes before replacing the file atomically at mode 0600.
// Budget admission and warnings use that same queue, so they see usage settled by earlier writes.
// A missing reading for an expected provider leaves its total incomplete.
import { resolve, join } from 'node:path';
import { writeFileAtomic } from './atomic.js';
import { FactoryError } from './errors.js';
import { type Job, now } from './jobs.js';
import { liveOwner } from './pid-lock.js';
import { admitBudget, commitBudgetWarning, settleUsage } from './workflow-checkpoint-budget.js';
import type { BudgetWarning } from './workflow-budget.js';
import { Redactor } from './redact.js';
import { canonicalResultPath } from './review-result-store.js';
import { safeText, type Scrub } from './review-results.js';
import { addReceipt, type HookReceiptV1, scrubFinding, scrubResult } from './workflow-hook-checkpoint.js';
import { lockPath } from './runner.js';
import { factoryTokens } from './secrets.js';
import type { CommandSource } from './test-command.js';
import type { ProviderLimit, WorkflowContext, WorkflowDecision, WorkflowPosition, WorkflowResult } from './workflow-evaluator.js';
import {
  answerBatch, type BatchAnswer, consumeInPlace, consumeResolution, freezeBatch, receiptOf, type ResolutionInput, resolveIn, stageIn, type WorkflowDecisionBatchV1, type WorkflowDecisionRequestV1, type WorkflowDecisionResolution,
} from './workflow-decision-records.js';
import type { ParallelPlan } from './workflow-parallel.js';
import {
  type AcceptRecord, activeAttempt, activeAttempts, activeJoin, applyAccept, type BoundResultRef, CHECKPOINT_FILE, type ContinuationRecord, type DesignProofV1, type E2eBaselineRecord, type EffectIntent, effectKey, type EffectProof, type EffectReceipt, effectRecordOf,
  existing, freshAttempt, joinFits, markCompleted, nodeIds, parseCheckpoint, parseDecision, planFits, receiptMatches, requireSettled, safeArtifactPath, type SessionReference, type Usage, type UsageKey, withdrawContinuation, type WorkflowCheckpointV1,
} from './workflow-checkpoint-schema.js';
import { appendEffect, type JournalEffect, type JournalKind, markEffect, stagedForm } from './workflow-continuation-journal.js';
import { canonical, parseStateJson, readStateBytes, readVerifiedSnapshot, stateError, type VerifiedSnapshot } from './workflow-snapshot.js';

export { canonicalResultPath, readBoundResult } from './review-result-store.js';

// Save completion metadata with the result. A null providerLimit clears the saved limit.
export interface CompletionMetadata {
  facts?: Readonly<Record<string, boolean>>;
  providerLimit?: ProviderLimit | null;
  artifacts?: readonly string[];
  receipts?: readonly HookReceiptV1[];
  request?: WorkflowDecisionRequestV1;
  e2eBaseline?: E2eBaselineRecord; designProof?: DesignProofV1;
}

// After takeover, use the relocated worktree so findings from it are scrubbed correctly.
export async function checkpointRedactor(site: { worktree: string; stateDir: string }): Promise<Redactor> {
  return new Redactor({ cwd: site.worktree, secrets: await factoryTokens({ stateDir: site.stateDir }) });
}

const queues = new Map<string, Promise<void>>();

async function serialized<T>(key: string, work: () => Promise<T>): Promise<T> {
  const before = queues.get(key) ?? Promise.resolve();
  const run = before.then(work);
  // A failed change must not block later writes to this job's checkpoint.
  const tail = run.then(() => undefined, () => undefined);
  queues.set(key, tail);
  try {
    return await run;
  } finally {
    if (queues.get(key) === tail) {
      queues.delete(key);
    }
  }
}

const conflict = (): FactoryError => new FactoryError('checkpoint_conflict', 'The checkpoint has changed.');
const mismatch = (): FactoryError => stateError('checkpoint', 'mismatch');
const malformed = (): FactoryError => stateError('checkpoint', 'malformed');

// A missing edge-use count equals zero.
export function samePosition(a: WorkflowPosition, b: WorkflowPosition): boolean {
  const uses = (position: WorkflowPosition): string => canonical(Object.fromEntries(Object.entries(position.edgeUses).filter(([, value]) => value !== undefined && value !== 0)));
  return a.stepId === b.stepId && a.attempt === b.attempt && a.iterations === b.iterations && uses(a) === uses(b);
}

export const positionOf = (checkpoint: WorkflowCheckpointV1): WorkflowPosition => ({ ...checkpoint.position, ...checkpoint.counters });

export type CheckpointJob = Pick<Job, 'workspace' | 'ticket' | 'created_at'> & Partial<Pick<Job, 'engine' | 'iteration'>>;

type State = { snapshot: VerifiedSnapshot | undefined; checkpoint: WorkflowCheckpointV1 | undefined; bytes: Buffer | undefined };
// Return undefined to keep the checkpoint without writing.
type Change = (checkpoint: WorkflowCheckpointV1 | undefined, snapshot: VerifiedSnapshot | undefined) => WorkflowCheckpointV1 | undefined;

export class WorkflowCheckpointStore {
  readonly jobDir: string;
  readonly #job: CheckpointJob;
  readonly #scrub: Scrub;
  readonly #path: string;
  readonly #onWarning: ((warning: BudgetWarning) => Promise<void>) | undefined;

  // The warning callback runs under the queue after the write. A rejection is logged.
  constructor(jobDir: string, job: CheckpointJob, scrub: Scrub, onWarning?: (warning: BudgetWarning) => Promise<void>) {
    this.jobDir = jobDir;
    this.#onWarning = onWarning;
    this.#job = { workspace: job.workspace, ticket: job.ticket, created_at: job.created_at, engine: job.engine, iteration: job.iteration };
    this.#scrub = scrub;
    this.#path = join(jobDir, CHECKPOINT_FILE);
  }

  // Undefined means the checkpoint file is absent. Invalid state raises a FactoryError.
  async load(): Promise<WorkflowCheckpointV1 | undefined> {
    return (await this.#read()).checkpoint;
  }

  async snapshot(): Promise<VerifiedSnapshot | undefined> {
    return (await this.#read()).snapshot;
  }

  initialize(position: WorkflowPosition, context: WorkflowContext): Promise<WorkflowCheckpointV1> {
    return this.#change((checkpoint, snapshot) => {
      if (snapshot === undefined) {
        throw stateError('snapshot', 'mismatch');
      }
      if (checkpoint !== undefined) {
        throw conflict();
      }
      if (position.attempt !== null || !nodeIds(snapshot).has(position.stepId)) {
        throw mismatch();
      }
      const results = Object.fromEntries(Object.entries(context.results).map(([stepId, result]) => [stepId, scrubResult(result, this.#scrub)]));
      return {
        schema_version: 1, workspace: this.#job.workspace, ticket: this.#job.ticket, created_at: this.#job.created_at, snapshot_digest: snapshot.digest,
        position: { stepId: position.stepId, attempt: null },
        counters: { iterations: position.iterations, edgeUses: { ...position.edgeUses } },
        context: { facts: { ...context.facts }, edgeCapSettings: { ...context.edgeCapSettings }, ...(context.providerLimit !== undefined ? { providerLimit: { ...context.providerLimit } } : {}) },
        usage: { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } },
        results, attempts: {}, decisions: { pending: null, last: null, applied: [] }, effects: {}, sessions: {},
      };
    });
  }

  beginAttempt(expectedPosition: WorkflowPosition, startedAt: string, usageKeys: readonly UsageKey[]): Promise<WorkflowCheckpointV1> {
    return this.#change((checkpoint, snapshot) => {
      const next = existing(checkpoint);
      const current = next.position.attempt === null ? undefined : next.attempts[next.position.attempt];
      if (!samePosition(positionOf(next), expectedPosition) || current?.disposition === 'active' || current?.disposition === 'completed' || next.decisions.pending !== null) {
        throw conflict();
      }
      admitBudget(next, snapshot);
      const id = freshAttempt(next, startedAt);
      next.attempts[id] = { stepId: next.position.stepId, startedAt, usageKeys: [...new Set(usageKeys)], disposition: 'active', artifacts: [] };
      next.position.attempt = id;
      return next;
    });
  }

  // Prove every effect absent before interrupting an attempt. Recovery handles uncertain effects.
  interruptAttempt(attempt: string, usage: Usage): Promise<WorkflowCheckpointV1> {
    return this.#change((checkpoint) => {
      const next = existing(checkpoint);
      const record = Object.hasOwn(next.attempts, attempt) && activeAttempts(next).has(attempt) ? next.attempts[attempt]! : undefined;
      if (record === undefined || record.disposition !== 'active') {
        throw conflict();
      }
      requireSettled(next, attempt, 'interrupted');
      record.disposition = 'interrupted';
      settleUsage(next, record, usage);
      return next;
    });
  }

  // Completion needs a receipt or proof of absence for each intended effect.
  completeAttempt(result: WorkflowResult, usage: Usage, metadata: CompletionMetadata = {}): Promise<WorkflowCheckpointV1> {
    return this.#change((checkpoint) => {
      const next = existing(checkpoint);
      if (result.stepId !== next.position.stepId) {
        throw conflict();
      }
      const record = activeAttempt(next, result.attempt);
      requireSettled(next, result.attempt, 'completed');
      this.#hooks(next, metadata);
      const artifacts = [...(metadata.artifacts ?? [])];
      if (!artifacts.every(safeArtifactPath)) {
        throw malformed();
      }
      markCompleted(next, record, result.attempt, artifacts, metadata.e2eBaseline, metadata.designProof);
      next.results[result.stepId] = scrubResult(result, this.#scrub);
      settleUsage(next, record, usage);
      if (metadata.facts !== undefined) {
        next.context.facts = { ...next.context.facts, ...metadata.facts };
      }
      if (metadata.providerLimit === null) {
        delete next.context.providerLimit;
      } else if (metadata.providerLimit !== undefined) {
        next.context.providerLimit = { ...metadata.providerLimit };
      }
      return next;
    });
  }

  #hooks(next: WorkflowCheckpointV1, metadata: Pick<CompletionMetadata, 'receipts' | 'request'>): boolean {
    for (const receipt of metadata.receipts ?? []) {
      addReceipt(next, receipt, this.#scrub);
    }
    const staged = metadata.request !== undefined && stageIn(next, metadata.request, (text) => safeText(text, this.#scrub));
    return staged || (metadata.receipts ?? []).length > 0;
  }

  // Save the hook receipt and any decision request together so recovery sees both.
  recordHookReceipt(receipt: HookReceiptV1, request?: WorkflowDecisionRequestV1): Promise<WorkflowCheckpointV1> {
    return this.amend((next) => this.#hooks(next, { receipts: [receipt], ...(request !== undefined ? { request } : {}) }));
  }

  get scrub(): Scrub {
    return this.#scrub;
  }

  // Only the last allocated attempt for the step can report a session. This keeps late reports
  // from overwriting a newer handle.
  recordSession(attempt: string, reference: SessionReference): Promise<WorkflowCheckpointV1> {
    return this.#change((checkpoint) => {
      const next = existing(checkpoint);
      const latest = Object.entries(next.attempts).findLast(([, record]) => record.stepId === reference.sourceStepId)?.[0];
      if (latest === undefined || latest !== attempt) {
        throw conflict();
      }
      const saved = next.sessions[reference.provider]?.[reference.sourceStepId];
      if (saved?.attempt === attempt && saved.reference === reference.reference) return undefined;
      next.sessions[reference.provider] = { ...next.sessions[reference.provider], [reference.sourceStepId]: { attempt, reference: reference.reference } };
      return next;
    });
  }

  // A provider wait is temporary. Reevaluate it against the reset time before staging a decision.
  // Save an Accept in the same write as the decision it authorizes.
  stageDecision(id: string, decision: WorkflowDecision, accept?: AcceptRecord): Promise<WorkflowCheckpointV1> {
    return this.#change((checkpoint, snapshot) => {
      const next = existing(checkpoint);
      return this.#stage(next, snapshot!, id, decision, accept) ? next : undefined;
    });
  }

  #stage(next: WorkflowCheckpointV1, snapshot: VerifiedSnapshot, id: string, decision: WorkflowDecision, accept?: AcceptRecord): boolean {
    if (next.decisions.applied.includes(id)) return false;
    const kept = parseDecision({ ...decision, findings: decision.findings.map((finding) => scrubFinding(finding, this.#scrub)) });
    if (id === '' || kept.kind === 'wait') {
      throw malformed();
    }
    if (next.decisions.pending?.id === id && canonical(next.decisions.pending.decision) === canonical(kept)) return false;
    if (next.decisions.pending !== null || !samePosition(kept.source, positionOf(next))) {
      throw conflict();
    }
    const target = kept.kind === 'needs_human' ? kept.at : kept.to;
    if (target !== null && !nodeIds(snapshot).has(target)) {
      throw mismatch();
    }
    if (accept !== undefined) {
      applyAccept(next, accept);
    }
    next.decisions.pending = { id, decision: kept };
    return true;
  }

  // Stage the continuation and its workflow decision together. A repeat keeps the saved decision,
  // destination and journal progress.
  stageContinuation(key: string, record: ContinuationRecord, accept?: AcceptRecord): Promise<WorkflowCheckpointV1> {
    return this.#change((checkpoint, snapshot) => {
      const next = existing(checkpoint);
      const kept: ContinuationRecord = { ...record, original_stop: { code: record.original_stop.code, message: safeText(record.original_stop.message, this.#scrub) }, continued_at: null };
      const found = next.continuations?.[key];
      const plain = (each: ContinuationRecord): string => stagedForm(each as ContinuationRecord & Record<string, unknown>);
      if (found !== undefined && plain(found) !== plain(kept)) {
        throw conflict();
      }
      if (found !== undefined) {
        return undefined;
      }
      if (kept.route === 'workflow') {
        this.#stage(next, snapshot!, key, kept.decision, accept);
        kept.decision = next.decisions.pending?.id === key ? next.decisions.pending.decision : kept.decision;
      }
      next.continuations = { ...next.continuations, [key]: kept };
      return next;
    });
  }

  setContinuationDestination(key: string, attempt: string): Promise<WorkflowCheckpointV1> {
    return this.#change((checkpoint) => {
      const next = existing(checkpoint);
      const record = next.continuations?.[key];
      if (record?.route !== 'workflow' || !next.decisions.applied.includes(key) || next.position.attempt !== attempt || ![null, attempt].includes(record.destination_attempt)) {
        throw conflict();
      }
      return record.destination_attempt === attempt ? undefined : (record.destination_attempt = attempt, next);
    });
  }

  recordContinuationEffect(key: string, entry: Omit<JournalEffect, 'done'>): Promise<WorkflowCheckpointV1> {
    return this.#change((checkpoint) => {
      const next = existing(checkpoint);
      return appendEffect(next.continuations?.[key], entry) ? next : undefined;
    });
  }

  markContinuationEffect(key: string, kind: JournalKind, selector: string): Promise<WorkflowCheckpointV1> {
    return this.#change((checkpoint) => {
      const next = existing(checkpoint);
      return markEffect(next.continuations?.[key], kind, selector) ? next : undefined;
    });
  }

  // Mark the continuation and any consumed request complete together after every effect is proved.
  finalizeContinuation(key: string, at: string, requestIdValue?: string): Promise<WorkflowCheckpointV1> {
    return this.#change((checkpoint) => {
      const next = existing(checkpoint);
      const record = next.continuations?.[key];
      const entry = requestIdValue === undefined ? undefined : next.decision_requests?.[requestIdValue];
      if (record?.intent === undefined || record.intent.effects.some((effect) => !effect.done) || (requestIdValue !== undefined && (entry === undefined || entry.consumed === null))) {
        throw conflict();
      }
      if (record.continued_at !== null && (entry === undefined || entry.continued)) return undefined;
      record.continued_at ??= at;
      if (entry !== undefined) {
        entry.continued = true;
      }
      return next;
    });
  }

  markContinuation(key: string, at: string): Promise<WorkflowCheckpointV1> {
    return this.#change((checkpoint) => {
      const next = existing(checkpoint);
      const record = next.continuations?.[key];
      if (record === undefined) {
        throw conflict();
      }
      return record.continued_at !== null ? undefined : (record.continued_at = at, next);
    });
  }

  // Drop an unapplied continuation, or use abandon to return an applied one to its source.
  // Abandon only at the original stop. A continuation with a journal cannot be abandoned.
  dropContinuation(key: string, abandon = false): Promise<WorkflowCheckpointV1> {
    return this.#change((checkpoint) => {
      const next = existing(checkpoint);
      const outcome = withdrawContinuation(next, key, abandon);
      if (outcome === 'conflict') {
        throw conflict();
      }
      return outcome === 'inert' ? undefined : next;
    });
  }

  applyDecision(id: string): Promise<WorkflowCheckpointV1> {
    return this.#change((checkpoint) => {
      const next = existing(checkpoint);
      if (next.decisions.applied.includes(id)) return undefined;
      const entry = next.decisions.pending;
      if (entry === null || entry.id !== id) {
        throw conflict();
      }
      const decision = entry.decision;
      next.counters.iterations += decision.iterationDelta;
      if (decision.incrementEdgeIndex !== undefined) {
        const uses = next.counters.edgeUses as Record<number, number>;
        uses[decision.incrementEdgeIndex] = (uses[decision.incrementEdgeIndex] ?? 0) + 1;
      }
      if (decision.kind === 'back' || decision.kind === 'retry' || (decision.kind === 'advance' && decision.to !== null)) {
        // Clear the failed attempt's provider limit so it cannot affect the next attempt.
        next.position = { stepId: decision.to!, attempt: null };
        delete next.context.providerLimit;
      }
      next.decisions = { pending: null, last: entry, applied: [...next.decisions.applied, id] };
      return next;
    });
  }

  stageDecisionRequest(request: WorkflowDecisionRequestV1): Promise<WorkflowCheckpointV1> {
    return this.amend((next) => stageIn(next, request, (text) => safeText(text, this.#scrub)));
  }

  // The alongside callback runs even for a repeat. Only a new resolution saves its changes.
  async resolveDecisionRequest(input: ResolutionInput, alongside?: (next: WorkflowCheckpointV1, resolution: WorkflowDecisionResolution) => void): Promise<{ checkpoint: WorkflowCheckpointV1; resolution: WorkflowDecisionResolution; receipt: boolean }> {
    let answer: { resolution: WorkflowDecisionResolution; receipt: boolean } | undefined;
    const write = (next: WorkflowCheckpointV1): WorkflowCheckpointV1 | undefined => {
      answer = resolveIn(next, { ...input, reason: safeText(input.reason, this.#scrub) });
      alongside?.(next, answer.resolution);
      return answer.receipt ? undefined : next;
    };
    return { checkpoint: await this.#change((current) => write(existing(current))), ...answer! };
  }

  // A receipt lookup does not require the runner lock.
  async findReceipt(input: ResolutionInput): Promise<WorkflowDecisionResolution | undefined> {
    return receiptOf((await this.load())?.decision_requests, { ...input, reason: safeText(input.reason, this.#scrub) });
  }

  stageDecisionBatch(batch: WorkflowDecisionBatchV1): Promise<WorkflowCheckpointV1> {
    return this.amend((next) => freezeBatch(next, batch));
  }

  async answerDecisionBatch(id: string, answer: BatchAnswer, at: string): Promise<{ checkpoint: WorkflowCheckpointV1; batch: WorkflowDecisionBatchV1; repeat: boolean }> {
    let answered: { batch: WorkflowDecisionBatchV1; repeat: boolean } | undefined;
    const write = (next: WorkflowCheckpointV1): WorkflowCheckpointV1 | undefined => ((answered = answerBatch(next, id, answer, at, (text) => safeText(text, this.#scrub))).repeat ? undefined : next);
    return { checkpoint: await this.#change((current) => write(existing(current))), ...answered! };
  }

  // Consume the answer, stage its continuation and settle any triage or siblings in one write.
  // The continuation key is decision:<resolution ID>.
  consumeDecisionResolution(requestIdValue: string, resolution: string, continuation?: WorkflowDecision, record?: ContinuationRecord, triage?: { result: WorkflowResult; facts: Record<string, boolean>; clear: readonly string[] },
    inPlace: readonly { request: string; resolution: string }[] = []): Promise<WorkflowCheckpointV1> {
    return this.#change((checkpoint, snapshot) => {
      const next = existing(checkpoint);
      next.decision_requests = { ...next.decision_requests };
      if (!consumeResolution(next.decision_requests, requestIdValue, resolution)) return undefined;
      consumeInPlace(next.decision_requests, inPlace);
      if (triage !== undefined) {
        const done = triage.result.stepId === next.position.stepId ? activeAttempt(next, triage.result.attempt) : undefined;
        if (done === undefined) throw conflict();
        requireSettled(next, triage.result.attempt, 'completed');
        done.disposition = 'completed';
        settleUsage(next, done, {});
        triage.clear.forEach((id) => delete next.results[id]);
        next.results[triage.result.stepId] = scrubResult(triage.result, this.#scrub);
        next.context.facts = { ...next.context.facts, ...triage.facts };
      }
      if (record !== undefined) {
        const message = safeText(record.original_stop.message, this.#scrub);
        next.continuations = { ...next.continuations, [`decision:${resolution}`]: { ...record, original_stop: { code: record.original_stop.code, message }, continued_at: null } };
      }
      if (continuation !== undefined) {
        const kept = parseDecision({ ...continuation, findings: continuation.findings.map((finding) => scrubFinding(finding, this.#scrub)) });
        const target = kept.kind === 'needs_human' ? kept.at : kept.kind === 'wait' ? null : kept.to;
        if (kept.kind === 'wait' || next.decisions.pending !== null || !samePosition(kept.source, positionOf(next))) {
          throw conflict();
        }
        if (target !== null && !nodeIds(snapshot!).has(target)) {
          throw mismatch();
        }
        next.decisions.pending = { id: `decision:${resolution}`, decision: kept };
        const staged = next.continuations?.[`decision:${resolution}`];
        if (staged?.route === 'workflow') {
          staged.decision = kept;
        }
      }
      return next;
    });
  }

  markDecisionContinued(requestIdValue: string): Promise<WorkflowCheckpointV1> {
    return this.amend((next) => {
      const entry = next.decision_requests?.[requestIdValue];
      if (entry === undefined || entry.consumed === null) {
        throw conflict();
      }
      return entry.continued ? false : (entry.continued = true);
    });
  }

  amend(apply: (next: WorkflowCheckpointV1) => boolean): Promise<WorkflowCheckpointV1> {
    return this.#change((checkpoint) => {
      const next = existing(checkpoint);
      return apply(next) ? next : undefined;
    });
  }

  // Save the intent before running the effect so recovery can check whether it happened.
  recordEffectIntent(intent: EffectIntent): Promise<WorkflowCheckpointV1> {
    return this.#change((checkpoint) => {
      const next = existing(checkpoint);
      if (intent.key !== effectKey(intent)) {
        throw malformed();
      }
      const records = next.effects[intent.key] ?? [];
      const same = records.find((record) => record.intent.attempt === intent.attempt);
      if (same !== undefined && canonical(same.intent) === canonical(intent)) {
        return undefined;
      }
      if (same !== undefined || records.some((record) => record.receipt !== undefined) || intent.stepId !== next.position.stepId) {
        throw conflict();
      }
      activeAttempt(next, intent.attempt);
      next.effects[intent.key] = [...records, { intent: { ...intent } }];
      return next;
    });
  }

  // Once recovery records proof, a late receipt cannot replace it. A proof of absence may already
  // have allowed another attempt to start.
  recordEffectReceipt(receipt: EffectReceipt): Promise<WorkflowCheckpointV1> {
    return this.#change((checkpoint) => {
      const next = existing(checkpoint);
      const record = effectRecordOf(next, receipt.key, receipt.attempt);
      if (record.receipt !== undefined && canonical(record.receipt) === canonical(receipt)) {
        return undefined;
      }
      if (record.receipt !== undefined || record.proof !== undefined || !receiptMatches(record.intent, receipt)) {
        throw conflict();
      }
      record.receipt = { ...receipt };
      return next;
    });
  }

  // A proof of absence is final because it can authorize another attempt.
  recordEffectProof(key: string, attempt: string, proof: EffectProof): Promise<WorkflowCheckpointV1> {
    return this.#change((checkpoint) => {
      const next = existing(checkpoint);
      const record = effectRecordOf(next, key, attempt);
      if (record.proof !== undefined && canonical(record.proof) === canonical(proof)) {
        return undefined;
      }
      if (record.receipt !== undefined || record.proof?.kind === 'absent' || (proof.kind === 'present' && !receiptMatches(record.intent, proof.receipt))) {
        throw conflict();
      }
      if (proof.kind === 'present') {
        record.receipt = { ...proof.receipt };
        record.proof = { kind: 'present', receipt: { ...proof.receipt } };
      } else {
        record.proof = { kind: proof.kind };
      }
      return next;
    });
  }

  // The same binding again changes nothing, and any other is refused. Only the bound result of a
  // marked launch can be a judgement.
  bindResult(attempt: string, binding: { adapterAttempt: string; resultRef?: BoundResultRef; judged?: true; sourceRef?: CommandSource }): Promise<WorkflowCheckpointV1> {
    return this.#change((checkpoint) => {
      const next = existing(checkpoint);
      const record = Object.hasOwn(next.attempts, attempt) ? next.attempts[attempt]! : undefined;
      if (record === undefined || record.disposition !== 'active' || !activeAttempts(next).has(attempt)) {
        throw conflict();
      }
      const { adapterAttempt, resultRef, judged, sourceRef } = binding;
      if (resultRef !== undefined && resultRef.path !== canonicalResultPath(resultRef.step, resultRef.iteration, resultRef.attempt)) {
        throw malformed();
      }
      if (judged === true && (resultRef === undefined || record.own_launch === undefined)) {
        throw malformed();
      }
      const wanted = { adapterAttempt, ...(resultRef !== undefined ? { resultRef: { ...resultRef } } : {}), ...(judged === true ? { judged } : {}), ...(sourceRef !== undefined ? { sourceRef: { ...sourceRef } } : {}) };
      const had = { adapterAttempt: record.adapterAttempt, resultRef: record.resultRef, judged: record.judged, sourceRef: record.sourceRef };
      if (record.adapterAttempt !== undefined) {
        if (canonical(had) === canonical({ adapterAttempt, resultRef, judged, sourceRef })) {
          return undefined;
        }
        throw conflict();
      }
      Object.assign(record, wanted);
      return next;
    });
  }

  // Accept targets the adapter attempt of the completed step or one of its joined children.
  recordAccept(accept: AcceptRecord): Promise<WorkflowCheckpointV1> {
    return this.amend((next) => applyAccept(next, accept));
  }

  // Plan child eligibility at group entry. Reuse the saved plan for the same group attempt.
  beginJoin(plan: ParallelPlan, startedAt: string, usageKeys: (childId: string) => readonly UsageKey[]): Promise<WorkflowCheckpointV1> {
    return this.#change((checkpoint, snapshot) => {
      const next = existing(checkpoint);
      const group = next.position.attempt;
      if (group === null || plan.groupAttempt !== group || plan.groupId !== next.position.stepId || next.attempts[group]?.disposition !== 'active') {
        throw conflict();
      }
      const joins = next.joins ?? {};
      if (Object.hasOwn(joins, group)) {
        if (canonical(joins[group]!.plan) === canonical(plan)) {
          return undefined;
        }
        throw conflict();
      }
      if (!planFits(snapshot!, plan)) {
        throw mismatch();
      }
      admitBudget(next, snapshot);
      const childAttempts: Record<string, string> = {};
      for (const childId of plan.childIds) {
        const id = freshAttempt(next, startedAt);
        next.attempts[id] = { stepId: childId, startedAt, usageKeys: [...new Set(usageKeys(childId))], disposition: 'active', artifacts: [] };
        childAttempts[childId] = id;
      }
      next.joins = { ...joins, [group]: { plan: { groupId: plan.groupId, groupAttempt: group, childIds: [...plan.childIds] }, childAttempts, completions: [] } };
      return next;
    });
  }

  completeChild(groupAttempt: string, result: WorkflowResult, descendantResults: readonly WorkflowResult[], usage: Usage, metadata: CompletionMetadata = {}): Promise<WorkflowCheckpointV1> {
    return this.#change((checkpoint, snapshot) => {
      const next = existing(checkpoint);
      const join = activeJoin(next, groupAttempt);
      const record = next.attempts[result.attempt];
      if (join.childAttempts[result.stepId] !== result.attempt || record === undefined || record.disposition !== 'active') {
        throw conflict();
      }
      if (!joinFits(snapshot!, { plan: join.plan, completions: [{ groupAttempt, result, descendantResults }] })) {
        throw mismatch();
      }
      requireSettled(next, result.attempt, 'completed');
      this.#hooks(next, metadata);
      const artifacts = [...(metadata.artifacts ?? [])];
      if (!artifacts.every(safeArtifactPath)) {
        throw malformed();
      }
      markCompleted(next, record, result.attempt, artifacts, metadata.e2eBaseline);
      settleUsage(next, record, usage);
      const kept = scrubResult(result, this.#scrub);
      next.results[result.stepId] = kept;
      join.completions.push({ groupAttempt, result: kept, descendantResults: descendantResults.map((each) => scrubResult(each, this.#scrub)) });
      if (metadata.facts !== undefined) {
        next.context.facts = { ...next.context.facts, ...metadata.facts };
      }
      return next;
    });
  }

  // Settle the interrupted child's usage before admitting a replacement. A budget refusal must
  // leave the settlement on disk.
  async replaceChild(groupAttempt: string, childId: string, startedAt: string, usage: Usage, usageKeys: readonly UsageKey[]): Promise<WorkflowCheckpointV1> {
    const before = await this.load();
    const old = before?.joins?.[groupAttempt]?.childAttempts[childId];
    await (old !== undefined && before!.attempts[old]?.disposition === 'active' ? this.interruptAttempt(old, usage) : undefined);
    return this.#change((checkpoint, snapshot) => {
      const next = existing(checkpoint);
      const join = activeJoin(next, groupAttempt);
      const current = Object.hasOwn(join.childAttempts, childId) ? join.childAttempts[childId]! : undefined;
      const record = current === undefined ? undefined : next.attempts[current];
      if (current === undefined || record === undefined || record.disposition !== 'interrupted') {
        throw conflict();
      }
      admitBudget(next, snapshot);
      const id = freshAttempt(next, startedAt);
      next.attempts[id] = { stepId: childId, startedAt, usageKeys: [...new Set(usageKeys)], disposition: 'active', artifacts: [] };
      join.childAttempts = { ...join.childAttempts, [childId]: id };
      return next;
    });
  }

  async #read(): Promise<State> {
    const snapshot = await readVerifiedSnapshot(this.jobDir, this.#job.engine);
    const bytes = await readStateBytes(this.#path, 'checkpoint');
    if (bytes === undefined) {
      return { snapshot, checkpoint: undefined, bytes };
    }
    if (snapshot === undefined) {
      throw mismatch();
    }
    const checkpoint = parseCheckpoint(parseStateJson(bytes, 'checkpoint'));
    const nodes = nodeIds(snapshot);
    if (checkpoint.workspace !== this.#job.workspace || checkpoint.ticket !== this.#job.ticket || checkpoint.created_at !== this.#job.created_at || checkpoint.snapshot_digest !== snapshot.digest
      || !nodes.has(checkpoint.position.stepId) || !Object.values(checkpoint.attempts).every((record) => nodes.has(record.stepId)) || !Object.keys(checkpoint.results).every((stepId) => nodes.has(stepId))
      || !Object.values(checkpoint.joins ?? {}).every((join) => joinFits(snapshot, join))) {
      throw mismatch();
    }
    if (!Object.values(checkpoint.attempts).every((record) => record.resultRef === undefined || record.resultRef.path === canonicalResultPath(record.resultRef.step, record.resultRef.iteration, record.resultRef.attempt))) {
      throw malformed();
    }
    return { snapshot, checkpoint, bytes };
  }

  #change(change: Change): Promise<WorkflowCheckpointV1> {
    return serialized(resolve(this.jobDir), async () => {
      if ((await liveOwner(lockPath(this.jobDir))) !== process.pid) {
        throw new FactoryError('checkpoint_lock_required', 'The runner lock is required.');
      }
      const state = await this.#read();
      const next = change(state.checkpoint === undefined ? undefined : structuredClone(state.checkpoint), state.snapshot);
      if (next === undefined) {
        return state.checkpoint!;
      }
      commitBudgetWarning(next, state.snapshot, { ...this.#job, iteration: this.#job.iteration ?? 0 }, now());
      const kept = parseCheckpoint(JSON.parse(JSON.stringify(next)));
      const again = await readStateBytes(this.#path, 'checkpoint');
      if ((again === undefined) !== (state.bytes === undefined) || (again !== undefined && !again.equals(state.bytes!))) {
        throw conflict();
      }
      await writeFileAtomic(this.#path, Buffer.from(`${JSON.stringify(kept, null, 2)}\n`, 'utf8'), 0o600);
      if (kept.budget_warning !== undefined && state.checkpoint?.budget_warning === undefined) {
        await this.#onWarning?.(kept.budget_warning).catch((error: unknown) => console.error(error));
      }
      return kept;
    });
  }
}
