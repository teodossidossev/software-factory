// Two launches in bubblewrap (ADR 0006, "Guards and protected paths"): the workflow arbiter's below,
// and the guarded launch of a workflow claim's agent steps with the holds they end with (its own
// section at the end; the provider runs are src/execution/agent-runs.ts's).
//
// The workflow arbiter's isolated session: one fresh
// session of the vendor src/workflow-arbiter.ts's arbiterSeat chose, in bubblewrap with the gate's
// socket filter, built from an allowlist with no search of the file system: the system's own folders
// and files (SYSTEM_PATHS: /usr by its program and library folders and two named /usr/share
// folders, never whole; SYSTEM_TOP; without the globally installed node packages, GLOBAL_MODULES),
// the provider's runtime (its executable, its package's folder and named platform companions, node's
// executable) and its credentials read-only, and a private scratch folder; the home, the job's
// worktree, the state folder and every registered checkout hidden again wherever one of those mounts
// would show them. Files inside the bound program and library folders are not filtered. Codex keeps
// its read-only shell inside it; Claude gets no tools. The same launch runs a screenshot judgement's
// Codex session (runIsolatedCodex, src/execution/screenshot-judgement.ts) with its own task, its
// private PNG copies bound read-only after every other mount and attached as images. The sessions
// themselves are src/execution/workflow-isolated-session.ts's, re-exported here.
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
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, lstatSync, openSync, readlinkSync, readSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { type AgentScratch, IMPLEMENTER_SESSION, ownedImplementerSession, prepareAgentScratch, scratchKey } from '../agent-scratch.js';
import { FactoryError } from '../errors.js';
import { codexHome, findBwrap } from '../gate.js';
import type { Job } from '../jobs.js';
import { bindableFile, GuardRefusal, type ProtectedPathPolicy, protectedMounts, protectedPaths, type WorkflowWriteGrant } from '../protected-paths.js';
import { configDir, loadRegistry } from '../registry.js';
import { claudeConfigDir, hiding, mountPoint, pathDenials, USER_SETTINGS_WEAKEN_SANDBOX } from '../sandbox-denials.js';
import { listedEntries } from '../sandbox-restart.js';
import { jobSkills, turnSkills, turnStep } from '../skills.js';
import { within } from '../test-command.js';
import { filterSupports } from '../seccomp.js';
import { stepHandler } from './workflow-dispatch-adapters.js';
import { validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import { SANDBOX_UNAVAILABLE } from '../session-wrapper.js';
import { CODEX_PROBE_MS } from '../workflow-arbiter.js';
import { type ArbiterVendor, SANDBOX_REFUSAL_REASONS } from '../workflow-decision-records.js';
import { CHECKPOINT_FILE, parseCheckpoint, type WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { parseStateJson, readStateBytes } from '../workflow-snapshot.js';
import type { AttemptHooks, HookAgentHold } from './workflow-hooks.js';
import type { EffectiveWorkflow } from '../workflow.js';
import { type PinnedLaunch, pinnedLaunch, prepareWorkflowStepSkills, skillFailure, type SkillHold, type StepSkills, trustedLaunch } from './workflow-skill-launch.js';
import { type LaunchCopy, launchPrototype } from '../prototypes.js';
import { type DesignPrinciples, PROTOTYPE_MOUNT } from '../workflow-principles.js';

export { SANDBOX_UNAVAILABLE };
export const ARBITER_VENDOR_UNAVAILABLE = 'arbiter_vendor_unavailable';

// ---------- Workflow agent steps: the holds an agent session ends with ----------

// Why a guarded launch refused before its provider started (kept with the decision records, which
// store it); nothing else (no path, no diagnostic) leaves the launcher with a refusal.
export { SANDBOX_REFUSAL_REASONS };
export type SandboxRefusalReason = (typeof SANDBOX_REFUSAL_REASONS)[number];
// The refusals of a prototype launch held natively with Go on and Abort (refusalHold): its mount's and its acknowledgement's.
const PROTOTYPE_HOLDS: readonly SandboxRefusalReason[] = ['mount_unsafe', 'startup_failed'];

// The native hold of a workflow agent whose provider login failed (Claude's authentication_failed,
// Codex's 401 or refresh failure): the host refreshes the login, the user tells the job to go on.
export const WORKFLOW_AUTH_REFRESH_REQUIRED = 'workflow_auth_refresh_required';
export const AUTH_REFRESH_REASON = 'Agent sign-in required';
export const AUTH_REFRESH_BUTTON = 'Tell it to go on';
export const AUTH_REFRESH_INSTRUCTION = 'Sign in to the agent on this machine, then tell it to go on.';
// The first words of a workflow agent's sandbox refusal: the request's stop_message, and the
// prefix of the decision_requested message published or restored for it.
export const WORKFLOW_SANDBOX_STOP = 'The workflow agent sandbox could not start';

// The roles a workflow agent step runs in. WRITE_ROLES get a writable worktree; every other role
// a read-only one.
export const AGENT_ROLES = ['implementer', 'review', 'gate', 'simplify', 'last_review', 'mr_text', 'rebase'] as const;
export type AgentRole = (typeof AGENT_ROLES)[number];
export const WRITE_ROLES: readonly AgentRole[] = ['implementer', 'mr_text', 'rebase'];

// Where a guarded agent launch belongs: the run (workspace, ticket, created_at), the frozen
// snapshot, the step and its attempt (null before the attempt began: the prelaunch position, its
// iterations counter), and the frozen executor (the step's handler and its vendor).
export interface AgentLaunchContext {
  workspace: string;
  ticket: string;
  created_at: string;
  snapshot_digest: string;
  step_id: string;
  attempt: string | null;
  iterations: number;
  executor: { handler: string; vendor: ArbiterVendor };
  role: AgentRole;
}

// A refusal the guarded launcher saw before the provider started: its reason, the launch's own ID
// (its nonce) and time, and where it belonged.
export interface SandboxRefusal {
  reason: SandboxRefusalReason;
  launch_id: string;
  refused_at: string;
  context: AgentLaunchContext;
}

// The typed hold an agent session ends with in place of a result (IdleOutcome, StructuredOutcome,
// ReviewOutcome and CodexOutcome carry it on their failure). The executions layer turns it into a
// decision request (sandbox_unavailable) or the native login hold, before any round or Fix logic.
export type AgentHold =
  // prototype: the refusal of a launch that mounts a design claim's prototype, published as its own message (agent-holds.ts's sandboxHold);
  // unbound: the refusal of an Implement or Fix launch whose design is unbound (agentLaunchFor), published the same way
  | { kind: 'needs_human'; code: typeof SANDBOX_UNAVAILABLE; message: string; refusal: SandboxRefusal; prototype?: true; unbound?: true }
  | { kind: 'needs_human'; code: typeof WORKFLOW_AUTH_REFRESH_REQUIRED; message: string; vendor: ArbiterVendor } | SkillHold | HookAgentHold; // SkillHold: a pinned skill missing or corrupt; HookAgentHold: a hook's stop
// The first stderr line of an acknowledged launch: this, a space and the attempt's nonce.
export const ACK_PREFIX = 'SF-ARBITER-READY';
// The flags `codex exec --help` must show.
export const CODEX_FLAGS = ['--skip-git-repo-check', '--ignore-user-config', '--ignore-rules'] as const;
// One turn: the reply is the session's only answer.
export const ARBITER_MAX_TURNS = 1;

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

// What a launch is prepared from: the vendor, the host's environment (HOME, CLAUDE_CONFIG_DIR and
// CODEX_HOME resolved from it), the folders to hide beside the home (the job's worktree, the state
// folder, every registered checkout), where the scratch folder goes, and the session's own inputs
// (readOnly: absolute paths that do not hold the scratch, each a regular file or a folder reached
// through no symbolic link, neither inside a hidden folder nor holding one, bound read-only at the
// same path after every other mount; a screenshot judgement's private PNG copies).
export interface LaunchInput {
  vendor: ArbiterVendor;
  env: NodeJS.ProcessEnv;
  hide: readonly string[];
  tmpRoot: string;
  readOnly?: readonly string[];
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

// The session's read-only inputs (LaunchInput.readOnly), each checked: absolute, reached through no
// symbolic link, a regular file or a folder, neither inside a hidden folder nor holding one (its bind
// comes after the hiding mounts and would show it again); else sandbox_unavailable.
async function readOnlyInputs(paths: readonly string[], hidden: readonly string[]): Promise<string[]> {
  const checked: string[] = [];
  for (const path of paths) {
    const found = isAbsolute(path) && (await unlinked(path).catch(() => false)) ? await lstat(path).catch(() => undefined) : undefined;
    if (found === undefined || !(found.isFile() || found.isDirectory()) || hidden.some((each) => within(resolve(path), each) || within(each, resolve(path)))) {
      throw unavailable('A read-only input of the session is not a file or folder of its own outside the hidden folders.');
    }
    checked.push(resolve(path));
  }
  return checked;
}

// The launch prepared (the file's header); sandbox_unavailable when a mount does not hold.
export async function prepareWorkflowAgentLaunch(input: LaunchInput): Promise<PreparedLaunch> {
  const home = input.env.HOME || homedir();
  // The host's configuration folder, resolved before the scratch overrides it.
  const configDir = resolve(input.vendor === 'claude' ? input.env.CLAUDE_CONFIG_DIR || join(home, '.claude') : codexHome(input.env));
  const credentials = await credentialFiles(input.vendor, configDir);
  const hidden = [...new Set([home, ...input.hide].map((path) => mountPoint(path)))].filter((path) => path !== '/');
  const readOnly = await readOnlyInputs(input.readOnly ?? [], hidden);
  const scratch = await mkdtemp(join(input.tmpRoot, 'sf-arbiter-'));
  const parts = { work: join(scratch, 'work'), out: join(scratch, 'out'), config: join(scratch, 'config'), home: join(scratch, 'home'), tmp: join(scratch, 'tmp') };
  try {
    // An input that holds the scratch would cover its writable bind.
    if (readOnly.some((path) => within(mountPoint(scratch), path))) {
      throw unavailable('A read-only input of the session holds its scratch folder.');
    }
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
        // The session's own inputs, read-only, after every other mount.
        ...readOnly.flatMap((path) => ['--ro-bind', path, path]),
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
// session), or once its deadline passed with no line (expire); waiting while no line came (the provider never ran).
// onAccepted: told once the line is accepted (a guarded launch then approves its exec, guardedCommand).
// prototype: the name a launch that mounts a prototype expects after the nonce (ackLine).
export class Acknowledgement {
  readonly #expected: string;
  readonly #current: () => boolean;
  readonly #onRefused: () => void;
  readonly #onAccepted: () => void;
  #seen = '';
  state: 'waiting' | 'ok' | 'refused' = 'waiting';

  constructor(nonce: string, current: () => boolean, onRefused: () => void, onAccepted: () => void = () => undefined, prototype?: string) {
    this.#expected = ackLine(nonce, prototype);
    this.#current = current;
    this.#onRefused = onRefused;
    this.#onAccepted = onAccepted;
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
    (this.state === 'refused' ? this.#onRefused : this.#onAccepted)();
  }

  // The deadline passed: a launch still waiting is refused for good, before onRefused closes the
  // approval pipe or stops the wrapper, so a line read after it (one already buffered) counts for nothing.
  expire(): void {
    if (this.state === 'waiting') {
      this.state = 'refused';
      this.#onRefused();
    }
  }
}

// The file descriptor a guarded launch's wrapper reads the host's approval from (guardedCommand).
export const APPROVAL_FD = 4;

// The acknowledgement's line (without its LF): ACK_PREFIX and the nonce, then, for a launch that
// mounts a prototype, prototype=<its name>.
export const ackLine = (nonce: string, prototype?: string): string => `${ACK_PREFIX} ${nonce}${prototype === undefined ? '' : ` prototype=${prototype}`}`;

// The command a guarded workflow agent's wrapper runs: a shell that writes ACK_PREFIX and the nonce
// as the first line of stderr (after bwrap made every mount and loaded the filter), then waits for the
// host's approval on APPROVAL_FD: the nonce again, which the host writes only for an acknowledgement
// it accepted for a current attempt. Anything else (a refused or malformed acknowledgement, a
// cancelled attempt, the pipe closed, the wrapper killed) ends the shell before the provider is
// started: the exec comes only after that approval, the approval's descriptor closed first. The
// provider by the real path the wrapper binds (a node script through node's bound executable), at
// nice 19 with everything it starts (an increment of 19 gives 19 from any value of 0 or more), so it
// gives way to the whole test run, given the service's own cpu cgroup; nice execs it: same pid.
// prototype: the name of the prototype the launch mounts (a PROTOTYPE_FILE name, nothing to quote):
// the shell first checks that PROTOTYPE_MOUNT/<name> is a readable regular file and no symbolic link,
// and its line names it (ackLine); a check that fails writes nothing and ends the shell.
export function guardedCommand(nonce: string, executable: string, args: readonly string[], prototype?: string): string[] {
  const real = mountPoint(executable);
  const mounted = `${PROTOTYPE_MOUNT}/${prototype}`;
  const check = prototype === undefined ? '' : `[ -f '${mounted}' ] && [ ! -L '${mounted}' ] && [ -r '${mounted}' ] && `;
  const script = `${check}printf '${ackLine('%s', prototype)}\\n' "$0" >&2 && IFS= read -r approved <&${APPROVAL_FD} && [ "$approved" = "$0" ] && exec ${APPROVAL_FD}<&- && exec nice -n 19 "$@"`;
  return ['/bin/sh', '-c', script, nonce, ...(nodeScript(real) ? [mountPoint(process.execPath), real] : [real]), ...args];
}

// The sessions this launch runs (runArbiterSession, runIsolatedCodex) and their types.
export { type IsolatedOutcome, runArbiterSession, runIsolatedCodex, type SessionInput, type SessionOutcome } from './workflow-isolated-session.js';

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

// ---------- Workflow agent steps: the guarded launch ----------
//
// A workflow claim's agent steps (the Implementer's turns, the Claude review, the Codex gate,
// Simplify, the last review, the MR text, the rebase's conflict turn) run in the same kind of
// wrapper, selected by the job's frozen claim (job.engine workflow, a rollback's pinned run
// included; a classic claim keeps the classic sandbox): the whole system read-only, a private /tmp,
// the protected path policy of src/protected-paths.ts (the settings, the state and the provider homes
// hidden, the worktree read-write or read-only by role, protected files read-only, the write grant),
// the attempt's scratch (src/agent-scratch.ts) with the provider's configuration folder, and the
// host's credentials and settings bound read-only into it at each spawn (a refresh is the host's).
// Codex gets the socket filter (--seccomp 3); Claude keeps its own nested Bash sandbox. The same
// startup acknowledgement as the arbiter's (ACK_PREFIX and the attempt's nonce, first on stderr)
// must come, and the host approve it (guardedCommand: the nonce again on APPROVAL_FD, only for an
// accepted acknowledgement of a current attempt), before the provider is started: none within
// AGENT_ACK_MS, a wrong or malformed one, a cancelled attempt or an early end is a refusal
// (startup_failed, a cancellation holding nothing), and the attempt's provider never started. Every refusal is the typed
// sandbox_unavailable hold; a failed provider login is the workflow_auth_refresh_required hold.
// An Implement or Fix turn whose frozen design policy pins a prototype (src/workflow-principles.ts) gets a private copy of the
// job's verified copy, read-only at PROTOTYPE_MOUNT/<name> after every writable bind; its shell checks the mounted file before
// its acknowledgement, which names it (ackLine). A job's copy that is not the pinned file, or a copy that cannot be made, is
// mount_unsafe.

// The source step the Implementer's session scratch is kept under (src/agent-scratch.ts).
export { IMPLEMENTER_SESSION };
// The vendor each role's provider is (a refusal record's executor is checked against it).
export const VENDOR_OF: Readonly<Record<AgentRole, ArbiterVendor>> = { implementer: 'claude', review: 'claude', gate: 'codex', simplify: 'claude', last_review: 'claude', mr_text: 'claude', rebase: 'claude' };
// The step handlers each role runs as (a child of a parallel group is found by them).
const ROLE_HANDLERS: Readonly<Record<AgentRole, readonly string[]>> = {
  implementer: ['implement', 'fix'], review: ['claude_review'], gate: ['codex_gate'], simplify: ['simplify'], last_review: ['last_review'], mr_text: ['mr_text'], rebase: [],
};

// Where a role's launch is in the checkpoint: the cursor's step and attempt, or, while the cursor is a
// group joining children (a parallel review round, MR preparation's checks and MR text), the active
// child attempt whose step the role runs, so a refusal names that child's attempt and frozen executor.
export function launchPosition(checkpoint: WorkflowCheckpointV1, workflow: EffectiveWorkflow, role: AgentRole): { stepId: string; attempt: string | null } {
  const { stepId, attempt } = checkpoint.position;
  const children = attempt === null ? [] : Object.values(checkpoint.joins?.[attempt]?.childAttempts ?? {});
  const child = children.find((each) => checkpoint.attempts[each]?.disposition === 'active' && ROLE_HANDLERS[role].includes(stepHandler(workflow, checkpoint.attempts[each]!.stepId) ?? ''));
  return child === undefined ? { stepId, attempt } : { stepId: checkpoint.attempts[child]!.stepId, attempt: child };
}

// Whether a launch's step and attempt are still where the checkpoint is: its cursor, or an active
// child of the cursor's join (launchPosition).
export function launchCurrent(checkpoint: WorkflowCheckpointV1, at: { step_id: string; attempt: string | null }): boolean {
  const { position } = checkpoint;
  if (at.step_id === position.stepId && at.attempt === position.attempt) {
    return true;
  }
  const children = position.attempt === null ? [] : Object.values(checkpoint.joins?.[position.attempt]?.childAttempts ?? {});
  return at.attempt !== null && children.includes(at.attempt) && checkpoint.attempts[at.attempt]?.disposition === 'active' && checkpoint.attempts[at.attempt]?.stepId === at.step_id;
}

// The host files each provider's scratch configuration folder gets read-only, when present.
const HOST_FILES: Readonly<Record<ArbiterVendor, readonly string[]>> = { claude: ['settings.json', 'settings.local.json', '.credentials.json'], codex: ['auth.json', 'config.toml'] };

// What a guarded launch is built from (agentLaunchFor): where it belongs, the job's folders, the
// host's environment and bwrap, whether the sandbox is on, the role's skills and every protected
// skill source, the job's frozen write grant and the sha256 of the Task text the job runs.
export interface AgentLaunch {
  context: AgentLaunchContext;
  jobDir: string;
  worktree: string;
  stateDir: string;
  configDir: string;
  env: NodeJS.ProcessEnv;
  bwrapPath: string | undefined;
  sandboxOn: boolean;
  platform?: NodeJS.Platform | undefined;
  arch?: string | undefined;
  skills: readonly string[];
  skillSources: readonly string[];
  grant?: WorkflowWriteGrant | undefined;
  // The job's path denials (src/sandbox-denials.ts's pathDenials): read denials hidden again, write
  // denials inside a writable worktree read-only again; undefined: they could not be built, and the
  // launch refuses.
  denials?: { denyRead: readonly string[]; denyWrite: readonly string[] } | undefined;
  // The job's path denials built anew, as denials were (agentLaunchFor): a start that failed on an
  // entry they listed, gone since, starts again with them (runGuardedCodex); absent, it does not.
  denialsAgain?: (() => Promise<AgentLaunch['denials']>) | undefined;
  // The Implementer's session handle its scratch owns for this run (agent-scratch.ts's
  // ownedImplementerSession), for the writing roles; null: none owned, the session starts fresh.
  ownedSession?: string | null | undefined;
  pinned?: PinnedLaunch | undefined; // a pin-bearing job's selection (pinnedLaunch), in place of skills; undefined: pinless
  hooks?: AttemptHooks | undefined; // the attempt's before and during.started hooks (src/execution/workflow-hooks.ts); absent: none
  // An Implement or Fix turn's frozen design policy (design_principles of the snapshot its recovery verified and bound to the
  // checkpoint, null for none); unbound: it verified, but its snapshot is not the one its checkpoint is bound to (a file swapped
  // before the checkpoint's own read), or it failed while the checkpoint read alone still names the run (a file swapped for that
  // read: runCheckpoint); unverified: it failed with no such checkpoint; either refuses (mount_unsafe); absent: any other step.
  design?: DesignPrinciples | null | 'unverified' | 'unbound' | undefined;
}

// The option SessionOptions, ReviewOptions and GateOptions take; absent: the classic launch.
export interface AgentLauncherOption {
  agentLaunch?: AgentLaunch;
}

// Whether a verified recovery's snapshot is the one its checkpoint is bound to (a first turn without a checkpoint has the snapshot alone).
const boundRecovery = (recovery: Awaited<ReturnType<typeof validateRecovery>>): boolean => recovery.checkpoint === undefined || recovery.checkpoint.snapshot_digest === recovery.snapshot.digest;

// The frozen design policy of a verified recovery (agentLaunchFor's design): unbound when its snapshot is not the one its
// checkpoint is bound to, or, without a verified recovery, when the checkpoint file alone still names the run (bound, from
// runCheckpoint); unverified without either.
function designOf(recovery: Awaited<ReturnType<typeof validateRecovery>> | undefined, bound: WorkflowCheckpointV1 | undefined): AgentLaunch['design'] {
  if (recovery === undefined) {
    return bound === undefined ? 'unverified' : 'unbound';
  }
  return boundRecovery(recovery) ? recovery.snapshot.payload.design_principles ?? null : 'unbound';
}

// The run's checkpoint read alone, without the snapshot check (store.load()'s), for an Implement or Fix launch whose recovery
// failed: a snapshot swapped for the checkpoint's own read (after the recovery's first read saw the run's) fails that check, yet
// the checkpoint still names the run's snapshot, cursor and iterations, which the refusal's context needs to be judged current
// (sandboxHold verifies them again). undefined when the file is missing, unreadable, malformed or another run's.
async function runCheckpoint(jobDir: string, job: Job): Promise<WorkflowCheckpointV1 | undefined> {
  try {
    const bytes = await readStateBytes(join(jobDir, CHECKPOINT_FILE), 'checkpoint');
    const checkpoint = bytes === undefined ? undefined : parseCheckpoint(parseStateJson(bytes, 'checkpoint'));
    return checkpoint?.workspace === job.workspace && checkpoint.ticket === job.ticket && checkpoint.created_at === job.created_at ? checkpoint : undefined;
  } catch (error) {
    if (error instanceof FactoryError) {
      return undefined;
    }
    throw error;
  }
}

// The guarded launch of a job's agent step in a role: none for a classic claim; for a workflow
// claim, the step the checkpoint's cursor is at (its attempt, or the prelaunch position) with its
// frozen handler. Recovery data that does not verify still launches guarded: the policy refuses
// without a verified snapshot (fail closed).
export async function agentLaunchFor(ports: WorkflowPorts, job: Job, role: AgentRole): Promise<AgentLauncherOption> {
  if (job.engine !== 'workflow' || job.worktree === null) {
    return {};
  }
  const recovery = await validateRecovery(ports, job).catch((error: unknown) => {
    if (error instanceof FactoryError) {
      return undefined;
    }
    throw error;
  });
  const { config } = ports.settings;
  const jobDir = ports.store.jobs.dir(job.workspace, job.ticket);
  const workflow = recovery?.snapshot.payload.workflow;
  const position = (await trustedLaunch(ports.settings.steps, job, role)) ?? (recovery?.checkpoint === undefined || workflow === undefined ? undefined : launchPosition(recovery.checkpoint, workflow, role)); // dispatch's step first
  // An Implement or Fix launch without a verified recovery: the run as its checkpoint alone names it (runCheckpoint), the cursor its step.
  const bound = recovery === undefined && role === 'implementer' ? await runCheckpoint(jobDir, job) : undefined;
  const at = position ?? (bound === undefined ? undefined : { stepId: bound.position.stepId, attempt: bound.position.attempt });
  const stepId = at?.stepId ?? role;
  const pinned = pinnedLaunch(recovery, role, position); // a pin-bearing snapshot's selection for the step (no recorded skills then)
  const recorded = pinned !== undefined ? undefined : await jobSkills(config.stateDir, ports.store.jobs.eventsPath(job.workspace, job.ticket)).catch(() => undefined);
  const named = (names: readonly string[]): string[] => (recorded === undefined ? [] : names.map((name) => join(recorded.folder, name)));
  // The job's path denials, as its classic sessions get them (the gate's and the Implementer's). A refusal of their own
  // (user_settings_weaken_sandbox) stops the step with its code, as there; any other failure leaves none, and the launch refuses.
  const checkout = (await ports.settings.resolve?.(job.workspace).catch(() => undefined))?.workCheckout ?? job.worktree;
  const worktree = job.worktree;
  const buildDenials = (): Promise<AgentLaunch['denials']> => pathDenials({ session: 'job', workspace: job.workspace, checkout, worktree, stateDir: config.stateDir, worktreeRoot: config.worktreeRoot })
    .then((built) => ({ denyRead: built.sandbox.denyRead, denyWrite: built.sandbox.denyWrite }), (error: unknown) => {
      if (error instanceof FactoryError && error.code === USER_SETTINGS_WEAKEN_SANDBOX) {
        throw error;
      }
      console.error(error);
      return undefined;
    });
  const denials = await buildDenials();
  // The run's snapshot is the one its checkpoint is bound to (store.load() checked it against its own read): a refusal of a launch
  // whose first read was another file still names the run's (sandboxHold's check), not the replacement's; so does one whose
  // checkpoint's own read was another file (the checkpoint read alone, bound).
  const checkpoint = recovery?.checkpoint ?? bound;
  const context: AgentLaunchContext = {
    workspace: job.workspace, ticket: job.ticket, created_at: job.created_at, snapshot_digest: checkpoint?.snapshot_digest ?? recovery?.snapshot.digest ?? '', step_id: stepId,
    attempt: at?.attempt ?? null, iterations: checkpoint?.counters.iterations ?? 0,
    executor: { handler: (workflow === undefined ? undefined : stepHandler(workflow, stepId)) ?? '', vendor: VENDOR_OF[role] }, role,
  };
  return {
    agentLaunch: {
      context, jobDir, worktree: job.worktree, stateDir: config.stateDir, configDir: configDir(), env: process.env,
      // The skills of the Implementer's step that exist, as the classic wrapper binds them (a missing one is the job's skill_missing, never a refusal).
      bwrapPath: findBwrap(), sandboxOn: config.sandbox !== undefined, skills: recorded !== undefined && WRITE_ROLES.includes(role) ? named(turnSkills(recorded, turnStep(job, role === 'mr_text'))).filter(existsSync) : [],
      skillSources: [...new Set([...named(Object.values(recorded?.roles ?? {}).flat()), ...(config.reviewSkill === undefined ? [] : [config.reviewSkill]), ports.store.jobs.lastReviewSkillDir(job.workspace, job.ticket)])],
      // The grant as the claim froze it for the approved text (the approval is checked at the claim: the Fix sections the run appends later change the Task's sha256, never the grant).
      grant: job.workflow_write_grant, denials, denialsAgain: buildDenials, ...(pinned !== undefined ? { pinned } : {}),
      ...(WRITE_ROLES.includes(role) ? { ownedSession: (await ownedImplementerSession(jobDir, job).catch(() => undefined)) ?? null } : {}),
      hooks: position === undefined ? undefined : await (await import('./workflow-hooks.js')).attemptHooksFor(ports, job, position),
      // An Implement or Fix turn's design policy: the one of the snapshot the recovery verified, which must be the one the run's
      // checkpoint is bound to (its snapshot_digest; the checkpoint's own check read the snapshot again, so a file swapped
      // between the two reads differs here, and one swapped for that second read fails it). Without that recovery, or bound
      // elsewhere, none can be trusted: the launch refuses (mount_unsafe). It is unbound when its context still names the run
      // (the checkpoint's snapshot, cursor and iterations), and its refusal is then the run's native stop (refusalHold).
      ...(role === 'implementer' ? { design: designOf(recovery, bound) } : {}),
    },
  };
}

// A prepared guarded launch: the attempt's scratch, the environment it overrides, its nonce, the
// private output folder (Codex's schema and answer), the wrapper of an executable and the command
// that acknowledges and execs it, and the attempt's end (its scratch's lease back).
export interface GuardedLaunch {
  scratch: AgentScratch;
  env: Record<string, string>;
  nonce: string;
  out: string;
  // The entries its read denials listed (listedEntries of src/sandbox-restart.ts): what a start that
  // failed on one of them gone since is matched against.
  listed: readonly string[];
  skills: readonly string[]; // a pin-bearing launch's mounted SKILL.md paths, in order (withSkills)
  design?: DesignPrinciples | undefined; // an Implement or Fix turn's frozen design policy, for its prompt (withDesign)
  prototype?: string | undefined; // the prototype's name a launch mounts, which its acknowledgement names
  wrapper(executable: string, binds?: readonly string[]): string[];
  command(executable: string, args: readonly string[]): string[];
  dispose(): Promise<void>;
}

// Prepares a guarded launch (the section's header), or the reason it refuses. The job's read
// denials (launch.denials, the same the classic gate and Implementer get) and the session's own
// (hidden) are hidden again after every bind but the launch's own folders; its write denials inside
// a writable worktree are read-only again (protectedPaths). Without denials the launch refuses
// (mount_unsafe). inputs: files of the job's folder the step reads (the Task's images), restored
// read-only where they are. A pin-bearing launch's missing or corrupt skill is the hold.
export async function prepareGuardedLaunch(launch: AgentLaunch, hidden: readonly string[] = [], inputs: readonly string[] = []): Promise<GuardedLaunch | { refusal: SandboxRefusalReason } | { hold: AgentHold }> {
  const { context } = launch;
  const vendor = context.executor.vendor;
  const preflight: SandboxRefusalReason | undefined = !launch.sandboxOn ? 'sandbox_disabled' : (launch.platform ?? process.platform) !== 'linux' ? 'unsupported_host'
    : launch.bwrapPath === undefined ? 'bwrap_missing' : vendor === 'codex' && !filterSupports(launch.arch ?? process.arch) ? 'seccomp_missing'
      : launch.denials === undefined || launch.design === 'unverified' || launch.design === 'unbound' ? 'mount_unsafe' : undefined;
  if (preflight !== undefined) {
    return { refusal: preflight };
  }
  const design = typeof launch.design === 'object' && launch.design !== null ? launch.design : undefined;
  // The job's prototype checked again and copied for this launch alone, before anything else is made.
  const copy = design?.prototype == null ? undefined : await launchPrototype(launch.jobDir, launch.stateDir, design.prototype.name, design.prototype.sha256);
  if (copy === null) {
    return { refusal: 'mount_unsafe' };
  }
  const home = launch.env.HOME || homedir();
  const hostConfig = resolve(vendor === 'claude' ? claudeConfigDir(launch.env, home) : codexHome(launch.env));
  let scratch: AgentScratch;
  // The Implementer's session (its turns, the MR text's and the rebase's, which resume it) keeps one
  // scratch across its steps, so its transcripts are there to resume; every other step has its own.
  const session = WRITE_ROLES.includes(context.role) ? IMPLEMENTER_SESSION : context.step_id;
  try {
    scratch = await prepareAgentScratch({ jobDir: launch.jobDir, key: scratchKey(WRITE_ROLES.includes(context.role) ? IMPLEMENTER_SESSION : context.role, session), owner: { workspace: context.workspace, ticket: context.ticket, created_at: context.created_at, vendor, step_id: session } });
  } catch (error) {
    await copy?.dispose();
    return { refusal: error instanceof GuardRefusal ? error.reason : 'scratch_unsafe' };
  }
  let policy: ProtectedPathPolicy;
  let files: string[], skills: StepSkills | undefined;
  const out = join(scratch.tmp, 'out');
  const skillsFolder = join(scratch.config, 'skills');
  try {
    skills = await prepareWorkflowStepSkills(launch, scratch);
    const restore = [...(launch.pinned !== undefined ? [] : launch.skills).map((skill) => ({ source: skill, target: join(skillsFolder, basename(skill)) })), ...inputs.map((path) => ({ source: path, target: path }))];
    policy = await protectedPaths({ ...launch, workspace: context.workspace, home, role: context.role, restore, scratch: scratch.dir, denyWrite: launch.denials!.denyWrite, skillPolicy: skills?.policy });
    files = HOST_FILES[vendor].map((name) => join(hostConfig, name)).filter(bindableFile);
    await mkdir(out, { mode: 0o700 });
  } catch (error) {
    await scratch.end().finally(() => skills?.dispose()).finally(() => copy?.dispose());
    return skillFailure(error) ?? { refusal: error instanceof GuardRefusal ? error.reason : 'mount_unsafe' };
  }
  const nonce = randomBytes(16).toString('hex');
  return {
    scratch, nonce, out, listed: listedEntries([...launch.denials!.denyRead, ...hidden]), skills: skills?.paths ?? [], design, prototype: copy?.name,
    env: vendor === 'claude' ? { CLAUDE_CONFIG_DIR: scratch.config, CLAUDE_CODE_TMPDIR: scratch.tmp, TMPDIR: scratch.tmp } : { CODEX_HOME: scratch.config, TMPDIR: scratch.tmp },
    // binds: the session's own temporary folder (its CLAUDE_CODE_TMPDIR, made by the session), read-write.
    wrapper: (executable, binds = []) => {
      const real = mountPoint(executable);
      if (!isAbsolute(executable) || !existsSync(real)) {
        throw new GuardRefusal('mount_unsafe', 'The agent\'s executable does not resolve.');
      }
      const runtime = [...new Set([real, ...packageFolders(real).root])];
      const needed = [policy.worktree, scratch.dir, scratch.tmp, ...runtime, ...policy.restore.map((entry) => entry.target)];
      // Every read denial but those holding a folder the launch needs, and those under the private /tmp
      // (nothing of the host's /tmp is there).
      const denied = [...new Set([...launch.denials!.denyRead, ...hidden].map(mountPoint))].filter((path) => path !== '/' && !within(path, '/tmp') && !needed.some((each) => within(each, path)));
      // The prototype's private copy, outside every writable bind below (the worktree's, the grants', the scratch's and the session's).
      const source = copy === undefined ? undefined : privateCopy(copy, [policy.worktree, ...policy.grants, policy.scratch, scratch.tmp, ...binds]);
      return [
        '--die-with-parent', '--unshare-pid', '--new-session', ...(vendor === 'codex' ? ['--seccomp', '3'] : []),
        '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp',
        ...(launch.pinned === undefined && WRITE_ROLES.includes(context.role) ? ownSkillsMounts(policy, skillsFolder) : protectedMounts(policy)), ...[scratch.tmp, ...binds].flatMap((path) => ['--bind', path, path]),
        ...runtime.flatMap((path) => ['--ro-bind', path, path]), ...denied.flatMap((path) => hiding(path)),
        ...files.flatMap((path) => ['--ro-bind', path, join(scratch.config, basename(path))]),
        // The prototype's private copy, read-only, after every writable bind.
        ...(source === undefined ? [] : ['--ro-bind', source, `${PROTOTYPE_MOUNT}/${copy!.name}`]),
        '--chdir', policy.worktree,
      ];
    },
    command: (executable, args) => guardedCommand(nonce, executable, args, copy?.name),
    dispose: () => scratch.end().finally(() => skills?.dispose()).finally(() => copy?.dispose()),
  };
}

// The policy's mounts of a pinless launch in one of WRITE_ROLES, which share one scratch: folder (the scratch configuration's skills) is an
// empty tmpfs with this step's skills alone, then read-only, as the classic wrapper's: no skill an earlier turn left there is seen.
function ownSkillsMounts(policy: ProtectedPathPolicy, folder: string): string[] {
  const skills = policy.restore.filter((entry) => within(entry.target, folder));
  return [...protectedMounts({ ...policy, restore: policy.restore.filter((entry) => !skills.includes(entry)) }), '--tmpfs', folder, ...skills.flatMap((entry) => ['--ro-bind', entry.source, entry.target]), '--remount-ro', folder];
}

// The launch copy's source for its read-only bind, checked against the wrapper's writable binds (writable: their sources): the
// copy still the regular file of one link it made, at its real path, and neither its folder inside a writable bind (by either's
// real path) nor a writable bind inside its folder, so no writable alias reaches the bytes the provider reads. mount_unsafe otherwise.
function privateCopy(copy: LaunchCopy, writable: readonly string[]): string {
  let found: ReturnType<typeof lstatSync> | undefined;
  try {
    found = lstatSync(copy.path);
  } catch { // gone since it was made
    found = undefined;
  }
  const real = writable.map((path) => mountPoint(path));
  if (found === undefined || !found.isFile() || found.nlink !== 1 || mountPoint(copy.path) !== copy.path || real.some((path) => within(copy.dir, path) || within(path, copy.dir))) {
    throw new GuardRefusal('mount_unsafe', 'The prototype\'s launch copy is not a private file outside the writable mounts.');
  }
  return copy.path;
}

// The typed hold of a refusal: its reason, the launch's ID (the nonce, or a fresh one when nothing
// was prepared) and time, and the launch's context; prototype for a mount_unsafe or startup_failed
// refusal of a launch whose frozen design policy pins a prototype (its hold keeps this message when
// published, PROTOTYPE_HOLDS). Its other refusals (a disabled sandbox, no bubblewrap, ...) are held as any launch's.
// unbound for any refusal of a launch whose design is unbound (agentLaunchFor): its context names the checkpoint's snapshot, but its
// step's handler came from another file read (or none was read), so it is held natively too, with this message, never through a
// decision request.
export function refusalHold(launch: AgentLaunch, reason: SandboxRefusalReason, launchId = randomBytes(16).toString('hex')): AgentHold {
  const prototype = typeof launch.design === 'object' && launch.design?.prototype != null && PROTOTYPE_HOLDS.includes(reason);
  return {
    kind: 'needs_human', code: SANDBOX_UNAVAILABLE, message: `${WORKFLOW_SANDBOX_STOP} (${reason}).`, refusal: { reason, launch_id: launchId, refused_at: new Date().toISOString(), context: launch.context },
    ...(prototype ? { prototype: true as const } : {}), ...(launch.design === 'unbound' ? { unbound: true as const } : {}),
  };
}

