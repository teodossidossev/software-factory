// The provider runs of a guarded workflow agent launch (src/execution/workflow-agent-launch.ts's
// prepareGuardedLaunch): the Claude spawn the SDK starts (an Implementer turn's, guardedTurn; a
// structured session's, runGuardedStructured, which src/review.ts hands a guarded session to) and the
// Codex run (runGuardedCodex, which src/gate.ts hands a guarded run to). Each reads the arbiter's
// startup acknowledgement (Acknowledgement) from the wrapper's stderr and writes its approval to the
// wrapper's APPROVAL_FD only for an accepted one of a current attempt; the wrapper starts the provider
// only on that approval (guardedCommand). None within AGENT_ACK_MS, a wrong or malformed one, a
// cancellation or an early end stops the attempt as a refusal (startup_failed), and its provider
// never started; a result, a successful one too, that no accepted acknowledgement of the same launch
// confirms is that refusal as well. A launch that mounts a prototype expects its line to name it
// (ackLine), and an Implement or Fix turn's prompt carries the frozen design block after any skills
// block (withDesign). Each watches for a failed provider login
// (claudeAuthFailed, codexAuthFailed). Every end carries its typed hold (AgentHold) on the failure; a
// cancelled attempt carries none (it is reaped, never held), and a refusal costs nothing.
import type { SpawnedProcess, SpawnOptions as SdkSpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, resolve } from 'node:path';
import { Writable } from 'node:stream';
import { type CodexOutcome, type CodexTask, gateArgs, gateEnvironment, type GateOptions, noTokens, runCodex } from '../gate.js';
import { GuardRefusal } from '../protected-paths.js';
import { type ReviewOptions, runStructuredSession, type StructuredOutcome, type StructuredSession } from '../review.js';
import { logSandboxRestart, SANDBOX_RESTARTS, sandboxRestart, vanishedEntry } from '../sandbox-restart.js';
import { claudeExecutable, SANDBOX_UNAVAILABLE } from '../session-wrapper.js';
import { TurnError } from '../turn-failure.js';
import type { ArbiterVendor } from '../workflow-decision-records.js';
import {
  Acknowledgement, type AgentHold, type AgentLaunch, APPROVAL_FD, AUTH_REFRESH_INSTRUCTION, type GuardedLaunch, prepareGuardedLaunch, refusalHold, type SandboxRefusalReason,
  WORKFLOW_AUTH_REFRESH_REQUIRED,
} from './workflow-agent-launch.js';
import { withSkills } from './workflow-skill-launch.js';
import { PROTOTYPE_MOUNT, withDesign } from '../workflow-principles.js';
import { hookHold } from './workflow-hooks.js';

// The files a guarded launch mounts read-only, which its session's file tools and command sandbox may read (src/session.ts builds
// the turn's path denials from them): an Implement or Fix turn's prototype at PROTOTYPE_MOUNT/<name>, from the frozen design policy
// the launch itself carries (the snapshot its recovery verified); none for any other launch, nor one without that policy (it
// refuses, mount_unsafe, and mounts nothing).
export const launchMounts = (launch: AgentLaunch): string[] =>
  (typeof launch.design === 'object' && launch.design?.prototype != null ? [`${PROTOTYPE_MOUNT}/${launch.design.prototype.name}`] : []);

// A guarded launch's before hooks (launch.hooks, src/execution/workflow-hooks.ts), run before anything
// of the attempt is prepared: undefined when the provider may start; the hold of a failed hook; null
// when the attempt was cancelled meanwhile (nothing starts, nothing is held). signal: the attempt's
// cancellation, which cancels its hooks too.
async function hooksBefore(launch: AgentLaunch, signal?: AbortSignal): Promise<AgentHold | null | undefined> {
  if (launch.hooks === undefined) {
    return undefined;
  }
  if (signal !== undefined) {
    launch.hooks.link(signal);
  }
  const ran = await launch.hooks.before();
  return ran === 'ok' ? undefined : ran === 'cancelled' ? null : launch.hooks.hold();
}

// How long a guarded agent's wrapper may take to acknowledge its mounts.
export const AGENT_ACK_MS = 60_000;
// How long a refused attempt's process is waited for before its hold is decided.
const CLOSE_WAIT_MS = 2_000;

// The approval pipe of a guarded launch's wrapper (its APPROVAL_FD); a stand-in that writes nothing
// before the spawn or when the descriptor is missing.
function approval(child: ChildProcess | undefined): Writable {
  const stream = child?.stdio[APPROVAL_FD];
  return stream instanceof Writable ? stream : new Writable({ write: (_chunk, _encoding, done) => done() });
}

// The login hold of a provider.
export const authHold = (vendor: ArbiterVendor): AgentHold => ({ kind: 'needs_human', code: WORKFLOW_AUTH_REFRESH_REQUIRED, message: AUTH_REFRESH_INSTRUCTION, vendor });

// Whether an SDK message is a failed Claude login (an assistant message with authentication_failed).
export const claudeAuthFailed = (message: unknown): boolean => (message as { type?: unknown; error?: unknown }).type === 'assistant' && (message as { error?: unknown }).error === 'authentication_failed';

// Whether a Codex event reports a failed login: a terminal error or turn.failed naming HTTP 401, an
// unauthorized answer or a failed token refresh.
export function codexAuthFailed(event: unknown): boolean {
  const { type, message, error } = event as { type?: unknown; message?: unknown; error?: { message?: unknown } };
  const text = type === 'error' ? message : type === 'turn.failed' ? error?.message : undefined;
  return typeof text === 'string' && /\b401\b|unauthori[sz]ed|refresh(?:ing)? (?:the )?(?:access )?token|token refresh|refresh failed/i.test(text);
}

// The most of a guarded wrapper's stderr EarlyStderr keeps: more than bwrap's longest line, so
// output past it is never taken for that line alone.
const EARLY_KEPT = 8192;

// A guarded wrapper's stderr, each chunk handed on to its acknowledgement, kept (up to just past
// EARLY_KEPT) only until that acknowledgement was accepted: all bwrap and the guard's shell wrote
// before the provider could start.
class EarlyStderr {
  #text = '';

  constructor(readonly ack: Acknowledgement) {}

  // A chunk of the wrapper's stderr: kept while no acknowledgement was accepted, then handed on.
  chunk(text: string): void {
    if (this.ack.state !== 'ok' && this.#text.length <= EARLY_KEPT) {
      this.#text += text;
    }
    this.ack.chunk(text);
  }

  // The entry of listed the wrapper failed to start on because it vanished since the denials listed
  // it (vanishedEntry: bwrap's line all it wrote), when no acknowledgement was accepted, so no
  // approval was written and the provider never started; else undefined.
  vanished(listed: readonly string[]): string | undefined {
    return this.ack.state === 'ok' ? undefined : vanishedEntry(this.#text, listed);
  }
}

// The Claude spawn of a guarded launch: the SDK's command (its CLI script, not the runtime it
// named) in the wrapper, the SDK's environment with the launch's overrides, the acknowledgement
// read from stderr. The wrapper's shell starts the provider only on the host's approval on
// APPROVAL_FD (guardedCommand), written once the acknowledgement was accepted for a current attempt;
// a refused one, or none within AGENT_ACK_MS, closes that pipe and kills the wrapper, so the provider
// never starts (the SDK then ends the attempt as failed). A wrapper that cannot be built is
// remembered (wrapperRefusal) and thrown to the SDK. spawn stays synchronous; hold() awaits the proof.
export class GuardedClaudeSpawn {
  readonly ack: Acknowledgement;
  wrapperRefusal: SandboxRefusalReason | undefined;
  authFailed = false;
  #closed: Promise<void> | undefined;
  #child: ReturnType<typeof spawn> | undefined;
  // The wrapper's stderr, the acknowledgement read from it.
  readonly #stderr: EarlyStderr;

  // ackMs: how long the acknowledgement is waited for (AGENT_ACK_MS; tests shorten it). The accepted
  // acknowledgement is the attempt's confirmed startup: its during.started hooks (launch.hooks) are
  // signalled then, once; a failed one kills the wrapper (the provider with it).
  constructor(readonly launch: AgentLaunch, readonly prepared: GuardedLaunch, current: () => boolean, readonly ackMs = AGENT_ACK_MS) {
    this.ack = new Acknowledgement(prepared.nonce, current, () => this.#refuse(), () => {
      approval(this.#child).end(`${prepared.nonce}\n`);
      void launch.hooks?.onStarted();
    }, prepared.prototype);
    this.#stderr = new EarlyStderr(this.ack);
    launch.hooks?.onCancel(() => this.#child?.kill('SIGKILL'));
  }

  // A turn that ended with a result: its hold when one of its during.started hooks stopped it
  // (awaited even when the turn ended first), as a turn failure, with the turn's measured cost (costUsd:
  // its result's, null when not reported); else, when this launch's acknowledgement was never accepted,
  // the refusal (startup_failed), whatever the result said; else undefined.
  async hookFailure(costUsd: number | null = null): Promise<TurnError | undefined> {
    const stop = await this.launch.hooks?.settled();
    const hold = stop === undefined ? this.unconfirmed() : hookHold(stop, { claude: costUsd });
    return hold === undefined ? undefined : new TurnError(hold.code, hold.message, { hold });
  }

  // The refusal of a result this launch's accepted acknowledgement does not confirm; undefined once it was accepted.
  unconfirmed(): AgentHold | undefined {
    return this.ack.state === 'ok' ? undefined : refusalHold(this.launch, this.wrapperRefusal ?? 'startup_failed', this.prepared.nonce);
  }

  // The listed entry (prepared.listed) the wrapper failed to start on, gone since, while Claude Code
  // never started (EarlyStderr's vanished); undefined for a wrapper never spawned or one that could
  // not be built. Read once hold() waited for the process.
  vanished(): string | undefined {
    return this.#closed === undefined || this.wrapperRefusal !== undefined ? undefined : this.#stderr.vanished(this.prepared.listed);
  }

  // No approval: the pipe closed (the shell's read ends) and the wrapper killed.
  #refuse(): void {
    approval(this.#child).end();
    this.#child?.kill('SIGKILL');
  }

  // The attempt's end: once its process was reaped, its scratch's lease goes back.
  async dispose(): Promise<void> {
    await this.#closed;
    await this.prepared.dispose();
  }

  readonly spawn = (options: SdkSpawnOptions): SpawnedProcess => {
    const script = claudeExecutable(options);
    const args = script === resolve(options.command) ? options.args : options.args.slice(1);
    // A session that made its own temporary folder keeps it (bound into the wrapper): its sandbox
    // settings and path denials were built for it.
    const sdk = Object.fromEntries(Object.entries(options.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
    const own = sdk.CLAUDE_CODE_TMPDIR !== undefined && isAbsolute(sdk.CLAUDE_CODE_TMPDIR) && existsSync(sdk.CLAUDE_CODE_TMPDIR) ? [sdk.CLAUDE_CODE_TMPDIR] : [];
    const env = { ...sdk, ...this.prepared.env, ...(own.length > 0 ? { CLAUDE_CODE_TMPDIR: own[0]!, TMPDIR: own[0]! } : {}) };
    let wrapper: string[];
    try {
      wrapper = this.prepared.wrapper(script, own);
    } catch (error) {
      this.wrapperRefusal = error instanceof GuardRefusal ? error.reason : 'mount_unsafe';
      throw error;
    }
    // stdio: the SDK's three pipes, nothing on 3, the approval pipe on APPROVAL_FD (4).
    const child = spawn(this.launch.bwrapPath!, [...wrapper, '--', ...this.prepared.command(script, args)], { cwd: this.launch.worktree, env, signal: options.signal, stdio: ['pipe', 'pipe', 'pipe', 'ignore', 'pipe'] });
    this.#child = child;
    // The SDK's cancellation of the attempt (a closed session, an aborted turn) cancels its hooks.
    this.launch.hooks?.link(options.signal);
    approval(child).on('error', () => undefined);
    // The deadline refuses for good (Acknowledgement's expire): a line read after it changes nothing.
    const timer = setTimeout(() => this.ack.expire(), this.ackMs);
    this.#closed = new Promise((settle) => {
      child.once('close', () => settle());
      child.once('error', () => settle());
    });
    child.once('close', () => clearTimeout(timer));
    child.stderr!.on('data', (chunk: Buffer) => this.#stderr.chunk(chunk.toString('utf8')));
    return child as unknown as SpawnedProcess;
  };

  // The turn's prompt, a pin-bearing launch's skill instructions first (workflow-skill-launch.ts),
  // then an Implement or Fix turn's design block (src/workflow-principles.ts's withDesign).
  prompt(text: string): string {
    return withSkills(withDesign(text, this.prepared.design), this.prepared.skills);
  }

  // Every SDK message of the session: a failed login is remembered.
  observe(message: unknown): void {
    this.authFailed ||= claudeAuthFailed(message);
  }

  // The hold the attempt ended with, once its process closed (at most CLOSE_WAIT_MS): a wrapper that
  // could not be built or an acknowledgement that never came right (a refusal), else a failed
  // login; undefined when neither (cancelled attempts included: they are reaped, never held). costUsd:
  // the cost the turn's result reported (null: none reported), carried by a during hook's hold to the
  // failed attempt's completion; undefined when no result came (the hold carries no usage).
  async hold(cancelled: boolean, costUsd?: number | null): Promise<AgentHold | undefined> {
    if (this.#closed !== undefined && this.ack.state !== 'ok') {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([this.#closed, new Promise<void>((settle) => (timer = setTimeout(settle, CLOSE_WAIT_MS)))]);
      clearTimeout(timer);
    }
    // A during.started hook that stopped the attempt ends it with its hold, whatever else it ended with.
    const stop = await this.launch.hooks?.settled();
    if (stop !== undefined && !cancelled) {
      return costUsd === undefined ? hookHold(stop) : hookHold(stop, { claude: costUsd });
    }
    if (cancelled) {
      return undefined;
    }
    if (this.wrapperRefusal !== undefined || (this.#closed !== undefined && this.ack.state !== 'ok')) {
      return refusalHold(this.launch, this.wrapperRefusal ?? 'startup_failed', this.prepared.nonce);
    }
    return this.authFailed ? authHold('claude') : undefined;
  }
}

// The guarded spawn of an Implementer turn (src/session.ts): its scratch, policy and lease for the
// turn; a refusal is the turn's failure with its hold, before anything started. denyRead: the
// session's read denials, hidden again over the worktree; current: false once the turn was cancelled
// (the session closed or its turn aborted), when an acknowledgement no longer counts; signal: the
// turn's cancellation (the session's close, the turn's abort), which cancels its hooks.
export async function guardedTurn(launch: AgentLaunch, denyRead: readonly string[], current: () => boolean, signal?: AbortSignal): Promise<GuardedClaudeSpawn> {
  const before = await hooksBefore(launch, signal);
  if (before !== undefined) {
    throw before === null ? new TurnError('turn_failed', 'The turn was cancelled before it started.') : new TurnError(before.code, before.message, { hold: before });
  }
  const prepared = await prepareGuardedLaunch(launch, denyRead);
  if (!('scratch' in prepared)) {
    const hold = prelaunchHold(launch, prepared);
    throw new TurnError(hold.code, hold.message, { hold });
  }
  return new GuardedClaudeSpawn(launch, prepared, current);
}

// The hold of a launch that never started its provider: the guard's refusal, or a pinned skill missing or corrupt.
const prelaunchHold = (launch: AgentLaunch, failed: { refusal: SandboxRefusalReason } | { hold: AgentHold }): AgentHold => ('hold' in failed ? failed.hold : refusalHold(launch, failed.refusal));

// runStructuredSession for a guarded launch: the session in the wrapper, its end carrying the hold.
export async function runGuardedStructured<T>(prompt: string, options: ReviewOptions & { agentLaunch: AgentLaunch }, session: StructuredSession<T>): Promise<StructuredOutcome<T>> {
  const { agentLaunch: launch, ...classic } = options;
  const startedAt = new Date().toISOString();
  const before = await hooksBefore(launch, options.signal);
  if (before !== undefined) {
    // A failed before hook starts nothing and costs nothing; a cancelled one is reaped, never held.
    const hold = before ?? undefined;
    return { ok: false, message: hold?.message ?? 'The session was cancelled before it started.', usage: null, model: null, startedAt, endedAt: new Date().toISOString(), ...(hold !== undefined ? { hold } : {}) };
  }
  const prepared = await prepareGuardedLaunch(launch);
  if (!('scratch' in prepared)) {
    const hold = prelaunchHold(launch, prepared);
    return { ok: false, message: hold.message, usage: null, model: null, startedAt, endedAt: new Date().toISOString(), hold };
  }
  const guarded = new GuardedClaudeSpawn(launch, prepared, () => !options.signal.aborted);
  try {
    const outcome = await runStructuredSession(guarded.prompt(prompt), {
      ...classic, spawnClaudeCodeProcess: guarded.spawn,
      onMessage: async (message) => {
        guarded.observe(message);
        await classic.onMessage?.(message);
      },
    }, session);
    // A session that ended with its answer while a during.started hook failed is held all the same, its usage kept; one
    // whose launch's acknowledgement was never accepted is the refusal, whatever it answered.
    const stop = outcome.ok ? await launch.hooks?.settled() : undefined;
    const hooked = !outcome.ok ? undefined : stop === undefined ? guarded.unconfirmed() : hookHold(stop, { claude: outcome.costUsd });
    if (hooked !== undefined) {
      return { ok: false, message: hooked.message, usage: outcome.usage, model: outcome.model, startedAt: outcome.startedAt, endedAt: outcome.endedAt, hold: hooked };
    }
    const hold = outcome.ok ? undefined : await guarded.hold(options.signal.aborted);
    return hold === undefined || outcome.ok ? outcome : { ...outcome, message: hold.message, hold, ...(hold.code === SANDBOX_UNAVAILABLE ? { usage: null } : {}) };
  } finally {
    await guarded.dispose();
  }
}

// runCodex for a guarded launch: Codex ephemeral in the wrapper with its socket filter, its schema
// and answer in the attempt's private folder (read back as a bounded regular file of a single link,
// never through a link), its end carrying the hold. The classic wrapper's restart (rewrap) never
// applies: an attempt whose wrapper failed on an entry its denials listed, gone since, before Codex
// started (guardedCodexAttempt's vanished) is prepared again from the launch with its denials built
// anew (denialsAgain), its own scratch, nonce and acknowledgement, the last one's lease given back
// first; at most SANDBOX_RESTARTS times, each written to options.onRestart; then, cancelled meanwhile or
// without denialsAgain, the last attempt's end stands. Denials that cannot be built again end the run
// with that failure.
export async function runGuardedCodex<T>(prompt: string, options: GateOptions & { agentLaunch: AgentLaunch }, task: CodexTask<T>): Promise<CodexOutcome<T>> {
  const { agentLaunch, rewrap: _rewrap, listed: _listed, ...classic } = options;
  let launch = agentLaunch;
  for (let restarts = 0; ; restarts += 1) {
    const startedAt = new Date().toISOString();
    const { outcome, vanished } = await guardedCodexAttempt(prompt, launch, classic, task);
    if (vanished === undefined || restarts >= SANDBOX_RESTARTS || launch.denialsAgain === undefined || options.signal.aborted) {
      return outcome;
    }
    let denials: AgentLaunch['denials'];
    try {
      denials = await launch.denialsAgain();
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      return { ok: false, message: error instanceof Error ? error.message : String(error), ...(typeof code === 'string' ? { code } : {}), tokens: noTokens(), startedAt, endedAt: new Date().toISOString() };
    }
    if (options.signal.aborted) {
      return outcome;
    }
    await logSandboxRestart(sandboxRestart(`The ${task.noun}'s sandbox`, vanished, restarts + 1, launch.env.HOME || homedir()), options.onRestart);
    launch = { ...launch, denials };
  }
}

// One attempt of a guarded Codex run (runGuardedCodex), and the entry its wrapper failed to start on
// when that entry, listed by its denials (prepared.listed), vanished before Codex could start
// (EarlyStderr's vanished: no acknowledgement accepted, so no approval written); its lease given back.
async function guardedCodexAttempt<T>(prompt: string, launch: AgentLaunch, classic: GateOptions, task: CodexTask<T>): Promise<{ outcome: CodexOutcome<T>; vanished?: string }> {
  const { signal } = classic;
  const startedAt = new Date().toISOString();
  const held = (hold: AgentHold): { outcome: CodexOutcome<T> } => ({ outcome: { ok: false, message: hold.message, tokens: noTokens(), startedAt, endedAt: new Date().toISOString(), hold } });
  const refused = (reason: SandboxRefusalReason, id?: string): { outcome: CodexOutcome<T> } => held(refusalHold(launch, reason, id));
  const before = await hooksBefore(launch, signal);
  if (before !== undefined) {
    // A failed before hook starts nothing and costs nothing; a cancelled one is reaped, never held.
    return before === null ? { outcome: { ok: false, message: 'The run was cancelled before it started.', tokens: noTokens(), startedAt, endedAt: new Date().toISOString() } } : held(before);
  }
  const prepared = await prepareGuardedLaunch(launch, [], classic.images ?? []);
  if (!('scratch' in prepared)) {
    return held(prelaunchHold(launch, prepared));
  }
  try {
    let wrapper: string[];
    try {
      wrapper = prepared.wrapper(classic.codexPath);
    } catch (error) {
      return refused(error instanceof GuardRefusal ? error.reason : 'mount_unsafe', prepared.nonce);
    }
    // The provider starts only on the approval written once the acknowledgement was accepted for a
    // current attempt (guardedCommand); a refusal or a timeout closes the approval pipe and stops the run.
    const stop = new AbortController();
    let approve: Writable | undefined;
    const refuse = (): void => {
      approve?.end();
      stop.abort();
    };
    // The accepted acknowledgement is the run's confirmed startup: its during.started hooks signalled once; a failed one stops the run.
    const ack = new Acknowledgement(prepared.nonce, () => !signal.aborted, refuse, () => {
      approve?.end(`${prepared.nonce}\n`);
      void launch.hooks?.onStarted();
    }, prepared.prototype);
    const unhook = launch.hooks?.onCancel(() => stop.abort());
    const stderr = new EarlyStderr(ack);
    const timer = setTimeout(() => ack.expire(), AGENT_ACK_MS); // refused for good: a line read after it changes nothing
    let authFailed = false;
    const [shell, ...argv] = prepared.command(classic.codexPath, gateArgs({ ...classic, dir: prepared.out }, task));
    const outcome = await runCodex(withSkills(prompt, prepared.skills), {
      ...classic, codexPath: shell!, argv, dir: prepared.out, wrapper, env: { ...gateEnvironment(launch.env), ...prepared.env }, privateOutput: true,
      signal: AbortSignal.any([signal, stop.signal]),
      approval: (stream) => {
        approve = stream;
        stream.on('error', () => undefined);
      },
      onStderr: (chunk) => {
        stderr.chunk(chunk);
        classic.onStderr?.(chunk);
      },
      onEvent: async (event) => {
        authFailed ||= codexAuthFailed(event);
        await classic.onEvent?.(event);
      },
    }, task).finally(() => {
      clearTimeout(timer);
      unhook?.();
    });
    // A failed during.started hook holds the run, its measured tokens kept, whatever it ended with.
    const stopped = await launch.hooks?.settled();
    if (stopped !== undefined && !signal.aborted) {
      const hold = hookHold(stopped, { codex: outcome.tokens.input + outcome.tokens.output });
      return { outcome: outcome.ok ? { ok: false, message: hold.message, tokens: outcome.tokens, startedAt: outcome.startedAt, endedAt: outcome.endedAt, hold } : { ...outcome, message: hold.message, hold } };
    }
    if (signal.aborted || (outcome.ok && ack.state === 'ok')) {
      return { outcome };
    }
    if (outcome.ok) {
      // An answer no accepted acknowledgement of this launch confirms: the refusal, its tokens kept.
      const hold = refusalHold(launch, 'startup_failed', prepared.nonce);
      return { outcome: { ok: false, message: hold.message, tokens: outcome.tokens, startedAt: outcome.startedAt, endedAt: outcome.endedAt, hold } };
    }
    if (ack.state !== 'ok') {
      const vanished = stderr.vanished(prepared.listed);
      return { ...refused('startup_failed', prepared.nonce), ...(vanished === undefined ? {} : { vanished }) };
    }
    return { outcome: authFailed ? { ...outcome, message: AUTH_REFRESH_INSTRUCTION, hold: authHold('codex') } : outcome };
  } finally {
    await prepared.dispose();
  }
}
