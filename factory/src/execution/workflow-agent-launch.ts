// The workflow arbiter's isolated session (ADR 0006, "Guards and protected paths"): one fresh
// session of the vendor src/workflow-arbiter.ts's arbiterSeat chose, in bubblewrap with the gate's
// socket filter, built from an allowlist with no search of the file system: the system's own folders
// and files (SYSTEM_PATHS: /usr by its program and library folders and two named /usr/share
// folders, never whole; SYSTEM_TOP; without the globally installed node packages, GLOBAL_MODULES),
// the provider's runtime (its executable, its package's folder and named platform companions, node's
// executable) and its credentials read-only, and a private scratch folder; the home, the job's
// worktree, the state folder and every registered checkout hidden again wherever one of those mounts
// would show them. Files inside the bound program and library folders are not filtered. Codex keeps
// its read-only shell inside it; Claude gets no tools.
//
// prepareWorkflowAgentLaunch validates every mount before anything starts (a credential reached
// through a symbolic link, or one that is not a regular file of a single link, and a runtime path
// that does not resolve refuse with sandbox_unavailable) and makes the scratch folder (0700): an
// empty work folder (the session's cwd), the provider's own configuration folder (CLAUDE_CONFIG_DIR,
// CODEX_HOME; of the host's, resolved before these overrides, only the credentials are seen:
// .credentials.json, auth.json when present, bound read-only, so a refresh is the host's), a home, a
// temporary folder, and Codex's private schema and output folder. The child's environment is an
// allowlist: the runtime's PATH, the locale, the timezone, the proxies and the provider's own
// authentication variables (CODEX_API_KEY reaches Codex only through it), then the scratch overrides.
//
// The wrapper's command starts with a shell that writes ACK_PREFIX and the attempt's nonce as the
// first line of stderr, after bwrap made every mount and loaded the filter, then execs the provider
// by the real path the wrapper binds (a node script through node's bound executable: neither its
// shebang nor PATH decides what runs; for Claude, the SDK's CLI script, not the runtime it named).
// A session whose first stderr line is not that acknowledgement, or whose acknowledgement comes for an
// attempt no longer current (cancelled), is stopped and refused with sandbox_unavailable, whatever it
// answered; one that never acknowledged never ran the provider and costs nothing. One deadline
// (ARBITER_DEADLINE_MS) covers the acknowledgement and the validated reply: Codex gets what is left of
// it as its timeoutMs, and both providers are aborted at it.
//
// Claude: runStructuredSession, one turn, no tools and no setting sources, its CLI started by the
// guarded spawnClaudeCodeProcess; its usage is the result's USD (null when unknown). Codex: runCodex
// with ephemeral, read-only arguments, --skip-git-repo-check, --ignore-user-config and --ignore-rules,
// after `codex exec --help` showed all three within CODEX_PROBE_MS (else arbiter_vendor_unavailable);
// its usage is the input plus output tokens of its turn.completed events (null without one).
import type { SpawnedProcess, SpawnOptions as SdkSpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, lstatSync, openSync, readlinkSync, readSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { CodexEffort, ReviewEffort } from '../config.js';
import { FactoryError } from '../errors.js';
import { codexHome, type CodexTask, gateArgs, runCodex } from '../gate.js';
import { configDir, loadRegistry } from '../registry.js';
import { runStructuredSession } from '../review.js';
import { hiding, mountPoint } from '../sandbox-denials.js';
import { within } from '../test-command.js';
import { spawnSeccomped } from '../seccomp.js';
import { claudeExecutable, SANDBOX_UNAVAILABLE } from '../session-wrapper.js';
import { ARBITER_DEADLINE_MS, ARBITER_REPLY_JSON_SCHEMA, arbiterReplySchema, CODEX_PROBE_MS, parseReply } from '../workflow-arbiter.js';
import type { ArbiterReply, ArbiterUsage, ArbiterVendor } from '../workflow-decision-records.js';

export { SANDBOX_UNAVAILABLE };
export const ARBITER_VENDOR_UNAVAILABLE = 'arbiter_vendor_unavailable';
// The first stderr line of an acknowledged launch: this, a space and the attempt's nonce.
export const ACK_PREFIX = 'SF-ARBITER-READY';
// The flags `codex exec --help` must show.
export const CODEX_FLAGS = ['--skip-git-repo-check', '--ignore-user-config', '--ignore-rules'] as const;
// One turn: the reply is the session's only answer.
export const ARBITER_MAX_TURNS = 1;
const CODEX_SCHEMA_FILE = 'arbiter-schema.json';
const CODEX_OUTPUT_FILE = 'arbiter-output.json';

// The environment the child keeps from the host's: the runtime's, the locale's, the timezone's and
// the proxies', and per provider its authentication variables.
const KEPT = /^(PATH|LANG|LANGUAGE|TZ|TERM|LC_\w+|(HTTPS?|ALL|NO)_PROXY|(https?|all|no)_proxy|SSL_CERT_FILE|SSL_CERT_DIR|NODE_EXTRA_CA_CERTS)$/;
const AUTH: Readonly<Record<ArbiterVendor, RegExp>> = {
  claude: /^(ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|ANTHROPIC_BASE_URL|CLAUDE_CODE_OAUTH_TOKEN)$/,
  codex: /^(CODEX_API_KEY|OPENAI_API_KEY|OPENAI_BASE_URL)$/,
};
// The credential files of each provider's configuration folder, bound read-only when present.
const CREDENTIALS: Readonly<Record<ArbiterVendor, readonly string[]>> = { claude: ['.credentials.json'], codex: ['auth.json'] };
// The host's paths the sandbox shows, read-only, each only when present (--ro-bind-try); nothing
// else of the host is bound but the provider's runtime, its login and the scratch folder:
// - /usr by its program and library folders, never whole: so no /usr/local, /usr/src or /usr/share
//   but the folders named below;
// - of /usr/share: ca-certificates (the TLS roots /etc/ssl/certs links into: both providers reach
//   their API over TLS) and zoneinfo (the zone files /etc/localtime and TZ name);
// - of /etc: what name resolution, TLS, the users, the time and the loader need.
export const SYSTEM_PATHS: readonly string[] = [
  '/usr/bin', '/usr/sbin', '/usr/lib', '/usr/lib32', '/usr/lib64', '/usr/libx32', '/usr/libexec',
  '/usr/share/ca-certificates', '/usr/share/zoneinfo',
  '/etc/resolv.conf', '/etc/hosts', '/etc/nsswitch.conf', '/etc/host.conf', '/etc/gai.conf', '/etc/passwd', '/etc/group', '/etc/localtime',
  '/etc/ssl', '/etc/ca-certificates', '/etc/pki', '/etc/alternatives', '/etc/ld.so.cache', '/etc/ld.so.conf', '/etc/ld.so.conf.d',
];
// The top-level program and library folders: on a merged /usr each is a link into /usr, made again
// as that link (so /lib never shows /usr/lib's hidden folder); a real folder is bound read-only.
export const SYSTEM_TOP: readonly string[] = ['/bin', '/sbin', '/lib', '/lib32', '/lib64', '/libx32'];
// The globally installed node packages, where package checkouts and instruction files live: hidden
// with a tmpfs (a runtime installed there is bound again by its own folder).
export const GLOBAL_MODULES: readonly string[] = ['/usr/lib/node_modules', '/lib/node_modules'];

// The mounts of the top-level folders (SYSTEM_TOP), from a stat of each of those fixed paths alone.
function topMounts(): string[] {
  return SYSTEM_TOP.flatMap((path) => {
    try {
      return lstatSync(path).isSymbolicLink() ? ['--symlink', readlinkSync(path), path] : ['--ro-bind', path, path];
    } catch { // not on this host: nothing to show
      return [];
    }
  });
}

// Whether a provider's real path is a node script: a .js, .mjs or .cjs file, or one whose first line
// is a shebang naming node (read from that file alone). A file that cannot be read is no script.
export function nodeScript(real: string): boolean {
  if (/\.(?:c|m)?js$/.test(real)) {
    return true;
  }
  let fd: number | undefined;
  try {
    fd = openSync(real, 'r');
    const head = Buffer.alloc(128);
    const line = head.subarray(0, readSync(fd, head, 0, head.length, 0)).toString('utf8').split('\n')[0]!;
    return line.startsWith('#!') && /\bnode\b/.test(line);
  } catch { // unreadable here: run it as it is, its own exec reports what fails
    return false;
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
    }
  }
}

// The folders of a file's package, when it lies under node_modules: the package's own folder
// (node_modules/<name> or node_modules/@scope/<name>) and, bound only when present, the platform
// companions a launcher such as Codex's loads, named from this host's platform and architecture
// (<name>-<platform>-<arch>, with -gnu or -musl); none for a file outside node_modules, which is bound
// alone. Paths only: nothing is listed or searched.
export function packageFolders(real: string): { root: string[]; companions: string[] } {
  const parts = real.split(sep);
  const at = parts.lastIndexOf('node_modules');
  const end = at < 0 ? -1 : at + (parts[at + 1]?.startsWith('@') === true ? 3 : 2);
  if (at < 0 || end >= parts.length) {
    return { root: [], companions: [] };
  }
  const root = parts.slice(0, end).join(sep);
  const base = `${root}-${process.platform}-${process.arch}`;
  return { root: [root], companions: [base, `${base}-gnu`, `${base}-musl`] };
}

// Every registered workspace's checkouts (read and work), as the registry holds them now: what a
// launch hides beside the job's own folders.
export async function registeredCheckouts(env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const { workspaces } = await loadRegistry(configDir(env));
  return Object.values(workspaces).flatMap((entry) => [entry.read_checkout, ...(entry.work_checkout === undefined ? [] : [entry.work_checkout])]);
}

// The SDK's own variables of the CLI it starts, kept under the prepared environment.
const SDK_NAMES = /^CLAUDE_(CODE_ENTRYPOINT|AGENT_SDK_VERSION)$/;

// What a launch is prepared from: the vendor, the host's environment (HOME, CLAUDE_CONFIG_DIR and
// CODEX_HOME resolved from it), the folders to hide beside the home (the job's worktree, the state
// folder, every registered checkout) and where the scratch folder goes.
export interface LaunchInput {
  vendor: ArbiterVendor;
  env: NodeJS.ProcessEnv;
  hide: readonly string[];
  tmpRoot: string;
}

// A prepared launch: the scratch folder and its parts, the child's environment, the attempt's nonce,
// the wrapper for an executable (its runtime bound read-only; sandbox_unavailable when it does not
// resolve), the command that acknowledges and then execs the executable by the real path the wrapper
// binds (a node script as node's real executable followed by the script's real path, so neither a
// shebang nor PATH decides what runs), and the scratch folder's removal.
export interface PreparedLaunch {
  scratch: string;
  work: string;
  out: string;
  env: Record<string, string>;
  nonce: string;
  wrapper(executable: string): string[];
  command(executable: string, args: readonly string[]): string[];
  dispose(): Promise<void>;
}

const unavailable = (message: string): FactoryError => new FactoryError(SANDBOX_UNAVAILABLE, message);

// Whether an absolute path is reached through no symbolic link at any component.
async function unlinked(path: string): Promise<boolean> {
  if (!isAbsolute(path)) {
    return false;
  }
  let at: string = sep;
  for (const part of resolve(path).split(sep).filter((each) => each !== '')) {
    at = join(at, part);
    if ((await lstat(at)).isSymbolicLink()) {
      return false;
    }
  }
  return true;
}

// The credential files of a provider's configuration folder that exist, each checked: reached
// through no symbolic link, a regular file of a single link (else sandbox_unavailable).
export async function credentialFiles(vendor: ArbiterVendor, configDir: string): Promise<string[]> {
  const found: string[] = [];
  for (const name of CREDENTIALS[vendor]) {
    const path = join(configDir, name);
    const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
        return undefined;
      }
      throw unavailable(`The arbiter's credential ${name} could not be read: ${error.code ?? 'error'}.`);
    });
    if (stat === undefined) {
      continue;
    }
    if (!stat.isFile() || stat.nlink !== 1 || !(await unlinked(path).catch(() => false))) {
      throw unavailable(`The arbiter's credential ${name} is not a regular file of a single link reached without a symbolic link.`);
    }
    found.push(path);
  }
  return found;
}

// The launch prepared (the file's header); sandbox_unavailable when a mount does not hold.
export async function prepareWorkflowAgentLaunch(input: LaunchInput): Promise<PreparedLaunch> {
  const home = input.env.HOME || homedir();
  // The host's configuration folder, resolved before the scratch overrides it.
  const configDir = resolve(input.vendor === 'claude' ? input.env.CLAUDE_CONFIG_DIR || join(home, '.claude') : codexHome(input.env));
  const credentials = await credentialFiles(input.vendor, configDir);
  const scratch = await mkdtemp(join(input.tmpRoot, 'sf-arbiter-'));
  const parts = { work: join(scratch, 'work'), out: join(scratch, 'out'), config: join(scratch, 'config'), home: join(scratch, 'home'), tmp: join(scratch, 'tmp') };
  try {
    for (const dir of Object.values(parts)) {
      await mkdir(dir, { mode: 0o700 });
    }
  } catch (error) {
    await rm(scratch, { recursive: true, force: true });
    throw error;
  }
  const kept = Object.fromEntries(Object.entries(input.env).filter((entry): entry is [string, string] => entry[1] !== undefined && (KEPT.test(entry[0]) || AUTH[input.vendor].test(entry[0]))));
  const env: Record<string, string> = {
    ...kept, HOME: parts.home, TMPDIR: parts.tmp,
    ...(input.vendor === 'claude' ? { CLAUDE_CONFIG_DIR: parts.config, CLAUDE_CODE_TMPDIR: parts.tmp, CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' } : { CODEX_HOME: parts.config }),
  };
  const hidden = [...new Set([home, ...input.hide].map((path) => mountPoint(path)))].filter((path) => path !== '/');
  const nativeHome = mountPoint(join(home, '.local', 'share', 'claude'));
  const nonce = randomBytes(16).toString('hex');
  return {
    scratch, work: parts.work, out: parts.out, env, nonce,
    wrapper: (executable) => {
      // The runtime, read-only: the executable's real path, its package's folder and companions
      // (packageFolders), ~/.local/share/claude for the native installer's, and node's executable.
      const real = mountPoint(executable);
      if (!isAbsolute(executable) || !existsSync(real)) {
        throw unavailable('The arbiter\'s executable does not resolve.');
      }
      const { root, companions } = packageFolders(real);
      const runtime = [...new Set([real, ...root, ...(within(real, nativeHome) ? [nativeHome] : []), mountPoint(process.execPath)])];
      const mounted = [...SYSTEM_PATHS, ...SYSTEM_TOP, ...runtime];
      return [
        '--die-with-parent', '--unshare-pid', '--unshare-ipc', '--new-session', '--seccomp', '3',
        // Nothing of the host but the system's own folders and files (SYSTEM_PATHS, SYSTEM_TOP),
        // read-only, without the globally installed node packages (GLOBAL_MODULES).
        ...SYSTEM_PATHS.flatMap((path) => ['--ro-bind-try', path, path]), ...topMounts(),
        ...GLOBAL_MODULES.filter((path) => existsSync(path)).flatMap((path) => ['--tmpfs', path]),
        '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp',
        ...runtime.flatMap((path) => ['--ro-bind', path, path]), ...companions.flatMap((path) => ['--ro-bind-try', path, path]),
        // The home, the worktree, the state and every registered checkout hidden again wherever a
        // mount would show them.
        ...hidden.filter((path) => mounted.some((dir) => within(path, dir))).flatMap((path) => hiding(path)),
        '--bind', scratch, scratch,
        ...credentials.flatMap((path) => ['--ro-bind', path, join(parts.config, relative(configDir, path))]),
        '--chdir', parts.work,
      ];
    },
    command: (executable, args) => {
      const real = mountPoint(executable);
      const start = nodeScript(real) ? [mountPoint(process.execPath), real] : [real];
      return ['/bin/sh', '-c', `printf '${ACK_PREFIX} %s\\n' "$0" >&2 && exec "$@"`, nonce, ...start, ...args];
    },
    dispose: () => rm(scratch, { recursive: true, force: true }),
  };
}

// The acknowledgement of one launch: the first stderr line, judged once. ok when it is the nonce's
// line and the attempt is still current when it came; refused otherwise (onRefused then stops the
// session); waiting while no line came (the provider never ran).
export class Acknowledgement {
  readonly #expected: string;
  readonly #current: () => boolean;
  readonly #onRefused: () => void;
  #seen = '';
  state: 'waiting' | 'ok' | 'refused' = 'waiting';

  constructor(nonce: string, current: () => boolean, onRefused: () => void) {
    this.#expected = `${ACK_PREFIX} ${nonce}`;
    this.#current = current;
    this.#onRefused = onRefused;
  }

  // A chunk of the child's stderr; only its first line counts.
  chunk(text: string): void {
    if (this.state !== 'waiting') {
      return;
    }
    this.#seen += text;
    const end = this.#seen.indexOf('\n');
    if (end < 0 && this.#seen.length <= this.#expected.length) {
      return;
    }
    this.state = end >= 0 && this.#seen.slice(0, end) === this.#expected && this.#current() ? 'ok' : 'refused';
    if (this.state === 'refused') {
      this.#onRefused();
    }
  }
}

// What one session gave: a validated reply, or why not (sandbox_unavailable and
// arbiter_vendor_unavailable: the launch refused; timeout; cancelled; invalid: no valid reply), with
// its usage (null when unknown) and model.
export type SessionOutcome = { usage: ArbiterUsage; model: string | null; startedAt: string; endedAt: string }
  & ({ ok: true; reply: ArbiterReply } | { ok: false; code: 'sandbox_unavailable' | 'arbiter_vendor_unavailable' | 'timeout' | 'cancelled' | 'invalid'; message: string });

// What a session runs with: the provider's executable (Claude's CLI, else the SDK's own; Codex's),
// the bwrap executable, the model and effort, the host's environment, the folders to hide, the
// scratch root, the attempt's signal, whether the attempt is still current, and the deadline.
export interface SessionInput {
  vendor: ArbiterVendor;
  executable: string | undefined;
  bwrapPath: string | undefined;
  model: string | undefined;
  effort: string | undefined;
  env: NodeJS.ProcessEnv;
  hide: readonly string[];
  tmpRoot: string;
  signal: AbortSignal;
  current: () => boolean;
  deadlineMs?: number;
  platform?: NodeJS.Platform;
}

// The usage nothing was spent on: a launch refused before the provider ran.
const zero = (vendor: ArbiterVendor): ArbiterUsage => (vendor === 'claude' ? { claude_usd: 0 } : { codex_tokens: 0 });

// Runs one arbiter session (the file's header). Never throws: every failure is an outcome.
export async function runArbiterSession(prompt: string, input: SessionInput): Promise<SessionOutcome> {
  const startedAt = new Date().toISOString();
  const refuse = (code: 'sandbox_unavailable' | 'arbiter_vendor_unavailable', message: string): SessionOutcome => (
    { ok: false, code, message: message.slice(0, 1000), usage: zero(input.vendor), model: null, startedAt, endedAt: new Date().toISOString() }
  );
  // An attempt cancelled before its provider started (before the probe, the preparation or the
  // launch) starts nothing: nothing spent.
  const cancelled = (): SessionOutcome | undefined => (input.signal.aborted
    ? { ok: false, code: 'cancelled', message: 'The arbitration was cancelled before it started.', usage: zero(input.vendor), model: null, startedAt, endedAt: new Date().toISOString() }
    : undefined);
  const early = cancelled();
  if (early !== undefined) {
    return early;
  }
  if (input.bwrapPath === undefined || (input.platform ?? process.platform) !== 'linux') {
    return refuse(SANDBOX_UNAVAILABLE, 'The arbiter runs only inside bubblewrap, on Linux.');
  }
  const deadlineAt = Date.now() + (input.deadlineMs ?? ARBITER_DEADLINE_MS);
  if (input.vendor === 'codex' && (input.executable === undefined || !(await codexHasFlags(input.executable, input.env)))) {
    return cancelled() ?? refuse(ARBITER_VENDOR_UNAVAILABLE, `Codex is missing, or its exec does not offer ${CODEX_FLAGS.join(', ')}.`);
  }
  let prepared: PreparedLaunch;
  try {
    prepared = await prepareWorkflowAgentLaunch({ vendor: input.vendor, env: input.env, hide: input.hide, tmpRoot: input.tmpRoot });
  } catch (error) {
    return cancelled() ?? refuse(SANDBOX_UNAVAILABLE, error instanceof FactoryError ? error.message : `The arbiter's scratch folder could not be made: ${(error as Error).message}`);
  }
  const late = cancelled();
  if (late !== undefined) {
    await prepared.dispose().catch((error: unknown) => console.error(error));
    return late;
  }
  // Stops the session: the deadline, the attempt's cancellation, or a refused acknowledgement.
  const stop = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    stop.abort();
  }, Math.max(0, deadlineAt - Date.now()));
  const onCancel = (): void => stop.abort();
  input.signal.addEventListener('abort', onCancel, { once: true });
  const ack = new Acknowledgement(prepared.nonce, () => !input.signal.aborted && input.current(), () => stop.abort());
  try {
    const ran = input.vendor === 'claude' ? await claudeSession(prompt, input, prepared, ack, stop.signal) : await codexSession(prompt, input, prepared, ack, stop.signal, deadlineAt);
    // A launch that never acknowledged never ran the provider: nothing was spent.
    const usage = ack.state === 'waiting' ? zero(input.vendor) : ran.usage;
    const failed = (code: 'sandbox_unavailable' | 'timeout' | 'cancelled', message: string): SessionOutcome => ({ ...ran, usage, ok: false, code, message });
    if (input.signal.aborted) {
      return failed('cancelled', 'The arbitration was cancelled.');
    }
    if (ack.state !== 'ok') {
      return failed(SANDBOX_UNAVAILABLE, 'The arbiter\'s sandbox did not acknowledge its mounts and filter for this attempt.');
    }
    return timedOut ? failed('timeout', 'The arbiter gave no valid reply within its deadline.') : { ...ran, usage };
  } finally {
    clearTimeout(timer);
    input.signal.removeEventListener('abort', onCancel);
    await prepared.dispose().catch((error: unknown) => console.error(error));
  }
}

// One Claude session in the wrapper (runStructuredSession with the guarded spawn).
async function claudeSession(prompt: string, input: SessionInput, prepared: PreparedLaunch, ack: Acknowledgement, signal: AbortSignal): Promise<SessionOutcome> {
  const spawnGuarded = (options: SdkSpawnOptions): SpawnedProcess => {
    const sdk = Object.fromEntries(Object.entries(options.env).filter((entry): entry is [string, string] => entry[1] !== undefined && SDK_NAMES.test(entry[0])));
    // The CLI itself (the script after a runtime, else the command), started as command() does from
    // the paths the wrapper binds; the runtime the SDK named is not used.
    const script = claudeExecutable(options);
    const args = script === resolve(options.command) ? options.args : options.args.slice(1);
    const child = spawnSeccomped(input.bwrapPath!, prepared.wrapper(script), prepared.command(script, args), {
      cwd: prepared.work, env: { ...sdk, ...prepared.env }, signal: options.signal, stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.stderr?.on('data', (chunk: Buffer) => ack.chunk(chunk.toString('utf8')));
    return child as unknown as SpawnedProcess;
  };
  const outcome = await runStructuredSession(prompt, {
    cwd: prepared.work, claudePath: input.executable, sandbox: undefined, model: input.model, effort: (input.effort ?? 'high') as ReviewEffort, maxTurns: ARBITER_MAX_TURNS, signal,
    tools: [], settingSources: [], spawnClaudeCodeProcess: spawnGuarded,
  }, { schema: ARBITER_REPLY_JSON_SCHEMA, output: arbiterReplySchema, noun: 'arbitration', outputNoun: 'reply' });
  const usd = outcome.usage?.costUsd ?? (outcome.ok ? outcome.costUsd : null);
  const usage: ArbiterUsage = typeof usd === 'number' && Number.isFinite(usd) && usd >= 0 ? { claude_usd: usd } : null;
  const { model, startedAt, endedAt } = outcome;
  return outcome.ok ? { ok: true, reply: outcome.output as ArbiterReply, usage, model, startedAt, endedAt } : { ok: false, code: 'invalid', message: outcome.message, usage, model, startedAt, endedAt };
}

// One Codex run in the wrapper (runCodex with the isolated argv and environment).
async function codexSession(prompt: string, input: SessionInput, prepared: PreparedLaunch, ack: Acknowledgement, signal: AbortSignal, deadlineAt: number): Promise<SessionOutcome> {
  const executable = input.executable!;
  // The gate's argv (ephemeral, read-only, no memories; the scratch's work folder, schema and output)
  // with the isolating flags after its sandbox.
  const gate = gateArgs({ cwd: prepared.work, dir: prepared.out, model: input.model, effort: input.effort as CodexEffort | undefined }, { schemaFile: CODEX_SCHEMA_FILE, outputFile: CODEX_OUTPUT_FILE });
  const sandboxAt = gate.indexOf('read-only') + 1;
  const args = [...gate.slice(0, sandboxAt), ...CODEX_FLAGS, ...gate.slice(sandboxAt)];
  const startedAt = new Date().toISOString();
  let wrapper: string[];
  try {
    wrapper = prepared.wrapper(executable);
  } catch (error) {
    return { ok: false, code: 'invalid', message: (error as Error).message, usage: zero('codex'), model: null, startedAt, endedAt: startedAt };
  }
  const [shell, ...argv] = prepared.command(executable, args);
  let measured: number | null = null;
  const task: CodexTask<ArbiterReply> = {
    noun: 'arbitration', schema: ARBITER_REPLY_JSON_SCHEMA, schemaFile: CODEX_SCHEMA_FILE, outputFile: CODEX_OUTPUT_FILE,
    parse: (json) => {
      const parsed = parseReply(json);
      return parsed.ok ? { ok: true, output: parsed.reply } : { ok: false, message: parsed.message };
    },
  };
  const outcome = await runCodex(prompt, {
    codexPath: shell!, argv, env: prepared.env, cwd: prepared.work, dir: prepared.out, model: input.model, effort: input.effort as CodexEffort | undefined,
    timeoutMs: Math.max(1, deadlineAt - Date.now()), signal, wrapper, bwrapPath: input.bwrapPath, platform: input.platform,
    onStderr: (chunk) => ack.chunk(chunk),
    onEvent: async (event) => {
      const usage = (event as { type?: unknown; usage?: Record<string, unknown> }).type === 'turn.completed' ? (event as { usage?: Record<string, unknown> }).usage : undefined;
      const valid = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
      if (usage !== undefined && valid(usage.input_tokens) && valid(usage.output_tokens)) {
        measured = (measured ?? 0) + usage.input_tokens + usage.output_tokens;
      }
    },
  }, task);
  const usage: ArbiterUsage = measured === null ? null : { codex_tokens: measured };
  const base = { usage, model: input.model ?? null, startedAt: outcome.startedAt, endedAt: outcome.endedAt };
  return outcome.ok ? { ok: true, reply: outcome.output, ...base } : { ok: false, code: 'invalid', message: outcome.message, ...base };
}

// Whether `codex exec --help` shows every flag the isolated session needs, within CODEX_PROBE_MS.
export function codexHasFlags(codexPath: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  return new Promise((done) => {
    const kept = Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined && (KEPT.test(entry[0]) || entry[0] === 'HOME')));
    const child = spawn(codexPath, ['exec', '--help'], { env: kept, stdio: ['ignore', 'pipe', 'ignore'], timeout: CODEX_PROBE_MS });
    let out = '';
    child.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
    });
    child.once('error', () => done(false));
    child.once('close', (code) => done(code === 0 && CODEX_FLAGS.every((flag) => out.includes(flag))));
  });
}
