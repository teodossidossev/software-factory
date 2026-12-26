// Run the Implementer's turns in one Claude session, one SDK query at a time.
// Continuations and a stall resend take priority over queued prompts.
import type { SandboxSettings, SDKMessage, SDKResultMessage, SpawnedProcess, SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import type { ChildProcess } from 'node:child_process';
import type { ImageRef } from './attachments.js';
import { assistantText, EarlierParts, isReplay, type MessageHooks, type Queued, takesMessages, toolCalls, type TurnInput, turnInput, type TurnResult, waitingTurn } from './turn-input.js';
import { forgetSessionTmp, makeSessionTmp, missing, removeSessionTmp } from './host-tmp.js';
import type { ReviewEffort } from './config.js';
import type { ResultRef } from './decision-records.js';
import type { GuardedClaudeSpawn } from './execution/agent-runs.js';
import type { AgentLaunch } from './execution/workflow-agent-launch.js';
import { claudeUsage } from './claude-usage.js';
import { attemptId } from './review-results.js';
import { IMPLEMENTER_TOOLS } from './rules.js';
import { type PathDenials, withSandboxDenials } from './sandbox-denials.js';
import { type RestartLog, restartOnVanished } from './sandbox-restart.js';
import { factoryRoots, reapOrphanedSandboxes } from './sandbox-reaper.js';
import { BWRAP_MISSING, classicWrapper, SANDBOX_UNAVAILABLE, type WrappedSpawn } from './session-wrapper.js';
import { type Stall, type StallAction, stallNote, type ToolStallOptions, ToolStallWatch } from './tool-stall.js';
import { type Diagnostics, failureOf, resultFailure, sandboxFailure, StallError, TurnError } from './turn-failure.js';
import { sessionEnvironment, withSandboxEnvDenials } from './session-environment.js';

export { sandboxEnvDenials, sessionEnvironment, withSandboxEnvDenials } from './session-environment.js';

export interface SessionOptions {
  cwd: string;
  maxTurns: number;
  claudePath: string | undefined;
  // Undefined starts a new Claude session.
  sessionId?: string | undefined;
  // Undefined disables the SDK sandbox and leaves wrapping to the guarded launch, if any.
  sandbox?: SandboxSettings | undefined;
  // Undefined uses the user's Claude Code model.
  model?: string | undefined;
  // Undefined uses the user's Claude Code effort.
  effort?: ReviewEffort | undefined;
  // Read once on the first successful load. Empty text omits the option.
  // Claude Code keeps the session's saved prompt on resume.
  systemPrompt?: (() => Promise<string>) | undefined;
  // Defaults to zero per chain.
  turnLimitContinues?: number | undefined;
  // When supplied, use this turn's options as-is. Omitted fields skip the session defaults.
  // Sandbox retries reuse the selection.
  turnOptions?: (() => Promise<TurnOptions>) | undefined;
  // Rebuild denials when the temp directory or guarded launch's mounts change.
  pathDenials?: ((sessionTmp: string, mounted?: readonly string[]) => Promise<PathDenials>) | undefined;
  // Defaults to os.tmpdir().
  tmp?: string | undefined;
  // Allow exact Bash commands. Only smoke mode uses a prefix rule.
  allowCommands?: string[] | undefined;
  // Use dontAsk for sf smoke so permission classification cannot intercept the sandbox probe.
  smokeMode?: boolean | undefined;
  // Override the grace period after a result, in milliseconds.
  streamGraceMs?: number | undefined;
  // Resolve the skill folders anew for each wrapper.
  skills?: (() => Promise<string[]>) | undefined;
  toolStall?: ToolStallOptions | undefined;
  // Resolve a guarded launch for each query start. Undefined uses the session sandbox setting.
  agentLaunch?: (() => Promise<AgentLaunch | undefined>) | undefined;
}

export type TurnOptions = Pick<SessionOptions, 'model' | 'effort' | 'maxTurns' | 'turnLimitContinues' | 'toolStall'>;

// A background task can hold the stream open. After the grace period, keep the result and abort.
export const STREAM_GRACE_MS = 120_000;

// Turns wait for their commands, so disable Bash background tasks.
export const SESSION_SHELL_ENV = { BASH_DEFAULT_TIMEOUT_MS: '1200000', BASH_MAX_TIMEOUT_MS: '3600000', CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1' } as const;

// Give Claude Code time to exit before looking for the sandboxes it leaves behind.
const REAP_AFTER_QUERY_MS = 3_000;

// Disable hooks from settings files. The file-tool guard passed to query() remains active.
export const JOB_SESSION_SETTINGS = { disableAllHooks: true } as const;

// The SDK strips NODE_OPTIONS when starting Claude Code. Pass it through settings.env
// so the runner's heap cap reaches the commands Claude Code starts.
export function jobSessionSettings(environment: Record<string, string>): { disableAllHooks: true; env?: { NODE_OPTIONS: string } } {
  return { ...JOB_SESSION_SETTINGS, ...(environment.NODE_OPTIONS !== undefined ? { env: { NODE_OPTIONS: environment.NODE_OPTIONS } } : {}) };
}

// Use strict MCP config to keep connectors and servers from the project or plugins out.
export const IMPLEMENTER_SESSION_TOOLS = { tools: [...IMPLEMENTER_TOOLS], strictMcpConfig: true, mcpServers: {} };

// Allow these tools explicitly so the dontAsk smoke session can use them.
export const SMOKE_TOOLS = ['Read', 'Edit', 'Write', 'Glob', 'Grep', 'TodoWrite'] as const;

export const PROBE_SCRIPT_NAME = 'probe.mjs';
export const SMOKE_PROBE_RULE = `Bash(node ${PROBE_SCRIPT_NAME}:*)`;

function sessionPermissionMode(smokeMode: boolean | undefined): 'auto' | 'dontAsk' {
  return smokeMode === true ? 'dontAsk' : 'auto';
}

export function sessionAllowedTools(options: Pick<SessionOptions, 'allowCommands' | 'smokeMode'>): string[] {
  const commands = options.allowCommands ?? [];
  if (options.smokeMode === true) {
    return [...(commands.length > 0 ? [SMOKE_PROBE_RULE] : []), ...SMOKE_TOOLS];
  }
  return commands.map((command) => `Bash(${command})`);
}

// Use 'user' only for text the user supplied or chose to send.
export type PromptSender = 'user' | 'factory';

// Main-thread calls only.
export interface ToolCall { name: string; input: unknown }

// continued counts earlier continuations in the chain. allowed is the cap for this turn.
export interface LimitedTurn { calls: ToolCall[]; continued: number; allowed: number }

export type LimitAnswer = { prompt: string } | { stop: string };

export interface StartedTurn { attempt: string; startedAt: string; continued: number; stalls: number }

export type TurnEnd = { kind: 'done' } | { kind: 'turn_limit'; continued: boolean } | { kind: 'stall'; resent: boolean } | ({ kind: 'failed'; code: string; message: string } & Diagnostics) | { kind: 'interrupted' };

// Keep the SDK result after an error or close. Clear it when Claude confirms a follow-up message.
// costUsd is the change in the session's USD total, or null if either total is unknown.
export interface FinishedTurn extends StartedTurn { end: TurnEnd; requested?: string | undefined; result: SDKResultMessage | undefined; model: string | undefined; costUsd: number | null }

// refused stops a continuation or resend, for example when it would exceed the workflow
// budget. limit.at records when the limit was observed.
export interface SettledTurn { ref?: ResultRef | undefined; at?: string | undefined; limit?: { at: string; provider: 'claude' | 'codex'; resets_at: string; kind?: 'login' } | undefined; refused?: { code: string; message: string } }

export type IdleOutcome = (
  | {
      ok: true;
      sessionId: string;
      // List the latest reply first, then earlier successful replies newest first.
      text: string;
      // Denied tool names collected across the drain.
      denials: string[];
      startedAt: string;
      result: SDKResultMessage;
    }
  | ({ ok: false; code: string; message: string; startedAt: string } & Diagnostics)
) & { settled?: SettledTurn | undefined };

export interface SessionHooks extends MessageHooks {
  // Awaited in order. TurnInput can hold replies until Claude confirms delivery
  // of earlier user messages.
  message(message: SDKMessage, attempt?: string): Promise<void>;
  // continued is zero for a fresh chain. See Queued for the delivery evidence and launch key.
  prompt(prompt: string, continued: number, images: ImageRef[] | undefined, by: PromptSender, said?: string, say?: string, attempt?: string, launch?: string): Promise<void>;
  // Without this hook, hitting the turn limit fails with max_turns.
  turnLimit?(turn: LimitedTurn): Promise<LimitAnswer>;
  // Called before aborting a stream that outlives its result. waitedS is rounded up to seconds.
  streamStuck?(waitedS: number): Promise<void>;
  toolStalled?(stall: Stall, action: StallAction): Promise<void>;
  // A retry is logged to stderr if this hook is absent or fails.
  sandboxRestarted?: RestartLog;
  // Runs before the prompt hook. Errors are logged.
  turnStarted?(turn: StartedTurn): Promise<void>;
  // Awaited before the next turn or idle, including when close interrupts a turn.
  // Its return value goes to idle. Errors are logged and leave idle without settlement details.
  turnFinished?(turn: FinishedTurn): Promise<SettledTurn | undefined>;
  idle(outcome: IdleOutcome): Promise<void>;
}

const MAX_TURNS_TEXT = /maximum number of turns/i;

// Safe to call from the session's own idle hook.
export async function endSession(live: Map<string, { session: ImplementerSession }>, key: string): Promise<void> {
  const ended = live.get(key);
  live.delete(key);
  await ended?.session.close();
}

// Clean up temporary directories for sessions collected without close().
const droppedSessions = new FinalizationRegistry<string>((dir) => void removeSessionTmp(dir));

export class ImplementerSession {
  readonly #options: SessionOptions;
  readonly #hooks: SessionHooks;
  readonly #queue: Queued[] = [];
  #sessionId: string | undefined;
  #running = false;
  #closed = false;
  #abort: AbortController | undefined;
  // Main-thread calls from the latest turn, cleared on a confirmed follow-up after a result.
  #calls: ToolCall[] = [];
  #drained: Promise<void> = Promise.resolve();
  #denials: PathDenials | undefined;
  // Allocated lazily and replaced if removed between turns.
  #tmp: string | undefined;
  #systemPrompt: string | undefined;
  #seen: { requested?: string | undefined; result?: SDKResultMessage | undefined; model?: string } = {};
  #turnOptions: TurnOptions;
  // Previous USD total. Null means the baseline is unknown.
  #costTotal: number | null = null;
  #settled: SettledTurn | undefined;
  #input: TurnInput | undefined;
  // Set by wake() and reset before each read of waiting messages.
  #woken = false;
  #earlier = new EarlierParts();

  constructor(options: SessionOptions, hooks: SessionHooks) {
    this.#options = this.#turnOptions = options;
    this.#hooks = hooks;
    this.#sessionId = options.sessionId;
  }

  // The SDK init message must report this mode.
  get permissionMode(): 'auto' | 'dontAsk' {
    return sessionPermissionMode(this.#options.smokeMode);
  }

  get sessionId(): string | undefined {
    return this.#sessionId;
  }

  get busy(): boolean {
    return this.#running;
  }

  // Wake an active session that accepts waiting messages. Does not start an idle session.
  wake(): boolean {
    if (!this.#running || this.#closed || !takesMessages(this.#hooks)) {
      return false;
    }
    this.#woken = true;
    this.#input?.wake();
    return true;
  }

  // Resolves after the current drain and its idle hook.
  get ended(): Promise<void> {
    return this.#drained;
  }

  // When a prompt wraps the user's words, pass the original words as said.
  // say carries delivery evidence. launch identifies a journaled continuation.
  send(prompt: string, disallowedTools: string[], images?: ImageRef[], by: PromptSender = 'factory', said?: string, say?: string, launch?: string): void {
    if (this.#closed) {
      throw new Error('The session is closed.');
    }
    this.#queue.push({
      prompt, disallowedTools, by, ...(by === 'user' && said !== undefined ? { said } : {}), ...(say !== undefined ? { say } : {}), ...(launch !== undefined ? { launch } : {}), continued: 0, stalls: 0, ...(images !== undefined && images.length > 0 ? { images } : {}),
    });
    if (!this.#running) {
      this.#running = true;
      this.#drained = this.#drain();
    }
  }

  get tmp(): string | undefined {
    return this.#tmp;
  }

  // Safe from the session's own idle hook. By then #running is false, so close
  // can remove the temporary folder without waiting on the hook itself.
  // An interrupted drain skips the idle hook.
  async close(): Promise<void> {
    this.#closed = true;
    this.#queue.length = 0;
    this.#abort?.abort();
    if (this.#running) {
      await this.#drained;
    }
    const tmp = this.#tmp;
    this.#tmp = undefined;
    droppedSessions.unregister(this);
    await removeSessionTmp(tmp);
  }

  async #drain(): Promise<void> {
    const startedAt = new Date().toISOString();
    const denials: string[] = [];
    let outcome: IdleOutcome | undefined;
    try {
      let next = this.#queue.shift();
      while (next !== undefined && !this.#closed) {
        const started = await this.#started(next);
        let turn: TurnResult;
        try {
          turn = await this.#turn(next, started.attempt);
        } catch (error) {
          let again: Queued;
          try {
            again = await this.#again(next, error);
          } catch (failure) {
            const { code, hold: _hold, ...failed } = failureOf(failure);
            await this.#settle(started, this.#closed ? { kind: 'interrupted' } : code === 'max_turns' ? { kind: 'turn_limit', continued: false } : code === 'tool_stalled' ? { kind: 'stall', resent: false } : { kind: 'failed', code, ...failed });
            throw failure;
          }
          await this.#settle(started, again.stalls > next.stalls ? { kind: 'stall', resent: true } : { kind: 'turn_limit', continued: true });
          if (this.#settled?.refused !== undefined) throw new TurnError(this.#settled.refused.code, this.#settled.refused.message);
          denials.push(...this.#earlier.denied);
          next = again;
          continue;
        }
        await this.#settle(started, { kind: 'done' });
        denials.push(...turn.denials);
        outcome = { ok: true, sessionId: this.#sessionId!, text: turn.text, denials, startedAt, result: turn.result, settled: this.#settled };
        next = await this.#next(next, turn.text);
      }
    } catch (error) {
      // Drop queued prompts on failure. Waiting messages remain pending.
      this.#queue.length = 0;
      this.#running = false;
      outcome = { ok: false, ...failureOf(error), startedAt, settled: this.#settled };
    }
    if (this.#closed) {
      this.#running = false;
      return;
    }
    try {
      await this.#hooks.idle(outcome!);
    } catch (error) {
      console.error(error);
    }
  }

  // Check the queue after the async read and look again after a wake before going idle.
  async #next(turn: Queued, text: string): Promise<Queued | undefined> {
    do {
      this.#woken = false;
      const waiting = this.#queue.length > 0 ? undefined : await waitingTurn(this.#hooks, turn, text);
      const next = this.#queue.shift() ?? waiting;
      if (next !== undefined || this.#closed) {
        return next;
      }
    } while (this.#woken);
    this.#running = false;
    return undefined;
  }

  async #started(next: Queued): Promise<StartedTurn> {
    const startedAt = new Date().toISOString();
    const started: StartedTurn = { attempt: attemptId(startedAt), startedAt, continued: next.continued, stalls: next.stalls };
    this.#seen = {};
    // A new session starts at zero. A resumed session can start with an unknown cost baseline.
    if (this.#sessionId === undefined) {
      this.#costTotal = 0;
    }
    await this.#hooks.turnStarted?.(started).catch((error: unknown) => console.error(error));
    return started;
  }

  // Use the difference between session totals to avoid charging earlier turns again.
  async #settle(started: StartedTurn, end: TurnEnd): Promise<void> {
    const { requested, result, model } = this.#seen;
    const total = result === undefined ? null : claudeUsage(result).costUsd;
    const costUsd = total === null || this.#costTotal === null ? null : Math.round((total - this.#costTotal) * 1e6) / 1e6;
    this.#costTotal = total;
    this.#settled = undefined;
    try {
      this.#settled = (await this.#hooks.turnFinished?.({ ...started, end, requested, result, model, costUsd })) ?? undefined;
    } catch (error) {
      console.error(error);
    }
  }

  // Apply the chain's continuation cap even if the hook supplies another prompt.
  async #continuation(turn: Queued): Promise<Queued | string | undefined> {
    if (this.#hooks.turnLimit === undefined) {
      return undefined;
    }
    const allowed = this.#turnOptions.turnLimitContinues ?? 0;
    const answer = await this.#hooks.turnLimit({ calls: [...this.#calls], continued: turn.continued, allowed });
    if ('stop' in answer) {
      return answer.stop;
    }
    return turn.continued < allowed ? { prompt: answer.prompt, disallowedTools: turn.disallowedTools, by: 'factory', report: this.#earlier.text, continued: turn.continued + 1, stalls: turn.stalls } : undefined;
  }

  async #again(turn: Queued, error: unknown): Promise<Queued> {
    if (error instanceof StallError) {
      return this.#resend(turn, error);
    }
    if (!(error instanceof TurnError) || error.code !== 'max_turns') {
      throw error;
    }
    const continuation = await this.#continuation(turn);
    if (typeof continuation === 'string') {
      throw new TurnError('max_turns', continuation);
    }
    if (continuation === undefined || this.#closed) {
      throw error;
    }
    return continuation;
  }

  // Resend the stalled part's instruction once per chain with the stall note appended.
  // Keep the leading slash command and the deny list. The resend carries no images.
  async #resend(turn: Queued, error: StallError): Promise<Queued> {
    if (this.#closed) {
      throw error;
    }
    const action: StallAction = turn.stalls === 0 ? 'resent' : 'stopped';
    await this.#hooks.toolStalled?.(error.stall, action).catch((failure: unknown) => console.error(failure));
    if (action === 'stopped' || this.#closed) {
      throw error;
    }
    return { prompt: `${this.#earlier.instruction(turn.prompt)}\n\n${stallNote(error.stall)}`, disallowedTools: turn.disallowedTools, by: 'factory', report: this.#earlier.text, continued: turn.continued, stalls: turn.stalls + 1 };
  }

  // The timer does not keep the runner alive. If it exits first, the server can reap
  // its orphaned Bash sandboxes.
  #reapAfterQuery(): void {
    setTimeout(() => {
      void (async () => {
        try {
          await reapOrphanedSandboxes(factoryRoots());
        } catch (error) {
          console.error(`sandbox reaper: failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      })();
    }, REAP_AFTER_QUERY_MS).unref();
  }

  // A missing bwrap fails a turn that needs the session wrapper.
  async #wrapper(launch: AgentLaunch | undefined, denials: PathDenials | undefined, tmp: string, signal: AbortSignal): Promise<WrappedSpawn | GuardedClaudeSpawn | undefined> {
    if (launch !== undefined) {
      // When the launch checks scratch ownership, discard a saved session ID with no match.
      if (launch.ownedSession !== undefined && this.#sessionId === this.#options.sessionId && launch.ownedSession !== this.#sessionId) this.#sessionId = undefined;
      return (await import('./execution/agent-runs.js')).guardedTurn(launch, denials?.sandbox.denyRead ?? [], () => !this.#closed, signal);
    }
    if (this.#options.sandbox === undefined) {
      return undefined;
    }
    const wrapped = await classicWrapper(denials?.sandbox, { worktree: this.#options.cwd, sessionTmp: tmp }, this.#options.skills ?? (async () => []));
    if (wrapped === undefined) {
      throw new TurnError(SANDBOX_UNAVAILABLE, BWRAP_MISSING);
    }
    return wrapped;
  }

  // A guarded launch can hold the turn even after a result. Check the fallback wrapper
  // only if the turn produced no result. Pass retryable startup failures to restartOnVanished.
  async #wrapperFailure(wrapper: WrappedSpawn | GuardedClaudeSpawn | undefined, resulted: boolean, costUsd?: number | null): Promise<TurnError | undefined> {
    const hold = wrapper !== undefined && 'observe' in wrapper ? await wrapper.hold(this.#closed, costUsd) : undefined;
    if (hold !== undefined) {
      return sandboxFailure(hold.message, (wrapper as GuardedClaudeSpawn).vanished(), hold.code, { hold });
    }
    const failure = wrapper === undefined || 'observe' in wrapper || resulted ? undefined : await wrapper.failure();
    return failure === undefined ? undefined : sandboxFailure(failure, (wrapper as WrappedSpawn).vanished(), undefined, undefined, (wrapper as WrappedSpawn).configBindFailure());
  }

  // Call the prompt hook once so sandbox retries do not record duplicate prompts.
  // Reuse the turn options on retries.
  async #turn(next: Queued, attempt: string): Promise<TurnResult> {
    this.#calls = [];
    this.#earlier = new EarlierParts(next.report);
    this.#turnOptions = (await this.#options.turnOptions?.()) ?? this.#options;
    this.#seen.requested = this.#turnOptions.model;
    await this.#hooks.prompt(next.prompt, next.continued, next.images, next.by, next.said, next.say, attempt, next.launch);
    return restartOnVanished("The Implementer's sandbox", () => this.#start(next, attempt), () => {
      this.#denials = this.#closed ? this.#denials : undefined;
      return !this.#closed;
    }, this.#hooks.sandboxRestarted?.bind(this.#hooks));
  }

  async #start(next: Queued, attempt: string): Promise<TurnResult> {
    const { prompt, disallowedTools, images } = next;
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    this.#systemPrompt ??= (await this.#options.systemPrompt?.()) ?? '';
    if (this.#closed) {
      throw new TurnError('closed', 'The session was closed before the turn started.');
    }
    // Use a fresh temp directory and denials. Another process may have taken the vacated path.
    if (this.#tmp !== undefined && (await missing(this.#tmp))) {
      const gone = this.#tmp;
      this.#tmp = undefined;
      this.#denials = undefined;
      droppedSessions.unregister(this);
      forgetSessionTmp(gone);
      console.error("The Implementer session's temporary folder was removed between two turns; the next turn runs in a new one.");
    }
    // Allocate the temporary directory first so the denials can preserve access to it.
    if (this.#tmp === undefined) {
      this.#tmp = await makeSessionTmp(this.#options.tmp);
      droppedSessions.register(this, this.#tmp, this);
    }
    // Build denials for this launch's mounts so both the file guard and the sandbox agree.
    const launch = await this.#options.agentLaunch?.();
    const mounted = launch === undefined ? [] : (await import('./execution/agent-runs.js')).launchMounts(launch);
    if ((this.#denials?.claudeTmp.mounted ?? []).join('\n') !== mounted.join('\n')) this.#denials = undefined;
    if (this.#denials === undefined && this.#options.pathDenials !== undefined) {
      try {
        this.#denials = await this.#options.pathDenials(this.#tmp, mounted);
      } catch (error) {
        // Preserve the denial's error code so the job can report the refusal.
        const code = (error as { code?: unknown }).code;
        throw new TurnError(typeof code === 'string' && /^[a-z][a-z_]*$/.test(code) ? code : 'session_failed', error instanceof Error ? error.message : String(error));
      }
    }
    const denials = this.#denials;
    const abortController = new AbortController();
    this.#abort = abortController;
    // A failed input setup must release the guarded launch's scratch lease.
    const wrapper = await this.#wrapper(launch, denials, this.#tmp, abortController.signal);
    const input = await turnInput(wrapper !== undefined && 'observe' in wrapper ? wrapper.prompt(prompt) : prompt, images, this.#hooks, next.waited).catch(async (error: unknown) => { await (wrapper !== undefined && 'observe' in wrapper ? wrapper.dispose() : undefined); throw error; });
    // Dispose the guarded launch before close removes the temporary directory.
    if (this.#closed) {
      await (wrapper !== undefined && 'observe' in wrapper ? wrapper.dispose() : undefined);
      throw new TurnError('closed', 'The session was closed before the turn started.');
    }
    const own = (this.#input = input.own);
    const environment = sessionEnvironment();
    const sandbox = withSandboxEnvDenials(withSandboxDenials(this.#options.sandbox, denials?.sandbox, denials?.claudeTmp), environment);
    const mode = this.permissionMode;
    const allowed = sessionAllowedTools(this.#options);
    // The stall watch needs the wrapper PID to find its descendant commands.
    let root: number | undefined;
    const wrapped = wrapper?.spawn;
    const spawnTracked = wrapped === undefined ? undefined : (options: SpawnOptions): SpawnedProcess => {
      const spawned = wrapped(options);
      root = (spawned as ChildProcess).pid;
      return spawned;
    };
    const turn = query({
      prompt: input.prompt,
      options: {
        ...input.options,
        abortController,
        cwd: this.#options.cwd,
        permissionMode: mode,
        settingSources: ['user', 'project'],
        settings: jobSessionSettings(environment),
        ...IMPLEMENTER_SESSION_TOOLS,
        disallowedTools: [...disallowedTools, ...(denials?.tools ?? [])],
        ...(allowed.length > 0 ? { allowedTools: allowed } : {}),
        maxTurns: this.#turnOptions.maxTurns,
        // Request startup failure results and keep Claude Code sockets in the session temp folder.
        env: { ...environment, ...SESSION_SHELL_ENV, CLAUDE_CODE_STARTUP_FAILURE_RESULTS: '1', CLAUDE_CODE_TMPDIR: this.#tmp },
        ...(this.#sessionId !== undefined ? { resume: this.#sessionId } : {}),
        ...(this.#systemPrompt !== '' ? { systemPrompt: { type: 'custom', prompt: [this.#systemPrompt], snapshot: true } } : {}),
        ...(sandbox !== undefined ? { sandbox } : {}),
        // Apply the file-tool guard in every permission mode.
        ...(denials?.hooks !== undefined ? { hooks: denials.hooks } : {}),
        ...(this.#seen.requested !== undefined ? { model: this.#seen.requested } : {}),
        ...(this.#turnOptions.effort !== undefined ? { effort: this.#turnOptions.effort } : {}),
        ...(this.#options.claudePath !== undefined ? { pathToClaudeCodeExecutable: this.#options.claudePath } : {}),
        ...(spawnTracked !== undefined ? { spawnClaudeCodeProcess: spawnTracked } : {}),
      },
    });
    let text = '';
    let result: SDKResultMessage | undefined;
    // After a result, a confirmed user message gets a fresh Bash watch.
    let stalled: Stall | undefined;
    const watching = (): ToolStallWatch | undefined => this.#turnOptions.toolStall === undefined ? undefined : new ToolStallWatch(this.#turnOptions.toolStall, () => root, (stall) => {
      if (!this.#closed && !abortController.signal.aborted && result === undefined) {
        stalled = stall;
        abortController.abort();
      }
    });
    let watch = watching();
    const stallError = (): StallError | undefined => (stalled !== undefined && result === undefined && !this.#closed ? new StallError(stalled) : undefined);
    // If the SDK stream stays open after a result, keep that result and stop the process.
    const graceMs = this.#options.streamGraceMs ?? STREAM_GRACE_MS;
    let grace: NodeJS.Timeout | undefined;
    let stuck = false;
    const endStuckStream = async (): Promise<void> => {
      if (!abortController.signal.aborted) {
        stuck = true;
        await this.#hooks.streamStuck?.(Math.ceil(graceMs / 1000)).catch((error: unknown) => console.error(error));
        // Give workflow hooks their own signal so the stream abort leaves close() in charge.
        if (this.#abort === abortController && !abortController.signal.aborted && wrapper !== undefined && 'observe' in wrapper) wrapper.launch.hooks?.relink((this.#abort = new AbortController()).signal);
        abortController.abort();
      }
    };
    try {
      for await (const message of turn) {
        // Leave any late user message pending for the next turn.
        if (stuck && own !== undefined) break;
        // Keep earlier text and use the next part's result for cost.
        if (own?.cameBack(message) === true && result !== undefined) {
          this.#earlier.add(text, result, own.beginPart());
          clearTimeout(grace);
          watch?.stop();
          [text, result, this.#seen.result, grace, watch, this.#calls] = ['', undefined, undefined, undefined, watching(), []];
        }
        // Let TurnInput check replays for delivery proof and keep them away from other handlers.
        if (own !== undefined && isReplay(message)) { await own.message(message, attempt); continue; }
        // Tell the watch about tool completion before a slow message hook can cause a false stall.
        watch?.see(message);
        if (wrapper !== undefined && 'observe' in wrapper) wrapper.observe(message);
        // Capture SDK model and result before the message hook can fail.
        if (message.type === 'system' && message.subtype === 'init' && typeof message.model === 'string') {
          this.#seen.model = message.model;
        }
        if (message.type === 'result') {
          this.#seen.result = message;
        }
        await (own ?? this.#hooks).message(message, attempt);
        if (message.type === 'system' && message.subtype === 'init') {
          if (message.permissionMode !== mode) {
            throw new TurnError('permission_mode_mismatch', `The Implementer reported permission mode "${message.permissionMode}" instead of "${mode}".`);
          }
          this.#sessionId = message.session_id;
        }
        text = assistantText(message) || text;
        this.#calls.push(...toolCalls(message));
        if (message.type === 'result') {
          result = message;
          // Keep input open while a sent message awaits confirmation.
          if (own?.owed !== true) input.done();
          grace ??= setTimeout(() => void endStuckStream(), graceMs);
        }
      }
    } catch (error) {
      // An abort from the grace timer keeps the result.
      if (stuck && result !== undefined) {
        return await this.#resulted(wrapper, text, result);
      }
      const hung = stallError();
      if (hung !== undefined) {
        throw hung;
      }
      const wrapped = error instanceof TurnError || abortController.signal.aborted ? undefined : await this.#wrapperFailure(wrapper, result !== undefined, result === undefined ? undefined : result.total_cost_usd ?? null);
      if (wrapped !== undefined) {
        throw wrapped;
      }
      // The SDK can throw after delivering error_max_turns. Preserve the turn limit outcome.
      const message = error instanceof Error ? error.message : String(error);
      if (!(error instanceof TurnError) && (result?.subtype === 'error_max_turns' || MAX_TURNS_TEXT.test(message))) {
        throw new TurnError('max_turns', `The turn ended with error_max_turns: ${message}`);
      }
      throw error;
    } finally {
      watch?.stop();
      clearTimeout(grace);
      this.#input = undefined;
      input.done();
      // Flush messages held for delivery proof before settling the turn.
      await own?.release(attempt).catch((error: unknown) => console.error(error));
      // Let guarded hooks settle before aborting, so the abort cannot swallow a pending hold.
      if (result !== undefined && !this.#closed && !abortController.signal.aborted && wrapper !== undefined && 'observe' in wrapper) await wrapper.launch.hooks?.settled().catch(() => undefined);
      // Abort the child before disposal waits to release the scratch lease.
      abortController.abort();
      await (wrapper !== undefined && 'observe' in wrapper ? wrapper.dispose() : undefined);
      this.#reapAfterQuery();
    }
    if (result === undefined) {
      throw stallError() ?? (await this.#wrapperFailure(wrapper, false)) ?? new TurnError('session_failed', 'The Implementer ended the turn without a result.');
    }
    return this.#resulted(wrapper, text, result);
  }

  async #resulted(wrapper: WrappedSpawn | GuardedClaudeSpawn | undefined, text: string, result: SDKResultMessage): Promise<TurnResult> {
    const cost = result.total_cost_usd ?? null;
    const held = result.subtype !== 'success' || result.is_error ? await this.#wrapperFailure(wrapper, true, cost) : wrapper !== undefined && 'observe' in wrapper ? await wrapper.hookFailure(cost) : undefined;
    return held === undefined ? this.#finished(text, result) : Promise.reject(held);
  }

  #finished(text: string, result: SDKResultMessage): TurnResult {
    if (result.subtype !== 'success' && result.startup_failure_reason === 'sandbox_required_unavailable') {
      throw new TurnError(SANDBOX_UNAVAILABLE, result.errors.join('; ') || 'The sandbox is not available.');
    }
    if (result.subtype !== 'success' || result.is_error) {
      throw resultFailure(result);
    }
    return this.#earlier.outcome(text || result.result, result);
  }
}
