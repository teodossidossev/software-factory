// The provider runs of a guarded workflow agent launch (src/execution/workflow-agent-launch.ts's
// prepareGuardedLaunch): the Claude spawn the SDK starts (an Implementer turn's, guardedTurn; a
// structured session's, runGuardedStructured, which src/review.ts hands a guarded session to) and the
// Codex run (runGuardedCodex, which src/gate.ts hands a guarded run to). Each reads the arbiter's
// startup acknowledgement (Acknowledgement) from the wrapper's stderr and writes its approval to the
// wrapper's APPROVAL_FD only for an accepted one of a current attempt; the wrapper starts the provider
// only on that approval (guardedCommand). None within AGENT_ACK_MS, a wrong or malformed one, a
// cancellation or an early end stops the attempt as a refusal (startup_failed), and its provider
// never started. Each watches for a failed provider login
// (claudeAuthFailed, codexAuthFailed). Every end carries its typed hold (AgentHold) on the failure; a
// cancelled attempt carries none (it is reaped, never held), and a refusal costs nothing.
import type { SpawnedProcess, SpawnOptions as SdkSpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { Writable } from 'node:stream';
import { type CodexOutcome, type CodexTask, gateArgs, gateEnvironment, type GateOptions, noTokens, runCodex } from '../gate.js';
import { GuardRefusal } from '../protected-paths.js';
import { type ReviewOptions, runStructuredSession, type StructuredOutcome, type StructuredSession } from '../review.js';
import { claudeExecutable, SANDBOX_UNAVAILABLE } from '../session-wrapper.js';
import { TurnError } from '../turn-failure.js';
import type { ArbiterVendor } from '../workflow-decision-records.js';
import {
  Acknowledgement, type AgentHold, type AgentLaunch, APPROVAL_FD, AUTH_REFRESH_INSTRUCTION, type GuardedLaunch, prepareGuardedLaunch, refusalHold, type SandboxRefusalReason,
  WORKFLOW_AUTH_REFRESH_REQUIRED,
} from './workflow-agent-launch.js';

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

  // ackMs: how long the acknowledgement is waited for (AGENT_ACK_MS; tests shorten it).
  constructor(readonly launch: AgentLaunch, readonly prepared: GuardedLaunch, current: () => boolean, readonly ackMs = AGENT_ACK_MS) {
    this.ack = new Acknowledgement(prepared.nonce, current, () => this.#refuse(), () => approval(this.#child).end(`${prepared.nonce}\n`));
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
    approval(child).on('error', () => undefined);
    const timer = setTimeout(() => this.ack.state === 'waiting' && this.#refuse(), this.ackMs);
    this.#closed = new Promise((settle) => {
      child.once('close', () => settle());
      child.once('error', () => settle());
    });
    child.once('close', () => clearTimeout(timer));
    child.stderr!.on('data', (chunk: Buffer) => this.ack.chunk(chunk.toString('utf8')));
    return child as unknown as SpawnedProcess;
  };

  // Every SDK message of the session: a failed login is remembered.
  observe(message: unknown): void {
    this.authFailed ||= claudeAuthFailed(message);
  }

  // The hold the attempt ended with, once its process closed (at most CLOSE_WAIT_MS): a wrapper that
  // could not be built or an acknowledgement that never came right (a refusal), else a failed
  // login; undefined when neither (cancelled attempts included: they are reaped, never held).
  async hold(cancelled: boolean): Promise<AgentHold | undefined> {
    if (this.#closed !== undefined && this.ack.state !== 'ok') {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([this.#closed, new Promise<void>((settle) => (timer = setTimeout(settle, CLOSE_WAIT_MS)))]);
      clearTimeout(timer);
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
// (the session closed or its turn aborted), when an acknowledgement no longer counts.
export async function guardedTurn(launch: AgentLaunch, denyRead: readonly string[], current: () => boolean): Promise<GuardedClaudeSpawn> {
  const prepared = await prepareGuardedLaunch(launch, denyRead);
  if ('refusal' in prepared) {
    const hold = refusalHold(launch, prepared.refusal);
    throw new TurnError(SANDBOX_UNAVAILABLE, hold.message, { hold });
  }
  return new GuardedClaudeSpawn(launch, prepared, current);
}

// runStructuredSession for a guarded launch: the session in the wrapper, its end carrying the hold.
export async function runGuardedStructured<T>(prompt: string, options: ReviewOptions & { agentLaunch: AgentLaunch }, session: StructuredSession<T>): Promise<StructuredOutcome<T>> {
  const { agentLaunch: launch, ...classic } = options;
  const startedAt = new Date().toISOString();
  const prepared = await prepareGuardedLaunch(launch);
  if ('refusal' in prepared) {
    const hold = refusalHold(launch, prepared.refusal);
    return { ok: false, message: hold.message, usage: null, model: null, startedAt, endedAt: new Date().toISOString(), hold };
  }
  const guarded = new GuardedClaudeSpawn(launch, prepared, () => !options.signal.aborted);
  try {
    const outcome = await runStructuredSession(prompt, {
      ...classic, spawnClaudeCodeProcess: guarded.spawn,
      onMessage: async (message) => {
        guarded.observe(message);
        await classic.onMessage?.(message);
      },
    }, session);
    const hold = outcome.ok ? undefined : await guarded.hold(options.signal.aborted);
    return hold === undefined || outcome.ok ? outcome : { ...outcome, message: hold.message, hold, ...(hold.code === SANDBOX_UNAVAILABLE ? { usage: null } : {}) };
  } finally {
    await guarded.dispose();
  }
}

// runCodex for a guarded launch: Codex ephemeral in the wrapper with its socket filter, its schema
// and answer in the attempt's private folder (read back as a bounded regular file of a single link,
// never through a link), its end carrying the hold.
export async function runGuardedCodex<T>(prompt: string, options: GateOptions & { agentLaunch: AgentLaunch }, task: CodexTask<T>): Promise<CodexOutcome<T>> {
  const { agentLaunch: launch, ...classic } = options;
  const startedAt = new Date().toISOString();
  const refused = (reason: SandboxRefusalReason, id?: string): CodexOutcome<T> => {
    const hold = refusalHold(launch, reason, id);
    return { ok: false, message: hold.message, tokens: noTokens(), startedAt, endedAt: new Date().toISOString(), hold };
  };
  const prepared = await prepareGuardedLaunch(launch, [], classic.images ?? []);
  if ('refusal' in prepared) {
    return refused(prepared.refusal);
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
    const ack = new Acknowledgement(prepared.nonce, () => !options.signal.aborted, refuse, () => approve?.end(`${prepared.nonce}\n`));
    const timer = setTimeout(() => ack.state === 'waiting' && refuse(), AGENT_ACK_MS);
    let authFailed = false;
    const [shell, ...argv] = prepared.command(classic.codexPath, gateArgs({ ...classic, dir: prepared.out }, task));
    const outcome = await runCodex(prompt, {
      ...classic, codexPath: shell!, argv, dir: prepared.out, wrapper, env: { ...gateEnvironment(launch.env), ...prepared.env }, privateOutput: true,
      signal: AbortSignal.any([options.signal, stop.signal]),
      approval: (stream) => {
        approve = stream;
        stream.on('error', () => undefined);
      },
      onStderr: (chunk) => {
        ack.chunk(chunk);
        classic.onStderr?.(chunk);
      },
      onEvent: async (event) => {
        authFailed ||= codexAuthFailed(event);
        await classic.onEvent?.(event);
      },
    }, task).finally(() => clearTimeout(timer));
    if (outcome.ok || options.signal.aborted) {
      return outcome;
    }
    if (ack.state !== 'ok') {
      return refused('startup_failed', prepared.nonce);
    }
    return authFailed ? { ...outcome, message: AUTH_REFRESH_INSTRUCTION, hold: authHold('codex') } : outcome;
  } finally {
    await prepared.dispose();
  }
}
