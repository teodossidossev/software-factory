// The Implementer session driver: one Claude Agent SDK query() per turn, the first creating the
// session, every later one resuming it. Turns are serialized; prompts sent while a turn runs are
// queued and run in order. When the queue is empty the driver reports the outcome of the turns
// since it was last idle. Each prompt carries its own deny list; the driver does not know why.
// It knows nothing about jobs, Git or MCP.
// A turn that ends at maxTurns is put to the turnLimit hook: it answers with a
// continuation, which runs next in the same session with the same deny list, or with the reason
// the turn stops. Every prompt sent starts a chain; the driver sends at most turnLimitContinues
// continuations per chain, whatever the hook answers.
// With the sandbox on, every query's Claude Code runs inside the bwrap wrapper (session-wrapper.ts); a
// missing bwrap, or a wrapper that fails before Claude Code answers, fails the turn with
// sandbox_unavailable (but one on a denied entry gone since starts again, restartOnVanished), and Claude Code is never started without it.
// With the turn's toolStall, a Bash call the watch finds hung (tool-stall.ts) ends the turn; its instruction (#resend)
// is sent once more with the stall note, and a second stall in the chain fails it with tool_stalled.
// Each turn taken from the queue (a prompt sent, a continuation, a resend) is an attempt with its own id
// (attemptId of the time it was taken): turnStarted is told then, and turnFinished once it ended,
// however it ended, before the next one is taken or idle is told; a dropped prompt has none.
// A turn sent with sendAdmitted passes the admit hook once taken, before its prompt is told or its
// query starts (a rejection fails it), and runs once: no continuation, no resend.
// With the hooks waiting and told, the user's waiting messages go into the turn that runs (turn-input.ts),
// and after a turn that succeeded the oldest one left is the next turn; wake() makes the session look for them.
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

// The child's environment and its credentials hidden from sandboxed commands (src/session-environment.ts).
export { sandboxEnvDenials, sessionEnvironment, withSandboxEnvDenials } from './session-environment.js';

export interface SessionOptions {
  cwd: string;
  maxTurns: number;
  claudePath: string | undefined;
  // An existing session to resume; undefined starts a new one with the first turn.
  sessionId?: string | undefined;
  // Claude Code's sandbox for every turn, and the bwrap wrapper of its process (session-wrapper.ts)
  // under the path denials' lists; undefined (SF_SANDBOX=off) runs without either, as the gate does.
  sandbox?: SandboxSettings | undefined;
  // The model option of query(); undefined leaves the user's Claude Code default.
  model?: string | undefined;
  // The effort option of query(); undefined leaves the user's effortLevel.
  effort?: ReviewEffort | undefined;
  // The custom system prompt of every query(), verbatim, which Claude Code records for the session (snapshot) and keeps on resume; ''
  // leaves the option out. Asked by the first turn before its query() and kept; a failure fails that turn, and the next one asks again.
  systemPrompt?: (() => Promise<string>) | undefined;
  // Continuations after a turn limit per chain; default 0.
  turnLimitContinues?: number | undefined;
  // Each turn's own model, effort, maxTurns, turnLimitContinues and toolStall in place of the session's, one it leaves out too, asked
  // once as the turn starts and kept over its sandbox restarts and to its turn limit.
  turnOptions?: (() => Promise<TurnOptions>) | undefined;
  // Builds the session's path denials (src/sandbox-denials.ts) for its temporary folder and the files the turn's guarded launch
  // mounts (launchMounts; none without one): called by the first turn before its query(), and again by a turn whose launch mounts
  // others; its tools go on top of every prompt's deny list, its sandbox lists and claudeTmp into the sandbox settings of every
  // query and its hooks (the file-tool guard) are every query's hooks. A failure fails that turn.
  pathDenials?: ((sessionTmp: string, mounted?: readonly string[]) => Promise<PathDenials>) | undefined;
  // Where the session's temporary folder is made (default: os.tmpdir()).
  tmp?: string | undefined;
  // Commands allowed past the permission check: one exact allowedTools rule
  // Bash(<command>) each, never a prefix rule, but in a smoke session (smokeMode), which gets the
  // one prefix rule SMOKE_PROBE_RULE instead. Only sf smoke's probe sets it (config.ts,
  // smokeProbeAllow); the sandbox holds the command as any other.
  allowCommands?: string[] | undefined;
  // sf smoke's session only (turns.ts sets it exactly when config.smokeProbeAllow is set):
  // permission mode dontAsk, without the auto mode classifier, so the probe reaches the sandbox,
  // with SMOKE_TOOLS allowed and, given allowCommands, the prefix rule SMOKE_PROBE_RULE in place of
  // the exact rules: the only session with a prefix rule, so the Implementer adding to the
  // probe's command line still reaches the sandbox. dontAsk also approves any Bash command the
  // sandbox runs and the allow rules of the settings loaded; the sandbox, the path denials and every
  // other option stay a real job's. Without it (every real job): auto, the classifier.
  smokeMode?: boolean | undefined;
  // How long a turn's stream may stay open after its result (default STREAM_GRACE_MS); tests shorten it.
  streamGraceMs?: number | undefined;
  // The skill folders the wrapper binds (src/skills.ts), asked again for each turn's wrapper; none
  // without it.
  skills?: (() => Promise<string[]>) | undefined;
  // The watch of a turn's Bash calls (with turnOptions, the turn's own alone); undefined turns it off.
  toolStall?: ToolStallOptions | undefined;
  // A workflow claim's guarded launch, asked again for each turn (src/execution/workflow-agent-launch.ts); none: the classic wrapper.
  agentLaunch?: (() => Promise<AgentLaunch | undefined>) | undefined;
}

export type TurnOptions = Pick<SessionOptions, 'model' | 'effort' | 'maxTurns' | 'turnLimitContinues' | 'toolStall'>;

// After a turn's result, Claude Code ends its stream unless something keeps it alive (a background
// task, which SESSION_SHELL_ENV turns off): past this grace time the session ends the process,
// keeps the result and tells the streamStuck hook.
export const STREAM_GRACE_MS = 120_000;

// Claude Code's Bash tool in every Implementer session: no background task (run_in_background nor
// the move to the background of a command past its timeout; the guard refuses run_in_background
// too), a 20-minute default timeout and a 60-minute cap (a slow suite of a workspace, under load).
// A factory turn is synchronous: it waits for its commands.
export const SESSION_SHELL_ENV = { BASH_DEFAULT_TIMEOUT_MS: '1200000', BASH_MAX_TIMEOUT_MS: '3600000', CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1' } as const;

// How long after a query's end its orphaned sandboxes are looked for: Claude Code's process, whose
// sandboxes are orphaned only once it has exited, may take that long.
const REAP_AFTER_QUERY_MS = 3_000;

// The settings every Claude session of a job passes on top of its own: no hook from a settings
// file (a .claude/settings.json a job could have written) runs. The hooks passed to query(), such
// as the file-tool guard, still do.
export const JOB_SESSION_SETTINGS = { disableAllHooks: true } as const;

// The settings of a job's Claude session given its environment (sessionEnvironment's result):
// JOB_SESSION_SETTINGS, and the environment's NODE_OPTIONS (a job runner's heap cap) as the
// settings' env, which Claude Code passes on to every command it runs. Claude Code itself is not
// capped: the SDK starts it without the NODE_OPTIONS of the environment it is given.
export function jobSessionSettings(environment: Record<string, string>): { disableAllHooks: true; env?: { NODE_OPTIONS: string } } {
  return { ...JOB_SESSION_SETTINGS, ...(environment.NODE_OPTIONS !== undefined ? { env: { NODE_OPTIONS: environment.NODE_OPTIONS } } : {}) };
}

// The tools of every Implementer session, the smoke's included: IMPLEMENTER_TOOLS only (its
// sub-agents inherit the session's tools), and no MCP server: strictMcpConfig with no mcpServers
// leaves out the user's claude.ai connectors, a project's .mcp.json and the plugins' servers.
export const IMPLEMENTER_SESSION_TOOLS = { tools: [...IMPLEMENTER_TOOLS], strictMcpConfig: true, mcpServers: {} };

// The file tools the smoke's ticket needs, allowed in its dontAsk session.
export const SMOKE_TOOLS = ['Read', 'Edit', 'Write', 'Glob', 'Grep', 'TodoWrite'] as const;

// The smoke's sandbox probe script, in the root of its repository (live-smoke.ts).
export const PROBE_SCRIPT_NAME = 'probe.mjs';
// The allow rule of the probe in a smoke session: any `node probe.mjs …` call.
export const SMOKE_PROBE_RULE = `Bash(node ${PROBE_SCRIPT_NAME}:*)`;

// The permission mode of a session: dontAsk for the smoke's, auto for every other.
function sessionPermissionMode(smokeMode: boolean | undefined): 'auto' | 'dontAsk' {
  return smokeMode === true ? 'dontAsk' : 'auto';
}

// The allowedTools of a session's query(): none for a real job; in a smoke session
// SMOKE_PROBE_RULE when allowCommands is set, and SMOKE_TOOLS; else the exact Bash rules of
// allowCommands.
export function sessionAllowedTools(options: Pick<SessionOptions, 'allowCommands' | 'smokeMode'>): string[] {
  const commands = options.allowCommands ?? [];
  if (options.smokeMode === true) {
    return [...(commands.length > 0 ? [SMOKE_PROBE_RULE] : []), ...SMOKE_TOOLS];
  }
  return commands.map((command) => `Bash(${command})`);
}

// Who a prompt is from: the user (their own words, or a note or comments they chose to send) or
// the factory (every prompt it builds on its own, and every continuation and stall resend).
export type PromptSender = 'user' | 'factory';

// One tool call of the main thread of a turn, as the model made it.
export interface ToolCall { name: string; input: unknown }

// A turn that ended at maxTurns: its tool calls in order, the continuations its chain already
// had, and how many the chain may have (turnLimitContinues); one more runs only while
// continued < allowed.
export interface LimitedTurn { calls: ToolCall[]; continued: number; allowed: number }

// The hook's answer: the continuation to send (taken only when allowed), or why the turn stops.
export type LimitAnswer = { prompt: string } | { stop: string };

// A turn as it is taken from the queue: its attempt id, that time, and its chain's continuations and stalls before it.
export interface StartedTurn { attempt: string; startedAt: string; continued: number; stalls: number }

// How a turn ended: done; at the turn limit with a continuation next or not; stalled with its
// instruction resent or not; failed (code and message, as an idle outcome's, with its diagnostics:
// src/turn-failure.ts); or closed (interrupted).
export type TurnEnd = { kind: 'done' } | { kind: 'turn_limit'; continued: boolean } | { kind: 'stall'; resent: boolean } | ({ kind: 'failed'; code: string; message: string } & Diagnostics) | { kind: 'interrupted' };

// A finished turn, the model it requested, and what the SDK reported of it: its last result (also one an
// error or the close followed; none once a user's message came back after it), the model its init named, and its USD as the session's running total
// minus the total before it (0 for a new session; null when either is unknown).
export interface FinishedTurn extends StartedTurn { end: TurnEnd; requested?: string | undefined; result: SDKResultMessage | undefined; model: string | undefined; costUsd: number | null }

// What turnFinished settled: the turn's result file, the time of its settlement (at, also without a
// limit) and, for a usage limit or an expired login, the limit with its absolute reset (its at: when it
// was seen); carried to the idle outcome of the last turn.
// refused: the turn's chain may not go on (a workflow budget refused its continuation or resend; its stop is published): the chain fails with it.
// turn: the settled turn's attempt id, whether or not its record could be written.
export interface SettledTurn { ref?: ResultRef | undefined; at?: string | undefined; limit?: { at: string; provider: 'claude' | 'codex'; resets_at: string; kind?: 'login' } | undefined; refused?: { code: string; message: string }; turn?: string }

export type IdleOutcome = (
  | {
      ok: true;
      sessionId: string;
      // Text of the last assistant message of the last turn (or the result text); then, after an empty line, the texts before it that a user's message followed, the newest first.
      text: string;
      // Tool names of every denial since the driver was last idle.
      denials: string[];
      startedAt: string;
      result: SDKResultMessage;
    }
  | ({ ok: false; code: string; message: string; startedAt: string } & Diagnostics)
) & { settled?: SettledTurn | undefined };

export interface SessionHooks extends MessageHooks {
  // Every SDK message but a replay, in order; awaited before the next one is handled, but for those held for a user message's proof (TurnInput.message). attempt: its turn's (StartedTurn.attempt).
  message(message: SDKMessage, attempt?: string): Promise<void>;
  // A prompt is about to be sent as a turn; continued: as in Queued (0 starts a chain); images: the image blocks
  // that go with it, if any; by, said and launch: as in Queued; attempt: the turn's, as on its messages.
  prompt(prompt: string, continued: number, images: ImageRef[] | undefined, by: PromptSender, said?: string, say?: string, attempt?: string, launch?: string): Promise<void>;
  // A turn ended at maxTurns; without this hook it fails with max_turns as any failed turn.
  turnLimit?(turn: LimitedTurn): Promise<LimitAnswer>;
  // A turn's stream stayed open the grace time after its result (waitedS: that time in seconds); the
  // session then ends Claude Code and the turn finishes with the result.
  streamStuck?(waitedS: number): Promise<void>;
  // A Bash call of a turn hung and the session ended the turn: action resent, its instruction goes
  // again next; stopped, the chain had its resend and the turn fails with tool_stalled.
  toolStalled?(stall: Stall, action: StallAction): Promise<void>;
  // A turn's start failed on a denied entry gone since or the config's bind and starts again (restartOnVanished); without it, its line goes to stderr.
  sandboxRestarted?: RestartLog;
  // A turn was taken from the queue, before its prompt hook; a failure is logged.
  turnStarted?(turn: StartedTurn): Promise<void>;
  // A turn sent with sendAdmitted, taken from the queue: its admission after turnStarted and before its prompt hook and its
  // launch, mandatory. A rejection (or no hook) fails the turn with the rejection's code and message: nothing delivered or launched.
  admit?(turn: StartedTurn): Promise<void>;
  // The queue's end once close() was called, in place of idle: the last settled turn (outcome.settled), however it
  // ended, even when it had finished before the close; undefined when no turn ran. A failure is logged.
  closed?(outcome: IdleOutcome | undefined): Promise<void>;
  // A turn ended (also by close(), which waits for it); awaited before the next turn or idle, its
  // answer goes on the idle outcome. A failure is logged and settles nothing.
  turnFinished?(turn: FinishedTurn): Promise<SettledTurn | undefined>;
  // The queue is empty after one or more turns.
  idle(outcome: IdleOutcome): Promise<void>;
}

// The SDK's max-turns error: a result with error_max_turns, or the error it throws after it.
const MAX_TURNS_TEXT = /maximum number of turns/i;

// Ends the live session under key: taken out of the map, then closed, its temporary folder removed
// (a job handed over or pushed; a later message resumes it in a new session). Safe from the
// session's own idle hook (close()). No entry under key does nothing.
export async function endSession(live: Map<string, { session: ImplementerSession }>, key: string): Promise<void> {
  const ended = live.get(key);
  live.delete(key);
  await ended?.session.close();
}

// The temporary folders of sessions dropped without close() (a fallback: the hand-over and the push
// end theirs with endSession), removed once the session is collected; close() unregisters its own.
const droppedSessions = new FinalizationRegistry<string>((dir) => void removeSessionTmp(dir));

export class ImplementerSession {
  readonly #options: SessionOptions;
  readonly #hooks: SessionHooks;
  readonly #queue: Queued[] = [];
  #sessionId: string | undefined;
  #running = false;
  #closed = false;
  #abort: AbortController | undefined;
  // The tool calls of the turn running (or last run), since the last message that came after a result.
  #calls: ToolCall[] = [];
  #drained: Promise<void> = Promise.resolve();
  // The path denials, once the first turn has built them (again for a new folder).
  #denials: PathDenials | undefined;
  // The session's own temporary folder (CLAUDE_CODE_TMPDIR of every query), made by its first turn and
  // again by one that finds it gone; removed on close(), once collected (droppedSessions) or at exit.
  #tmp: string | undefined;
  #systemPrompt: string | undefined; // the option's text once a turn has asked for it; '' for none
  // The turn running (or last run): the model it requests, and the SDK's last result and its init's model.
  #seen: { requested?: string | undefined; result?: SDKResultMessage | undefined; model?: string } = {};
  // The options the turn running (or last run) took (turnOptions, else the session's).
  #turnOptions: TurnOptions;
  // The session's running USD total after the last turn; null when unknown (a resumed session's
  // first turn in this driver, a turn without one).
  #costTotal: number | null = null;
  // What turnFinished settled for the last turn.
  #settled: SettledTurn | undefined;
  // The input of the turn running, when it takes messages.
  #input: TurnInput | undefined;
  // wake() was called since the session last looked for waiting messages.
  #woken = false;
  // What the turn running (or last run) had before its last part.
  #earlier = new EarlierParts();

  constructor(options: SessionOptions, hooks: SessionHooks) {
    this.#options = this.#turnOptions = options;
    this.#hooks = hooks;
    this.#sessionId = options.sessionId;
  }

  // The permission mode the session runs in and its init message must report.
  get permissionMode(): 'auto' | 'dontAsk' {
    return sessionPermissionMode(this.#options.smokeMode);
  }

  get sessionId(): string | undefined {
    return this.#sessionId;
  }

  // True while a turn runs or prompts wait.
  get busy(): boolean {
    return this.#running;
  }

  // A message waits: the session looks for it. False, and nothing done, once it takes none any more: nothing
  // runs, the turns that ran are being published, or it is closed. Never starts a run.
  wake(): boolean {
    if (!this.#running || this.#closed || !takesMessages(this.#hooks)) {
      return false;
    }
    this.#woken = true;
    this.#input?.wake();
    return true;
  }

  // Resolves once the turns under way and their idle hook have ended.
  get ended(): Promise<void> {
    return this.#drained;
  }

  // images: sent after the prompt text in the same user message; without any, the prompt
  // goes to query() as the string (as TurnInput in a session that takes messages). by: who the prompt is from; 'user' only for the user's own words
  // or a note or comments they chose to send, so anything else is never read as theirs. said: with
  // 'user', the user's own words when the prompt puts text of the factory's before them. say: a held
  // Say's delivery evidence, recorded with the prompt (Queued's); launch: a continuation's launch key (Queued's).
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

  // A factory prompt as one turn its dequeue admits (SessionHooks.admit) before anything is delivered or launched; a turn
  // limit or a stall ends it as a failed turn, with no continuation and no resend.
  sendAdmitted(prompt: string, disallowedTools: string[]): void {
    if (this.#closed) {
      throw new Error('The session is closed.');
    }
    this.#queue.push({ prompt, disallowedTools, by: 'factory', admitted: true, continued: 0, stalls: 0 });
    if (!this.#running) {
      this.#running = true;
      this.#drained = this.#drain();
    }
  }

  // The session's temporary folder, once its first turn has made it.
  get tmp(): string | undefined {
    return this.#tmp;
  }

  // Ends the session: queued prompts are dropped, a running turn is aborted, and no idle outcome
  // is reported. Resolves once the turn has stopped and the session's temporary folder is removed.
  // Safe from the session's own idle hook (the hand-over closes it there): no turn runs then, and
  // the drain, which waits for the hook, is not waited for.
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
          await (next.admitted === true ? this.#admit(started) : undefined);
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
      // A failed turn drops the prompts still queued: the job needs a person now. The waiting messages wait on.
      this.#queue.length = 0;
      this.#running = false;
      outcome = { ok: false, ...failureOf(error), startedAt, settled: this.#settled };
    }
    if (this.#closed) {
      this.#running = false;
      // No idle once closed, however the last turn ended (close() waits for this).
      await this.#hooks.closed?.(outcome).catch((error: unknown) => console.error(error));
      return;
    }
    try {
      await this.#hooks.idle(outcome!);
    } catch (error) {
      console.error(error);
    }
  }

  // What runs after a turn that succeeded with text: the next prompt queued, else the oldest waiting message.
  // With neither the run ends here, in one step with that last look; a wake() during it makes it look again.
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

  // The attempt of a turn just taken from the queue, told to turnStarted.
  async #started(next: Queued): Promise<StartedTurn> {
    const startedAt = new Date().toISOString();
    const started: StartedTurn = { attempt: attemptId(startedAt), startedAt, continued: next.continued, stalls: next.stalls };
    this.#seen = {};
    // A turn of a new session: its running total starts at 0.
    if (this.#sessionId === undefined) {
      this.#costTotal = 0;
    }
    await this.#hooks.turnStarted?.(started).catch((error: unknown) => console.error(error));
    return started;
  }

  // The admission of a turn sent with sendAdmitted (SessionHooks.admit): its rejection, or no hook, as the turn's failure.
  async #admit(started: StartedTurn): Promise<void> {
    try {
      await (this.#hooks.admit === undefined ? Promise.reject(new TurnError('turn_unadmitted', 'The turn has no admission.')) : this.#hooks.admit(started));
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      throw error instanceof TurnError ? error : new TurnError(typeof code === 'string' ? code : 'turn_unadmitted', error instanceof Error ? error.message : String(error));
    }
  }

  // The end of a turn, told to turnFinished with what the SDK reported; its USD is the running
  // total's growth, null when either total is unknown (as claudeUsage: a zero only beside known tokens).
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

  // After a turn that ended at maxTurns: the continuation of its chain, the hook's reason to stop,
  // or undefined without the hook (the SDK's error stands). Bounded here: never more than
  // turnLimitContinues continuations per chain, whatever the hook answers.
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

  // The turn that runs next after a failed one: its continuation after the turn limit, or its
  // instruction once more after a stall; throws the turn's failure when none goes on.
  async #again(turn: Queued, error: unknown): Promise<Queued> {
    if (error instanceof StallError) {
      return this.#resend(turn, error);
    }
    if (!(error instanceof TurnError) || error.code !== 'max_turns' || turn.admitted === true) {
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

  // After a stall: the first of its chain sends the stalled part's instruction again verbatim (the turn's prompt, whose
  // leading slash command still runs, or the messages that began the part), its deny list and continued kept, no images,
  // the stall note after a blank line; a later one fails the turn. The toolStalled hook is told first, either way.
  async #resend(turn: Queued, error: StallError): Promise<Queued> {
    // Closed meanwhile: the turn ends as closed, and no stall is recorded.
    if (this.#closed) {
      throw error;
    }
    const action: StallAction = turn.stalls === 0 && turn.admitted !== true ? 'resent' : 'stopped';
    await this.#hooks.toolStalled?.(error.stall, action).catch((failure: unknown) => console.error(failure));
    if (action === 'stopped' || this.#closed) {
      throw error;
    }
    return { prompt: `${this.#earlier.instruction(turn.prompt)}\n\n${stallNote(error.stall)}`, disallowedTools: turn.disallowedTools, by: 'factory', report: this.#earlier.text, continued: turn.continued, stalls: turn.stalls + 1 };
  }

  // The Bash sandboxes the query's Claude Code left behind end once it has exited: looked
  // for REAP_AFTER_QUERY_MS after the query, under the factory's worktree root and state directory as
  // the environment names them. The timer holds neither the session nor its process: a runner that
  // exits sooner leaves them to sf serve's next look. Never throws.
  #reapAfterQuery(): void {
    setTimeout(() => {
      void (async () => {
        try {
          await reapOrphanedSandboxes(factoryRoots());
        } catch (error) {
          // factoryRoots refused the configuration (a relative SF_WORKTREE_ROOT): one line.
          console.error(`sandbox reaper: failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      })();
    }, REAP_AFTER_QUERY_MS).unref();
  }

  // The spawner of the wrapper for this turn's query, Claude Code's state folders made; undefined
  // without the sandbox (SF_SANDBOX=off). No bwrap on PATH fails the turn: nothing starts unwrapped. launch: the turn's guarded one.
  async #wrapper(launch: AgentLaunch | undefined, denials: PathDenials | undefined, tmp: string, signal: AbortSignal): Promise<WrappedSpawn | GuardedClaudeSpawn | undefined> {
    if (launch !== undefined) {
      // The job's recorded session resumes only while this run's scratch owns it; else the turn starts fresh.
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

  // A classic wrapper's failure (WrappedSpawn.failure), else a guarded launch's own hold (a refusal, a failed login), whether or not a result came; else undefined.
  // A vanished entry (either) or a failed config bind (classic) makes it one restartOnVanished starts again. costUsd: the result's total_cost_usd (null: none reported), for a during hook's hold.
  async #wrapperFailure(wrapper: WrappedSpawn | GuardedClaudeSpawn | undefined, resulted: boolean, costUsd?: number | null): Promise<TurnError | undefined> {
    // A closed session's attempt (Abort, Pause, a new session) is cancelled: reaped, never held.
    const hold = wrapper !== undefined && 'observe' in wrapper ? await wrapper.hold(this.#closed, costUsd) : undefined;
    if (hold !== undefined) {
      return sandboxFailure(hold.message, (wrapper as GuardedClaudeSpawn).vanished(), hold.code, { hold });
    }
    const failure = wrapper === undefined || 'observe' in wrapper || resulted ? undefined : await wrapper.failure();
    return failure === undefined ? undefined : sandboxFailure(failure, (wrapper as WrappedSpawn).vanished(), undefined, undefined, (wrapper as WrappedSpawn).configBindFailure());
  }

  // The turn's options asked and its prompt told once, then the start, begun again as restartOnVanished says; each restart goes to sandboxRestarted.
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

  // One start of the turn's query: its temporary folder and denials (made when missing), the wrapper, the query.
  async #start(next: Queued, attempt: string): Promise<TurnResult> {
    const { prompt, disallowedTools, images } = next;
    // Claude's query(), loaded once by the first turn (later ones reuse it); a failed load fails the turn.
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    this.#systemPrompt ??= (await this.#options.systemPrompt?.()) ?? '';
    // Closed while the hook ran (it reads the worktree), the SDK loaded or the system prompt was read: no turn starts.
    if (this.#closed) {
      throw new TurnError('closed', 'The session was closed before the turn started.');
    }
    // A folder removed since the last turn (another factory's sweep, a /tmp cleaner): forgotten with its
    // denials, both made anew below. Its path is never made again by name: another account may hold it.
    if (this.#tmp !== undefined && (await missing(this.#tmp))) {
      const gone = this.#tmp;
      this.#tmp = undefined;
      this.#denials = undefined;
      droppedSessions.unregister(this);
      forgetSessionTmp(gone); // nothing is removed at its path: whatever is there now is not the session's
      console.error("The Implementer session's temporary folder was removed between two turns; the next turn runs in a new one.");
    }
    // The session's temporary folder, before its path denials, which keep it.
    if (this.#tmp === undefined) {
      this.#tmp = await makeSessionTmp(this.#options.tmp);
      droppedSessions.register(this, this.#tmp, this);
    }
    // The turn's guarded launch, before the denials: its tools read exactly the files it mounts, denials built for others built anew.
    const launch = await this.#options.agentLaunch?.();
    const mounted = launch === undefined ? [] : (await import('./execution/agent-runs.js')).launchMounts(launch);
    if ((this.#denials?.claudeTmp.mounted ?? []).join('\n') !== mounted.join('\n')) this.#denials = undefined;
    if (this.#denials === undefined && this.#options.pathDenials !== undefined) {
      try {
        this.#denials = await this.#options.pathDenials(this.#tmp, mounted);
      } catch (error) {
        // A refusal with its own code (such as user_settings_weaken_sandbox) keeps it for the job.
        const code = (error as { code?: unknown }).code;
        throw new TurnError(typeof code === 'string' && /^[a-z][a-z_]*$/.test(code) ? code : 'session_failed', error instanceof Error ? error.message : String(error));
      }
    }
    const denials = this.#denials;
    const abortController = new AbortController();
    this.#abort = abortController;
    const wrapper = await this.#wrapper(launch, denials, this.#tmp, abortController.signal); // A guarded wrapper holds its scratch's lease until the turn's end: a failed prompt read gives it back. Its pinned skills' instructions go first.
    const input = await turnInput(wrapper !== undefined && 'observe' in wrapper ? wrapper.prompt(prompt) : prompt, images, this.#hooks, next.waited).catch(async (error: unknown) => { await (wrapper !== undefined && 'observe' in wrapper ? wrapper.dispose() : undefined); throw error; });
    // Closed meanwhile (an abort): no turn starts; close() waits for this drain, then removes the folder made here.
    if (this.#closed) {
      await (wrapper !== undefined && 'observe' in wrapper ? wrapper.dispose() : undefined);
      throw new TurnError('closed', 'The session was closed before the turn started.');
    }
    const own = (this.#input = input.own);
    const environment = sessionEnvironment();
    const sandbox = withSandboxEnvDenials(withSandboxDenials(this.#options.sandbox, denials?.sandbox, denials?.claudeTmp), environment);
    const mode = this.permissionMode;
    const allowed = sessionAllowedTools(this.#options);
    // The wrapper's pid, the root the stall probe reads /proc from: the wrapper's own spawner
    // (bwrap, session-wrapper.ts) starts Claude Code, and its process is kept here.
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
        // A known startup failure (such as an unavailable sandbox) then ends with a result message.
        // Claude Code keeps its temporary files and sockets in the session's own folder.
        env: { ...environment, ...SESSION_SHELL_ENV, CLAUDE_CODE_STARTUP_FAILURE_RESULTS: '1', CLAUDE_CODE_TMPDIR: this.#tmp },
        ...(this.#sessionId !== undefined ? { resume: this.#sessionId } : {}),
        ...(this.#systemPrompt !== '' ? { systemPrompt: { type: 'custom', prompt: [this.#systemPrompt], snapshot: true } } : {}), // on a resume too, where a recorded one wins
        ...(sandbox !== undefined ? { sandbox } : {}),
        // The file-tool guard, in every permission mode.
        ...(denials?.hooks !== undefined ? { hooks: denials.hooks } : {}),
        ...(this.#seen.requested !== undefined ? { model: this.#seen.requested } : {}),
        ...(this.#turnOptions.effort !== undefined ? { effort: this.#turnOptions.effort } : {}),
        ...(this.#options.claudePath !== undefined ? { pathToClaudeCodeExecutable: this.#options.claudePath } : {}),
        ...(spawnTracked !== undefined ? { spawnClaudeCodeProcess: spawnTracked } : {}),
      },
    });
    let text = '';
    let result: SDKResultMessage | undefined;
    // A hung Bash call ends the turn as close() does; a turn already ending (closed, aborted or past
    // its result) is never a stall. A message's own part of the turn, after a result, gets a new watch.
    let stalled: Stall | undefined;
    const watching = (): ToolStallWatch | undefined => this.#turnOptions.toolStall === undefined ? undefined : new ToolStallWatch(this.#turnOptions.toolStall, () => root, (stall) => {
      if (!this.#closed && !abortController.signal.aborted && result === undefined) {
        stalled = stall;
        abortController.abort();
      }
    });
    let watch = watching();
    const stallError = (): StallError | undefined => (stalled !== undefined && result === undefined && !this.#closed ? new StallError(stalled) : undefined);
    // The safety net, started by the first result (anew after a message's replay): a stream still open after the grace
    // time is stuck; the hook is told, then the process ended, and the turn finishes with its result.
    const graceMs = this.#options.streamGraceMs ?? STREAM_GRACE_MS;
    let grace: NodeJS.Timeout | undefined;
    let stuck = false;
    const endStuckStream = async (): Promise<void> => {
      if (!abortController.signal.aborted) {
        stuck = true;
        await this.#hooks.streamStuck?.(Math.ceil(graceMs / 1000)).catch((error: unknown) => console.error(error));
        // The stream ends, not its result's during hooks: they settle, a close() (#abort) still cancelling them; only while this turn owns #abort (one ended or replaced by a queued turn leaves it).
        if (this.#abort === abortController && !abortController.signal.aborted && wrapper !== undefined && 'observe' in wrapper) wrapper.launch.hooks?.relink((this.#abort = new AbortController()).signal);
        abortController.abort();
      }
    };
    try {
      for await (const message of turn) {
        if (stuck && own !== undefined) break; // the hook was told that the stream ends here: a message of the user that comes back only now waits for the next turn
        // A message of the user came back after a result: at once that result no longer ends the turn nor measures it (its cost is in the next one's), and its text is kept for the outcome.
        if (own?.cameBack(message) === true && result !== undefined) {
          this.#earlier.add(text, result, own.beginPart());
          clearTimeout(grace);
          watch?.stop();
          [text, result, this.#seen.result, grace, watch, this.#calls] = ['', undefined, undefined, undefined, watching(), []];
        }
        if (own !== undefined && isReplay(message)) { await own.message(message, attempt); continue; } // it only shows what the session has: no message hook, no watch and no guarded launch gets it
        // Before the hook: a tool_result closes its call while the hook still writes the message; a guarded launch sees a failed login.
        watch?.see(message);
        if (wrapper !== undefined && 'observe' in wrapper) wrapper.observe(message);
        // Measured before the hook, which may fail: the turn settles with what the SDK reported.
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
          if (own?.owed !== true) input.done(); // else a message put in is not back yet: its replay takes the turn on to the next result
          grace ??= setTimeout(() => void endStuckStream(), graceMs);
        }
      }
    } catch (error) {
      // The safety net ended a stuck stream after its result: the turn goes on with that result.
      if (stuck && result !== undefined) {
        return await this.#resulted(wrapper, text, result);
      }
      // The watch ended a turn whose Bash call hung.
      const hung = stallError();
      if (hung !== undefined) {
        throw hung;
      }
      // A failure of the wrapper before the result fails the turn as the sandbox's; the session's own
      // refusals (TurnError) and a turn it aborted (closed) stand as they are.
      const wrapped = error instanceof TurnError || abortController.signal.aborted ? undefined : await this.#wrapperFailure(wrapper, result !== undefined, result === undefined ? undefined : result.total_cost_usd ?? null);
      if (wrapped !== undefined) {
        throw wrapped;
      }
      // The SDK throws after the CLI's error_max_turns result: the turn limit, not a failed session.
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
      await own?.release(attempt).catch((error: unknown) => console.error(error)); // the messages a turn cut off held for an older one's proof
      // A turn that got its result, neither closed nor stalled: its during hooks settle first (within their own
      // limits), so the abort below never cancels a failure still on its way (thrown again by #resulted).
      if (result !== undefined && !this.#closed && !abortController.signal.aborted && wrapper !== undefined && 'observe' in wrapper) await wrapper.launch.hooks?.settled().catch(() => undefined);
      // Ends the child process when the turn stopped early (a mismatch or an error); a guarded turn's lease goes back once it was reaped.
      abortController.abort();
      await (wrapper !== undefined && 'observe' in wrapper ? wrapper.dispose() : undefined);
      this.#reapAfterQuery();
    }
    if (result === undefined) {
      throw stallError() ?? (await this.#wrapperFailure(wrapper, false)) ?? new TurnError('session_failed', 'The Implementer ended the turn without a result.');
    }
    return this.#resulted(wrapper, text, result);
  }

  // The end of a turn with its result: a during hook's stop holds it with the result's cost (a failed result's too).
  async #resulted(wrapper: WrappedSpawn | GuardedClaudeSpawn | undefined, text: string, result: SDKResultMessage): Promise<TurnResult> {
    const cost = result.total_cost_usd ?? null;
    const held = result.subtype !== 'success' || result.is_error ? await this.#wrapperFailure(wrapper, true, cost) : wrapper !== undefined && 'observe' in wrapper ? await wrapper.hookFailure(cost) : undefined;
    return held === undefined ? this.#finished(text, result) : Promise.reject(held);
  }

  // The turn's outcome from its result: a sandbox that was not available, a failed result or the
  // turn limit throw; a success gives its text (the last assistant text, else the result's).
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
