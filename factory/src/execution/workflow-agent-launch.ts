// Bubblewrap launches for workflow agents and isolated arbiter or screenshot sessions.
// See ADR 0006, "Guards and protected paths".
// Guarded agents wait for host approval. Isolated sessions exec as soon as they write the nonce.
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
import { codexReads } from '../workflow-agent.js';
import { place } from '../workflow-graph.js';
import { isGroup, OWN_STEP_HANDLER } from '../workflow-schema.js';
import { type PinnedLaunch, pinnedLaunch, prepareWorkflowStepSkills, skillFailure, type SkillHold, type StepSkills, trustedLaunch } from './workflow-skill-launch.js';
import { type LaunchCopy, launchPrototype } from '../prototypes.js';
import { type DesignPrinciples, PROTOTYPE_MOUNT } from '../workflow-principles.js';

export { SANDBOX_UNAVAILABLE };
export const ARBITER_VENDOR_UNAVAILABLE = 'arbiter_vendor_unavailable';

// Guarded refusals expose a reason code without paths or diagnostics.
export { SANDBOX_REFUSAL_REASONS };
export type SandboxRefusalReason = (typeof SANDBOX_REFUSAL_REASONS)[number];
// These prototype refusals use the native hold with Go on and Abort.
const PROTOTYPE_HOLDS: readonly SandboxRefusalReason[] = ['mount_unsafe', 'startup_failed'];

// Refresh the provider login on the host before resuming the job.
export const WORKFLOW_AUTH_REFRESH_REQUIRED = 'workflow_auth_refresh_required';
export const AUTH_REFRESH_REASON = 'Agent sign-in required';
export const AUTH_REFRESH_BUTTON = 'Tell it to go on';
export const AUTH_REFRESH_INSTRUCTION = 'Sign in to the agent on this machine, then tell it to go on.';
// Before the first change there is no Implementer to tell. web/stop-words.ts has the same text.
export const STEP_AUTH_INSTRUCTION = 'Sign in to the agent on this machine, then retry the step.';
// This prefix identifies sandbox refusals in decision request messages.
export const WORKFLOW_SANDBOX_STOP = 'The workflow agent sandbox could not start';

// Only WRITE_ROLES can write to the worktree.
export const AGENT_ROLES = ['implementer', 'review', 'gate', 'simplify', 'last_review', 'mr_text', 'rebase'] as const;
export type AgentRole = (typeof AGENT_ROLES)[number];
export const WRITE_ROLES: readonly AgentRole[] = ['implementer', 'mr_text', 'rebase'];

// A null attempt identifies the prelaunch position.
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

export interface SandboxRefusal {
  reason: SandboxRefusalReason;
  launch_id: string;
  refused_at: string;
  context: AgentLaunchContext;
}

// Handle a hold before counting a review round or starting a Fix.
export type AgentHold =
  // The prototype and unbound flags preserve the refusal message in a native hold.
  | { kind: 'needs_human'; code: typeof SANDBOX_UNAVAILABLE; message: string; refusal: SandboxRefusal; prototype?: true; unbound?: true }
  | { kind: 'needs_human'; code: typeof WORKFLOW_AUTH_REFRESH_REQUIRED; message: string; vendor: ArbiterVendor } | SkillHold | HookAgentHold;
export const ACK_PREFIX = 'SF-ARBITER-READY';
export const CODEX_FLAGS = ['--skip-git-repo-check', '--ignore-user-config', '--ignore-rules'] as const;
export const ARBITER_MAX_TURNS = 1;

const KEPT = /^(PATH|LANG|LANGUAGE|TZ|TERM|LC_\w+|(HTTPS?|ALL|NO)_PROXY|(https?|all|no)_proxy|SSL_CERT_FILE|SSL_CERT_DIR|NODE_EXTRA_CA_CERTS)$/;
const AUTH: Readonly<Record<ArbiterVendor, RegExp>> = {
  claude: /^(ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|ANTHROPIC_BASE_URL|CLAUDE_CODE_OAUTH_TOKEN)$/,
  codex: /^(CODEX_API_KEY|OPENAI_API_KEY|OPENAI_BASE_URL)$/,
};
// Mount these read-only so credential refresh stays on the host.
const CREDENTIALS: Readonly<Record<ArbiterVendor, readonly string[]>> = { claude: ['.credentials.json'], codex: ['auth.json'] };
// Bind /usr by subfolder so /usr/local and unrelated data under /usr/share stay hidden.
// Keep the TLS roots and time zone data that the links under /etc point to.
export const SYSTEM_PATHS: readonly string[] = [
  '/usr/bin', '/usr/sbin', '/usr/lib', '/usr/lib32', '/usr/lib64', '/usr/libx32', '/usr/libexec',
  '/usr/share/ca-certificates', '/usr/share/zoneinfo',
  '/etc/resolv.conf', '/etc/hosts', '/etc/nsswitch.conf', '/etc/host.conf', '/etc/gai.conf', '/etc/passwd', '/etc/group', '/etc/localtime',
  '/etc/ssl', '/etc/ca-certificates', '/etc/pki', '/etc/alternatives', '/etc/ld.so.cache', '/etc/ld.so.conf', '/etc/ld.so.conf.d',
];
// Recreate links like /lib -> /usr/lib so hiding a path under /usr/lib also hides it via /lib.
export const SYSTEM_TOP: readonly string[] = ['/bin', '/sbin', '/lib', '/lib32', '/lib64', '/libx32'];
// Hide global packages, which can contain checkouts and instructions.
// Bind back the provider packages needed at runtime.
export const GLOBAL_MODULES: readonly string[] = ['/usr/lib/node_modules', '/lib/node_modules'];

function topMounts(): string[] {
  return SYSTEM_TOP.flatMap((path) => {
    try {
      return lstatSync(path).isSymbolicLink() ? ['--symlink', readlinkSync(path), path] : ['--ro-bind', path, path];
    } catch { // Cannot stat or read the link. Omit the mount.
      return [];
    }
  });
}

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
  } catch { // Unreadable header. Let exec report any failure.
    return false;
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
    }
  }
}

// Derive companion paths from the host platform and architecture without scanning node_modules.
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

export async function registeredCheckouts(env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const { workspaces } = await loadRegistry(configDir(env));
  return Object.values(workspaces).flatMap((entry) => [entry.read_checkout, ...(entry.work_checkout === undefined ? [] : [entry.work_checkout])]);
}

export interface LaunchInput {
  vendor: ArbiterVendor;
  env: NodeJS.ProcessEnv;
  hide: readonly string[];
  tmpRoot: string;
  readOnly?: readonly string[];
}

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

// Missing credentials are allowed. Existing files must be single-link regular files
// with no symlink in the path.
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

// Inputs must be absolute files or folders without symlinks in the path.
// Reject overlap with hidden folders so the final input mounts cannot expose denied files.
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

export async function prepareWorkflowAgentLaunch(input: LaunchInput): Promise<PreparedLaunch> {
  const home = input.env.HOME || homedir();
  // Find host credentials before overriding the configuration folder.
  const configDir = resolve(input.vendor === 'claude' ? input.env.CLAUDE_CONFIG_DIR || join(home, '.claude') : codexHome(input.env));
  const credentials = await credentialFiles(input.vendor, configDir);
  const hidden = [...new Set([home, ...input.hide].map((path) => mountPoint(path)))].filter((path) => path !== '/');
  const readOnly = await readOnlyInputs(input.readOnly ?? [], hidden);
  const scratch = await mkdtemp(join(input.tmpRoot, 'sf-arbiter-'));
  const parts = { work: join(scratch, 'work'), out: join(scratch, 'out'), config: join(scratch, 'config'), home: join(scratch, 'home'), tmp: join(scratch, 'tmp') };
  try {
    // A later read-only bind over scratch would make it unwritable.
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
      const real = mountPoint(executable);
      if (!isAbsolute(executable) || !existsSync(real)) {
        throw unavailable('The arbiter\'s executable does not resolve.');
      }
      const { root, companions } = packageFolders(real);
      const runtime = [...new Set([real, ...root, ...(within(real, nativeHome) ? [nativeHome] : []), mountPoint(process.execPath)])];
      const mounted = [...SYSTEM_PATHS, ...SYSTEM_TOP, ...runtime];
      return [
        '--die-with-parent', '--unshare-pid', '--unshare-ipc', '--new-session', '--seccomp', '3',
        // The system directory binds expose their contents except for the explicit masks below.
        ...SYSTEM_PATHS.flatMap((path) => ['--ro-bind-try', path, path]), ...topMounts(),
        ...GLOBAL_MODULES.filter((path) => existsSync(path)).flatMap((path) => ['--tmpfs', path]),
        '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp',
        ...runtime.flatMap((path) => ['--ro-bind', path, path]), ...companions.flatMap((path) => ['--ro-bind-try', path, path]),
        // Mask denied paths after mounting the directories that would expose them.
        ...hidden.filter((path) => mounted.some((dir) => within(path, dir))).flatMap((path) => hiding(path)),
        '--bind', scratch, scratch,
        ...credentials.flatMap((path) => ['--ro-bind', path, join(parts.config, relative(configDir, path))]),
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

// Only the first stderr line can confirm the nonce for a current attempt.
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

  // Mark the launch refused before closing it so a buffered acknowledgement cannot revive it.
  expire(): void {
    if (this.state === 'waiting') {
      this.state = 'refused';
      this.#onRefused();
    }
  }
}

export const APPROVAL_FD = 4;

export const ackLine = (nonce: string, prototype?: string): string => `${ACK_PREFIX} ${nonce}${prototype === undefined ? '' : ` prototype=${prototype}`}`;

// Exec only after the host echoes the nonce for a current attempt. Close the approval pipe first.
// Use the bound node binary to bypass shebang lookup. Lower CPU priority to give tests preference.
// When a prototype is mounted, check it before acknowledging and include its name in the line.
export function guardedCommand(nonce: string, executable: string, args: readonly string[], prototype?: string): string[] {
  const real = mountPoint(executable);
  const mounted = `${PROTOTYPE_MOUNT}/${prototype}`;
  const check = prototype === undefined ? '' : `[ -f '${mounted}' ] && [ ! -L '${mounted}' ] && [ -r '${mounted}' ] && `;
  const script = `${check}printf '${ackLine('%s', prototype)}\\n' "$0" >&2 && IFS= read -r approved <&${APPROVAL_FD} && [ "$approved" = "$0" ] && exec ${APPROVAL_FD}<&- && exec nice -n 19 "$@"`;
  return ['/bin/sh', '-c', script, nonce, ...(nodeScript(real) ? [mountPoint(process.execPath), real] : [real]), ...args];
}

export { type IsolatedOutcome, runArbiterSession, runIsolatedCodex, type SessionInput, type SessionOutcome } from './workflow-isolated-session.js';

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

// Guarded workflow agents use the protected path policy.
// Codex uses the socket filter. Claude keeps its own Bash sandbox.

export { IMPLEMENTER_SESSION };
export const VENDOR_OF: Readonly<Record<AgentRole, ArbiterVendor>> = { implementer: 'claude', review: 'claude', gate: 'codex', simplify: 'claude', last_review: 'claude', mr_text: 'claude', rebase: 'claude' };

// The role in which a step with skills runs, whoever reads it.
export const OWN_STEP_ROLE = 'last_review' satisfies AgentRole;

// Whether a launch in this role and by this vendor can be one of this step. At a step with skills the
// frozen executor alone says who reads, so the role that the launch names cannot choose the vendor.
export function launchesAt(workflow: EffectiveWorkflow, stepId: string, role: AgentRole, vendor: unknown): boolean {
  const node = place(workflow.flow).find((placed) => placed.node.id === stepId)?.node;
  if (node !== undefined && !isGroup(node) && stepHandler(workflow, stepId) === OWN_STEP_HANDLER) {
    return role === OWN_STEP_ROLE && vendor === (codexReads(workflow.bindings, node) ? 'codex' : 'claude');
  }
  return vendor === VENDOR_OF[role];
}

const ROLE_HANDLERS: Readonly<Record<AgentRole, readonly string[]>> = {
  implementer: ['implement', 'fix'], review: ['claude_review'], gate: ['codex_gate'], simplify: ['simplify'], last_review: ['last_review'], mr_text: ['mr_text'], rebase: [],
};

// At a join, use the first active child matching the agent's role so a refusal names its attempt.
export function launchPosition(checkpoint: WorkflowCheckpointV1, workflow: EffectiveWorkflow, role: AgentRole): { stepId: string; attempt: string | null } {
  const { stepId, attempt } = checkpoint.position;
  const children = attempt === null ? [] : Object.values(checkpoint.joins?.[attempt]?.childAttempts ?? {});
  const child = children.find((each) => checkpoint.attempts[each]?.disposition === 'active' && ROLE_HANDLERS[role].includes(stepHandler(workflow, checkpoint.attempts[each]!.stepId) ?? ''));
  return child === undefined ? { stepId, attempt } : { stepId: checkpoint.attempts[child]!.stepId, attempt: child };
}

export function launchCurrent(checkpoint: WorkflowCheckpointV1, at: { step_id: string; attempt: string | null }): boolean {
  const { position } = checkpoint;
  if (at.step_id === position.stepId && at.attempt === position.attempt) {
    return true;
  }
  const children = position.attempt === null ? [] : Object.values(checkpoint.joins?.[position.attempt]?.childAttempts ?? {});
  return at.attempt !== null && children.includes(at.attempt) && checkpoint.attempts[at.attempt]?.disposition === 'active' && checkpoint.attempts[at.attempt]?.stepId === at.step_id;
}

// Mount host settings and credentials read-only so refresh stays on the host.
const HOST_FILES: Readonly<Record<ArbiterVendor, readonly string[]>> = { claude: ['settings.json', 'settings.local.json', '.credentials.json'], codex: ['auth.json', 'config.toml'] };

// The private folder of one launch of an own step: files holds the checked copies of what the steps
// before it left, and out, where the step names files, is the one place it may write to.
export interface StagedFolder { folder: string; files: string; out?: string | undefined }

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
  // Missing denials make the launch refuse.
  denials?: { denyRead: readonly string[]; denyWrite: readonly string[] } | undefined;
  // Rebuild denials to retry a startup that failed on a vanished path.
  denialsAgain?: (() => Promise<AgentLaunch['denials']>) | undefined;
  // Null means scratch owns no session, so the saved session ID cannot be resumed.
  ownedSession?: string | null | undefined;
  pinned?: PinnedLaunch | undefined; // Takes precedence over recorded skills.
  hooks?: AttemptHooks | undefined;
  staged?: StagedFolder | undefined;
  // Undefined means this step has no design check. Null means the snapshot has no design policy.
  // Refuse as unbound when the run's checkpoint is identifiable but its snapshot cannot be trusted.
  // Refuse as unverified when recovery fails and no checkpoint for this run can be read.
  design?: DesignPrinciples | null | 'unverified' | 'unbound' | undefined;
}

export interface AgentLauncherOption {
  agentLaunch?: AgentLaunch;
}

const boundRecovery = (recovery: Awaited<ReturnType<typeof validateRecovery>>): boolean => recovery.checkpoint === undefined || recovery.checkpoint.snapshot_digest === recovery.snapshot.digest;

// Recovery reads the snapshot twice. Check the digest in case the file changed between reads.
function designOf(recovery: Awaited<ReturnType<typeof validateRecovery>> | undefined, bound: WorkflowCheckpointV1 | undefined): AgentLaunch['design'] {
  if (recovery === undefined) {
    return bound === undefined ? 'unverified' : 'unbound';
  }
  return boundRecovery(recovery) ? recovery.snapshot.payload.design_principles ?? null : 'unbound';
}

// Read the checkpoint alone if recovery failed. Its run, digest and cursor let sandboxHold
// check whether the refusal is current even if the snapshot was swapped.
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

// The visit of a step with skills, and who reads there. The runner took both from the frozen workflow
// before the launch, so they stand for the launch wherever the saved cursor is by then.
export interface OwnVisit { stepId: string; attempt: string; vendor: ArbiterVendor }

// A missing worktree yields no launch. Implement and Fix fail closed if recovery is unverified.
export async function agentLaunchFor(ports: WorkflowPorts, job: Job, role: AgentRole, own?: OwnVisit): Promise<AgentLauncherOption> {
  if (job.worktree === null) {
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
  // Prefer the dispatch position for this turn over the saved cursor.
  const position = own !== undefined ? { stepId: own.stepId, attempt: own.attempt } : (await trustedLaunch(ports.settings.steps, job, role)) ?? (recovery?.checkpoint === undefined || workflow === undefined ? undefined : launchPosition(recovery.checkpoint, workflow, role));
  const bound = recovery === undefined && role === 'implementer' ? await runCheckpoint(jobDir, job) : undefined;
  const at = position ?? (bound === undefined ? undefined : { stepId: bound.position.stepId, attempt: bound.position.attempt });
  const stepId = at?.stepId ?? role;
  const pinned = pinnedLaunch(recovery, role, position);
  const recorded = pinned !== undefined ? undefined : await jobSkills(config.stateDir, ports.store.jobs.eventsPath(job.workspace, job.ticket)).catch(() => undefined);
  const named = (names: readonly string[]): string[] => (recorded === undefined ? [] : names.map((name) => join(recorded.folder, name)));
  const checkout = (await ports.settings.resolve?.(job.workspace).catch(() => undefined))?.workCheckout ?? job.worktree;
  const worktree = job.worktree;
  // Propagate user_settings_weaken_sandbox. Other denial errors block startup by leaving no policy.
  const buildDenials = (): Promise<AgentLaunch['denials']> => pathDenials({ session: 'job', workspace: job.workspace, checkout, worktree, stateDir: config.stateDir, worktreeRoot: config.worktreeRoot })
    .then((built) => ({ denyRead: built.sandbox.denyRead, denyWrite: built.sandbox.denyWrite }), (error: unknown) => {
      if (error instanceof FactoryError && error.code === USER_SETTINGS_WEAKEN_SANDBOX) {
        throw error;
      }
      console.error(error);
      return undefined;
    });
  const denials = await buildDenials();
  // Use the checkpoint's digest so a swapped snapshot cannot change the refusal's snapshot ID.
  const checkpoint = recovery?.checkpoint ?? bound;
  const context: AgentLaunchContext = {
    workspace: job.workspace, ticket: job.ticket, created_at: job.created_at, snapshot_digest: checkpoint?.snapshot_digest ?? recovery?.snapshot.digest ?? '', step_id: stepId,
    attempt: at?.attempt ?? null, iterations: checkpoint?.counters.iterations ?? 0,
    executor: { handler: (workflow === undefined ? undefined : stepHandler(workflow, stepId)) ?? '', vendor: own?.vendor ?? VENDOR_OF[role] }, role,
  };
  return {
    agentLaunch: {
      context, jobDir, worktree: job.worktree, stateDir: config.stateDir, configDir: configDir(), env: process.env,
      bwrapPath: findBwrap(), sandboxOn: config.sandbox !== undefined, skills: recorded !== undefined && WRITE_ROLES.includes(role) ? named(turnSkills(recorded, turnStep(job, role === 'mr_text'))).filter(existsSync) : [],
      skillSources: [...new Set([...named(Object.values(recorded?.roles ?? {}).flat()), ...(config.reviewSkill === undefined ? [] : [config.reviewSkill]), ports.store.jobs.lastReviewSkillDir(job.workspace, job.ticket)])],
      // Fix sections change the Task digest without changing the grant frozen at claim.
      grant: job.workflow_write_grant, denials, denialsAgain: buildDenials, ...(pinned !== undefined ? { pinned } : {}),
      ...(WRITE_ROLES.includes(role) ? { ownedSession: (await ownedImplementerSession(jobDir, job).catch(() => undefined)) ?? null } : {}),
      hooks: position === undefined ? undefined : await (await import('./workflow-hooks.js')).attemptHooksFor(ports, job, position),
      ...(role === 'implementer' ? { design: designOf(recovery, bound) } : {}),
    },
  };
}

export interface GuardedLaunch {
  scratch: AgentScratch;
  env: Record<string, string>;
  nonce: string;
  out: string;
  // Retry a startup failure only if it names a read-denied entry that has disappeared.
  listed: readonly string[];
  skills: readonly string[]; // Mounted SKILL.md paths in prompt order.
  design?: DesignPrinciples | undefined;
  prototype?: string | undefined;
  wrapper(executable: string, binds?: readonly string[]): string[];
  command(executable: string, args: readonly string[]): string[];
  dispose(): Promise<void>;
}

// Restore step inputs, such as Task images, read-only at their original paths.
// Missing or corrupt pinned skills yield a hold.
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
  const copy = design?.prototype == null ? undefined : await launchPrototype(launch.jobDir, launch.stateDir, design.prototype.name, design.prototype.sha256);
  if (copy === null) {
    return { refusal: 'mount_unsafe' };
  }
  const home = launch.env.HOME || homedir();
  const hostConfig = resolve(vendor === 'claude' ? claudeConfigDir(launch.env, home) : codexHome(launch.env));
  let scratch: AgentScratch;
  // Writing roles share scratch so they can resume the Implementer transcript.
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
    if (launch.staged !== undefined) {
      await checkStaged(launch.staged, [policy.worktree, launch.jobDir, launch.stateDir, scratch.dir, scratch.tmp, hostConfig, launch.configDir, ...policy.hidden]);
    }
    await mkdir(out, { mode: 0o700 });
  } catch (error) {
    await scratch.end().finally(() => skills?.dispose()).finally(() => copy?.dispose());
    return skillFailure(error) ?? { refusal: error instanceof GuardRefusal ? error.reason : 'mount_unsafe' };
  }
  const nonce = randomBytes(16).toString('hex');
  return {
    scratch, nonce, out, listed: listedEntries([...launch.denials!.denyRead, ...hidden]), skills: skills?.paths ?? [], design, prototype: copy?.name,
    env: {
      ...(vendor === 'claude' ? { CLAUDE_CONFIG_DIR: scratch.config, CLAUDE_CODE_TMPDIR: scratch.tmp, TMPDIR: scratch.tmp } : { CODEX_HOME: scratch.config, TMPDIR: scratch.tmp }),
      ...(launch.staged === undefined ? {} : { SF_FILES: launch.staged.files, ...(launch.staged.out === undefined ? {} : { SF_OUT: launch.staged.out }) }),
    },
    // Bind the session's temporary folder writable.
    wrapper: (executable, binds = []) => {
      const real = mountPoint(executable);
      if (!isAbsolute(executable) || !existsSync(real)) {
        throw new GuardRefusal('mount_unsafe', 'The agent\'s executable does not resolve.');
      }
      const runtime = [...new Set([real, ...packageFolders(real).root])];
      const needed = [policy.worktree, scratch.dir, scratch.tmp, ...runtime, ...policy.restore.map((entry) => entry.target)];
      // Skip denials that would hide required mounts and paths already covered by private /tmp.
      const denied = [...new Set([...launch.denials!.denyRead, ...hidden].map(mountPoint))].filter((path) => path !== '/' && !within(path, '/tmp') && !needed.some((each) => within(each, path)));
      const source = copy === undefined ? undefined : privateCopy(copy, [policy.worktree, ...policy.grants, policy.scratch, scratch.tmp, ...binds]);
      return [
        '--die-with-parent', '--unshare-pid', '--new-session', ...(vendor === 'codex' ? ['--seccomp', '3'] : []),
        '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp',
        ...(launch.pinned === undefined && WRITE_ROLES.includes(context.role) ? ownSkillsMounts(policy, skillsFolder) : protectedMounts(policy)), ...[scratch.tmp, ...binds].flatMap((path) => ['--bind', path, path]),
        // Reapply read denials after binding the runtime so nested denied paths stay hidden.
        ...runtime.flatMap((path) => ['--ro-bind', path, path]), ...denied.flatMap((path) => hiding(path)),
        ...files.flatMap((path) => ['--ro-bind', path, join(scratch.config, basename(path))]),
        // After the denials and the private /tmp, which would hide it.
        ...(launch.staged === undefined ? [] : stagedMounts(launch.staged)),
        // Bind the prototype after writable mounts so none can cover it.
        ...(source === undefined ? [] : ['--ro-bind', source, `${PROTOTYPE_MOUNT}/${copy!.name}`]),
        '--chdir', policy.worktree,
      ];
    },
    command: (executable, args) => guardedCommand(nonce, executable, args, copy?.name),
    dispose: () => scratch.end().finally(() => skills?.dispose()).finally(() => copy?.dispose()),
  };
}

const linkFree = (path: string): boolean => mountPoint(path) === path;

// The folder must be the launch's own, reached through no link and apart from everything else that the
// launch mounts or hides. Its parts must be plain folders inside it.
async function checkStaged({ folder, files, out }: StagedFolder, others: readonly string[]): Promise<void> {
  const parts = [files, ...(out === undefined ? [] : [out])];
  const kinds = await Promise.all([folder, ...parts].map((path) => lstat(path)));
  const top = kinds[0]!;
  if (!isAbsolute(folder) || kinds.some((kind) => !kind.isDirectory()) || ![folder, ...parts].every(linkFree) || parts.some((path) => path === folder || !within(path, folder)) || (out !== undefined && (within(out, files) || within(files, out)))
    || (top.mode & 0o777) !== 0o700 || (process.getuid !== undefined && top.uid !== process.getuid()) || others.map(mountPoint).some((path) => within(path, folder) || (path !== '/' && within(folder, path)))) {
    throw new GuardRefusal('mount_unsafe', 'The folder for the files of this step is not a private folder of its own.');
  }
}

// The folder itself stays read-only, so nothing can stand beside its parts or take their place.
const stagedMounts = ({ folder, files, out }: StagedFolder): string[] =>
  ['--ro-bind', folder, folder, '--ro-bind', files, files, ...(out === undefined ? [] : ['--bind', out, out])];

// Mask the shared skills folder so a pinless step sees only its own skills.
function ownSkillsMounts(policy: ProtectedPathPolicy, folder: string): string[] {
  const skills = policy.restore.filter((entry) => within(entry.target, folder));
  return [...protectedMounts({ ...policy, restore: policy.restore.filter((entry) => !skills.includes(entry)) }), '--tmpfs', folder, ...skills.flatMap((entry) => ['--ro-bind', entry.source, entry.target]), '--remount-ro', folder];
}

// Check overlap with writable binds by real path and require a single-link file so the
// read-only prototype has no writable alias.
function privateCopy(copy: LaunchCopy, writable: readonly string[]): string {
  let found: ReturnType<typeof lstatSync> | undefined;
  try {
    found = lstatSync(copy.path);
  } catch { // Cannot stat the copy. Refuse the mount.
    found = undefined;
  }
  const real = writable.map((path) => mountPoint(path));
  if (found === undefined || !found.isFile() || found.nlink !== 1 || mountPoint(copy.path) !== copy.path || real.some((path) => within(copy.dir, path) || within(path, copy.dir))) {
    throw new GuardRefusal('mount_unsafe', 'The prototype\'s launch copy is not a private file outside the writable mounts.');
  }
  return copy.path;
}

// With a pinned prototype, mount_unsafe and startup_failed use a native hold.
// Unbound launches use a native hold because the checkpoint identifies an attempt with no trusted
// handler.
export function refusalHold(launch: AgentLaunch, reason: SandboxRefusalReason, launchId = randomBytes(16).toString('hex')): AgentHold {
  const prototype = typeof launch.design === 'object' && launch.design?.prototype != null && PROTOTYPE_HOLDS.includes(reason);
  return {
    kind: 'needs_human', code: SANDBOX_UNAVAILABLE, message: `${WORKFLOW_SANDBOX_STOP} (${reason}).`, refusal: { reason, launch_id: launchId, refused_at: new Date().toISOString(), context: launch.context },
    ...(prototype ? { prototype: true as const } : {}), ...(launch.design === 'unbound' ? { unbound: true as const } : {}),
  };
}

