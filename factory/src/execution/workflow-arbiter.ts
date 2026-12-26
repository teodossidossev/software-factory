// Arbitrates workflow decisions and publishes notices.
// ADR 0006, Decision modes, batches and the arbiter.
// Hold the operation lock at admission and publication. Release it during the session so the user
// can answer. A candidate cannot replace a recorded answer.
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { acceptNote } from '../accepted-findings.js';
import { FactoryError } from '../errors.js';
import { findBwrap } from '../gate.js';
import { readImplementerResult } from '../implementer-results.js';
import { type Job, now, oldRun } from '../jobs.js';
import type { LedgerEntry } from '../ledger.js';
import { notifyConfig, sendArbitrationNotice, type NotifyModeOf } from '../notify.js';
import { tryLock } from '../pid-lock.js';
import { workspaceNotifyMode } from '../registry.js';
import { readReviewerResult } from '../review-result-store.js';
import { lockPath } from '../runner.js';
import { checkpointRedactor } from '../workflow-checkpoint.js';
import type { WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import {
  abandonedAttempts, ARBITER_RULES_VERSION, arbiterAuthority, arbiterReplay, arbitrationQueue, arbiterInput, arbiterPrompt, arbiterRisks, arbiterSeat, arbitrationNotice, charge, checkCandidate, delegationProblem, findWaived, MAX_ARBITER_INPUT_BYTES, mayLaunch,
  noticeDue, noticeOutstanding, type ProofRecord, redactedReply, reopenedFix, reopensArbiterRisk, savedCandidate, stepVendor, gateItemsOf, type ArbiterFacts, triageProblem,
} from '../workflow-arbiter.js';
import { requestProved, stepWithHandler } from './workflow-last-review-triage.js';
import {
  type ArbiterReply, type ArbitrationAttemptV1, type AttemptOutcome, type DecisionRequestEntry, evidenceIntact, MAX_ARBITER_REASON, pendingRequests,
  type WorkflowArbitrationNoticeV1, type WorkflowDecisionResolution,
} from '../workflow-decision-records.js';
import { dispatchBudgetStop } from '../workflow-evaluator.js';
import { budgetOf } from '../workflow-checkpoint-budget.js';
import type { VerifiedSnapshot } from '../workflow-snapshot.js';
import type { EffectiveWorkflow } from '../workflow.js';
import { registeredCheckouts, type SessionInput, type SessionOutcome, runArbiterSession } from './workflow-agent-launch.js';
import { commandRouted, comparisonRetryFrom, latestRound } from './workflow-dispatch-adapters.js';
import { checkpointStore, contextOf, validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import { type ArbiterGrant, CLASSIC_ROUTES, DECISION_REQUESTED, type DecisionAnswer } from './workflow-decisions.js';
import { refusalProved } from './agent-holds.js';
import { guardedProof, isGuardedCause } from './workflow-guarded-decisions.js';
import { type Admit, confirmationOutstanding, freezeDecisionBatches } from './workflow-confirmation.js';

export type ArbiterResolve = (answer: DecisionAnswer, grant: ArbiterGrant) => Promise<unknown>;
export type ArbiterSession = (prompt: string, input: SessionInput) => Promise<SessionOutcome>;

// Without admit, a continuation needing native command checks cannot be confirmed automatically.
export interface ArbiterOptions {
  working?: () => boolean; // Wait for siblings before freezing.
  admit?: Admit; // Preflight without writes.
  pollMs?: number;
  jobDir?: string;
  session?: ArbiterSession;
  env?: NodeJS.ProcessEnv;
  bwrapPath?: string | undefined;
  tmpRoot?: string;
  send?: NoticeSender;
  checkouts?: () => Promise<string[]>;
}

export const sendNotice = (notifyModeOf: NotifyModeOf = workspaceNotifyMode): NoticeSender => (notice) => sendArbitrationNotice(notice, notifyConfig(), notifyModeOf);

// Send only on pending or failed channels and return their updated statuses.
export type NoticeSender = (notice: WorkflowArbitrationNoticeV1) => Promise<WorkflowArbitrationNoticeV1['channels']>;

const stale = (message: string): FactoryError => new FactoryError('invalid_state', message);
export const SIBLING_POLL_MS = 200;

// Undefined if no single vendor can be proved from all bound Implementer results.
async function implementerVendor(ports: WorkflowPorts, job: Job, checkpoint: WorkflowCheckpointV1, workflow: EffectiveWorkflow): Promise<string | undefined> {
  const dir = ports.store.jobs.dir(job.workspace, job.ticket);
  const vendors = new Set<string | undefined>();
  for (const record of Object.values(checkpoint.attempts)) {
    if (record.resultRef?.step !== 'implementer') {
      continue;
    }
    const read = await readImplementerResult(dir, record.resultRef, { evidence: true });
    vendors.add(read === undefined || read.sha256 !== record.resultRef.sha256 ? undefined : stepVendor(workflow, record.stepId));
  }
  return vendors.size === 1 ? [...vendors][0] : undefined;
}

// Judge the captured verdict only after verifying its bound result. Here clean can include nits.
async function latestClaude(ports: WorkflowPorts, job: Job): Promise<ArbiterFacts['claude']> {
  const captured = await latestRound(ports.store.jobs, job).catch(() => undefined);
  const child = captured?.round.children.claude_review;
  if (captured === undefined || !captured.complete || child?.eligibility !== 'eligible' || child.result_attempt === null || child.status === null) {
    return 'unavailable';
  }
  const read = await readReviewerResult(ports.store.jobs, job, 'claude_review', job.iteration, child.result_attempt, { evidence: true });
  if (read === undefined || read.result.attempt !== child.result_attempt.id || read.result.status !== child.status || child.status === 'fail') {
    return 'unavailable';
  }
  return child.findings.some((finding) => finding.severity === 'blocker' || finding.severity === 'major') ? 'findings' : 'clean';
}

// Unreadable proof records are omitted.
async function proofRecords(ports: WorkflowPorts, job: Job, kind: 'tests' | 'e2e'): Promise<ProofRecord[]> {
  const records: ProofRecord[] = [];
  for (let iteration = 1; iteration <= job.iteration; iteration += 1) {
    const record = await ports.store.jobs.readTests(job.workspace, job.ticket, iteration, kind).catch(() => undefined);
    if (record !== undefined) {
      records.push(record);
    }
  }
  return records;
}

// An unrouted offer would need a command edge, but none matches at this stop.
export async function gatherFacts(ports: WorkflowPorts, job: Job, checkpoint: WorkflowCheckpointV1, payload: Pick<VerifiedSnapshot['payload'], 'template_id' | 'workflow' | 'budget_fuse'>, entry: DecisionRequestEntry): Promise<{ facts: ArbiterFacts; seat: NonNullable<ReturnType<typeof arbiterSeat>> } | { hold: string }> {
  const { request } = entry;
  const { workflow } = payload;
  const { jobs } = ports.store;
  // Only the user can answer a failed hook's Stop offer.
  if (request.cause.kind === 'infrastructure' && request.cause.code === 'hook_failed') {
    return { hold: 'A failed workflow hook is the user\'s to restart or abort.' };
  }
  // For sandbox and guarded refusals, verify the refusal evidence even if no attempt started.
  const sandbox = request.cause.kind === 'infrastructure' && request.cause.code === 'sandbox_unavailable';
  const guarded = isGuardedCause(request.cause);
  if (request.origin.attempt === null && !sandbox && !guarded) {
    return { hold: 'The request has no recorded attempt.' };
  }
  const dir = jobs.dir(job.workspace, job.ticket);
  if (!(await evidenceIntact(dir, request.evidence)) || !(await refusalProved(dir, request)) || !(await guardedProof(dir, request, checkpoint))) {
    return { hold: 'The evidence the request was made on has changed.' };
  }
  // For triage, give the arbiter the verified, redacted comments and oppose the review's vendor.
  const triage = request.cause.kind === 'last_review_comments' ? await requestProved(ports, job, request) : undefined;
  const reviewStep = request.cause.kind === 'last_review_comments' ? stepWithHandler(workflow, 'last_review') : undefined;
  if (request.cause.kind === 'last_review_comments' && (triage === undefined || reviewStep === undefined)) {
    return { hold: 'The last review\'s comments or their provenance could not be verified.' };
  }
  const seat = arbiterSeat(workflow, request.category, reviewStep !== undefined ? stepVendor(workflow, reviewStep) : await implementerVendor(ports, job, checkpoint, workflow), reviewStep);
  if (seat === undefined) {
    return { hold: reviewStep !== undefined ? 'The last review\'s provenance is not one the other vendor can arbitrate.' : 'The Implementer\'s provenance is ambiguous, mixed, incomplete or unavailable.' };
  }
  const ledger = await jobs.readLedger(job.workspace, job.ticket).catch(() => [] as LedgerEntry[]);
  const gate = await jobs.readGate(job.workspace, job.ticket, job.iteration).catch(() => undefined);
  const workspace = await ports.settings.resolve?.(job.workspace).catch(() => undefined);
  const e2e = await proofRecords(ports, job, 'e2e');
  const context = contextOf(checkpoint, Date.now(), budgetOf({ payload }));
  // Guarded Retry runs its own handler and needs no matching command edge.
  const routes = guarded ? [] : request.offers.flatMap(({ handler }) => (Object.hasOwn(CLASSIC_ROUTES, handler) && CLASSIC_ROUTES[handler]!.stops.includes(request.stop_code) ? [{ handler, kind: CLASSIC_ROUTES[handler]!.kind }] : []));
  // Evaluate comparison Retry with the projected result the command will use.
  const routed = await Promise.all(routes.map(async ({ handler, kind }) => ({ handler, routed: commandRouted(payload, checkpoint, kind, request.stop_code, context, await comparisonRetryFrom(dir, job, checkpoint, workflow, kind, request.stop_code)) })));
  const facts: ArbiterFacts = {
    unrouted: routed.filter((each) => !each.routed).map(({ handler }) => handler),
    entry, waived: findWaived(request, ledger, gate, job.iteration), claude: await latestClaude(ports, job), ledger,
    tests: await proofRecords(ports, job, 'tests'), e2e: workspace?.e2eCommand !== undefined || e2e.length > 0 ? e2e : undefined,
    ...(triage !== undefined ? { triage: { iteration: triage.iteration, comments: triage.comments } } : {}),
  };
  return { facts, seat };
}

type Admission = { entry: DecisionRequestEntry; attempt: ArbitrationAttemptV1; launch?: { prompt: string; input: Omit<SessionInput, 'signal' | 'current'> } };
type Admitted = Admission | 'none' | 'held' | AttemptOutcome;

export class WorkflowArbiter {
  readonly #ports: WorkflowPorts;
  readonly #options: ArbiterOptions;
  readonly #controllers = new Set<AbortController>();
  readonly #inFlight = new Set<string>();
  // Keyed by request and attempt number to prevent repeats within a kick.
  readonly #handled = new Set<string>();
  readonly #looked = new Set<string>();
  #running: Promise<void> | undefined;
  #again = false;
  #stopped = false;

  constructor(ports: WorkflowPorts, options: ArbiterOptions = {}) {
    this.#ports = ports;
    this.#options = options;
  }

  get jobDir(): string | undefined {
    return this.#options.jobDir;
  }

  get busy(): boolean {
    return this.#running !== undefined;
  }

  cancel(): void {
    this.#stopped = true;
    for (const controller of this.#controllers) {
      controller.abort();
    }
  }

  // A kick during arbitration schedules another pass. Logs arbitration, notice and freeze errors.
  kick(job: () => Promise<Job | undefined>, resolve: ArbiterResolve): void {
    if (this.#stopped) {
      return;
    }
    if (this.#running !== undefined) {
      this.#again = true;
      return;
    }
    this.#handled.clear();
    this.#looked.clear();
    this.#running = (async () => {
      do {
        let current: Job | undefined;
        do {
          this.#again = false;
          current = await job();
          if (current !== undefined) {
            const before = this.#handled.size;
            await this.arbitrate(current, resolve).catch((error: unknown) => console.error(error));
            await this.finishNotices(current).catch((error: unknown) => console.error(error));
            this.#again ||= this.#handled.size > before;
          }
        } while (this.#again && !this.#stopped);
        // Wait for siblings that may stage requests before freezing the batch.
        if (await this.#siblingsEnded()) {
          this.#again = true;
          continue;
        }
        const settled = current;
        await (settled === undefined || this.#stopped ? undefined : this.#ports.locks.locked(() => this.#freeze(settled)).catch((error: unknown) => console.error(error)));
      } while (this.#again && !this.#stopped);
    })().finally(() => (this.#running = undefined));
  }

  // Recheck the queue under the lock. A sibling may have staged a request before its kick arrived.
  // Mark unseen requests so each can defer the freeze once.
  // Skip working() here. It counts this operation lock as runner work.
  async #freeze(job: Job): Promise<void> {
    const recovery = await validateRecovery(this.#ports, job).catch(() => undefined);
    const queue = recovery?.checkpoint === undefined ? [] : arbitrationQueue(recovery.checkpoint, recovery.snapshot.payload.workflow, job.workspace);
    const unseen = queue.filter((entry) => !this.#looked.has(entry.request.id));
    unseen.forEach((entry) => this.#looked.add(entry.request.id));
    if (this.#again || unseen.length > 0) {
      this.#again = true;
      return;
    }
    await freezeDecisionBatches(this.#ports, job, this.#options.admit);
  }

  // True if there was sibling work to wait for, even when cancellation ends the wait.
  async #siblingsEnded(): Promise<boolean> {
    const working = this.#options.working;
    if (working === undefined || !working() || this.#stopped) {
      return false;
    }
    while (working() && !this.#stopped) {
      await new Promise((resolve) => setTimeout(resolve, this.#options.pollMs ?? SIBLING_POLL_MS));
    }
    return true;
  }

  async settled(): Promise<void> {
    await this.#running;
  }

  async arbitrate(given: Job, resolve: ArbiterResolve): Promise<AttemptOutcome | 'none' | 'held'> {
    const { locks } = this.#ports;
    const admitted = await locks.locked(() => this.#admit(given));
    if (typeof admitted === 'string') {
      return admitted;
    }
    const { entry, attempt, launch } = admitted;
    this.#handled.add(`${entry.request.id}#${attempt.n}`);
    if (launch === undefined) {
      return this.#publish(given, entry, attempt, resolve);
    }
    const controller = new AbortController();
    this.#controllers.add(controller);
    // Cancellation may arrive during admission. Pass an aborted signal so no provider starts.
    if (this.#stopped) {
      controller.abort();
    }
    this.#inFlight.add(entry.request.id);
    let outcome: SessionOutcome;
    try {
      outcome = await (this.#options.session ?? runArbiterSession)(launch.prompt, { ...launch.input, signal: controller.signal, current: () => !controller.signal.aborted });
    } finally {
      this.#controllers.delete(controller);
      this.#inFlight.delete(entry.request.id);
    }
    const saved = await locks.locked(() => this.#save(given, entry.request.id, attempt.n, outcome));
    return saved?.outcome === 'candidate' ? this.#publish(given, entry, saved, resolve) : saved?.outcome ?? 'none';
  }

  // Hold the operation lock. A saved candidate can publish without a new launch.
  async #admit(given: Job): Promise<Admitted> {
    const ports = this.#ports;
    const job = await ports.store.jobs.read(given.workspace, given.ticket);
    if (job === undefined || job.created_at !== given.created_at || oldRun(job) || job.state !== 'needs_human' || job.error?.code !== DECISION_REQUESTED) {
      return 'none';
    }
    const { snapshot, store, checkpoint: found } = await validateRecovery(ports, job);
    if (found === undefined) {
      return 'none';
    }
    // Interrupt abandoned attempts and mark their usage unknown before checking for another.
    const checkpoint = abandonedAttempts(found, this.#inFlight).length === 0 ? found : await store.amend((next) => {
      for (const kept of abandonedAttempts(next, this.#inFlight).map((id) => next.arbitrations![id]!.attempts.at(-1)!)) {
        Object.assign(kept, { outcome: 'interrupted', ended_at: now(), reason: 'The runner ended while the arbiter worked.', usage: null });
        charge(next, kept.receipt.vendor, null);
      }
      return true;
    });
    // Resume a consumed arbiter answer whose continuation was interrupted, once per kick.
    const replay = arbiterReplay(checkpoint);
    if (replay !== undefined) {
      return replay.attempt === undefined || this.#handled.has(`${replay.entry.request.id}#${replay.attempt.n}`) ? 'held' : { entry: replay.entry, attempt: replay.attempt };
    }
    if (pendingRequests(checkpoint.decision_requests).length === 0) {
      return 'none';
    }
    for (const entry of arbitrationQueue(checkpoint, snapshot.payload.workflow, job.workspace)) {
      const admitted = await this.#admitEntry(job, { snapshot, store, checkpoint }, entry);
      if (admitted !== 'held') {
        return admitted;
      }
    }
    return 'held';
  }

  async #admitEntry(job: Job, recovery: Pick<Awaited<ReturnType<typeof validateRecovery>>, 'snapshot' | 'store'> & { checkpoint: WorkflowCheckpointV1 }, entry: DecisionRequestEntry): Promise<Admitted> {
    const ports = this.#ports;
    const { snapshot, store, checkpoint } = recovery;
    const workflow = snapshot.payload.workflow;
    const id = entry.request.id;
    this.#looked.add(id);
    const saved = savedCandidate(checkpoint.arbitrations?.[id]);
    if (saved !== undefined) {
      return this.#handled.has(`${id}#${saved.n}`) ? 'held' : { entry, attempt: saved };
    }
    if (!mayLaunch(checkpoint.arbitrations?.[id]) || dispatchBudgetStop(workflow, checkpoint.usage, budgetOf(snapshot)) !== undefined) {
      return 'held';
    }
    const gathered = await gatherFacts(ports, job, checkpoint, snapshot.payload, entry);
    if ('hold' in gathered) {
      return 'held';
    }
    const { facts, seat } = gathered;
    if (((entry.request.category === 'cap_reached' || entry.request.category === 'simplify_offered') && delegationProblem(facts) !== undefined) || (entry.request.category === 'last_review_comments' && triageProblem(facts) !== undefined)) {
      return 'held';
    }
    const config = ports.settings.config;
    const values: Readonly<Record<string, string | undefined>> = { SF_MODEL: config.model, SF_REVIEW_MODEL: config.reviewModel, SF_REVIEW_EFFORT: config.reviewEffort, SF_CODEX_MODEL: config.codexModel, SF_CODEX_EFFORT: config.codexEffort };
    const setting = (name: string | undefined): string | undefined => (name === undefined || !Object.hasOwn(values, name) ? undefined : values[name]);
    const model = setting(seat.settings.model);
    const effort = setting(seat.settings.effort) ?? (seat.vendor === 'claude' ? 'high' : undefined);
    const input = arbiterInput(facts, job.ticket);
    const attempt: ArbitrationAttemptV1 = {
      n: (checkpoint.arbitrations?.[id]?.attempts.length ?? 0) + 1, version: ARBITER_RULES_VERSION,
      receipt: { created_at: job.created_at, request_id: id, snapshot_digest: snapshot.digest, head: entry.head, vendor: seat.vendor },
      model: model ?? null, effort: effort ?? null, started_at: now(), ended_at: null, outcome: 'running', candidate: null, reason: '', usage: null, resolution: null,
    };
    // Read the registry before reserving an attempt. The sandbox must hide every checkout.
    const checkouts = await (this.#options.checkouts ?? (() => registeredCheckouts(this.#options.env)))();
    const oversize = input.bytes > MAX_ARBITER_INPUT_BYTES;
    let barred = false;
    await store.amend((next) => {
      // Usage may have reached a cap while the arbiter prepared its input.
      barred = !oversize && dispatchBudgetStop(workflow, next.usage, budgetOf(snapshot)) !== undefined;
      if (barred) {
        return false;
      }
      next.arbitrations = { ...next.arbitrations, [id]: { schema_version: 1, request_id: id, attempts: [...(next.arbitrations?.[id]?.attempts ?? []), oversize
        ? { ...attempt, ended_at: attempt.started_at, outcome: 'refused', reason: `The arbiter's input is ${input.bytes} bytes, over ${MAX_ARBITER_INPUT_BYTES}.`, usage: seat.vendor === 'claude' ? { claude_usd: 0 } : { codex_tokens: 0 } }
        : attempt] } };
      return true;
    });
    if (barred) {
      return 'held';
    }
    if (oversize) {
      this.#handled.add(`${id}#${attempt.n}`);
      return 'refused';
    }
    const executable = seat.vendor === 'claude' ? config.claudePath : config.gate.on ? config.gate.codexPath : undefined;
    const env = this.#options.env ?? process.env;
    return {
      entry, attempt,
      launch: {
        prompt: arbiterPrompt(input.text),
        input: {
          vendor: seat.vendor, executable, bwrapPath: 'bwrapPath' in this.#options ? this.#options.bwrapPath : findBwrap(env), model, effort, env,
          hide: [...(job.worktree === null ? [] : [job.worktree]), config.stateDir, config.worktreeRoot, ...checkouts], tmpRoot: this.#options.tmpRoot ?? tmpdir(),
        },
      },
    };
  }

  // Save the redacted reply and charge its usage together. Null usage marks the total incomplete.
  // Undefined means no running attempt could be verified for this request and run.
  async #save(given: Job, requestId: string, n: number, outcome: SessionOutcome): Promise<ArbitrationAttemptV1 | undefined> {
    const ports = this.#ports;
    const job = await ports.store.jobs.read(given.workspace, given.ticket);
    if (job === undefined || job.created_at !== given.created_at) {
      return undefined;
    }
    const { snapshot, store, checkpoint } = await validateRecovery(ports, job).catch(() => ({ snapshot: undefined, store: undefined, checkpoint: undefined }));
    const attempt = checkpoint?.arbitrations?.[requestId]?.attempts[n - 1];
    const entry = checkpoint?.decision_requests?.[requestId];
    if (snapshot === undefined || store === undefined || checkpoint === undefined || attempt?.outcome !== 'running' || entry === undefined) {
      return undefined;
    }
    const scrub = await checkpointRedactor({ worktree: job.worktree ?? '', stateDir: ports.settings.config.stateDir });
    const text = (value: string): string => scrub.freeText(value).slice(0, MAX_ARBITER_REASON);
    let result: AttemptOutcome;
    let reason: string;
    let candidate: ArbiterReply | null = null;
    if (!outcome.ok) {
      result = outcome.code === 'timeout' ? 'timeout' : outcome.code === 'cancelled' ? 'interrupted' : outcome.code === 'invalid' ? 'invalid' : 'refused';
      reason = text(`${outcome.code}: ${outcome.message}`);
    } else {
      candidate = redactedReply(outcome.reply, (value) => scrub.freeText(value));
      const workflow = snapshot.payload.workflow;
      const current = entry.consumed === null && entry.head === attempt.receipt.head && job.state === 'needs_human' && job.error?.code === DECISION_REQUESTED && checkpoint.snapshot_digest === attempt.receipt.snapshot_digest;
      const gathered = current ? await gatherFacts(ports, job, checkpoint, snapshot.payload, entry) : undefined;
      const checked = gathered === undefined || 'hold' in gathered ? undefined : checkCandidate(workflow, gathered.facts, outcome.reply);
      const authority = arbiterAuthority(workflow, entry.request, job.workspace);
      if (outcome.reply.decision === 'decline') {
        [result, reason] = ['declined', candidate.reason];
      } else if (!current || gathered === undefined || 'hold' in gathered) {
        [result, reason] = ['stale', gathered !== undefined && 'hold' in gathered ? gathered.hold : 'The request was answered or changed while the arbiter worked.'];
      } else if (!checked!.ok) {
        [result, reason] = ['held', checked!.reason];
      } else {
        [result, reason] = [authority === 'resolve' ? 'candidate' : authority === 'propose' ? 'proposed' : 'held', candidate.reason];
      }
    }
    const kept = await store.amend((next) => {
      const each = next.arbitrations![requestId]!.attempts[n - 1]!;
      Object.assign(each, { ended_at: now(), outcome: result, reason: text(reason), candidate, usage: outcome.usage });
      charge(next, each.receipt.vendor, outcome.usage);
      return true;
    });
    return kept.arbitrations?.[requestId]?.attempts[n - 1];
  }

  async #publish(given: Job, entry: DecisionRequestEntry, attempt: ArbitrationAttemptV1, resolve: ArbiterResolve): Promise<AttemptOutcome | 'held'> {
    const ports = this.#ports;
    const reply = attempt.candidate!;
    const id = entry.request.id;
    const recorded = attempt.outcome === 'resolved' ? entry.resolutions.find((each) => each.id === attempt.resolution) : undefined;
    const grant: ArbiterGrant = {
      recheck: async (job, current) => {
        const { snapshot, checkpoint } = await validateRecovery(ports, job);
        const kept = checkpoint?.arbitrations?.[id]?.attempts[attempt.n - 1];
        if (current.consumed !== null && kept?.outcome === 'resolved' && current.consumed === kept.resolution && !current.continued) {
          return;
        }
        // A recorded answer takes precedence even while it waits for answers from sibling requests.
        if (kept?.outcome !== 'candidate' || current.consumed !== null || current.head !== null || current.head !== attempt.receipt.head || checkpoint!.snapshot_digest !== attempt.receipt.snapshot_digest) {
          throw stale('The arbiter\'s candidate no longer answers the request\'s current head.');
        }
        const workflow = snapshot.payload.workflow;
        const gathered = await gatherFacts(ports, job, checkpoint!, snapshot.payload, current);
        const checked = 'hold' in gathered ? { ok: false as const, reason: gathered.hold } : checkCandidate(workflow, gathered.facts, reply);
        if (!checked.ok || arbiterAuthority(workflow, current.request, job.workspace) !== 'resolve') {
          throw new FactoryError('decision_authority_required', checked.ok ? 'The arbiter may no longer resolve this request.' : checked.reason);
        }
      },
      // Commit the attempt and notice with the resolution so recovery can finish them together.
      alongside: (next: WorkflowCheckpointV1, resolution: WorkflowDecisionResolution) => {
        const kept = next.arbitrations?.[id]?.attempts[attempt.n - 1];
        if (kept !== undefined && resolution.actor === 'arbiter') {
          Object.assign(kept, { outcome: 'resolved', resolution: resolution.id });
          next.arbitration_notices = { ...next.arbitration_notices, [resolution.id]: arbitrationNotice(entry.request, resolution, reply.reason, given.iteration) };
        }
      },
    };
    const answer: DecisionAnswer = recorded === undefined
      ? { request: id, head: attempt.receipt.head, action: reply.action!, payload: reply.payload, reason: reply.reason, actor: 'arbiter' }
      : { request: id, head: recorded.prior_head, action: recorded.action, payload: recorded.payload, reason: recorded.reason, actor: 'arbiter' };
    try {
      await resolve(answer, grant);
    } catch (error) {
      const reason = error instanceof FactoryError ? error.message : 'The arbiter\'s answer could not be carried out.';
      if (!(error instanceof FactoryError)) {
        console.error(error);
      }
      await ports.locks.locked(async () => {
        const job = await ports.store.jobs.read(given.workspace, given.ticket);
        const store = job === undefined || job.created_at !== given.created_at ? undefined : await checkpointStore(ports, job);
        await store?.amend((next) => {
          const kept = next.arbitrations?.[id]?.attempts[attempt.n - 1];
          // A held attempt cannot replay automatically. The user can retry its consumed answer.
          if (kept?.outcome !== 'candidate' && kept?.outcome !== 'resolved') {
            return false;
          }
          Object.assign(kept, { outcome: 'held', reason: reason.slice(0, MAX_ARBITER_REASON) });
          return true;
        }).catch((failure: unknown) => console.error(failure));
      });
      return 'held';
    }
    return 'resolved';
  }

  finishNotices(given: Job): Promise<void> {
    return this.#ports.locks.locked(() => finishNotices(this.#ports, given, this.#options.send ?? sendNotice()));
  }
}

// Hold the runner lock. A consumed Accept may need risk attribution before it finishes.
export async function finishNotices(ports: WorkflowPorts, given: Job, send: NoticeSender): Promise<void> {
  const job = (await ports.store.jobs.read(given.workspace, given.ticket)) ?? given;
  const store = await checkpointStore(ports, job);
  const checkpoint = await store.load();
  for (const notice of Object.values(checkpoint?.arbitration_notices ?? {})) {
    const entry = checkpoint?.decision_requests?.[notice.request_id];
    if (noticeOutstanding(notice) && entry?.consumed === notice.resolution_id) {
      await finishNotice(ports, job, store, checkpoint!, notice, send, entry.continued);
    }
  }
}

// Attribute risks written by a partial Accept to the arbiter so the ledger credits the right actor.
// After completion, record the remaining risks and append the event before marking it appended.
// Recovery can find an already appended event by resolution ID.
async function finishNotice(ports: WorkflowPorts, job: Job, store: Awaited<ReturnType<typeof checkpointStore>>, checkpoint: WorkflowCheckpointV1, notice: WorkflowArbitrationNoticeV1, send: NoticeSender, continued: boolean): Promise<void> {
  const { jobs } = ports.store;
  const entry = checkpoint.decision_requests![notice.request_id]!;
  const handler = entry.request.offers.find((offer) => offer.action === notice.action)?.handler;
  if (notice.event === 'pending') {
    let ledgerIds: Record<string, string> = notice.ledger_ids ?? {};
    if (handler === 'accept' && notice.waived_ids.length > 0) {
      const attempt = checkpoint.arbitrations?.[notice.request_id]?.attempts.find((each) => each.resolution === notice.resolution_id);
      const reasons = new Map((attempt?.candidate?.assessments ?? []).map((each) => [each.id, each.reason]));
      const iteration = notice.iteration;
      // Let an unreadable ledger fail here so recovery retries without overwriting its contents.
      const ledger = await jobs.readLedger(job.workspace, job.ticket);
      const gate = await jobs.readGate(job.workspace, job.ticket, iteration).catch(() => undefined);
      const code = entry.request.cause.kind === 'cap' ? entry.request.cause.code : 'accept';
      const marked = arbiterRisks({ ledger, waivedIds: notice.waived_ids, gateItems: gateItemsOf(gate), iteration, reasons, resolution: notice.resolution_id, note: acceptNote(code, iteration), at: notice.at, written: !continued });
      if (JSON.stringify(marked.ledger) !== JSON.stringify(ledger)) {
        await jobs.writeLedger(job.workspace, job.ticket, marked.ledger);
      }
      ledgerIds = Object.fromEntries(marked.ids);
    }
    if (!continued) {
      return;
    }
    const log = await readFile(jobs.eventsPath(job.workspace, job.ticket), 'utf8').catch(() => '');
    if (!log.split('\n').some((line) => line.includes('"type":"workflow_arbitration"') && line.includes(`"resolution_id":"${notice.resolution_id}"`))) {
      await jobs.appendEvent(job.workspace, job.ticket, {
        ts: notice.at, iteration: notice.iteration, type: 'workflow_arbitration', resolution_id: notice.resolution_id, request_id: notice.request_id, category: notice.category, action: notice.action,
        waived_ids: notice.waived_ids, ledger_ids: ledgerIds, reason: notice.reason,
      });
    }
    await store.amend((next) => {
      const kept = next.arbitration_notices?.[notice.resolution_id];
      if (kept === undefined) {
        return false;
      }
      Object.assign(kept, { event: 'appended', ledger_ids: ledgerIds });
      return true;
    });
    notice = { ...notice, event: 'appended', ledger_ids: ledgerIds };
  }
  if (!continued) {
    return;
  }
  const channels = await send(notice);
  // A crash before these statuses are saved can repeat delivery.
  await store.amend((next) => {
    const kept = next.arbitration_notices?.[notice.resolution_id];
    if (kept === undefined || JSON.stringify(kept.channels) === JSON.stringify(channels)) {
      return false;
    }
    kept.channels = channels;
    return true;
  });
}

export { reopensArbiterRisk };
export async function fixReopened(turns: { fix(job: Job, content: string, options: { ledger: LedgerEntry[]; fromStop: boolean; byUser: boolean }, note: { by: { command: 'settle'; actor: 'user' } }): Promise<unknown> }, ports: Pick<WorkflowPorts, 'store'>, job: Job, ledger: LedgerEntry[], id: string): Promise<Job['state']> {
  const fix = reopenedFix(ledger, job.iteration, id);
  await turns.fix(job, fix.content, { ledger: fix.ledger, fromStop: true, byUser: true }, { by: { command: 'settle', actor: 'user' } });
  return (await ports.store.job(job.workspace, job.ticket)).state;
}

// Take the runner lock before repairing notices. Never throws. Logs failures for a later retry.
export async function recoverArbitrationNotices(ports: WorkflowPorts, job: Job, send: NoticeSender = sendNotice()): Promise<void> {
  try {
    const store = await checkpointStore(ports, job);
    const checkpoint = await store.load().catch(() => undefined);
    if (!noticeDue(checkpoint)) {
      return;
    }
    const taken = await tryLock(lockPath(ports.store.jobs.dir(job.workspace, job.ticket)));
    if (!('held' in taken)) {
      return;
    }
    try {
      await finishNotices(ports, job, send);
    } finally {
      await taken.held.release();
    }
  } catch (error) {
    console.error(error);
  }
}

// Check only unowned workflow jobs. Invalid recovery data gives false.
// A budget cap blocks new attempts. Saved candidates, abandoned attempts and confirmations
// can still need a runner.
export async function arbitrationOutstanding(ports: WorkflowPorts, job: Job): Promise<boolean> {
  const recovery = job.state !== 'needs_human' ? undefined : await validateRecovery(ports, job).catch(() => undefined);
  if (recovery?.checkpoint === undefined) {
    return false;
  }
  if (job.error?.code === DECISION_REQUESTED && abandonedAttempts(recovery.checkpoint).length > 0) {
    return true;
  }
  const replay = arbiterReplay(recovery.checkpoint);
  if (replay !== undefined) {
    return replay.attempt !== undefined && (job.error?.code === DECISION_REQUESTED || job.error?.code === replay.entry.request.stop_code);
  }
  if (job.error?.code !== DECISION_REQUESTED) {
    return false;
  }
  const { checkpoint } = recovery;
  const workflow = recovery.snapshot.payload.workflow;
  const budget = dispatchBudgetStop(workflow, checkpoint.usage, budgetOf(recovery.snapshot)) === undefined;
  return arbitrationQueue(checkpoint, workflow, job.workspace).some((entry) => {
    const record = checkpoint.arbitrations?.[entry.request.id];
    return savedCandidate(record) !== undefined || (mayLaunch(record) && budget);
  }) || (await confirmationOutstanding(ports, job));
}
