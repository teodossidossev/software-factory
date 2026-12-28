// Run guarded Claude and Codex sessions. The wrapper starts the provider only after the host
// accepts the mount acknowledgement for the current attempt and approves its nonce.
import type { SpawnedProcess, SpawnOptions as SdkSpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import { type ChildProcess, spawn } from 'node:child_process';
import { constants, existsSync } from 'node:fs';
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { Writable } from 'node:stream';
import { codexHome, type CodexOutcome, type CodexTask, gateArgs, gateEnvironment, type GateOptions, noTokens, runCodex } from '../gate.js';
import { makeSessionTmp, missing, removeSessionTmp } from '../host-tmp.js';
import { bindableFile, GuardRefusal } from '../protected-paths.js';
import { type ReviewOptions, runStructuredSession, type StructuredOutcome, type StructuredSession, writerAllowedTools } from '../review.js';
import { guardsWritesTo, mountPoint } from '../sandbox-denials.js';
import { logSandboxRestart, SANDBOX_RESTARTS, sandboxRestart, StartLine, startedCommand, vanishedEntry } from '../sandbox-restart.js';
import { spawnSeccomped } from '../seccomp.js';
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

// The session uses this frozen mount path to let its tools read the read-only prototype.
export const launchMounts = (launch: AgentLaunch): string[] =>
  (typeof launch.design === 'object' && launch.design?.prototype != null ? [`${PROTOTYPE_MOUNT}/${launch.design.prototype.name}`] : []);

// Undefined lets startup proceed. Null means cancellation without a hold.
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

export const AGENT_ACK_MS = 60_000;
// Maximum wait for a refused process to close before classifying its failure.
const CLOSE_WAIT_MS = 2_000;

// Return a no-op stream if the child or approval descriptor is missing, so refusal can finish.
function approval(child: ChildProcess | undefined): Writable {
  const stream = child?.stdio[APPROVAL_FD];
  return stream instanceof Writable ? stream : new Writable({ write: (_chunk, _encoding, done) => done() });
}

export const authHold = (vendor: ArbiterVendor): AgentHold => ({ kind: 'needs_human', code: WORKFLOW_AUTH_REFRESH_REQUIRED, message: AUTH_REFRESH_INSTRUCTION, vendor });

export const claudeAuthFailed = (message: unknown): boolean => (message as { type?: unknown; error?: unknown }).type === 'assistant' && (message as { error?: unknown }).error === 'authentication_failed';

export function codexAuthFailed(event: unknown): boolean {
  const { type, message, error } = event as { type?: unknown; message?: unknown; error?: { message?: unknown } };
  const text = type === 'error' ? message : type === 'turn.failed' ? error?.message : undefined;
  return typeof text === 'string' && /\b401\b|unauthori[sz]ed|refresh(?:ing)? (?:the )?(?:access )?token|token refresh|refresh failed/i.test(text);
}

// Keep past the longest bwrap error line so truncation cannot hide extra stderr after it.
const EARLY_KEPT = 8192;

class EarlyStderr {
  #text = '';

  constructor(readonly ack: Acknowledgement) {}

  chunk(text: string): void {
    if (this.ack.state !== 'ok' && this.#text.length <= EARLY_KEPT) {
      this.#text += text;
    }
    this.ack.chunk(text);
  }

  vanished(listed: readonly string[]): string | undefined {
    return this.ack.state === 'ok' ? undefined : vanishedEntry(this.#text, listed);
  }
}

// The SDK needs a synchronous spawn. Keep a wrapper build refusal for hold() to report
// after the SDK handles the thrown error.
export class GuardedClaudeSpawn {
  readonly ack: Acknowledgement;
  wrapperRefusal: SandboxRefusalReason | undefined;
  authFailed = false;
  #closed: Promise<void> | undefined;
  #child: ReturnType<typeof spawn> | undefined;
  readonly #stderr: EarlyStderr;

  constructor(readonly launch: AgentLaunch, readonly prepared: GuardedLaunch, current: () => boolean, readonly ackMs = AGENT_ACK_MS) {
    this.ack = new Acknowledgement(prepared.nonce, current, () => this.#refuse(), () => {
      approval(this.#child).end(`${prepared.nonce}\n`);
      void launch.hooks?.onStarted();
    }, prepared.prototype);
    this.#stderr = new EarlyStderr(this.ack);
    launch.hooks?.onCancel(() => this.#child?.kill('SIGKILL'));
  }

  // Wait for during.started hooks even if the provider already returned.
  // A hook can hold an otherwise successful result and carries its reported cost.
  async hookFailure(costUsd: number | null = null): Promise<TurnError | undefined> {
    const stop = await this.launch.hooks?.settled();
    const hold = stop === undefined ? this.unconfirmed() : hookHold(stop, { claude: costUsd });
    return hold === undefined ? undefined : new TurnError(hold.code, hold.message, { hold });
  }

  // A provider result is usable only with an accepted acknowledgement for this launch.
  unconfirmed(): AgentHold | undefined {
    return this.ack.state === 'ok' ? undefined : refusalHold(this.launch, this.wrapperRefusal ?? 'startup_failed', this.prepared.nonce);
  }

  // Check after hold() has waited for stderr to finish or timed out.
  vanished(): string | undefined {
    return this.#closed === undefined || this.wrapperRefusal !== undefined ? undefined : this.#stderr.vanished(this.prepared.listed);
  }

  #refuse(): void {
    approval(this.#child).end();
    this.#child?.kill('SIGKILL');
  }

  // Wait for the child to close before returning its scratch lease.
  async dispose(): Promise<void> {
    await this.#closed;
    await this.prepared.dispose();
  }

  readonly spawn = (options: SdkSpawnOptions): SpawnedProcess => {
    const script = claudeExecutable(options);
    const args = script === resolve(options.command) ? options.args : options.args.slice(1);
    // Bind the SDK's own temporary folder because its sandbox settings and path denials
    // were built for that path.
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
    // Leave descriptor 3 unused so approval is on APPROVAL_FD (4).
    const child = spawn(this.launch.bwrapPath!, [...wrapper, '--', ...this.prepared.command(script, args)], { cwd: this.launch.worktree, env, signal: options.signal, stdio: ['pipe', 'pipe', 'pipe', 'ignore', 'pipe'] });
    this.#child = child;
    this.launch.hooks?.link(options.signal);
    approval(child).on('error', () => undefined);
    const timer = setTimeout(() => this.ack.expire(), this.ackMs);
    this.#closed = new Promise((settle) => {
      child.once('close', () => settle());
      child.once('error', () => settle());
    });
    child.once('close', () => clearTimeout(timer));
    child.stderr!.on('data', (chunk: Buffer) => this.#stderr.chunk(chunk.toString('utf8')));
    return child as unknown as SpawnedProcess;
  };

  prompt(text: string): string {
    return withSkills(withDesign(text, this.prepared.design), this.prepared.skills);
  }

  observe(message: unknown): void {
    this.authFailed ||= claudeAuthFailed(message);
  }

  // Give stderr time to finish so vanished() can check the complete mount error.
  // For a during hook hold, null cost means the result omitted cost. Undefined means no result.
  async hold(cancelled: boolean, costUsd?: number | null): Promise<AgentHold | undefined> {
    if (this.#closed !== undefined && this.ack.state !== 'ok') {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([this.#closed, new Promise<void>((settle) => (timer = setTimeout(settle, CLOSE_WAIT_MS)))]);
      clearTimeout(timer);
    }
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

// The current callback must reject an acknowledgement once the turn is cancelled.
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

const prelaunchHold = (launch: AgentLaunch, failed: { refusal: SandboxRefusalReason } | { hold: AgentHold }): AgentHold => ('hold' in failed ? failed.hold : refusalHold(launch, failed.refusal));

// A session writes only where the permission rules can name its folder whole and the file-tool guard
// holds each call to that same folder. The guard is built with the session's temporary folder, so it
// is looked at then. Undefined refuses the launch.
function writerDenials(folder: string, { pathDenials }: Pick<ReviewOptions, 'pathDenials'>): Pick<ReviewOptions, 'pathDenials'> | undefined {
  try {
    writerAllowedTools(folder);
  } catch { // the folder's path cannot stand in a rule, so its session is refused
    return undefined;
  }
  return pathDenials === undefined ? undefined : {
    pathDenials: async (sessionTmp) => {
      const denials = await pathDenials(sessionTmp);
      if (!guardsWritesTo(denials.hooks, folder)) {
        throw new GuardRefusal('mount_unsafe', 'The file-tool guard of the session does not hold it to the folder for its files.');
      }
      return denials;
    },
  };
}

// The returned outcome comes after the provider's process has closed, so what it wrote is complete.
export async function runGuardedStructured<T>(prompt: string, options: ReviewOptions & { agentLaunch: AgentLaunch }, session: StructuredSession<T>): Promise<StructuredOutcome<T>> {
  const { agentLaunch: launch, ...classic } = options;
  const startedAt = new Date().toISOString();
  const before = await hooksBefore(launch, options.signal);
  if (before !== undefined) {
    const hold = before ?? undefined;
    return { ok: false, message: hold?.message ?? 'The session was cancelled before it started.', usage: null, model: null, startedAt, endedAt: new Date().toISOString(), ...(hold !== undefined ? { hold } : {}) };
  }
  const refused = (hold: AgentHold): StructuredOutcome<T> => ({ ok: false, message: hold.message, usage: null, model: null, startedAt, endedAt: new Date().toISOString(), hold });
  const writes = launch.staged?.out;
  const denials = writes === undefined ? {} : writerDenials(writes, classic);
  const prepared = denials === undefined ? { refusal: 'mount_unsafe' as const } : await prepareGuardedLaunch(launch);
  if (!('scratch' in prepared)) {
    return refused(prelaunchHold(launch, prepared));
  }
  const guarded = new GuardedClaudeSpawn(launch, prepared, () => !options.signal.aborted);
  try {
    const outcome = await runStructuredSession(guarded.prompt(prompt), {
      ...classic, ...denials, writes, spawnClaudeCodeProcess: guarded.spawn,
      onMessage: async (message) => {
        guarded.observe(message);
        await classic.onMessage?.(message);
      },
    }, session);
    // A successful answer still depends on the startup acknowledgement and the during hooks.
    const stop = outcome.ok ? await launch.hooks?.settled() : undefined;
    const hooked = !outcome.ok ? undefined : stop === undefined ? guarded.unconfirmed() : hookHold(stop, { claude: outcome.costUsd });
    if (hooked !== undefined) {
      return { ok: false, message: hooked.message, usage: outcome.usage, model: outcome.model, startedAt: outcome.startedAt, endedAt: outcome.endedAt, hold: hooked };
    }
    const hold = outcome.ok ? undefined : await guarded.hold(options.signal.aborted);
    return hold === undefined || outcome.ok ? outcome : { ...outcome, message: hold.message, hold, ...(hold.code === SANDBOX_UNAVAILABLE ? { usage: null } : {}) };
  } catch (error) {
    if (!(error instanceof GuardRefusal)) {
      throw error;
    }
    return refused(refusalHold(launch, error.reason, prepared.nonce));
  } finally {
    await guarded.dispose();
  }
}

// The read-only sandbox of Codex keeps commands off the network. These settings close the other ways
// out: a command that an approval or a rule lets run outside that sandbox, the web search, the tools
// of apps and plugins, and the MCP servers that a skill asks for or that the file of a subagent's role
// brings, which no list names. Codex reads no config of a project that it does not trust, and without
// markers the worktree alone is the project, so no folder above it counts either.
const offlineSettings = (worktree: string): string[] => [
  'approval_policy="never"', 'web_search="disabled"', 'features.apps=false', 'features.plugins=false',
  'features.skill_mcp_dependency_install=false', 'features.multi_agent=false', 'features.multi_agent_v2=false', 'project_root_markers=[]',
  // A JSON string is a TOML string too.
  `projects={${[...new Set([worktree, mountPoint(worktree)])].map((path) => `${JSON.stringify(path)}={trust_level="untrusted"}`).join(',')}}`,
].flatMap((setting) => ['-c', setting]);

// The machine's own config of Codex.
const CODEX_SYSTEM = '/etc/codex';
const SYSTEM_FILES = ['config.toml', 'managed_config.toml', 'requirements.toml'];
// Codex takes the first of these that is there.
const PROJECT_INSTRUCTIONS = ['AGENTS.override.md', 'AGENTS.md'];

export interface FrozenCodexConfig { mounts: string[]; current(): boolean; dispose(): Promise<void> }

// What the list of the MCP servers says holds for the session only if both read the same config. So
// both get one private copy of the user's and of the machine's, in the place of the files that can
// change between them. A config that is not there gets an empty copy. Where the machine has no folder
// for one, nothing can be mounted: current says whether that is still so.
export async function frozenCodexConfig({ env }: Pick<AgentLaunch, 'env'>, config: string, system = CODEX_SYSTEM): Promise<FrozenCodexConfig> {
  const folder = await makeSessionTmp();
  try {
    const user = join(folder, 'config.toml');
    const source = join(resolve(codexHome(env)), 'config.toml');
    await writeFile(user, bindableFile(source) ? await readFile(source, { flag: constants.O_RDONLY | constants.O_NOFOLLOW }) : '', { mode: 0o600 });
    const mounts = ['--ro-bind', user, join(config, 'config.toml')];
    const absent = await missing(system);
    if (!absent) {
      const copy = join(folder, 'system');
      await mkdir(copy, { mode: 0o700 });
      for (const name of SYSTEM_FILES) {
        const bytes = await readFile(join(system, name)).catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? undefined : Promise.reject(error)));
        await (bytes === undefined ? undefined : writeFile(join(copy, name), bytes, { mode: 0o600 }));
      }
      mounts.push('--ro-bind', copy, mountPoint(system));
    }
    return { mounts, current: () => !absent || !existsSync(system), dispose: () => removeSessionTmp(folder) };
  } catch (error) {
    await removeSessionTmp(folder);
    throw error;
  }
}

// Codex does not load the instructions of a project that it does not trust, so its private config
// folder leads to them. The links open inside the sandbox, where its denials hold for them.
async function linkInstructions(worktree: string, config: string): Promise<void> {
  for (const name of PROJECT_INSTRUCTIONS) {
    await rm(join(config, name), { recursive: true, force: true });
    await symlink(join(worktree, name), join(config, name));
  }
}

const SERVER_LIST_MS = 30_000;
const MAX_SERVER_LIST_CHARS = 4 * 1024 * 1024;

function serverNames(text: string): string[] | undefined {
  let listed: unknown;
  try {
    listed = JSON.parse(text);
  } catch { // Cut off or no list. The caller refuses the launch then.
    return undefined;
  }
  const names = Array.isArray(listed) ? listed.map((server: unknown) => (server as { name?: unknown } | null)?.name) : [undefined];
  return names.every((name) => typeof name === 'string') ? names : undefined;
}

// Codex joins the tables of its config files with those of its command line, so an empty mcp_servers
// there takes no server away: each one has to be switched off by its name. Codex itself names them,
// because it knows how it reads its config. To list them it asks their addresses for a sign-in, so it
// runs in the sandbox of the session, wrapper, and without a network. A list can hold credentials:
// nothing of it is logged. failed is what bwrap said when the sandbox did not start, and names is
// missing when no whole list came.
async function mcpServers(prepared: GuardedLaunch, wrapper: string[], launch: AgentLaunch, codexPath: string, signal: AbortSignal): Promise<{ failed: string } | { names: string[] | undefined }> {
  const line = new StartLine();
  const child = spawnSeccomped(launch.bwrapPath!, ['--unshare-net', ...wrapper], startedCommand(line.nonce, [codexPath, 'mcp', 'list', '--json', ...offlineSettings(launch.worktree)]), {
    cwd: launch.worktree, env: { ...gateEnvironment(launch.env), ...prepared.env }, stdio: ['ignore', 'pipe', 'pipe'], signal: AbortSignal.any([signal, AbortSignal.timeout(SERVER_LIST_MS)]), killSignal: 'SIGKILL',
  });
  let [text, early] = ['', ''];
  child.stdout!.setEncoding('utf8').on('data', (chunk: string) => {
    text += chunk;
    if (text.length > MAX_SERVER_LIST_CHARS) {
      child.kill('SIGKILL');
    }
  });
  child.stderr!.setEncoding('utf8').on('data', (chunk: string) => {
    early = (early + line.chunk(chunk)).slice(0, EARLY_KEPT);
  });
  const code = await new Promise<number | null>((settle) => {
    child.once('close', settle);
    // A child that was aborted still closes. One that never started may not.
    child.once('error', () => child.pid === undefined && settle(null));
  });
  early += line.end();
  return line.started ? { names: code === 0 ? serverNames(text) : undefined } : { failed: early };
}

const offlineArgs = (worktree: string, servers: readonly string[]): string[] =>
  ['--ignore-rules', ...offlineSettings(worktree), ...(servers.length === 0 ? [] : ['-c', `mcp_servers={${servers.map((name) => `${JSON.stringify(name)}={enabled=false}`).join(',')}}`])];

// toolsOffline takes the network from the tools of the session. Codex itself keeps the connection to
// its provider. limit is the time limit of the caller: it ends a session that has started, and one
// that has not is refused then. The signal of the options cancels, which is no refusal.
interface OwnReading { toolsOffline?: boolean | undefined; limit?: AbortSignal | undefined }
export type GuardedCodexOptions = GateOptions & { agentLaunch: AgentLaunch } & OwnReading;

// Retry only a mount failure before Codex starts, when a denied path vanished.
// Rebuild the denials and prepare a fresh scratch lease and acknowledgement for each retry.
export async function runGuardedCodex<T>(prompt: string, options: GuardedCodexOptions, task: CodexTask<T>): Promise<CodexOutcome<T>> {
  const { agentLaunch, rewrap: _rewrap, listed: _listed, toolsOffline, limit, ...classic } = options;
  let launch = agentLaunch;
  for (let restarts = 0; ; restarts += 1) {
    const startedAt = new Date().toISOString();
    const { outcome, vanished } = await guardedCodexAttempt(prompt, launch, classic, task, { toolsOffline, limit });
    if (vanished === undefined || restarts >= SANDBOX_RESTARTS || launch.denialsAgain === undefined || options.signal.aborted || limit?.aborted === true) {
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

async function guardedCodexAttempt<T>(prompt: string, launch: AgentLaunch, classic: GateOptions, task: CodexTask<T>, { toolsOffline, limit }: OwnReading): Promise<{ outcome: CodexOutcome<T>; vanished?: string }> {
  const { signal } = classic;
  const limits = limit === undefined ? [] : [limit];
  const startedAt = new Date().toISOString();
  const held = (hold: AgentHold): { outcome: CodexOutcome<T> } => ({ outcome: { ok: false, message: hold.message, tokens: noTokens(), startedAt, endedAt: new Date().toISOString(), hold } });
  const refused = (reason: SandboxRefusalReason, id?: string): { outcome: CodexOutcome<T> } => held(refusalHold(launch, reason, id));
  const cancelled = (): { outcome: CodexOutcome<T> } => ({ outcome: { ok: false, message: 'The run was cancelled before it started.', tokens: noTokens(), startedAt, endedAt: new Date().toISOString() } });
  const before = await hooksBefore(launch, signal);
  if (before !== undefined) {
    return before === null ? cancelled() : held(before);
  }
  const prepared = await prepareGuardedLaunch(launch, [], classic.images ?? []);
  if (!('scratch' in prepared)) {
    return held(prelaunchHold(launch, prepared));
  }
  let frozen: FrozenCodexConfig | undefined;
  try {
    let wrapper: string[];
    try {
      wrapper = prepared.wrapper(classic.codexPath);
      if (toolsOffline) {
        frozen = await frozenCodexConfig(launch, prepared.scratch.config);
        await linkInstructions(launch.worktree, prepared.scratch.config);
        wrapper = [...wrapper, ...frozen.mounts];
      }
    } catch (error) {
      return refused(error instanceof GuardRefusal ? error.reason : 'mount_unsafe', prepared.nonce);
    }
    let args = gateArgs({ ...classic, dir: prepared.out }, task);
    if (toolsOffline) {
      const servers = await mcpServers(prepared, wrapper, launch, classic.codexPath, AbortSignal.any([signal, ...limits])).catch((error: unknown) => {
        console.error(error);
        return { names: undefined };
      });
      if (signal.aborted) {
        return cancelled();
      }
      if ('failed' in servers) {
        const vanished = vanishedEntry(servers.failed, prepared.listed);
        return { ...refused('startup_failed', prepared.nonce), ...(vanished === undefined ? {} : { vanished }) };
      }
      if (servers.names === undefined) {
        // The refusal has only a code for its reason, so the log says what it was.
        console.error(`The ${task.noun} did not start: the MCP servers of Codex could not be listed, so they could not be switched off.`);
        return refused('startup_failed', prepared.nonce);
      }
      const [exec, ...rest] = args;
      args = [exec!, ...offlineArgs(launch.worktree, servers.names), ...rest];
    }
    const stop = new AbortController();
    let approve: Writable | undefined;
    const refuse = (): void => {
      approve?.end();
      stop.abort();
    };
    const ack = new Acknowledgement(prepared.nonce, () => !signal.aborted && limit?.aborted !== true && frozen?.current() !== false, refuse, () => {
      approve?.end(`${prepared.nonce}\n`);
      void launch.hooks?.onStarted();
    }, prepared.prototype);
    const unhook = launch.hooks?.onCancel(() => stop.abort());
    const stderr = new EarlyStderr(ack);
    const timer = setTimeout(() => ack.expire(), AGENT_ACK_MS);
    let authFailed = false;
    const [shell, ...argv] = prepared.command(classic.codexPath, args);
    // Keep privateOutput enabled so the answer must be a bounded regular file with one link.
    const outcome = await runCodex(withSkills(prompt, prepared.skills), {
      ...classic, codexPath: shell!, argv, dir: prepared.out, wrapper, env: { ...gateEnvironment(launch.env), ...prepared.env }, privateOutput: true,
      signal: AbortSignal.any([signal, stop.signal, ...limits]),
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
    const stopped = await launch.hooks?.settled();
    if (stopped !== undefined && !signal.aborted) {
      const hold = hookHold(stopped, { codex: outcome.tokens.input + outcome.tokens.output });
      return { outcome: outcome.ok ? { ok: false, message: hold.message, tokens: outcome.tokens, startedAt: outcome.startedAt, endedAt: outcome.endedAt, hold } : { ...outcome, message: hold.message, hold } };
    }
    if (signal.aborted || (outcome.ok && ack.state === 'ok')) {
      return { outcome };
    }
    if (outcome.ok) {
      const hold = refusalHold(launch, 'startup_failed', prepared.nonce);
      return { outcome: { ok: false, message: hold.message, tokens: outcome.tokens, startedAt: outcome.startedAt, endedAt: outcome.endedAt, hold } };
    }
    if (ack.state !== 'ok') {
      const vanished = stderr.vanished(prepared.listed);
      return { ...refused('startup_failed', prepared.nonce), ...(vanished === undefined ? {} : { vanished }) };
    }
    return { outcome: authFailed && limit?.aborted !== true ? { ...outcome, message: AUTH_REFRESH_INSTRUCTION, hold: authHold('codex') } : outcome };
  } finally {
    await frozen?.dispose();
    await prepared.dispose();
  }
}
