// The store of a job's workflow checkpoint (src/workflow-checkpoint-schema.ts) in its folder (JobStore.dir).
//
// Reading (load) verifies the checkpoint against the job's verified snapshot: no checkpoint
// without a snapshot, the job's workspace and ticket, the snapshot's digest, and steps the frozen
// workflow has, and the run's created_at (a restart's new run never reads the old run's); each refusal is a FactoryError coded checkpoint_<problem> (or snapshot_<problem>)
// with its fixed message, and leaves the file's bytes as they are.
//
// Every change is one read, validate and replace, serialized with every other store of the same
// job's folder in this process, and allowed only to the job's runner: the live owner of runner.pid
// (src/runner.ts's lockPath) must be this process (else checkpoint_lock_required), which keeps any
// other process from writing. The change is made on the state read, validated whole, and published
// at mode 0600 as a complete file renamed over the old one (src/atomic.ts) after the file is read
// again: bytes that changed since the first read refuse the change (checkpoint_conflict). A change
// whose expectation the state does not meet (another position, an attempt no longer active, a
// staged decision of another ID) is checkpoint_conflict too; one already made is inert, and returns
// the checkpoint unchanged.
//
// What the change keeps is scrubbed by the injected redaction (checkpointRedactor: the worktree the
// attempt ran in, relocated on a takeover, and the factory's tokens of the state directory that
// runs the job): each finding's text by review-results.ts's safeText, its path by safePath, a
// withheld path's line cleared. Artifacts are paths relative to the job's folder; nothing else of
// an attempt is kept.
//
// Usage is settled once per attempt, when it ends (interrupted or completed): each reading added
// to its provider's total (Claude in SDK USD, Codex in input plus output tokens), and an expected
// provider without a reading leaves its total incomplete. A provider no attempt used stays at zero,
// complete. The change that reaches the frozen fuse's warning first commits the run's budget_warning,
// and a new attempt (beginAttempt, beginJoin, replaceChild) passes the final budget admission, both
// in the same serialized change (src/workflow-checkpoint-budget.ts).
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
  existing, freshAttempt, joinFits, markCompleted, nodeIds, parseCheckpoint, parseDecision, planFits, receiptMatches, requireSettled, safeArtifactPath, type SessionReference, type Superseded, type Usage, type UsageKey, withdrawContinuation, type WorkflowCheckpointV1,
} from './workflow-checkpoint-schema.js';
import { appendEffect, type JournalEffect, type JournalKind, markEffect, stagedForm } from './workflow-continuation-journal.js';
import { canonical, parseStateJson, readStateBytes, readVerifiedSnapshot, stateError, type VerifiedSnapshot } from './workflow-snapshot.js';

// A bound result's canonical path and verified read live with the result files; the checkpoint's
// callers keep importing them from here.
export { canonicalResultPath, readBoundResult } from './review-result-store.js';

// What a completion adds beside its result: facts (merged over the context's), the provider limit the attempt hit (null clears the
// context's), the artifacts it kept, its after hooks' receipts with the hook_failed request a failed one stages (src/workflow-hook-checkpoint.ts),
// an e2e attempt's comparison with the frozen target and a Design review's proof (markCompleted), in the same replacement.
export interface CompletionMetadata {
  facts?: Readonly<Record<string, boolean>>;
  providerLimit?: ProviderLimit | null;
  artifacts?: readonly string[];
  receipts?: readonly HookReceiptV1[];
  request?: WorkflowDecisionRequestV1;
  e2eBaseline?: E2eBaselineRecord; designProof?: DesignProofV1;
}

// The redaction a store scrubs with: the worktree the job's attempts run in (on a takeover, the
// relocated one) and the tokens of the state directory of the factory that runs the job.
export async function checkpointRedactor(site: { worktree: string; stateDir: string }): Promise<Redactor> {
  return new Redactor({ cwd: site.worktree, secrets: await factoryTokens({ stateDir: site.stateDir }) });
}

// The changes in progress by job folder: each change waits for the one before it.
const queues = new Map<string, Promise<void>>();

// Runs work after every change queued before it for the same folder (whatever their outcome).
async function serialized<T>(key: string, work: () => Promise<T>): Promise<T> {
  const before = queues.get(key) ?? Promise.resolve();
  const run = before.then(work);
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

// Whether two positions are the same: cursor and counters, an edge's missing use equal to zero.
export function samePosition(a: WorkflowPosition, b: WorkflowPosition): boolean {
  const uses = (position: WorkflowPosition): string => canonical(Object.fromEntries(Object.entries(position.edgeUses).filter(([, value]) => value !== undefined && value !== 0)));
  return a.stepId === b.stepId && a.attempt === b.attempt && a.iterations === b.iterations && uses(a) === uses(b);
}

// The checkpoint's position as the evaluator reads it.
export const positionOf = (checkpoint: WorkflowCheckpointV1): WorkflowPosition => ({ ...checkpoint.position, ...checkpoint.counters });

// The run a store is bound to: the job's workspace, ticket and created_at; its frozen engine (the
// snapshot's read, when known) and its iteration (a budget warning's).
export type CheckpointJob = Pick<Job, 'workspace' | 'ticket' | 'created_at'> & Partial<Pick<Job, 'engine' | 'iteration'>>;

type State = { snapshot: VerifiedSnapshot | undefined; checkpoint: WorkflowCheckpointV1 | undefined; bytes: Buffer | undefined };
// A change to the state read: the next checkpoint, or undefined when it is made already (inert).
type Change = (checkpoint: WorkflowCheckpointV1 | undefined, snapshot: VerifiedSnapshot | undefined) => WorkflowCheckpointV1 | undefined;

// One job's checkpoint: its reads and its changes (the file's header).
export class WorkflowCheckpointStore {
  readonly jobDir: string;
  readonly #job: CheckpointJob;
  readonly #scrub: Scrub;
  readonly #path: string;
  readonly #onWarning: ((warning: BudgetWarning) => Promise<void>) | undefined;

  // jobDir: JobStore.dir of the job; job: its run (a restart's new run has a new created_at);
  // scrub: checkpointRedactor's, or another Scrub; onWarning: what publishes the run's budget warning
  // once its first change committed it, still in the change (best effort: its failure is logged).
  constructor(jobDir: string, job: CheckpointJob, scrub: Scrub, onWarning?: (warning: BudgetWarning) => Promise<void>) {
    this.jobDir = jobDir;
    this.#onWarning = onWarning;
    this.#job = { workspace: job.workspace, ticket: job.ticket, created_at: job.created_at, engine: job.engine, iteration: job.iteration };
    this.#scrub = scrub;
    this.#path = join(jobDir, CHECKPOINT_FILE);
  }

  // The checkpoint, verified; undefined when the job has none.
  async load(): Promise<WorkflowCheckpointV1 | undefined> {
    return (await this.#read()).checkpoint;
  }

  // The job's verified snapshot; undefined when it has none.
  async snapshot(): Promise<VerifiedSnapshot | undefined> {
    return (await this.#read()).snapshot;
  }

  // The first checkpoint: at the position (no attempt yet) with the context's facts, edge caps,
  // provider limit and results; usage at zero, complete. Only with a verified snapshot and no
  // checkpoint yet.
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

  // A new attempt at the expected position (else checkpoint_conflict), whose attempt is none yet or
  // an interrupted one, with no decision staged: a fresh attemptId(startedAt) becomes the cursor's.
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

  // An active attempt that may run (the cursor's, or a current child of an active join) ended
  // without a result: interrupted, its usage settled. Only once every effect it intended is proven
  // absent (else checkpoint_conflict): an effect that ran, or may have, is the recovery's to settle
  // first. A group's attempt whose children still run cannot be (malformed).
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

  // The cursor's active attempt completed with its result (of its step and attempt, else
  // checkpoint_conflict): the result kept scrubbed, the usage settled, the metadata applied, in one
  // replacement. Only once each effect it intended has a receipt or is proven absent (else
  // checkpoint_conflict): an effect that may have run is the recovery's to settle first.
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

  // A completion's hook receipts and the request a failed one stages, on the copy (addReceipt's and
  // stageRequest's rules; a request of another run or snapshot is checkpoint_mismatch).
  // False when nothing changed (no receipt, the same request staged already).
  #hooks(next: WorkflowCheckpointV1, metadata: Pick<CompletionMetadata, 'receipts' | 'request'>): boolean {
    for (const receipt of metadata.receipts ?? []) {
      addReceipt(next, receipt, this.#scrub);
    }
    const staged = metadata.request !== undefined && stageIn(next, metadata.request, (text) => safeText(text, this.#scrub));
    return staged || (metadata.receipts ?? []).length > 0;
  }

  // A hook's receipt recorded, with the hook_failed request a failure stages, in one replacement
  // (#hooks). A stale or duplicate receipt is checkpoint_conflict.
  recordHookReceipt(receipt: HookReceiptV1, request?: WorkflowDecisionRequestV1): Promise<WorkflowCheckpointV1> {
    return this.amend((next) => this.#hooks(next, { receipts: [receipt], ...(request !== undefined ? { request } : {}) }));
  }

  // The redaction this store keeps findings with.
  get scrub(): Scrub {
    return this.#scrub;
  }

  // The session an attempt of the reference's source step left, kept as the latest for its provider
  // and step. Only the step's latest attempt (the last allocated) reports one: a late report of an
  // earlier attempt is checkpoint_conflict and leaves the newer handle.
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

  // A decision staged under its stable ID, decided from the current position (else
  // checkpoint_conflict) with no other staged; its findings scrubbed. A wait is never staged: it
  // is decided again until the reset. Staging an applied ID again, or the staged ID with the same
  // decision, is inert; the staged ID with another decision is checkpoint_conflict. accept: the
  // user's Accept the decision routes, set on the cursor's attempt in the same replacement
  // (recordAccept's rules).
  stageDecision(id: string, decision: WorkflowDecision, accept?: AcceptRecord): Promise<WorkflowCheckpointV1> {
    return this.#change((checkpoint, snapshot) => {
      const next = existing(checkpoint);
      return this.#stage(next, snapshot!, id, decision, accept) ? next : undefined;
    });
  }

  // stageDecision's change on next: false when inert (applied, or the same staged).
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

  // A continuation staged under its key, continued_at null, with a workflow route's decision staged
  // in the same replacement (stageDecision's rules, an Accept's record with it): the same record again
  // is inert, another under the key checkpoint_conflict. Its original stop's message is redacted. The
  // same record compares whether it has an intent and the intent's iteration, never its effects: a
  // repeat keeps the stored journal.
  stageContinuation(key: string, record: ContinuationRecord, accept?: AcceptRecord): Promise<WorkflowCheckpointV1> {
    return this.#change((checkpoint, snapshot) => {
      const next = existing(checkpoint);
      const kept: ContinuationRecord = { ...record, original_stop: { code: record.original_stop.code, message: safeText(record.original_stop.message, this.#scrub) }, continued_at: null };
      const found = next.continuations?.[key];
      // The same record again (whatever became of its decision and its journal since) is inert.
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

  // A workflow continuation's destination attempt, once its applied decision's step was begun at the
  // cursor: inert when set to it already; checkpoint_conflict for another, or a cursor elsewhere.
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

  // An effect of a journaled continuation recorded before its write (src/workflow-continuation-journal.ts's
  // appendEffect): done false; the same input again inert, even once carried out; another input,
  // a continuation without intent or a new effect on a carried-out one checkpoint_conflict.
  recordContinuationEffect(key: string, entry: Omit<JournalEffect, 'done'>): Promise<WorkflowCheckpointV1> {
    return this.#change((checkpoint) => {
      const next = existing(checkpoint);
      return appendEffect(next.continuations?.[key], entry) ? next : undefined;
    });
  }

  // An effect marked done once its durable proof was seen: once (inert again); a missing one
  // checkpoint_conflict.
  markContinuationEffect(key: string, kind: JournalKind, selector: string): Promise<WorkflowCheckpointV1> {
    return this.#change((checkpoint) => {
      const next = existing(checkpoint);
      return markEffect(next.continuations?.[key], kind, selector) ? next : undefined;
    });
  }

  // A journaled continuation finalized: continued_at set and, for a consumed decision, its request
  // marked continued, in one replacement; only once every effect has its proof (else
  // checkpoint_conflict). Inert when both are set already.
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

  // A continuation carried out at the time: continued_at set once (inert again).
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

  // A continuation whose classic handler refused before any change, removed with its staged decision
  // and Accept (drop); or one whose handler failed after its decision applied, the job still at its
  // stop, withdrawn with the cursor back at its source (abandon); in one replacement each
  // (withdrawContinuation's rules). Inert when gone; checkpoint_conflict otherwise.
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

  // The staged decision of this ID applied: the cursor moved (a dispatch to its node, no attempt
  // yet, whatever its rule clearing the provider limit; a stop or completion stays), the counters
  // charged, the ID applied and the staging cleared, in one replacement. An applied ID is inert; another ID
  // than the staged one is checkpoint_conflict.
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
        // The limit is the one the position's failed attempt hit: it never outlives the position.
        next.position = { stepId: decision.to!, attempt: null };
        delete next.context.providerLimit;
      }
      next.decisions = { pending: null, last: entry, applied: [...next.decisions.applied, id] };
      return next;
    });
  }

  // A decision request staged under its ID (src/workflow-decision-records.ts's stageIn and stageRequest).
  stageDecisionRequest(request: WorkflowDecisionRequestV1): Promise<WorkflowCheckpointV1> {
    return this.amend((next) => stageIn(next, request, (text) => safeText(text, this.#scrub)));
  }

  // An answer to a request (resolveRequest's rules), its reason redacted: the resolution and whether
  // it is the receipt of one recorded already (nothing written then). alongside: what goes into the
  // same replacement with a new resolution (the arbiter's notice). A refusal changes no byte of the file.
  async resolveDecisionRequest(input: ResolutionInput, alongside?: (next: WorkflowCheckpointV1, resolution: WorkflowDecisionResolution) => void): Promise<{ checkpoint: WorkflowCheckpointV1; resolution: WorkflowDecisionResolution; receipt: boolean }> {
    let answer: { resolution: WorkflowDecisionResolution; receipt: boolean } | undefined;
    const write = (next: WorkflowCheckpointV1): WorkflowCheckpointV1 | undefined => {
      answer = resolveIn(next, { ...input, reason: safeText(input.reason, this.#scrub) });
      alongside?.(next, answer.resolution);
      return answer.receipt ? undefined : next;
    };
    return { checkpoint: await this.#change((current) => write(existing(current))), ...answer! };
  }

  // The resolution an answer exactly repeats (resolveRequest's receipt), read without a change or the runner's lock; else undefined.
  async findReceipt(input: ResolutionInput): Promise<WorkflowDecisionResolution | undefined> {
    return receiptOf((await this.load())?.decision_requests, { ...input, reason: safeText(input.reason, this.#scrub) });
  }

  // A decision batch frozen (src/workflow-decision-records.ts's freezeBatch): the same batch again is inert.
  stageDecisionBatch(batch: WorkflowDecisionBatchV1): Promise<WorkflowCheckpointV1> {
    return this.amend((next) => freezeBatch(next, batch));
  }

  // The user's answer to a batch (answerBatch's rules, in one replacement); a repeat writes nothing, a refusal no byte.
  async answerDecisionBatch(id: string, answer: BatchAnswer, at: string): Promise<{ checkpoint: WorkflowCheckpointV1; batch: WorkflowDecisionBatchV1; repeat: boolean }> {
    let answered: { batch: WorkflowDecisionBatchV1; repeat: boolean } | undefined;
    const write = (next: WorkflowCheckpointV1): WorkflowCheckpointV1 | undefined => ((answered = answerBatch(next, id, answer, at, (text) => safeText(text, this.#scrub))).repeat ? undefined : next);
    return { checkpoint: await this.#change((current) => write(existing(current))), ...answered! };
  }

  // A request's head resolution consumed and, in the same replacement, its decision staged and its
  // continuation record kept under decision:<resolution ID> (stageDecision's rules: from the current
  // position, nothing else staged). The same resolution again is inert; any other checkpoint_conflict.
  // triage: the last review's triage settled with it (completeAttempt's rules for the cursor's attempt:
  // its result, the facts, and the results a selection's Fix edge clears). inPlace: siblings carried out with it (consumeInPlace).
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

  // A consumed request's continuation published: marked continued (once; inert again).
  markDecisionContinued(requestIdValue: string): Promise<WorkflowCheckpointV1> {
    return this.amend((next) => {
      const entry = next.decision_requests?.[requestIdValue];
      if (entry === undefined || entry.consumed === null) {
        throw conflict();
      }
      return entry.continued ? false : (entry.continued = true);
    });
  }

  // A change apply makes to the checkpoint read (the arbitration's, src/execution/workflow-arbiter.ts):
  // false when there is nothing to write; validated and published as every change.
  amend(apply: (next: WorkflowCheckpointV1) => boolean): Promise<WorkflowCheckpointV1> {
    return this.#change((checkpoint) => {
      const next = existing(checkpoint);
      return apply(next) ? next : undefined;
    });
  }

  // An effect's intent, before it runs: of the cursor's active attempt and step, its key derived
  // from it. The same intent again is inert; an effect that already has a receipt is
  // checkpoint_conflict.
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

  // The effect's outcome as it ran: the receipt of exactly its recorded intent and attempt. An
  // effect with a recorded proof takes none (checkpoint_conflict): an absence may have let a
  // replacement attempt run, and a conflicting or unavailable stop holds until the user's explicit
  // resolution (recordEffectProof, through the recovery) settles it.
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

  // What a probe or the user found of an effect whose outcome was not recorded: a present proof's
  // receipt (of exactly its intent) is kept as the receipt too; absent, conflicting or unavailable
  // as the proof. An effect with a receipt, or whose absence is recorded, takes no other proof
  // (checkpoint_conflict).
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

  // The run left the workflow for the classic engine (a quick fix, a move): kept once; a later
  // supersede of either kind is inert.
  supersede(kind: Superseded): Promise<WorkflowCheckpointV1> {
    return this.#change((checkpoint) => {
      const next = existing(checkpoint);
      if (next.superseded !== undefined) return undefined;
      next.superseded = kind;
      return next;
    });
  }

  // The unified result an active attempt's adapter published, bound to it: the adapter's attempt,
  // the result's reference (its canonical path for the step, iteration and attempt) and, for a
  // reused check, its source. The same binding again is inert; another is checkpoint_conflict.
  bindResult(attempt: string, binding: { adapterAttempt: string; resultRef?: BoundResultRef; sourceRef?: CommandSource }): Promise<WorkflowCheckpointV1> {
    return this.#change((checkpoint) => {
      const next = existing(checkpoint);
      const record = Object.hasOwn(next.attempts, attempt) ? next.attempts[attempt]! : undefined;
      if (record === undefined || record.disposition !== 'active' || !activeAttempts(next).has(attempt)) {
        throw conflict();
      }
      const { adapterAttempt, resultRef, sourceRef } = binding;
      if (resultRef !== undefined && resultRef.path !== canonicalResultPath(resultRef.step, resultRef.iteration, resultRef.attempt)) {
        throw malformed();
      }
      const wanted = { adapterAttempt, ...(resultRef !== undefined ? { resultRef: { ...resultRef } } : {}), ...(sourceRef !== undefined ? { sourceRef: { ...sourceRef } } : {}) };
      const had = { adapterAttempt: record.adapterAttempt, resultRef: record.resultRef, sourceRef: record.sourceRef };
      if (record.adapterAttempt !== undefined) {
        if (canonical(had) === canonical({ adapterAttempt, resultRef, sourceRef })) {
          return undefined;
        }
        throw conflict();
      }
      Object.assign(record, wanted);
      return next;
    });
  }

  // The user's Accept over the cursor's completed attempt, recorded with the routing it authorizes:
  // its target is the attempt's own adapter result or a joined child's (acceptTargets), else
  // checkpoint_conflict. The same Accept again is inert; another is checkpoint_conflict.
  recordAccept(accept: AcceptRecord): Promise<WorkflowCheckpointV1> {
    return this.amend((next) => applyAccept(next, accept));
  }

  // The children of the cursor's active parallel group attempt begun: the planned children (the
  // group's direct children eligible at entry, in declaration order, as src/workflow-parallel.ts
  // planned them) each given a fresh active attempt. Once per group attempt: a plan already
  // recorded is returned unchanged when it is the same, else checkpoint_conflict.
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

  // A child of an active join completed with its result (of the child's current attempt, else
  // checkpoint_conflict) and its descendants' latest results: the child attempt completed, its
  // usage settled, its result kept scrubbed and its completion added, in one replacement.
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

  // A child of an active join that ended without a result: interrupted with its usage settled
  // (only once every effect it intended is proven absent), and given a new active attempt in its
  // place, no failure recorded and nothing charged. An interrupted child is only replaced. The
  // interruption is its own change, so the usage stays settled when the replacement is refused.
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
      admitBudget(next, snapshot); // the replacement is a new launch
      const id = freshAttempt(next, startedAt);
      next.attempts[id] = { stepId: childId, startedAt, usageKeys: [...new Set(usageKeys)], disposition: 'active', artifacts: [] };
      join.childAttempts = { ...join.childAttempts, [childId]: id };
      return next;
    });
  }

  // The state: the verified snapshot, and the checkpoint verified against it with the bytes read.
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

  // One change: under the job folder's queue and the runner's lock, made on the state read,
  // validated, and published unless the file changed meanwhile.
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
