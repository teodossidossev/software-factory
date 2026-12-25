// The Implementer session of a job (createImplementerSession): the session driver with the job's
// options and hooks. The hooks write the prompt, message, stall and turn-limit events, decide a turn
// limit's continuation, record the session id and a missing implement skill, and record each turn
// as an attempt (src/implementer-results.ts): at its dequeue, a fused workflow run's turn stamped on
// its step's attempt (stampImplementerTurn), then the receipt of the turn running
// (implementer.active.json) with its iteration and kind; at its settlement, without the job's lock
// (close() settles while abort holds it), its record, the usage limit or the expired Claude login a
// working turn's failure reports, or the usage limit of a turn of MR preparation that parks on one
// (mrTurnParks; its absolute reset, shared with the park), and the receipt removed (a fused run's stamped turn
// whose record could not be written settled as unknown: settleUnrecordedTurn);
// the SDK messages go to events.jsonl scrubbed of the login's secrets; the first one that answers a
// workflow continuation's prompt closes that continuation (#closeContinuation). A run on the workflow
// engine gives the session the messages that wait for the working job (working-messages.ts): each is
// recorded as a prompt of the user once the session has it, and its file goes at the first answer after
// it (#told, #message); an outcome gets the earlier texts of its iteration that a cut kept from
// publication (#withUnpublished). A record or a
// receipt that cannot be written is logged as one line and changes nothing of the classic routing.
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { readFile, stat } from 'node:fs/promises';
import { type ImageRef, withoutImageData } from '../attachments.js';
import { clearReceipt, recordImplementerResult, type TurnKind, turnResult, writeReceipt } from '../implementer-results.js';
import { type Job, now } from '../jobs.js';
import { rebaseInProgress } from '../mr.js';
import { Redactor, scrubCredentials } from '../redact.js';
import type { Workspace } from '../registry.js';
import { readJobRules } from '../rules-docs.js';
import { answered, sayRequestOf } from '../runner.js';
import { resultGapLine } from '../review-result-store.js';
import { pathDenials } from '../sandbox-denials.js';
import { factoryTokens } from '../secrets.js';
import { type FinishedTurn, type IdleOutcome, ImplementerSession, type LimitAnswer, type LimitedTurn, type PromptSender, type SettledTurn, type StartedTurn, type TurnEnd } from '../session.js';
import { implementerSkills, jobSkills, turnSkills, type TurnStep, turnStep } from '../skills.js';
import { pinBearing } from '../workflow-skills.js';
import { CONTINUE_PROMPT, limitDecision, worktreeChanged, type WorktreeState, worktreeState } from '../turn-limit.js';
import { loginExpired, resolveParkLimit, type UsageLimit, usageLimit } from '../usage-limit.js';
import { type Diagnostics, TurnError } from '../turn-failure.js';
import { FACTORY_WORKSPACE } from '../workspace-engine.js';
import type { JobStorePort, LockPort, SettingsPort } from './ports.js';
import { recordScratchSession, scratchKey } from '../agent-scratch.js';
import { type AgentLaunch, agentLaunchFor, IMPLEMENTER_SESSION } from './workflow-agent-launch.js';
import { admittedLaunch, TURN_HANDLERS } from './workflow-stock-launch.js';
import { FactoryError } from '../errors.js';
import { activeAttempts, type WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { readVerifiedSnapshot } from '../workflow-snapshot.js';
import { finalizeJournals } from './continuation-effects.js';
import { withoutRefused } from './workflow-decision-continue.js';
import { stepHandler } from './workflow-dispatch-adapters.js';
import { jobEngine, runEngine } from './workflow-dispatch.js';
import { checkpointStore, validateRecovery } from './workflow-dispatch-recovery.js';
import { attemptSessions, identityOf, settleSessions } from './workflow-sessions.js';
import { turnModel, type TurnSelection } from './workflow-step-model.js';
import { messageAnswered, unpublishedTexts, waitingMessages } from './working-messages.js';
import { joinedTexts, type WaitingMessage } from '../turn-input.js';
import { admitConflictTurn } from '../turn-admission.js';

// A workflow job's turn that ended with its chain going on (a continuation after the turn limit, a
// stall's resend): the next paid turn passes the final admission first (admittedLaunch: this turn's
// session settled, from its record, or unknown when its record is missing), mandatory. The refusal the
// session's chain fails with (SettledTurn.refused, src/session.ts): the budget's, its stop published;
// or, when the admission or the publication itself fails, workflow_admission_failed, so no next turn
// starts unadmitted. Undefined: the chain may go on, or the turn's chain does not go on, or the job
// is not a workflow run.
export async function chainAdmission(ports: AdapterPorts, job: Job, end: TurnEnd): Promise<SettledTurn['refused']> {
  const goesOn = (end.kind === 'turn_limit' && end.continued) || (end.kind === 'stall' && end.resent);
  if (!goesOn || job.engine !== 'workflow') {
    return undefined;
  }
  try {
    return (await admittedLaunch(ports, job, TURN_HANDLERS)) ? undefined : { code: 'workflow_cost_cap', message: 'The workflow budget refused the next turn of the chain.' };
  } catch (error) {
    console.error(error);
    return { code: 'workflow_admission_failed', message: 'The next turn of the chain could not pass the workflow budget\'s admission; Retry or say Go on once the job reads again.' };
  }
}

// The workflow handlers whose attempt a turn of each kind runs as: an implementation or a rebase the
// Implementer step's (implement or fix), an MR text turn the MR text step's (a join's child too).
const STAMPED: Readonly<Record<TurnKind, readonly string[]>> = { implementation: ['implement', 'fix'], rebase: ['implement', 'fix'], mr_text: ['mr_text'] };

// A fused workflow run's turn taken from the queue, stamped on the one active attempt its kind runs as
// (ADR 0006, "Budget fuse"): in one change of the checkpoint, the attempt's earlier sessions settled
// (an earlier stamped turn that ended without its record: unknown cost, src/execution/workflow-sessions.ts),
// then the turn's id in admitted_turn and its start in admitted_at. Once the turn ended without a
// readable record of that id, its cost is unknown. The same turn again changes nothing. A job not on the
// workflow engine, or whose snapshot is missing, unverifiable or unfused, is left unstamped and the
// call resolves; a checkpoint that cannot be read or changed (checkpoint_conflict too), or no single
// attempt to stamp, rejects: the caller logs the gap and the turn runs unstamped. Budget checks stay
// at the stock admission, chainAdmission and the dispatch.
export async function stampImplementerTurn(ports: AdapterPorts, job: Job, kind: TurnKind, started: StartedTurn): Promise<void> {
  if (runEngine(ports.settings.engine ?? jobEngine, job) !== 'workflow') {
    return;
  }
  const snapshot = await readVerifiedSnapshot(ports.store.jobs.dir(job.workspace, job.ticket), jobEngine(job)).catch(() => undefined); // the recovery's validation judges it
  if (snapshot?.payload.budget_fuse === undefined) {
    return;
  }
  const { workflow } = snapshot.payload;
  const matching = (checkpoint: WorkflowCheckpointV1): string[] =>
    [...activeAttempts(checkpoint)].filter((id) => checkpoint.attempts[id]?.disposition === 'active' && STAMPED[kind].includes(stepHandler(workflow, checkpoint.attempts[id].stepId) ?? ''));
  const store = await checkpointStore(ports, job);
  const read = await store.load();
  const found = read === undefined ? [] : matching(read);
  // A rebase turn with no Implementer attempt to run as is Commit's conflict turn, stamped by its own dequeue admission (src/turn-admission.ts).
  if (found.length === 0 && kind === 'rebase') {
    return;
  }
  if (found.length !== 1) {
    throw new FactoryError('turn_unmatched', `No single active attempt runs this ${kind} turn (${found.length} found).`);
  }
  const id = found[0]!;
  const record = read!.attempts[id]!;
  if (record.admitted_turn === started.attempt) {
    return;
  }
  const sessions = (await attemptSessions(ports.store.jobs, job, stepHandler(workflow, record.stepId), record, true)) ?? []; // a new turn: the earlier ones ended
  await store.amend((next) => {
    const current = next.attempts[id];
    if (current?.admitted_turn === started.attempt) {
      return false;
    }
    const again = matching(next);
    if (current === undefined || again.length !== 1 || again[0] !== id || next.snapshot_digest !== snapshot.digest || current.admitted_turn !== record.admitted_turn || current.admitted_at !== record.admitted_at) {
      throw new FactoryError('checkpoint_conflict', 'The attempt to stamp changed before its turn was stamped.');
    }
    settleSessions(next, current, sessions);
    current.admitted_at = started.startedAt;
    current.admitted_turn = started.attempt;
    return true;
  });
}

// A fused workflow run's stamped turn that ended with no record of its own (its publication failed),
// settled at once: the active attempt stamped with turn has its sessions settled in ended mode, each
// once, that turn's unknown keyed by its id (src/execution/workflow-sessions.ts). Otherwise only the
// budget's pending view would hold it, and an Abort from a park would drop it. Commit's conflict turn
// (turn_stamp, on a fused or an unfused snapshot) is settled by its idle, which binds a sandbox refusal
// first (src/execution/workflow-commit-conflict.ts): here only when the session closed (closing: Abort,
// Pause, a reset), which tells no idle, whether or not its record was written; once (its settled id kept).
// Not a workflow run, an unfused snapshot (but for Commit's turn) or no attempt stamped with turn:
// nothing. A read or a change that fails rejects.
export async function settleUnrecordedTurn(ports: AdapterPorts, job: Job, turn: string, ended: { recorded: boolean; closing: boolean } = { recorded: false, closing: false }): Promise<void> {
  if (runEngine(ports.settings.engine ?? jobEngine, job) !== 'workflow') {
    return;
  }
  const store = await checkpointStore(ports, job);
  const snapshot = await store.snapshot();
  const read = snapshot === undefined ? undefined : await store.load();
  const stamped = (key: string): boolean => (!ended.recorded && snapshot!.payload.budget_fuse !== undefined && read!.attempts[key]!.admitted_turn === turn) || (ended.closing && read!.attempts[key]!.turn_stamp?.turn === turn);
  const id = Object.keys(read?.attempts ?? {}).find((key) => read!.attempts[key]!.disposition === 'active' && stamped(key));
  if (id === undefined) {
    return;
  }
  const record = read!.attempts[id]!;
  const sessions = (await attemptSessions(ports.store.jobs, job, stepHandler(snapshot!.payload.workflow, record.stepId), record, true, identityOf(read!, id))) ?? []; // the turn ended
  await store.amend((next) => next.attempts[id]?.disposition === 'active' && (next.attempts[id].admitted_turn === turn || next.attempts[id].turn_stamp?.turn === turn) && settleSessions(next, next.attempts[id], sessions));
}

// The skill the Implementer's first prompt runs (/implement, firstPrompt) when chosen, and the event of its absence.
const IMPLEMENT_SKILL = 'implement';
const SKILL_MISSING = 'skill_missing';

export interface AdapterPorts {
  store: JobStorePort;
  locks: LockPort;
  settings: SettingsPort;
}

// A turn's kind as at its dequeue: the conflict turn of MR preparation, or any turn while a delivery
// rebase is in progress, is a rebase; another turn of MR preparation writes the MR text; the rest implement.
export async function turnKind(job: Job, cwd: string): Promise<TurnKind> {
  if (job.mr_conflict_turn === true || (job.target_commit !== null && (await rebaseInProgress(cwd)))) {
    return 'rebase';
  }
  return job.state === 'preparing_mr' ? 'mr_text' : 'implementation';
}

// The parks on an expired Claude login a job may make in LOGIN_RETRY_WINDOW_MS; the next failure
// in that window stops it with LOGIN_EXHAUSTED_CODE and LOGIN_EXHAUSTED_MESSAGE.
export const LOGIN_RETRY_BUDGET = 3;
export const LOGIN_RETRY_WINDOW_MS = 30 * 60_000;
export const LOGIN_EXHAUSTED_CODE = 'session_failed';
export const LOGIN_EXHAUSTED_MESSAGE = 'The Claude login expired and was not renewed: log in to Claude Code again, then Go on.';

// A failed turn as the settlement (its TurnEnd) and the idle outcome both give it.
type Failure = { code: string; message: string } & Diagnostics;

// Whether a failure of the job may park it: a turn of a working job that failed with session_failed or turn_failed.
function parkable(failure: Failure, job: Job | undefined): job is Job {
  return job?.state === 'working' && (failure.code === 'session_failed' || failure.code === 'turn_failed');
}

// What an expired Claude login does to a failed turn of a working job of the factory's own workspace
// at at (ISO): park, with the job's login_retries kept from the last LOGIN_RETRY_WINDOW_MS and at
// appended, while fewer than LOGIN_RETRY_BUDGET are kept; else exhausted. Undefined when the failure
// is no expired login (loginExpired on its diagnostics) or the job may not park on one. The
// settlement and the locked idle both decide by it, the idle on the job as it is then.
export function loginRecovery(failure: Failure, job: Job | undefined, at: string): { kind: 'park'; limit: UsageLimit; retries: string[] } | { kind: 'exhausted' } | undefined {
  if (!parkable(failure, job) || job.workspace !== FACTORY_WORKSPACE) {
    return undefined;
  }
  const limit = loginExpired((failure.diagnostics ?? []).join('\n'), failure.status);
  if (limit === undefined) {
    return undefined;
  }
  const cutoff = Date.parse(at) - LOGIN_RETRY_WINDOW_MS;
  const kept = (job.login_retries ?? []).filter((time) => Date.parse(time) >= cutoff);
  return kept.length >= LOGIN_RETRY_BUDGET ? { kind: 'exhausted' } : { kind: 'park', limit, retries: [...kept, at] };
}

// Whether a usage limit that cuts a turn of kind in the job's MR preparation parks it, by the claim's
// frozen engine (jobEngine): on the classic one the MR text turn and a conflict turn, on the workflow
// one the MR text turn alone, and no turn of a superseded claim.
export function mrTurnParks(job: Job, kind: TurnKind | undefined): boolean {
  return kind === 'mr_text' ? jobEngine(job) === 'classic' || job.workflow_superseded === undefined : kind === 'rebase' && jobEngine(job) === 'classic';
}

// Whether a usage limit may park a failed turn of MR preparation: one of a kind that parks (mrTurnParks;
// kind as the turn's dequeue recorded it) that failed with session_failed or turn_failed. An expired
// login does not.
export function mrLimitParkable(failure: Failure, job: Job | undefined, kind: TurnKind | undefined): job is Job {
  return job?.state === 'preparing_mr' && mrTurnParks(job, kind) && (failure.code === 'session_failed' || failure.code === 'turn_failed');
}

// The limit a failed turn reports, seen at at, with its absolute reset: a working job's usage limit
// first, else an expired login that may still park (loginRecovery); a turn of kind of
// MR preparation (mrLimitParkable) only its usage limit.
export function settledLimit(turn: FinishedTurn, job: Job | undefined, at: string, kind?: TurnKind): SettledTurn['limit'] {
  const { end } = turn;
  const mr = end.kind === 'failed' && mrLimitParkable(end, job, kind);
  if (end.kind !== 'failed' || (!mr && !parkable(end, job))) {
    return undefined;
  }
  const found = usageLimit(end.message, new Date(at), 'claude');
  if (found !== undefined) {
    return { at, ...resolveParkLimit(found, at) };
  }
  if (mr) {
    return undefined;
  }
  const login = loginRecovery(end, job, at);
  return login?.kind === 'park' ? { at, ...resolveParkLimit(login.limit, at) } : undefined;
}

// An SDK message for events.jsonl: every string in it scrubbed of the login's secrets; keys and shape kept.
function scrubbed(value: unknown): unknown {
  if (typeof value === 'string') {
    return scrubCredentials(value);
  }
  if (Array.isArray(value)) {
    return value.map(scrubbed);
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, scrubbed(entry)]));
  }
  return value;
}

// The job's session with its worktree as cwd; idle: the end of its queue (TurnsPart's #idle).
// The guarded launch of an Implementer turn of kind (agentLaunchFor in its role; none for a classic claim). An Implement or Fix
// turn's (an implementation, a resumed one too) carries the run's frozen design policy from the snapshot its recovery verified and
// bound to the checkpoint, the one its context names (design: null without one; unbound or unverified without that recovery, and
// the launch then refuses, mount_unsafe).
export async function implementerLaunch(ports: AdapterPorts, job: Job, kind: TurnKind): Promise<AgentLaunch | undefined> {
  return (await agentLaunchFor(ports, job, kind === 'implementation' ? 'implementer' : kind)).agentLaunch;
}

// The system prompt of every Implementer session of a job, on either engine and whatever turn opens it: the <rules> block
// stored at the job's Start, as it is, so jobs with the same rule files share one cached prefix; '' for a job without rules.
// A rules.md that is there and cannot be read fails the turn: a session without its rules would run and nothing would say so.
async function jobSystemPrompt(jobDir: string): Promise<string> {
  try {
    return await readJobRules(jobDir);
  } catch (error) {
    throw new TurnError('session_failed', `The job's stored coding rules (rules.md) could not be read (${(error as NodeJS.ErrnoException).code ?? 'unknown error'}).`);
  }
}

export function createImplementerSession(ports: AdapterPorts, job: Job, workspace: Workspace, idle: (outcome: IdleOutcome) => Promise<void>): ImplementerSession {
  return new ImplementerAdapter(ports, job, workspace, idle).session;
}

class ImplementerAdapter {
  readonly session: ImplementerSession;
  readonly #ports: AdapterPorts;
  readonly #name: string;
  readonly #ticket: string;
  readonly #cwd: string;
  // The job the session belongs to: records and receipts only while job.json is still it.
  readonly #createdAt: string;
  #iteration: number;
  // The worktree at the start of the turn running, for its turn limit.
  #start: WorktreeState | undefined;
  // The model, the limits and the watch the turn running took; undefined before the session's first turn.
  #selected: TurnSelection | undefined;
  // The turn running, as its dequeue recorded it; undefined when the job could not be read.
  #turn: { attempt: string; iteration: number; kind: TurnKind } | undefined;
  // The Implementer's step the turn under way belongs to (turnStep), as #turnStarted read the job.
  #step: TurnStep = 'implement';
  // The attempt of the turn running while its prompt carries a workflow continuation (its launch, or
  // a Say's continuation) the provider has not answered yet; undefined otherwise.
  #carrying: string | undefined;
  // The messages the turn running was given (their requests' IDs) that the agent has not answered after yet.
  readonly #unanswered = new Set<string>();
  // The iteration's texts from before the session's run under way (#withUnpublished), read by its first turn.
  #unpublished: { texts: string | undefined } | undefined;

  constructor(ports: AdapterPorts, job: Job, workspace: Workspace, idle: (outcome: IdleOutcome) => Promise<void>) {
    this.#ports = ports;
    this.#name = job.workspace;
    this.#ticket = job.ticket;
    this.#cwd = job.worktree!;
    this.#createdAt = job.created_at;
    this.#iteration = job.iteration + 1;
    const { config } = ports.settings;
    const { jobs } = ports.store;
    const [name, ticket, cwd] = [this.#name, this.#ticket, this.#cwd];
    const workflow = runEngine(ports.settings.engine ?? jobEngine, job) === 'workflow';
    const probe = config.smokeProbeAllow;
    this.session = new ImplementerSession(
      {
        cwd, maxTurns: config.maxTurns, claudePath: config.claudePath, sessionId: job.session_id ?? undefined, sandbox: config.sandbox,
        turnLimitContinues: config.turnLimitContinues,
        systemPrompt: () => jobSystemPrompt(jobs.dir(name, ticket)),
        // Each turn's model, limits and watch of its Bash calls: those its workflow froze while the run is on the workflow engine, else the settings (workflow-step-model.ts).
        turnOptions: async () => (this.#selected = await turnModel(ports, job)),
        // sf smoke's probe only, in mode dontAsk: undefined and false for every real job's state directory.
        allowCommands: probe !== undefined ? [probe] : undefined,
        smokeMode: probe !== undefined,
        // The Implementer's skills the job's start recorded for the turn's step, in the folder it recorded (else the
        // snapshot link), bound read-only under the wrapper of each turn: a later sync or choice does not change them.
        // A pin-bearing job has none recorded (its pinned skills are its guarded launch's).
        skills: async () => ((await pinBearing(jobs.dir(name, ticket))) ? [] : implementerSkills(config.stateDir, jobs.eventsPath(name, ticket), this.#step)),
        // Built by the session's first turn, again for every session the factory creates, with
        // the session's own temporary folder kept; under the wrapper (the sandbox on) its skills readable.
        // A workflow run's Implement and Fix turns read the prototype their guarded launch mounts (mounted: agent-runs.ts's
        // launchMounts of the turn's own launch, from the policy that launch carries; never a snapshot read of its own).
        pathDenials: (sessionTmp, mounted) => pathDenials({
          session: 'job', workspace: name, checkout: workspace.workCheckout, worktree: cwd, sessionTmp, stateDir: config.stateDir, worktreeRoot: config.worktreeRoot,
          wrappedSkills: config.sandbox !== undefined, mounted,
        }),
        // A workflow claim's guarded launch of each turn, in the turn's role (turnKind), from the job as
        // it is then (the claim's job when it can no longer be read: never the classic wrapper).
        ...(job.engine === 'workflow' ? { agentLaunch: () => this.#agentLaunch(job) } : {}),
      },
      {
        turnStarted: async (turn) => {
          this.#unpublished ??= workflow ? { texts: await this.#readUnpublished() } : undefined;
          await this.#turnStarted(turn);
        },
        // Commit's rebase conflict turn (sent with sendAdmitted) stamped before its prompt or launch, or refused (src/turn-admission.ts).
        admit: async (turn) => admitConflictTurn(this.#ports, (await this.#ownJob()) ?? job, turn),
        turnFinished: (turn) => this.#turnFinished(turn),
        // Closed (Abort, Pause, a reset): no idle follows, so Commit's conflict turn is settled here, once, however and whenever it ended.
        closed: async (outcome) => this.#closed(outcome),
        prompt: (prompt, continued, images, by, said, say, attempt, launch) => this.#prompt(prompt, continued, images, by, said, say, attempt, launch),
        turnLimit: (turn) => this.#turnLimit(turn),
        // The session ended a stream stuck after its result; the turn goes on with that result.
        streamStuck: (waitedS) => jobs.appendEvent(name, ticket, { ts: now(), iteration: this.#iteration, type: 'turn_stream_stuck', waited_s: waitedS }),
        // The session ended a turn whose Bash call hung: its instruction goes again, or the job stops.
        toolStalled: (stall, action) => jobs.appendEvent(name, ticket, {
          ts: now(), iteration: this.#iteration, type: 'tool_stalled', tool: stall.tool, command: stall.command, open_s: stall.openS, reason: stall.reason, action,
        }),
        // A turn's sandbox failed to start on a denied entry gone since and starts again: one event each.
        sandboxRestarted: (restart) => jobs.appendEvent(name, ticket, { ts: now(), iteration: this.#iteration, type: 'sandbox_restarted', ...restart }),
        message: (message, attempt) => this.#message(message, attempt),
        // The user's messages to the working job: a run on the workflow engine only (a classic or pinned one queues them as turns).
        ...(workflow
          ? { waiting: () => this.#waiting(), told: (message: WaitingMessage, attempt: string) => this.#told(message, attempt), idle: (outcome: IdleOutcome) => idle(this.#withUnpublished(outcome)) }
          : { idle }),
      },
    );
  }

  get #dir(): string {
    return this.#ports.store.jobs.dir(this.#name, this.#ticket);
  }

  #gap(): void {
    console.error(resultGapLine({ workspace: this.#name, ticket: this.#ticket }, 'implementer'));
  }

  // The job as job.json holds it, while it is still the session's; undefined otherwise or unreadable.
  async #ownJob(): Promise<Job | undefined> {
    const job = await this.#ports.store.jobs.read(this.#name, this.#ticket).catch(() => undefined);
    return job?.created_at === this.#createdAt ? job : undefined;
  }

  // A turn taken from the queue: its iteration (the job's next) and kind, and its receipt.
  async #turnStarted(started: StartedTurn): Promise<void> {
    this.#turn = undefined;
    try {
      const job = await this.#ownJob();
      if (job === undefined) {
        return;
      }
      const turn = { attempt: started.attempt, iteration: job.iteration + 1, kind: await turnKind(job, this.#cwd) };
      this.#turn = turn;
      this.#step = turnStep(job, turn.kind === 'mr_text');
      // The stamp before the receipt and any result; best effort: a gap is logged and the turn runs unstamped.
      await stampImplementerTurn(this.#ports, job, turn.kind, started).catch(() => this.#gap());
      await writeReceipt(this.#dir, { created_at: this.#createdAt, started_at: started.startedAt, ...turn });
    } catch { // the receipt only: logged, and the turn runs as it would
      this.#gap();
    }
  }

  // The session closed with no idle: the last settled turn, when it is Commit's stamped conflict turn, charged once.
  async #closed(outcome: IdleOutcome | undefined): Promise<void> {
    const turn = outcome?.settled?.turn;
    const job = turn === undefined ? undefined : await this.#ownJob();
    await (job === undefined ? undefined : settleUnrecordedTurn(this.#ports, job, turn!, { recorded: true, closing: true }).catch(() => this.#gap()));
  }

  // A turn ended: its record (with the usage limit a working job's failure reports), then its receipt
  // removed. at: the one time of the settlement, its end and the limit's.
  async #turnFinished(finished: FinishedTurn): Promise<SettledTurn | undefined> {
    const at = now();
    const job = await this.#ownJob();
    const turn = this.#turn?.attempt === finished.attempt ? this.#turn : undefined;
    const limit = settledLimit(finished, job, at, turn?.kind);
    this.#turn = undefined;
    let ref: SettledTurn['ref'];
    if (job !== undefined && turn !== undefined) {
      const { config } = this.#ports.settings;
      try {
        const scrub = new Redactor({ cwd: this.#cwd, secrets: await factoryTokens({ stateDir: config.stateDir }) });
        ref = await recordImplementerResult(this.#dir, turnResult(finished, { iteration: turn.iteration, kind: turn.kind, endedAt: at, model: finished.requested, limit }, scrub));
      } catch { // the record only: logged, the classic outcome stands
        this.#gap();
      }
      await clearReceipt(this.#dir, this.#createdAt, finished.attempt).catch(() => this.#gap());
      // No record of the turn: a fused run's stamped turn charged unknown now, so a park or an Abort cannot lose it
      // (Commit's conflict turn is settled by its idle, or by #closed when the session's close leaves none).
      await (ref === undefined ? settleUnrecordedTurn(this.#ports, job, finished.attempt).catch(() => this.#gap()) : undefined);
    }
    const refused = job === undefined ? undefined : await chainAdmission(this.#ports, job, finished.end);
    return { ref, at, limit, turn: finished.attempt, ...(refused !== undefined ? { refused } : {}) };
  }

  // say: a held Say's delivery evidence (runner.ts's sayMarker), kept on the prompt's record with the
  // turn's attempt; launch: a journaled continuation's launch of the turn (its key), kept there too.
  async #prompt(prompt: string, continued: number, images: ImageRef[] | undefined, by: PromptSender, said: string | undefined, say?: string, attempt?: string, launch?: string): Promise<void> {
    const { jobs } = this.#ports.store;
    const current = await jobs.read(this.#name, this.#ticket);
    this.#iteration = (current?.iteration ?? 0) + 1;
    // The images by name, type and size only, never their bytes.
    const sent = images === undefined ? undefined : await Promise.all(images.map(async (image) => ({
      name: image.name, type: image.type,
      bytes: current?.attachments?.find((record) => record.name === image.name)?.bytes ?? (await stat(image.path).then((info) => info.size, () => 0)),
    })));
    // mr_conflict: MR preparation's conflict turn, which counts toward the iteration's time (src/iteration-time.ts).
    const conflict = current?.state === 'preparing_mr' && current.mr_conflict_turn;
    await jobs.appendEvent(this.#name, this.#ticket, { ts: now(), iteration: this.#iteration, prompt, by, ...(said !== undefined ? { said } : {}), ...(say !== undefined ? { say } : {}), ...(sent !== undefined ? { images: sent } : {}), ...(conflict ? { mr_conflict: true as const } : {}), ...(attempt !== undefined ? { attempt } : {}), ...(launch !== undefined ? { launch } : {}) });
    // A message that is the turn's own prompt is answered as one told in it; those of a turn that ended wait on.
    this.#unanswered.clear();
    const own = sayRequestOf(say);
    if (own !== undefined) {
      this.#unanswered.add(own.request);
    }
    this.#carrying = launch !== undefined || own?.continuation !== undefined ? attempt : undefined;
    this.#start = await this.#worktreeState(current);
    // A prompt sent starts a new chain: the continuations of the last one no longer show.
    if (continued === 0 && current?.turn_limit !== undefined) {
      void this.#recordTurnLimit(undefined).catch(console.error);
    }
  }

  // The messages that wait for the job, while it is the session's own and in working (MR preparation's turns take none),
  // but those the turn running was given already, its own prompt among them (a request applied again after a crash).
  async #waiting(): Promise<WaitingMessage[]> {
    const given = new Set(this.#unanswered); // a copy: #message removes IDs from the set while the folder is read here
    const job = await this.#ports.store.jobs.read(this.#name, this.#ticket);
    return job?.created_at === this.#createdAt && job.state === 'working' ? (await waitingMessages(this.#dir)).filter(({ id }) => !given.has(id)) : [];
  }

  // The turn's session has a message: its prompt's record alone. The turn it came into goes on as it was.
  async #told({ id, text, say }: WaitingMessage, attempt: string): Promise<void> {
    await this.#ports.store.jobs.appendEvent(this.#name, this.#ticket, { ts: now(), iteration: this.#iteration, prompt: text, by: 'user', say, attempt });
    this.#unanswered.add(id);
  }

  // The outcome of a working job's turns, its text followed by the iteration's earlier ones that no publication had
  // (unpublishedTexts: a message followed them or waited, then a failure, a limit, a Pause or a dead runner): the answers to a Fix
  // may stand there alone. A log that cannot be read stops the job as a failed publication does, so none goes missing unseen.
  // It awaits nothing: the session is not busy any more, and a runner that finds nothing under way ends.
  #withUnpublished(outcome: IdleOutcome): IdleOutcome {
    const earlier = this.#unpublished?.texts;
    this.#unpublished = undefined;
    if (!outcome.ok) {
      return outcome;
    }
    return earlier !== undefined ? { ...outcome, text: joinedTexts(outcome.text, earlier) }
      : { ok: false, code: 'publish_failed', message: 'The Report and Patch could not be published.', startedAt: outcome.startedAt, settled: outcome.settled };
  }

  // Those texts, read as the session's run begins; undefined when the job or its log cannot be read (logged).
  async #readUnpublished(): Promise<string | undefined> {
    const { jobs } = this.#ports.store;
    try {
      const job = await jobs.read(this.#name, this.#ticket);
      if (job?.state !== 'working') {
        return '';
      }
      const left = await waitingMessages(this.#dir).then((messages) => messages.map(({ id }) => id), (error: unknown) => (console.error(error), undefined));
      return await unpublishedTexts(jobs.eventsPath(this.#name, this.#ticket), job.iteration + 1, left);
    } catch (error) {
      console.error(error);
      return undefined;
    }
  }

  // attempt: the turn's (StartedTurn.attempt), kept on the record (a Say's delivery proof reads it).
  async #message(message: SDKMessage, attempt?: string): Promise<void> {
    const { jobs } = this.#ports.store;
    const { stateDir } = this.#ports.settings.config;
    // No image bytes in events.jsonl: a Read of an image returns them; no secret of the login either.
    await jobs.appendEvent(this.#name, this.#ticket, { ts: now(), iteration: this.#iteration, message: scrubbed(withoutImageData(message)) as SDKMessage, ...(attempt !== undefined ? { attempt } : {}) });
    if (answered(message)) {
      // The answer's record first: a message whose file is gone was answered. A file that cannot be removed fails the
      // turn, or the message would start turn after turn.
      for (const id of [...this.#unanswered]) {
        await messageAnswered(this.#dir, id);
        this.#unanswered.delete(id);
      }
    }
    if (attempt !== undefined && attempt === this.#carrying && answered(message)) {
      // Once for each prompt, its answer's record written (the proof reads it there). Queued, not awaited, as #recordSession.
      this.#carrying = undefined;
      void this.#closeContinuation().catch((error: unknown) => console.error(error));
    }
    if (message.type === 'system' && message.subtype === 'init' && message.permissionMode === this.session.permissionMode) {
      // Queued, not awaited: the session must never wait for the lock (abort holds it while
      // it closes the session).
      void this.#recordSession(message.session_id);
    }
    // A pin-bearing job asks for no implement skill by its command (its pinned skills are read, never invoked).
    if (message.type === 'system' && message.subtype === 'init' && !message.slash_commands.includes(IMPLEMENT_SKILL) && !(await pinBearing(this.#dir)) && turnSkills(await jobSkills(stateDir, jobs.eventsPath(this.#name, this.#ticket)), this.#step).includes(IMPLEMENT_SKILL)) {
      await this.#recordSkillMissing();
    }
  }

  // The provider answered a continuation's prompt: the job's journaled continuations whose effects all
  // have their proof now are closed as the runner closes them before it ends (finalizeJournals; no
  // handler runs), so the job takes commands while the turn goes on. One left open, or a failure (a
  // job.json that cannot be read among them: rejected, never taken for a job that is gone), is the
  // gate's at the turn's end.
  #closeContinuation(): Promise<void> {
    return this.#ports.locks.locked(async () => {
      const job = await this.#ports.store.jobs.read(this.#name, this.#ticket);
      if (job?.created_at !== this.#createdAt || (this.#ports.settings.engine ?? jobEngine)(job) !== 'workflow') {
        return;
      }
      const { checkpoint } = await validateRecovery(this.#ports, job);
      await (checkpoint === undefined ? undefined : finalizeJournals(this.#ports, job, withoutRefused(job, checkpoint)));
    });
  }

  // The worktree's state for the turn limit; undefined (no change seen) when Git fails.
  async #worktreeState(job: Job | undefined): Promise<WorktreeState | undefined> {
    if (job?.base_commit === null || job?.base_commit === undefined) {
      return undefined;
    }
    try {
      return await worktreeState(this.#cwd, job.base_commit);
    } catch (error) {
      console.error(error);
      return undefined;
    }
  }

  // A turn of the job ended at maxTurns: go on with a continuation when the worktree
  // changed since start and the turn was not repeating itself, and the chain has one left (the
  // session's bound, turn.allowed); else the plain reason it stops. The cap is the one the turn ran
  // with (#selected: a turn at its limit has taken its selection). Never waits for the lock.
  async #turnLimit(turn: LimitedTurn): Promise<LimitAnswer> {
    const { maxTurns, frozenCap: frozen } = this.#selected!;
    const end = await this.#worktreeState(await this.#ports.store.jobs.read(this.#name, this.#ticket));
    const { allowed } = turn;
    const decision = limitDecision({ maxTurns, frozen, changed: worktreeChanged(this.#start, end), calls: turn.calls, continued: turn.continued, allowed });
    if (!decision.continue) {
      return { stop: decision.message };
    }
    const continued = turn.continued + 1;
    await this.#ports.store.jobs.appendEvent(this.#name, this.#ticket, {
      ts: now(), iteration: this.#iteration, type: 'turn_limit_continued', continued, allowed, max_turns: maxTurns, changed_paths: end?.paths.length ?? 0, tool_calls: turn.calls.length,
    });
    void this.#recordTurnLimit({ continued, allowed }).catch(console.error);
    return { prompt: CONTINUE_PROMPT };
  }

  // Writes the continuations of the job's current chain (undefined: a new chain began). Queued,
  // not awaited by the session's hooks, as #recordSession.
  #recordTurnLimit(turnLimit: Job['turn_limit']): Promise<void> {
    const { jobs } = this.#ports.store;
    return this.#ports.locks.locked(async () => {
      const job = await jobs.read(this.#name, this.#ticket);
      if (job === undefined || job.turn_limit?.continued === turnLimit?.continued) {
        return;
      }
      const { turn_limit: _old, ...rest } = job;
      await jobs.write(turnLimit === undefined ? rest : { ...rest, turn_limit: turnLimit });
    });
  }

  // The session's init message lists no implement skill: /implement reaches the model as plain text.
  // Recorded once per job (none when the event log has one); the job carries on.
  async #recordSkillMissing(): Promise<void> {
    const { jobs } = this.#ports.store;
    // A log not there yet has no record.
    const log = await readFile(jobs.eventsPath(this.#name, this.#ticket), 'utf8').catch(() => '');
    const recorded = (line: string): boolean => {
      try {
        return (JSON.parse(line) as { type?: unknown }).type === SKILL_MISSING;
      } catch { // a line that is not JSON is no record of it
        return false;
      }
    };
    if (!log.split('\n').some((line) => line.includes(`"${SKILL_MISSING}"`) && recorded(line))) {
      await jobs.appendEvent(this.#name, this.#ticket, { ts: now(), iteration: this.#iteration, type: SKILL_MISSING, skill: IMPLEMENT_SKILL });
    }
  }

  #recordSession(sessionId: string): Promise<void> {
    const { jobs } = this.#ports.store;
    return this.#ports.locks.locked(async () => {
      const job = await jobs.read(this.#name, this.#ticket);
      if (job !== undefined && job.session_id !== sessionId) {
        await jobs.write({ ...job, session_id: sessionId });
      }
      // A workflow claim's verified session: its opaque handle saved with its scratch's reference.
      if (job?.engine === 'workflow' && job.created_at === this.#createdAt) {
        const owner = { workspace: job.workspace, ticket: job.ticket, created_at: job.created_at, vendor: 'claude' as const, step_id: IMPLEMENTER_SESSION };
        await recordScratchSession(this.#dir, scratchKey(IMPLEMENTER_SESSION, IMPLEMENTER_SESSION), owner, sessionId).catch((error: unknown) => console.error(error));
      }
    });
  }

  // The guarded launch of the turn about to start (the job as it is now, else the claim's), in its role (implementerLaunch).
  async #agentLaunch(claimed: Job): Promise<AgentLaunch | undefined> {
    const job = (await this.#ownJob()) ?? claimed;
    const kind = await turnKind(job, this.#cwd);
    const launch = await implementerLaunch(this.#ports, job, kind);
    // A rebase turn (Commit's conflict turn) runs without the step's hooks.
    return kind === 'rebase' && launch !== undefined ? { ...launch, hooks: undefined } : launch;
  }
}
