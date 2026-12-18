// The workflow arbiter in a job's runner (ADR 0006, decision modes; the rules: src/workflow-arbiter.ts;
// the session: src/execution/workflow-agent-launch.ts). src/execution/workflow-dispatch.ts kicks it
// after a decision request is staged (its stop then published under the lock the arbiter waits for)
// and after each recovery of the job, on the workflow engine (Core.engine); the runner is not idle
// while it works, and its stop cancels it. A kick goes through the run's pending requests in turn
// (arbitrationQueue: urgent first, each in request-ID order; resolve only for the first), one attempt
// at a time, until none has arbitration left; then it waits while the runner's other work runs (a
// sibling step may stage another request: looked at again after it), and the run's decision batches
// are frozen (src/execution/workflow-confirmation.ts's freezeDecisionBatches) under the lock, unless a
// kick or a request not looked at came meanwhile (#freeze): it looks again first.
//
// Admission, under the operation lock: the job at its decision stop, the first request in turn with
// arbitration left (arbitrationQueue: an authority of resolve or propose), the evidence the
// request was made on intact, a recorded attempt as its origin, a complete set of waived findings,
// the Implementer's provenance (the vendor of every Implementer result of the checkpoint, each read
// back verified, one vendor that is the frozen executor of implement and fix: the arbiter is the
// other; mixed, ambiguous, incomplete or unavailable holds), for a delegated Accept or Skip the
// latest Claude review clean or nit-only and no failed proof, the input at most
// MAX_ARBITER_INPUT_BYTES (else an attempt refused at no cost), and dispatchBudgetStop clear. The last
// review's triage takes the verified, redacted comments (requestProved) and opposes the accepted
// review's frozen executor (its seat); without a change request among them it holds. Before all of it,
// every attempt a runner that ended left running is interrupted (abandonedAttempts, its usage unknown).
// An attempt that left a saved candidate is published without a new launch. Another attempt only while mayLaunch allows it.
//
// The attempt is reserved in the checkpoint (outcome running, bound to the run, request, snapshot,
// head and vendor), the lock is released while the provider works, and its end is saved once under
// the lock with its version, times, outcome, redacted reason and candidate and its usage, the usage
// charged to the checkpoint's totals in the same write (null: the vendor's total incomplete): a reply
// whose request was answered meanwhile, whose head, run or evidence changed, or after a Reset, is
// stale; one the rules refuse is held; propose keeps it as a proposal (sf decision list); resolve
// keeps it as a candidate and publishes it: resolveDecision with the arbiter's grant (its facts,
// payload, authority and head checked again under the lock; the resolution, the attempt resolved and
// its WorkflowArbitrationNoticeV1 in one write), carried out by the dispatch, an Accept, Skip or
// Retry through the workflow's own command edge, never pinned to classic (its gates and quality floor
// hold delivery): one it routes by no edge is held at the save, unconsumed. The user's answer always wins.
//
// The notice is finished (finishNotice): once the resolution is consumed, the risks an Accept's
// classic continuation has already written are attributed to the arbiter (so a continuation that
// fails later leaves none recorded as the user's); once the continuation ran, every waived finding is
// recorded in the ledger as a risk the arbiter accepted (arbiterRisks), the workflow_arbitration
// event appended once per resolution with each waived ID's ledger entry, then its notification on the
// channels still due, each channel's status saved. sf serve's start finishes what a runner left
// (recoverArbitrationNotices), under the job's runner lock it takes.
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { acceptNote } from '../accepted-findings.js';
import { FactoryError } from '../errors.js';
import { findBwrap } from '../gate.js';
import { readImplementerResult } from '../implementer-results.js';
import { type Job, now } from '../jobs.js';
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
import { jobEngine, runEngine } from './workflow-dispatch.js';
import { checkpointStore, contextOf, validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import { type ArbiterGrant, CLASSIC_ROUTES, DECISION_REQUESTED, type DecisionAnswer } from './workflow-decisions.js';
import { refusalProved } from './agent-holds.js';
import { guardedProof, isGuardedCause } from './workflow-guarded-decisions.js';
import { type Admit, confirmationOutstanding, freezeDecisionBatches } from './workflow-confirmation.js';

// How the arbiter's resolution is carried out: the dispatch's resolution with the grant, then the
// continuation (a classic route's native command among them).
export type ArbiterResolve = (answer: DecisionAnswer, grant: ArbiterGrant) => Promise<unknown>;
export type ArbiterSession = (prompt: string, input: SessionInput) => Promise<SessionOutcome>;

// What the arbiter runs with beside the ports: the runner's job folder (a request staged there kicks
// it), the session (runArbiterSession by default), the host's environment, the bwrap executable, the
// scratch root, the notification's sender, and the checkouts the session hides (every registered
// workspace's by default; a registry that cannot be read refuses the launch). working: whether the
// runner's other work runs now (a sibling step that may still stage a request: the run's batches are
// frozen only once it ended), looked at every pollMs (SIBLING_POLL_MS by default); none: never.
// admit: the native command's checks the freeze's preflight runs, without writes (src/execution.ts:
// Retry by MrPart.admitRetry, Accept by ReviewsPart.admitAccept, Go on with the projected ledger by
// TurnsPart.admitGoOn, the Fix after the triage by TurnsPart.admitFix, any other command by
// ControlPart.checkRequest; none: a continuation off the workflow is unproved, its batch frozen manual).
export interface ArbiterOptions {
  working?: () => boolean;
  admit?: Admit;
  pollMs?: number;
  jobDir?: string;
  session?: ArbiterSession;
  env?: NodeJS.ProcessEnv;
  bwrapPath?: string | undefined;
  tmpRoot?: string;
  send?: NoticeSender;
  checkouts?: () => Promise<string[]>;
}

// The default sender: the configured channels, as the workspace's notify setting has them.
export const sendNotice = (notifyModeOf: NotifyModeOf = workspaceNotifyMode): NoticeSender => (notice) => sendArbitrationNotice(notice, notifyConfig(), notifyModeOf);

// What sends a notice on its channels still due: each channel's status after it.
export type NoticeSender = (notice: WorkflowArbitrationNoticeV1) => Promise<WorkflowArbitrationNoticeV1['channels']>;

const stale = (message: string): FactoryError => new FactoryError('invalid_state', message);
export const SIBLING_POLL_MS = 200;

// The Implementer's vendor, from every Implementer result of the checkpoint read back verified and
// the frozen executor of its step: one vendor, else undefined (none, unreadable, or mixed).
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

// The latest Claude review of the job's iteration: its round's capture (latestRound), the Claude child
// eligible with its result read back verified, a status that is not fail and no blocker or major
// finding kept: clean; a verdict with one: findings; anything else: unavailable.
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

// The records of a check kind across the job's iterations (those that read).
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

// The facts of a request (src/workflow-arbiter.ts's ArbiterFacts; unrouted: a classic-route offer the
// workflow routes by no edge, commandRouted) and the arbiter's seat, or why the request holds for the user.
export async function gatherFacts(ports: WorkflowPorts, job: Job, checkpoint: WorkflowCheckpointV1, payload: Pick<VerifiedSnapshot['payload'], 'template_id' | 'workflow' | 'budget_fuse'>, entry: DecisionRequestEntry): Promise<{ facts: ArbiterFacts; seat: NonNullable<ReturnType<typeof arbiterSeat>> } | { hold: string }> {
  const { request } = entry;
  const { workflow } = payload;
  const { jobs } = ports.store;
  // A failed hook offers Stop alone, which only the user takes: nothing for the arbiter to launch.
  if (request.cause.kind === 'infrastructure' && request.cause.code === 'hook_failed') {
    return { hold: 'A failed workflow hook is the user\'s to restart or abort.' };
  }
  // A workflow agent's prelaunch sandbox refusal, and a guarded command's or builtin's prelaunch
  // refusal, may have no attempt: its own refusal record proves it (refusalProved, guardedProof with
  // the checkpoint's proof that nothing started; here at admission and at each settlement's recheck alike).
  const sandbox = request.cause.kind === 'infrastructure' && request.cause.code === 'sandbox_unavailable';
  const guarded = isGuardedCause(request.cause);
  if (request.origin.attempt === null && !sandbox && !guarded) {
    return { hold: 'The request has no recorded attempt.' };
  }
  const dir = jobs.dir(job.workspace, job.ticket);
  if (!(await evidenceIntact(dir, request.evidence)) || !(await refusalProved(dir, request)) || !(await guardedProof(dir, request, checkpoint))) {
    return { hold: 'The evidence the request was made on has changed.' };
  }
  // The last review's triage: its verified, redacted comments, and the accepted review's frozen executor as the provenance the seat opposes.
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
  // A guarded Retry is carried out by the guarded Retry (workflow-guarded-retry.ts), never by a command edge.
  const routes = guarded ? [] : request.offers.flatMap(({ handler }) => (Object.hasOwn(CLASSIC_ROUTES, handler) && CLASSIC_ROUTES[handler]!.stops.includes(request.stop_code) ? [{ handler, kind: CLASSIC_ROUTES[handler]!.kind }] : []));
  // A route is admitted as WorkflowRecovery.command evaluates it, an inconclusive E2E comparison's Retry on its projected result included.
  const routed = await Promise.all(routes.map(async ({ handler, kind }) => ({ handler, routed: commandRouted(payload, checkpoint, kind, request.stop_code, context, await comparisonRetryFrom(dir, job, checkpoint, workflow, kind, request.stop_code)) })));
  const facts: ArbiterFacts = {
    unrouted: routed.filter((each) => !each.routed).map(({ handler }) => handler),
    entry, waived: findWaived(request, ledger, gate, job.iteration), claude: await latestClaude(ports, job), ledger,
    tests: await proofRecords(ports, job, 'tests'), e2e: workspace?.e2eCommand !== undefined || e2e.length > 0 ? e2e : undefined,
    ...(triage !== undefined ? { triage: { iteration: triage.iteration, comments: triage.comments } } : {}),
  };
  return { facts, seat };
}

// An admission: the request, its attempt and, for a new one, its launch; else what happened instead.
type Admission = { entry: DecisionRequestEntry; attempt: ArbitrationAttemptV1; launch?: { prompt: string; input: Omit<SessionInput, 'signal' | 'current'> } };
type Admitted = Admission | 'none' | 'held' | AttemptOutcome;

// The runner's arbiter (the file's header). One arbitration at a time per runner; a kick while one
// runs makes it look again once it ends.
export class WorkflowArbiter {
  readonly #ports: WorkflowPorts;
  readonly #options: ArbiterOptions;
  readonly #controllers = new Set<AbortController>();
  // The requests whose attempt this process runs now.
  readonly #inFlight = new Set<string>();
  // The attempts (<request>#<n>) this kick made or published: none twice.
  readonly #handled = new Set<string>();
  // The requests this kick looked at for arbitration (#admitEntry, or sent back to it by #freeze).
  readonly #looked = new Set<string>();
  #running: Promise<void> | undefined;
  #again = false;
  #stopped = false;

  constructor(ports: WorkflowPorts, options: ArbiterOptions = {}) {
    this.#ports = ports;
    this.#options = options;
  }

  // The runner's job folder, when it was given.
  get jobDir(): string | undefined {
    return this.#options.jobDir;
  }

  // An arbitration runs (the runner is not idle).
  get busy(): boolean {
    return this.#running !== undefined;
  }

  // Cancels every session in flight and starts none after (the runner's stop): their attempts end
  // interrupted.
  cancel(): void {
    this.#stopped = true;
    for (const controller of this.#controllers) {
      controller.abort();
    }
  }

  // Starts an arbitration of the runner's job unless one runs (then it looks again after it) or the
  // runner stops. Never throws: a failure is logged.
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
            // An attempt was made or published: the next request's turn (arbitrationQueue).
            this.#again ||= this.#handled.size > before;
          }
        } while (this.#again && !this.#stopped);
        // The runner's other work (a sibling step that may stage a request) in flight: waited for, then looked at again.
        if (await this.#siblingsEnded()) {
          this.#again = true;
          continue;
        }
        // Arbitration settled: the run's decision batches frozen (src/execution/workflow-confirmation.ts).
        const settled = current;
        await (settled === undefined || this.#stopped ? undefined : this.#ports.locks.locked(() => this.#freeze(settled)).catch((error: unknown) => console.error(error)));
        // A kick during the wait or the freeze looks again.
      } while (this.#again && !this.#stopped);
    })().finally(() => (this.#running = undefined));
  }

  // The freeze under the operation lock, unless arbitration came due while it waited for the lock: a
  // kick, or a pending request the arbiter takes (arbitrationQueue) that this kick has not looked at
  // yet (a sibling staged ahead of the freeze, its kick not come yet; each such one sends it back
  // once). Then back to arbitration first: the sibling joins the set. (The runner's other work is not
  // looked at here: holding the lock counts as that work.)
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

  // Waits while the runner's other work runs (ArbiterOptions.working), until it ends or the runner
  // stops; whether there was any to wait for.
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

  // Waits for the arbitration in progress, if any.
  async settled(): Promise<void> {
    await this.#running;
  }

  // One arbitration of the job (the file's header); what it did.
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
    // The runner stopped while the attempt was admitted: its session starts cancelled and spends nothing.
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

  // Admission under the lock (the file's header): the attempt reserved with the prompt and the
  // session's input (launch), or the saved candidate (no launch); else what happened instead.
  async #admit(given: Job): Promise<Admitted> {
    const ports = this.#ports;
    const job = await ports.store.jobs.read(given.workspace, given.ticket);
    if (job === undefined || job.created_at !== given.created_at || runEngine(ports.settings.engine ?? jobEngine, job) !== 'workflow' || job.state !== 'needs_human' || job.error?.code !== DECISION_REQUESTED) {
      return 'none';
    }
    const { snapshot, store, checkpoint: found } = await validateRecovery(ports, job);
    if (found === undefined || found.superseded !== undefined) {
      return 'none';
    }
    // Attempts a runner that ended left running (abandonedAttempts, a held head's too), interrupted in one write before any replay or admission, their usage unknown.
    const checkpoint = abandonedAttempts(found, this.#inFlight).length === 0 ? found : await store.amend((next) => {
      for (const kept of abandonedAttempts(next, this.#inFlight).map((id) => next.arbitrations![id]!.attempts.at(-1)!)) {
        Object.assign(kept, { outcome: 'interrupted', ended_at: now(), reason: 'The runner ended while the arbiter worked.', usage: null });
        charge(next, kept.receipt.vendor, null);
      }
      return true;
    });
    // The arbiter's own answer consumed, its continuation cut off by a runner that ended: repeated (once a kick).
    const replay = arbiterReplay(checkpoint);
    if (replay !== undefined) {
      return replay.attempt === undefined || this.#handled.has(`${replay.entry.request.id}#${replay.attempt.n}`) ? 'held' : { entry: replay.entry, attempt: replay.attempt };
    }
    if (pendingRequests(checkpoint.decision_requests).length === 0) {
      return 'none';
    }
    // The requests in turn (arbitrationQueue): the first that has arbitration left, the others held.
    for (const entry of arbitrationQueue(checkpoint, snapshot.payload.workflow, job.workspace)) {
      const admitted = await this.#admitEntry(job, { snapshot, store, checkpoint }, entry);
      if (admitted !== 'held') {
        return admitted;
      }
    }
    return 'held';
  }

  // One request's admission (the file's header), under the lock: the attempt reserved with its launch,
  // or the saved candidate not published yet this kick; refused for an input over the limit; else held.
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
    // A cap's and a simplification offer's only arbiter action is delegated (Accept, Skip): what bars
    // it holds before any launch.
    // The triage's: no change request to select (triageProblem) holds before any launch.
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
    // Read before anything is reserved: a registry that cannot be read launches nothing.
    const checkouts = await (this.#options.checkouts ?? (() => registeredCheckouts(this.#options.env)))();
    const oversize = input.bytes > MAX_ARBITER_INPUT_BYTES;
    let barred = false;
    await store.amend((next) => {
      // The final admission, under the checkpoint's ownership: usage settled meanwhile may reach a cap.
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

  // The attempt's end saved once under the lock (the file's header); the attempt as saved, undefined
  // when it is no longer this run's (a Reset, a restart).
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

  // A candidate published as the arbiter's resolution (the file's header), or the arbiter's consumed
  // answer repeated as its receipt to carry its continuation out: what became of it.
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
        // A request answered (an answer held for its siblings, a saved candidate admitted on it) is never superseded by the arbiter.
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
      // Refused: the attempt held with its reason, the request left to the user.
      const reason = error instanceof FactoryError ? error.message : 'The arbiter\'s answer could not be carried out.';
      if (!(error instanceof FactoryError)) {
        console.error(error);
      }
      await ports.locks.locked(async () => {
        const job = await ports.store.jobs.read(given.workspace, given.ticket);
        const store = job === undefined || job.created_at !== given.created_at ? undefined : await checkpointStore(ports, job);
        await store?.amend((next) => {
          const kept = next.arbitrations?.[id]?.attempts[attempt.n - 1];
          // A candidate refused, or the arbiter's own consumed answer whose continuation refused again:
          // held, never replayed by the arbiter; the user's same answer still carries it out.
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

  // The job's outstanding notices whose continuation ran, finished (finishNotice), under the lock.
  finishNotices(given: Job): Promise<void> {
    return this.#ports.locks.locked(() => finishNotices(this.#ports, given, this.#options.send ?? sendNotice()));
  }
}

// The job's outstanding notices whose request was carried out, each finished (finishNotice). Only as
// the job's runner lock's owner.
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

// One notice finished (the file's header): the ledger's accepted risks (while the continuation has
// not finished, only those the classic Accept has written: arbiterRisks' written), then, once it
// has, the rest of them, the event once (with each waived ID's ledger entry) and the channels still
// due; each step's status saved, so a cut repeats only what was not recorded.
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
      // A ledger that cannot be read fails the finishing (retried later), never rewritten from nothing.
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
// A risk the arbiter accepted (reopensArbiterRisk), reopened by the user's sf settle fix: the user's
// Fix of it (reopenedFix), from needs_human or ready_for_human_review. The job's state after it.
export async function fixReopened(turns: { fix(job: Job, content: string, options: { ledger: LedgerEntry[]; fromStop: boolean; byUser: boolean }, note: { by: { command: 'settle'; actor: 'user' } }): Promise<unknown> }, ports: Pick<WorkflowPorts, 'store'>, job: Job, ledger: LedgerEntry[], id: string): Promise<Job['state']> {
  const fix = reopenedFix(ledger, job.iteration, id);
  await turns.fix(job, fix.content, { ledger: fix.ledger, fromStop: true, byUser: true }, { by: { command: 'settle', actor: 'user' } });
  return (await ports.store.job(job.workspace, job.ticket)).state;
}

// sf serve's start: a job no runner owns whose arbiter's notices have work left (noticeDue) has them
// finished (finishNotices) under the job's runner lock taken here; a job whose runner lock is held is
// its runner's. Never throws: a failure is logged.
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

// Whether a job at its decision stop has arbitration left for a runner: an attempt a runner left
// running (abandonedAttempts, whatever the request's eligibility or the budget: the pickup interrupts
// it), the arbiter's resolved answer consumed and not carried out (the job at the hold or the request's
// own stop: #admit replays it), or a pending request the arbiter takes (arbitrationQueue) with a saved
// candidate or room for another attempt; or confirmation work at the decision stop (a freeze due, a
// confirmed Yes left to carry out: confirmationOutstanding). Recovery data that fails its checks has
// none. Only for a job no runner owns (its callers in src/execution/start.ts check that).
export async function arbitrationOutstanding(ports: WorkflowPorts, job: Job): Promise<boolean> {
  const recovery = job.state !== 'needs_human' || runEngine(ports.settings.engine ?? jobEngine, job) !== 'workflow' ? undefined : await validateRecovery(ports, job).catch(() => undefined);
  if (recovery?.checkpoint === undefined || recovery.checkpoint.superseded !== undefined) {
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
  // A launch the cost caps (the frozen fuse's when there are) bar holds at once: no runner.
  const budget = dispatchBudgetStop(workflow, checkpoint.usage, budgetOf(recovery.snapshot)) === undefined;
  return arbitrationQueue(checkpoint, workflow, job.workspace).some((entry) => {
    const record = checkpoint.arbitrations?.[entry.request.id];
    return savedCandidate(record) !== undefined || (mayLaunch(record) && budget);
  }) || (await confirmationOutstanding(ports, job));
}
