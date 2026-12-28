// Connects Implementer turns to job records and pending messages. Abort can hold the operation
// lock while closing the session, so hooks must not wait for writes queued on that lock.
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
import { checkpointStore, validateRecovery } from './workflow-dispatch-recovery.js';
import { attemptSessions, settleSessions } from './workflow-sessions.js';
import { turnModel, type TurnSelection } from './workflow-step-model.js';
import { messageAnswered, promptedBefore, unpublishedTexts, waitingMessages } from './working-messages.js';
import { joinedTexts, type WaitingMessage } from '../turn-input.js';

// Recheck the budget before a turn-limit continuation or stall resend. If admission or stop
// publication fails, refuse the next turn.
export async function chainAdmission(ports: AdapterPorts, job: Job, end: TurnEnd): Promise<SettledTurn['refused']> {
  const goesOn = (end.kind === 'turn_limit' && end.continued) || (end.kind === 'stall' && end.resent);
  if (!goesOn) {
    return undefined;
  }
  try {
    return (await admittedLaunch(ports, job, TURN_HANDLERS)) ? undefined : { code: 'workflow_cost_cap', message: 'The workflow budget refused the next turn of the chain.' };
  } catch (error) {
    console.error(error);
    return { code: 'workflow_admission_failed', message: 'The next turn of the chain could not pass the workflow budget\'s admission; Retry or say Go on once the job reads again.' };
  }
}

// Saved turn records can also contain rebase.
type LiveTurnKind = Exclude<TurnKind, 'rebase'>;

const STAMPED: Readonly<Record<LiveTurnKind, readonly string[]>> = { implementation: ['implement', 'fix'], mr_text: ['mr_text'] };

// Settle earlier sessions in the same checkpoint write that stamps a new turn (ADR 0006, Budget
// fuse). The stamp lets settlement record unknown cost when the turn's result is missing.
// A missing, unverifiable or unfused snapshot needs no stamp.
export async function stampImplementerTurn(ports: AdapterPorts, job: Job, kind: LiveTurnKind, started: StartedTurn): Promise<void> {
  const snapshot = await readVerifiedSnapshot(ports.store.jobs.dir(job.workspace, job.ticket), 'workflow').catch(() => undefined);
  if (snapshot?.payload.budget_fuse === undefined) {
    return;
  }
  const { workflow } = snapshot.payload;
  const matching = (checkpoint: WorkflowCheckpointV1): string[] =>
    [...activeAttempts(checkpoint)].filter((id) => checkpoint.attempts[id]?.disposition === 'active' && STAMPED[kind].includes(stepHandler(workflow, checkpoint.attempts[id].stepId) ?? ''));
  const store = await checkpointStore(ports, job);
  const read = await store.load();
  const found = read === undefined ? [] : matching(read);
  if (found.length !== 1) {
    throw new FactoryError('turn_unmatched', `No single active attempt runs this ${kind} turn (${found.length} found).`);
  }
  const id = found[0]!;
  const record = read!.attempts[id]!;
  if (record.admitted_turn === started.attempt) {
    return;
  }
  const sessions = (await attemptSessions(ports.store.jobs, job, stepHandler(workflow, record.stepId), record, true)) ?? [];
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

// Record unknown cost under the turn ID. Aborting a parked job can discard pending costs.
export async function settleUnrecordedTurn(ports: AdapterPorts, job: Job, turn: string): Promise<void> {
  const store = await checkpointStore(ports, job);
  const snapshot = await store.snapshot();
  const read = snapshot?.payload.budget_fuse === undefined ? undefined : await store.load();
  const id = Object.keys(read?.attempts ?? {}).find((key) => read!.attempts[key]!.disposition === 'active' && read!.attempts[key]!.admitted_turn === turn);
  if (id === undefined) {
    return;
  }
  const record = read!.attempts[id]!;
  const sessions = (await attemptSessions(ports.store.jobs, job, stepHandler(snapshot!.payload.workflow, record.stepId), record, true)) ?? [];
  await store.amend((next) => next.attempts[id]?.disposition === 'active' && next.attempts[id].admitted_turn === turn && settleSessions(next, next.attempts[id], sessions));
}

const IMPLEMENT_SKILL = 'implement';
const SKILL_MISSING = 'skill_missing';

export interface AdapterPorts {
  store: JobStorePort;
  locks: LockPort;
  settings: SettingsPort;
}

export function turnKind(job: Job): LiveTurnKind {
  return job.state === 'preparing_mr' ? 'mr_text' : 'implementation';
}

// A job can park this many times for an expired login within LOGIN_RETRY_WINDOW_MS.
export const LOGIN_RETRY_BUDGET = 3;
export const LOGIN_RETRY_WINDOW_MS = 30 * 60_000;
export const LOGIN_EXHAUSTED_CODE = 'session_failed';
export const LOGIN_EXHAUSTED_MESSAGE = 'The Claude login expired and was not renewed: log in to Claude Code again, then Go on.';

type Failure = { code: string; message: string } & Diagnostics;

function parkable(failure: Failure, job: Job | undefined): job is Job {
  return job?.state === 'working' && (failure.code === 'session_failed' || failure.code === 'turn_failed');
}

// The settlement and idle paths use the same retry window. Pass at as an ISO timestamp.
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

function mrTurnParks(kind: TurnKind | undefined): boolean {
  return kind === 'mr_text';
}

// Use the kind recorded when the turn was dequeued. MR text parks only for usage limits.
export function mrLimitParkable(failure: Failure, job: Job | undefined, kind: TurnKind | undefined): job is Job {
  return job?.state === 'preparing_mr' && mrTurnParks(kind) && (failure.code === 'session_failed' || failure.code === 'turn_failed');
}

// The recorded limit includes the absolute reset time used to park the job.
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

// Skip hooks on a conflict turn or a rebase with a delivery target.
export async function implementerLaunch(ports: AdapterPorts, job: Job, kind: LiveTurnKind): Promise<AgentLaunch | undefined> {
  const { agentLaunch } = await agentLaunchFor(ports, job, kind === 'implementation' ? 'implementer' : kind);
  if (agentLaunch === undefined) {
    return undefined;
  }
  const hookless = job.mr_conflict_turn || (job.target_commit !== null && (await rebaseInProgress(agentLaunch.worktree)));
  return hookless ? { ...agentLaunch, hooks: undefined } : agentLaunch;
}

// Read the saved rules verbatim so sessions can share the cached prefix. A missing file is fine.
// Other read failures stop the turn so it cannot run without its rules.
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
  readonly #createdAt: string;
  #iteration: number;
  #start: WorktreeState | undefined;
  #selected: TurnSelection | undefined;
  #turn: { attempt: string; iteration: number; kind: LiveTurnKind } | undefined;
  #step: TurnStep = 'implement';
  // Attempt awaiting the first answer to a continuation.
  #carrying: string | undefined;
  // IDs of messages this turn received and has yet to answer.
  readonly #unanswered = new Set<string>();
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
    const probe = config.smokeProbeAllow;
    this.session = new ImplementerSession(
      {
        cwd, maxTurns: config.maxTurns, claudePath: config.claudePath, sessionId: job.session_id ?? undefined, sandbox: config.sandbox,
        turnLimitContinues: config.turnLimitContinues,
        systemPrompt: () => jobSystemPrompt(jobs.dir(name, ticket)),
        turnOptions: async () => (this.#selected = await turnModel(ports, job)),
        // The smoke probe runs in dontAsk mode and stays inside the sandbox.
        // The probe allowance is scoped to the smoke run's state directory.
        allowCommands: probe !== undefined ? [probe] : undefined,
        smokeMode: probe !== undefined,
        // Pinned skill instructions come from the guarded launch, so omit the session's skill list.
        skills: async () => ((await pinBearing(jobs.dir(name, ticket))) ? [] : implementerSkills(config.stateDir, jobs.eventsPath(name, ticket), this.#step)),
        // Use the guarded launch's mounts so path denials match what the turn can read.
        pathDenials: (sessionTmp, mounted) => pathDenials({
          session: 'job', workspace: name, checkout: workspace.workCheckout, worktree: cwd, sessionTmp, stateDir: config.stateDir, worktreeRoot: config.worktreeRoot,
          wrappedSkills: config.sandbox !== undefined, mounted,
        }),
        agentLaunch: () => this.#agentLaunch(job),
      },
      {
        turnStarted: async (turn) => {
          this.#unpublished ??= { texts: await this.#readUnpublished() };
          await this.#turnStarted(turn);
        },
        turnFinished: (turn) => this.#turnFinished(turn),
        prompt: (prompt, continued, images, by, said, say, attempt, launch) => this.#prompt(prompt, continued, images, by, said, say, attempt, launch),
        turnLimit: (turn) => this.#turnLimit(turn),
        streamStuck: (waitedS) => jobs.appendEvent(name, ticket, { ts: now(), iteration: this.#iteration, type: 'turn_stream_stuck', waited_s: waitedS }),
        toolStalled: (stall, action) => jobs.appendEvent(name, ticket, {
          ts: now(), iteration: this.#iteration, type: 'tool_stalled', tool: stall.tool, command: stall.command, open_s: stall.openS, reason: stall.reason, action,
        }),
        sandboxRestarted: (restart) => jobs.appendEvent(name, ticket, { ts: now(), iteration: this.#iteration, type: 'sandbox_restarted', ...restart }),
        message: (message, attempt) => this.#message(message, attempt),
        waiting: () => this.#waiting(),
        told: (message, attempt) => this.#told(message, attempt),
        idle: (outcome) => idle(this.#withUnpublished(outcome)),
      },
    );
  }

  get #dir(): string {
    return this.#ports.store.jobs.dir(this.#name, this.#ticket);
  }

  #gap(): void {
    console.error(resultGapLine({ workspace: this.#name, ticket: this.#ticket }, 'implementer'));
  }

  async #ownJob(): Promise<Job | undefined> {
    const job = await this.#ports.store.jobs.read(this.#name, this.#ticket).catch(() => undefined);
    return job?.created_at === this.#createdAt ? job : undefined;
  }

  async #turnStarted(started: StartedTurn): Promise<void> {
    this.#turn = undefined;
    try {
      const job = await this.#ownJob();
      if (job === undefined) {
        return;
      }
      const turn = { attempt: started.attempt, iteration: job.iteration + 1, kind: turnKind(job) };
      this.#turn = turn;
      this.#step = turnStep(job, turn.kind === 'mr_text');
      // Stamp before writing the receipt so recovery can account for a missing result.
      await stampImplementerTurn(this.#ports, job, turn.kind, started).catch(() => this.#gap());
      await writeReceipt(this.#dir, { created_at: this.#createdAt, started_at: started.startedAt, ...turn });
    } catch { // Receipt or turn setup failed. Log the gap and let the turn run.
      this.#gap();
    }
  }

  // Publish before clearing implementer.active.json so recovery can detect an interrupted turn.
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
      } catch { // Result publication failed. Log the gap and continue settlement.
        this.#gap();
      }
      await clearReceipt(this.#dir, this.#createdAt, finished.attempt).catch(() => this.#gap());
      await (ref === undefined ? settleUnrecordedTurn(this.#ports, job, finished.attempt).catch(() => this.#gap()) : undefined);
    }
    const refused = job === undefined ? undefined : await chainAdmission(this.#ports, job, finished.end);
    return { ref, at, limit, ...(refused !== undefined ? { refused } : {}) };
  }

  // Keep the Say marker or continuation launch key with the attempt for delivery proof.
  async #prompt(prompt: string, continued: number, images: ImageRef[] | undefined, by: PromptSender, said: string | undefined, say?: string, attempt?: string, launch?: string): Promise<void> {
    const { jobs } = this.#ports.store;
    const current = await jobs.read(this.#name, this.#ticket);
    this.#iteration = (current?.iteration ?? 0) + 1;
    // Keep prompt image contents out of the event log. Record only name, type and size.
    const sent = images === undefined ? undefined : await Promise.all(images.map(async (image) => ({
      name: image.name, type: image.type,
      bytes: current?.attachments?.find((record) => record.name === image.name)?.bytes ?? (await stat(image.path).then((info) => info.size, () => 0)),
    })));
    const again = await promptedBefore(jobs.eventsPath(this.#name, this.#ticket), say);
    await jobs.appendEvent(this.#name, this.#ticket, { ts: now(), iteration: this.#iteration, prompt, by, ...(said !== undefined ? { said } : {}), ...(say !== undefined ? { say } : {}), ...(again ? { again: true as const } : {}), ...(sent !== undefined ? { images: sent } : {}), ...(attempt !== undefined ? { attempt } : {}), ...(launch !== undefined ? { launch } : {}) });
    // Treat a Say used as the prompt like a message delivered during the turn.
    this.#unanswered.clear();
    const own = sayRequestOf(say);
    if (own !== undefined) {
      this.#unanswered.add(own.request);
    }
    this.#carrying = launch !== undefined || own?.continuation !== undefined ? attempt : undefined;
    this.#start = await this.#worktreeState(current);
    // Clear the saved count when a prompt starts a new chain.
    if (continued === 0 && current?.turn_limit !== undefined) {
      void this.#recordTurnLimit(undefined).catch(console.error);
    }
  }

  // Exclude messages already delivered to this turn, including a Say that supplied its prompt.
  async #waiting(): Promise<WaitingMessage[]> {
    // Copy the IDs so an answer during the file read cannot cause redelivery to this turn.
    const given = new Set(this.#unanswered);
    const job = await this.#ports.store.jobs.read(this.#name, this.#ticket);
    return job?.created_at === this.#createdAt && job.state === 'working' ? (await waitingMessages(this.#dir)).filter(({ id }) => !given.has(id)) : [];
  }

  async #told({ id, text, say }: WaitingMessage, attempt: string): Promise<void> {
    await this.#ports.store.jobs.appendEvent(this.#name, this.#ticket, { ts: now(), iteration: this.#iteration, prompt: text, by: 'user', say, attempt });
    this.#unanswered.add(id);
  }

  // Include earlier unpublished text, which may contain the only answers to a Fix. If the log
  // cannot be read, fail publication instead of silently losing those answers.
  // Keep this synchronous. The session looks idle by this point and runner shutdown can begin.
  #withUnpublished(outcome: IdleOutcome): IdleOutcome {
    const earlier = this.#unpublished?.texts;
    this.#unpublished = undefined;
    if (!outcome.ok) {
      return outcome;
    }
    return earlier !== undefined ? { ...outcome, text: joinedTexts(outcome.text, earlier) }
      : { ok: false, code: 'publish_failed', message: 'The Report and Patch could not be published.', startedAt: outcome.startedAt, settled: outcome.settled };
  }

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

  // Keep the attempt on each answer so Say delivery proof can match it to its prompt.
  async #message(message: SDKMessage, attempt?: string): Promise<void> {
    const { jobs } = this.#ports.store;
    const { stateDir } = this.#ports.settings.config;
    // SDK messages may contain image bytes or login credentials.
    await jobs.appendEvent(this.#name, this.#ticket, { ts: now(), iteration: this.#iteration, message: scrubbed(withoutImageData(message)) as SDKMessage, ...(attempt !== undefined ? { attempt } : {}) });
    if (answered(message)) {
      // Log the answer first so a removed file proves it was answered. Fail the turn if the
      // file cannot be removed, or the message could be delivered again and again.
      for (const id of [...this.#unanswered]) {
        await messageAnswered(this.#dir, id);
        this.#unanswered.delete(id);
      }
    }
    if (attempt !== undefined && attempt === this.#carrying && answered(message)) {
      // The journal needs the logged answer as proof. Queue finalization without waiting.
      this.#carrying = undefined;
      void this.#closeContinuation().catch((error: unknown) => console.error(error));
    }
    if (message.type === 'system' && message.subtype === 'init' && message.permissionMode === this.session.permissionMode) {
      // Abort holds the operation lock while it waits for this session to close.
      void this.#recordSession(message.session_id);
    }
    if (message.type === 'system' && message.subtype === 'init' && !message.slash_commands.includes(IMPLEMENT_SKILL) && !(await pinBearing(this.#dir)) && turnSkills(await jobSkills(stateDir, jobs.eventsPath(this.#name, this.#ticket)), this.#step).includes(IMPLEMENT_SKILL)) {
      await this.#recordSkillMissing();
    }
  }

  // Finalize journals with recorded proof so the job can take commands during the turn.
  #closeContinuation(): Promise<void> {
    return this.#ports.locks.locked(async () => {
      const job = await this.#ports.store.jobs.read(this.#name, this.#ticket);
      if (job?.created_at !== this.#createdAt) {
        return;
      }
      const { checkpoint } = await validateRecovery(this.#ports, job);
      await (checkpoint === undefined ? undefined : finalizeJournals(this.#ports, job, withoutRefused(job, checkpoint)));
    });
  }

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

  // Use the same cap the turn ran with. Queue the count update without waiting for the lock.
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

  // Without the skill, Claude receives /implement as plain text.
  async #recordSkillMissing(): Promise<void> {
    const { jobs } = this.#ports.store;
    const log = await readFile(jobs.eventsPath(this.#name, this.#ticket), 'utf8').catch(() => '');
    const recorded = (line: string): boolean => {
      try {
        return (JSON.parse(line) as { type?: unknown }).type === SKILL_MISSING;
      } catch { // A malformed log line cannot prove the event was recorded.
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
      if (job?.created_at === this.#createdAt) {
        const owner = { workspace: job.workspace, ticket: job.ticket, created_at: job.created_at, vendor: 'claude' as const, step_id: IMPLEMENTER_SESSION };
        await recordScratchSession(this.#dir, scratchKey(IMPLEMENTER_SESSION, IMPLEMENTER_SESSION), owner, sessionId).catch((error: unknown) => console.error(error));
      }
    });
  }

  async #agentLaunch(claimed: Job): Promise<AgentLaunch | undefined> {
    const job = (await this.#ownJob()) ?? claimed;
    return implementerLaunch(this.#ports, job, turnKind(job));
  }
}
