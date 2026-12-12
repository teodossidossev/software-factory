// The store of a job's workflow checkpoint (src/workflow-checkpoint-schema.ts) in its folder
// (JobStore.dir). Nothing in production calls it yet; the classic routing drives every job.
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
// complete.
import { resolve, join } from 'node:path';
import { writeFileAtomic } from './atomic.js';
import { FactoryError } from './errors.js';
import type { Job } from './jobs.js';
import { liveOwner } from './pid-lock.js';
import { Redactor } from './redact.js';
import { attemptId, type ResultFinding, safeLine, safePath, safeText, type Scrub } from './review-results.js';
import { lockPath } from './runner.js';
import { factoryTokens } from './secrets.js';
import type { ProviderLimit, WorkflowContext, WorkflowDecision, WorkflowPosition, WorkflowResult } from './workflow-evaluator.js';
import { place } from './workflow-graph.js';
import {
  type AttemptRecord, CHECKPOINT_FILE, type EffectIntent, effectKey, type EffectProof, type EffectReceipt, type EffectRecord, effectSettled, parseCheckpoint, parseDecision, PROVIDERS, receiptMatches, safeArtifactPath,
  type SessionReference, type Usage, type UsageKey, type WorkflowCheckpointV1,
} from './workflow-checkpoint-schema.js';
import { canonical, parseStateJson, readStateBytes, readVerifiedSnapshot, stateError, type VerifiedSnapshot } from './workflow-snapshot.js';

// What a completion adds beside its result: facts (merged over the context's), the provider limit
// the attempt hit (null clears the context's) and the artifacts it kept.
export interface CompletionMetadata {
  facts?: Readonly<Record<string, boolean>>;
  providerLimit?: ProviderLimit | null;
  artifacts?: readonly string[];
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

const USAGE_TOTAL = { claude: 'claude_usd', codex: 'codex_tokens' } as const satisfies Record<UsageKey, keyof WorkflowContext['usage']>;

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

// A finding as kept: its text and source redacted, a path that is not safe withheld with its line.
function scrubFinding(finding: ResultFinding, scrub: Scrub): ResultFinding {
  const path = finding.path === null ? null : safePath(finding.path, scrub);
  return { severity: finding.severity, path, line: path === null ? null : safeLine(finding.line), text: safeText(finding.text, scrub), source: safeText(finding.source, scrub) };
}

// A result as kept: its findings scrubbed.
const scrubResult = (result: WorkflowResult, scrub: Scrub): WorkflowResult => ({ stepId: result.stepId, attempt: result.attempt, status: result.status, findings: result.findings.map((finding) => scrubFinding(finding, scrub)) });

// The usage an ending attempt settles: each reading (a finite number, zero or more) added once, an
// expected provider without one leaving its total incomplete.
function settle(checkpoint: WorkflowCheckpointV1, record: AttemptRecord, usage: Usage): void {
  for (const provider of PROVIDERS) {
    const reading = usage[provider];
    const total = checkpoint.usage[USAGE_TOTAL[provider]];
    if (typeof reading === 'number' && Number.isFinite(reading) && reading >= 0) {
      total.total += reading;
    } else if (record.usageKeys.includes(provider)) {
      total.complete = false;
    }
  }
}

// The run a store is bound to: the job's workspace, ticket and created_at.
export type CheckpointJob = Pick<Job, 'workspace' | 'ticket' | 'created_at'>;

type State = { snapshot: VerifiedSnapshot | undefined; checkpoint: WorkflowCheckpointV1 | undefined; bytes: Buffer | undefined };
// A change to the state read: the next checkpoint, or undefined when it is made already (inert).
type Change = (checkpoint: WorkflowCheckpointV1 | undefined, snapshot: VerifiedSnapshot | undefined) => WorkflowCheckpointV1 | undefined;

// One job's checkpoint: its reads and its changes (the file's header).
export class WorkflowCheckpointStore {
  readonly jobDir: string;
  readonly #job: CheckpointJob;
  readonly #scrub: Scrub;
  readonly #path: string;

  // jobDir: JobStore.dir of the job; job: its run (a restart's new run has a new created_at);
  // scrub: checkpointRedactor's, or another Scrub.
  constructor(jobDir: string, job: CheckpointJob, scrub: Scrub) {
    this.jobDir = jobDir;
    this.#job = { workspace: job.workspace, ticket: job.ticket, created_at: job.created_at };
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
    return this.#change((checkpoint) => {
      const next = existing(checkpoint);
      const current = next.position.attempt === null ? undefined : next.attempts[next.position.attempt];
      if (!samePosition(positionOf(next), expectedPosition) || current?.disposition === 'active' || current?.disposition === 'completed' || next.decisions.pending !== null) {
        throw conflict();
      }
      let id = attemptId(startedAt);
      while (Object.hasOwn(next.attempts, id)) {
        id = attemptId(startedAt);
      }
      next.attempts[id] = { stepId: next.position.stepId, startedAt, usageKeys: [...new Set(usageKeys)], disposition: 'active', artifacts: [] };
      next.position.attempt = id;
      return next;
    });
  }

  // The cursor's active attempt ended without a result: interrupted, its usage settled. Only once
  // every effect it intended is proven absent (else checkpoint_conflict): an effect that ran, or may
  // have, is the recovery's to settle first.
  interruptAttempt(attempt: string, usage: Usage): Promise<WorkflowCheckpointV1> {
    return this.#change((checkpoint) => {
      const next = existing(checkpoint);
      const record = activeAttempt(next, attempt);
      requireSettled(next, attempt, 'interrupted');
      record.disposition = 'interrupted';
      settle(next, record, usage);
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
      const artifacts = [...(metadata.artifacts ?? [])];
      if (!artifacts.every(safeArtifactPath)) {
        throw malformed();
      }
      record.disposition = 'completed';
      record.artifacts = [...new Set([...record.artifacts, ...artifacts])];
      next.results[result.stepId] = scrubResult(result, this.#scrub);
      settle(next, record, usage);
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
      if (saved?.attempt === attempt && saved.reference === reference.reference) {
        return undefined;
      }
      next.sessions[reference.provider] = { ...next.sessions[reference.provider], [reference.sourceStepId]: { attempt, reference: reference.reference } };
      return next;
    });
  }

  // A decision staged under its stable ID, decided from the current position (else
  // checkpoint_conflict) with no other staged; its findings scrubbed. A wait is never staged: it
  // is decided again until the reset. Staging an applied ID again, or the staged ID with the same
  // decision, is inert; the staged ID with another decision is checkpoint_conflict.
  stageDecision(id: string, decision: WorkflowDecision): Promise<WorkflowCheckpointV1> {
    return this.#change((checkpoint, snapshot) => {
      const next = existing(checkpoint);
      if (next.decisions.applied.includes(id)) {
        return undefined;
      }
      const kept = parseDecision({ ...decision, findings: decision.findings.map((finding) => scrubFinding(finding, this.#scrub)) });
      if (id === '' || kept.kind === 'wait') {
        throw malformed();
      }
      if (next.decisions.pending?.id === id && canonical(next.decisions.pending.decision) === canonical(kept)) {
        return undefined;
      }
      if (next.decisions.pending !== null || !samePosition(kept.source, positionOf(next))) {
        throw conflict();
      }
      const target = kept.kind === 'needs_human' ? kept.at : kept.to;
      if (target !== null && !nodeIds(snapshot!).has(target)) {
        throw mismatch();
      }
      next.decisions.pending = { id, decision: kept };
      return next;
    });
  }

  // The staged decision of this ID applied: the cursor moved (a dispatch to its node, no attempt
  // yet, whatever its rule clearing the provider limit; a stop or completion stays), the counters
  // charged, the ID applied and the staging cleared, in one replacement. An applied ID is inert; another ID
  // than the staged one is checkpoint_conflict.
  applyDecision(id: string): Promise<WorkflowCheckpointV1> {
    return this.#change((checkpoint) => {
      const next = existing(checkpoint);
      if (next.decisions.applied.includes(id)) {
        return undefined;
      }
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
      const record = effectRecord(next, receipt.key, receipt.attempt);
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
      const record = effectRecord(next, key, attempt);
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

  // The state: the verified snapshot, and the checkpoint verified against it with the bytes read.
  async #read(): Promise<State> {
    const snapshot = await readVerifiedSnapshot(this.jobDir);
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
      || !nodes.has(checkpoint.position.stepId) || !Object.values(checkpoint.attempts).every((record) => nodes.has(record.stepId)) || !Object.keys(checkpoint.results).every((stepId) => nodes.has(stepId))) {
      throw mismatch();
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
      const kept = parseCheckpoint(JSON.parse(JSON.stringify(next)));
      const again = await readStateBytes(this.#path, 'checkpoint');
      if ((again === undefined) !== (state.bytes === undefined) || (again !== undefined && !again.equals(state.bytes!))) {
        throw conflict();
      }
      await writeFileAtomic(this.#path, Buffer.from(`${JSON.stringify(kept, null, 2)}\n`, 'utf8'), 0o600);
      return kept;
    });
  }
}

// Every node ID of the snapshot's workflow.
function nodeIds(snapshot: VerifiedSnapshot): Set<string> {
  return new Set(place(snapshot.payload.workflow.flow).map((placed) => placed.node.id));
}

// The checkpoint a change other than initialize needs; checkpoint_conflict without one.
function existing(checkpoint: WorkflowCheckpointV1 | undefined): WorkflowCheckpointV1 {
  if (checkpoint === undefined) {
    throw conflict();
  }
  return checkpoint;
}

// The cursor's attempt when it is this one and active; checkpoint_conflict otherwise.
function activeAttempt(checkpoint: WorkflowCheckpointV1, attempt: string): AttemptRecord {
  const record = checkpoint.position.attempt === attempt ? checkpoint.attempts[attempt] : undefined;
  if (record === undefined || record.disposition !== 'active') {
    throw conflict();
  }
  return record;
}

// Refuses (checkpoint_conflict) ending the attempt this way while an effect it intended is not
// settled as that disposition requires (effectSettled).
function requireSettled(checkpoint: WorkflowCheckpointV1, attempt: string, disposition: 'interrupted' | 'completed'): void {
  if (Object.values(checkpoint.effects).some((records) => records.some((record) => record.intent.attempt === attempt && !effectSettled(record, disposition)))) {
    throw conflict();
  }
}

// The record of an effect's intent by an attempt; checkpoint_conflict when there is none.
function effectRecord(checkpoint: WorkflowCheckpointV1, key: string, attempt: string): EffectRecord {
  const record = (Object.hasOwn(checkpoint.effects, key) ? checkpoint.effects[key]! : []).find((item) => item.intent.attempt === attempt);
  if (record === undefined) {
    throw conflict();
  }
  return record;
}
