// Guard tests, e2e, visual commands, hooks and the commands of a workspace's own steps in
// bubblewrap, even with SF_SANDBOX=off.
// Build protections for the actual working directory, including detached merge worktrees.
// A guarded stop earns no floor credit and offers neither Fix nor Accept.
// See ADR 0006, "Guards and protected paths".
import { createHash, randomBytes } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { lstat, mkdtemp, realpath, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { spawnCommandSandbox } from '../command-sandbox.js';
import { FactoryError } from '../errors.js';
import { findBwrap } from '../gate.js';
import type { Job } from '../jobs.js';
import { OwnFileInputError, reopenFolders } from '../own-files.js';
import { GuardRefusal, type ProtectedPathPolicy, protectedPaths } from '../protected-paths.js';
import { configDir } from '../registry.js';
import { hiding, mountPoint } from '../sandbox-denials.js';
import { WORKFLOW_COMMAND_SANDBOX_STOP } from '../stops.js';
import { jobSkills } from '../skills.js';
import {
  bwrapArgs, CommandOutput, type CommandGuard, type Ending, firstChange, type HiddenMount, hiddenMounts, pathsFingerprint, runEnvironment, RUNTIME_DIRS, startedEnding, testEnvironment,
  type TestRun, type TestsResult, WATCHED_PATHS, within,
} from '../test-command.js';
import { place } from '../workflow-graph.js';
import { COMMAND_REFUSAL_REASONS } from '../workflow-decision-records.js';
import { isGroup, type OWN_COMMAND_HANDLER } from '../workflow-schema.js';
import type { EffectiveWorkflow } from '../workflow.js';
import type { WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { stepHandler } from './workflow-dispatch-adapters.js';
import { validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import type { AttemptHooks, AttemptStop } from './workflow-hooks.js';

export { COMMAND_REFUSAL_REASONS };
export type CommandRefusalReason = (typeof COMMAND_REFUSAL_REASONS)[number];

export type CommandHandler = 'tests' | 'e2e';

export const SANDBOX_UNAVAILABLE_REASON = 'sandbox_unavailable';
export const INTEGRITY_CHANGED_REASON = 'sandbox_integrity_changed';

// A null attempt identifies the prelaunch position.
export interface CommandLaunchContext {
  workspace: string;
  ticket: string;
  created_at: string;
  snapshot_digest: string;
  step_id: string;
  attempt: string | null;
  iterations: number;
  executor: { kind: 'command'; handler: string };
}

// The specific refusal reason stays here. The command record gets the generic sandbox stop.
export interface CommandRefusal {
  reason: CommandRefusalReason;
  launch_id: string;
  refused_at: string;
  context: CommandLaunchContext;
}

export interface WorkflowCommandLaunch {
  context: CommandLaunchContext;
  jobDir: string;
  stateDir: string;
  configDir: string;
  env: NodeJS.ProcessEnv;
  bwrapPath: string | undefined;
  platform?: NodeJS.Platform | undefined;
  skillSources: readonly string[];
  credentials: readonly string[];
  lock: string | null | undefined;
  ports: readonly number[] | undefined;
  resolvedPorts: readonly number[];
  // Defaults to os.tmpdir().
  tmpRoot?: string | undefined;
  refused?: CommandRefusalReason | undefined;
  hooks?: AttemptHooks | undefined;
}

// If launch construction throws, return a guard that refuses instead of allowing an unguarded run.
export async function commandGuardFor(ports: WorkflowPorts, job: Job, handler: CommandHandler | typeof OWN_COMMAND_HANDLER, resolvedPorts: readonly number[] = []): Promise<GuardedCommand | undefined> {
  try {
    const launch = await commandLaunchFor(ports, job, handler, resolvedPorts);
    return launch === undefined ? undefined : new GuardedCommand(launch);
  } catch (error) {
    console.error(error);
    const context: CommandLaunchContext = { workspace: job.workspace, ticket: job.ticket, created_at: job.created_at, snapshot_digest: '', step_id: handler, attempt: null, iterations: 0, executor: { kind: 'command', handler } };
    return new GuardedCommand({
      context, jobDir: '', stateDir: '', configDir: '', env: {}, bwrapPath: undefined, skillSources: [], credentials: [], lock: undefined, ports: undefined, resolvedPorts: [], refused: 'preparation_failed',
    });
  }
}

// Use the step with this handler at the cursor or its first matching active child in plan order.
// If neither matches, use the first matching step in the workflow before its attempt starts.
export function commandPosition(checkpoint: WorkflowCheckpointV1 | undefined, workflow: EffectiveWorkflow, handler: string): { stepId: string; attempt: string | null } | undefined {
  const step = place(workflow.flow).map((placed) => placed.node).find((node) => !isGroup(node) && stepHandler(workflow, node.id) === handler);
  if (step === undefined) {
    return undefined;
  }
  if (checkpoint === undefined) {
    return { stepId: step.id, attempt: null };
  }
  const { stepId, attempt } = checkpoint.position;
  if (stepHandler(workflow, stepId) === handler) {
    return { stepId, attempt };
  }
  const children = attempt === null ? [] : Object.entries(checkpoint.joins?.[attempt]?.childAttempts ?? {});
  const child = children.find(([id, each]) => stepHandler(workflow, id) === handler && checkpoint.attempts[each]?.disposition === 'active');
  return child === undefined ? { stepId: step.id, attempt: null } : { stepId: child[0], attempt: child[1] };
}

export async function commandLaunchFor(ports: WorkflowPorts, job: Job, handler: CommandHandler | 'visual' | typeof OWN_COMMAND_HANDLER, resolvedPorts: readonly number[] = []): Promise<WorkflowCommandLaunch | undefined> {
  if (job.worktree === null) {
    return undefined;
  }
  const recovery = await validateRecovery(ports, job).catch((error: unknown) => {
    if (error instanceof FactoryError) {
      return undefined;
    }
    throw error;
  });
  const workflow = recovery?.snapshot.payload.workflow;
  const position = workflow === undefined ? undefined : commandPosition(recovery?.checkpoint, workflow, handler);
  const node = position === undefined || workflow === undefined ? undefined : place(workflow.flow).find((placed) => placed.node.id === position.stepId)?.node;
  const step = node === undefined || isGroup(node) ? undefined : node;
  const commands = workflow?.bindings.commands ?? {};
  const binding = step?.command === undefined || !Object.hasOwn(commands, step.command) ? undefined : commands[step.command]!;
  const { config } = ports.settings;
  const recorded = await jobSkills(config.stateDir, ports.store.jobs.eventsPath(job.workspace, job.ticket)).catch(() => undefined);
  const skillSources = recorded === undefined ? [] : Object.values(recorded.roles).flat().map((name) => join(recorded.folder, name));
  // Refuse when the step or binding is unverified. Missing declarations cannot be treated as empty.
  const unverified = recovery === undefined || step === undefined || binding === undefined;
  return {
    ...(unverified ? { refused: 'preparation_failed' as const } : {}),
    context: {
      workspace: job.workspace, ticket: job.ticket, created_at: job.created_at, snapshot_digest: recovery?.snapshot.digest ?? '', step_id: position?.stepId ?? handler,
      attempt: position?.attempt ?? null, iterations: recovery?.checkpoint?.counters.iterations ?? 0, executor: { kind: 'command', handler: (workflow === undefined || position === undefined ? undefined : stepHandler(workflow, position.stepId)) ?? '' },
    },
    jobDir: ports.store.jobs.dir(job.workspace, job.ticket), stateDir: config.stateDir, configDir: configDir(), env: process.env, bwrapPath: findBwrap(),
    skillSources: [...new Set([...skillSources, ...(config.reviewSkill === undefined ? [] : [config.reviewSkill]), ports.store.jobs.lastReviewSkillDir(job.workspace, job.ticket)])],
    credentials: Object.keys(binding?.credentials ?? {}), lock: step?.lock, ports: step?.ports, resolvedPorts: [...resolvedPorts],
    hooks: unverified || position === undefined ? undefined : await (await import('./workflow-hooks.js')).attemptHooksFor(ports, job, position),
  };
}

const samePorts = (a: readonly number[], b: readonly number[]): boolean => a.length === b.length && a.every((port, index) => port === b[index]);

// Check before reusing results, taking a lane or lock, probing ports, or spawning the command.
// Credential mappings require scoped grants.
export function launchRefusal(launch: WorkflowCommandLaunch): CommandRefusalReason | undefined {
  if (launch.refused !== undefined) {
    return launch.refused;
  }
  if (launch.credentials.length > 0) {
    return 'credentials_pending';
  }
  if (launch.lock !== undefined && launch.lock !== null) {
    return 'lock_unsupported';
  }
  const declared = launch.ports ?? [];
  if (declared.length > 0 && !(launch.context.executor.handler === 'e2e' && samePorts(declared, launch.resolvedPorts))) {
    return 'ports_unsupported';
  }
  if ((launch.platform ?? process.platform) !== 'linux') {
    return 'unsupported_host';
  }
  return launch.bwrapPath === undefined ? 'bwrap_missing' : undefined;
}

export function commandRefusal(launch: WorkflowCommandLaunch, reason: CommandRefusalReason): CommandRefusal {
  return { reason, launch_id: randomBytes(16).toString('hex'), refused_at: new Date().toISOString(), context: launch.context };
}

// What an own command finds in its scratch folder before the launch, and what is read there after exit
// code 0, before the folder goes.
interface GuardedScratch {
  stage(folder: string): Promise<{ mounts: string[]; extraEnv: Record<string, string> }>;
  succeeded(folder: string): Promise<void>;
}

export class GuardedCommand implements CommandGuard {
  refusal: CommandRefusal | undefined;
  constructor(readonly launch: WorkflowCommandLaunch) {}

  run(run: TestRun, own = false, scratch?: GuardedScratch): Promise<TestsResult> {
    return runGuardedCommand(this.launch, run, (refusal) => (this.refusal = refusal), own, own, scratch);
  }

  // Keep any launch refusal and omit preparation diagnostics from the record.
  refuse(run: TestRun): Promise<TestsResult> {
    return runGuardedCommand({ ...this.launch, refused: launchRefusal(this.launch) ?? 'preparation_failed' }, run, (refusal) => (this.refusal = refusal));
  }
}

interface Prepared {
  cwd: string;
  hidden: HiddenMount[];
  policy: ProtectedPathPolicy;
  scratch: string;
  names: string[];
  before: Map<string, string>;
}

// Once preparation succeeds, the caller must remove the scratch directory.
// own hides more: a temporary root of the host outside /tmp, where the folders of other sessions
// lie, and every protected root that holds the run folder, which is mounted back into it.
async function prepare(launch: WorkflowCommandLaunch, folder: string, classicHidden: readonly string[], writable: boolean, own = false): Promise<Prepared | CommandRefusalReason> {
  let cwd: string;
  let hidden: HiddenMount[];
  try {
    cwd = await realpath(folder);
    hidden = await hiddenMounts([...RUNTIME_DIRS, ...classicHidden], cwd);
  } catch { // Cannot resolve the run folder or mounts. Refuse startup.
    return 'preparation_failed';
  }
  // A bind would cover the link target and leave the watched link itself replaceable.
  for (const name of WATCHED_PATHS) {
    if ((await lstat(join(cwd, name)).catch(() => undefined))?.isSymbolicLink() === true) {
      return 'watched_path_unsafe';
    }
  }
  const hostTmp = launch.tmpRoot ?? tmpdir();
  const hiddenTmp = own && !within(mountPoint(hostTmp), '/tmp') ? [hostTmp] : [];
  let scratch: string;
  try {
    // The scratch cannot stand in a root that is hidden.
    scratch = await mkdtemp(join(hiddenTmp.length > 0 ? '/tmp' : hostTmp, 'sf-command-'));
  } catch { // Cannot make private scratch. Refuse startup.
    return 'scratch_unsafe';
  }
  try {
    const home = launch.env.HOME || homedir();
    const policy = await protectedPaths({
      workspace: launch.context.workspace, worktree: cwd, jobDir: launch.jobDir, stateDir: launch.stateDir, configDir: launch.configDir, home, env: launch.env,
      role: writable ? 'implementer' : 'review', restore: [], skillSources: launch.skillSources, scratch, denyWrite: [],
    });
    if (own) {
      const holding = policy.hidden.map(mountPoint).filter((path) => path !== '/' && within(cwd, path));
      hidden = await hiddenMounts([...RUNTIME_DIRS, ...classicHidden, ...hiddenTmp, ...holding], cwd);
    }
    const names = [...new Set([...WATCHED_PATHS, ...policy.protectedInWorktree.map((path) => relative(cwd, path))])].filter((name) => name !== '' && !name.startsWith('..'));
    return { cwd, hidden, policy, scratch, names, before: await pathsFingerprint(cwd, names) };
  } catch (error) {
    await rm(scratch, { recursive: true, force: true });
    return error instanceof GuardRefusal && (COMMAND_REFUSAL_REASONS as readonly string[]).includes(error.reason) ? (error.reason as CommandRefusalReason) : 'mount_unsafe';
  }
}

function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch { // Cannot stat the path. Skip its mount.
    return false;
  }
}

// bwrapArgs mounts private /tmp first so worktrees and e2e folders under it can be bound back.
// Bind protected parents before children, then hide denied paths inside the worktree again.
// A protected directory bind can otherwise expose a nested secret.
// own makes the scratch folder read-only: the folder for the command's files is mounted into it
// later. It also leaves out the roots inside a folder that is hidden already: bwrap could not make
// their mount points in it.
export function guardMounts(prepared: Pick<Prepared, 'cwd' | 'hidden' | 'policy' | 'scratch'>, writable: boolean, own = false): string[] {
  const { cwd, policy, scratch } = prepared;
  const args = [own ? '--ro-bind' : '--bind', scratch, scratch];
  const keep = [cwd, scratch];
  const covered = (path: string): boolean => own && prepared.hidden.some((each) => each.directory && within(path, each.path));
  const roots = [...new Set(policy.hidden.map(mountPoint))].filter((path) => path !== '/' && exists(path) && !within(path, '/tmp') && !keep.some((each) => within(each, path)) && !covered(path));
  for (const root of roots) {
    const mount = hiding(root);
    args.push(...mount, ...(mount[0] === '--tmpfs' ? ['--remount-ro', root] : []));
  }
  if (!writable) {
    args.push('--ro-bind', cwd, cwd);
  }
  const shallowFirst = [...policy.protectedInWorktree].sort((a, b) => a.split('/').length - b.split('/').length);
  const watched = WATCHED_PATHS.map((name) => join(cwd, name)).filter(exists);
  args.push(...[...shallowFirst, ...watched].flatMap((path) => ['--ro-bind', path, path]));
  for (const entry of prepared.hidden.filter((each) => each.path !== cwd && within(each.path, cwd))) {
    args.push(...(entry.directory ? ['--tmpfs', entry.path, '--remount-ro', entry.path] : ['--ro-bind', '/dev/null', entry.path]));
  }
  return args;
}

// Hold output until the fd 3 handshake. A startup refusal must not expose sandbox diagnostics.
export class StartGate {
  readonly #held: Array<[Buffer, 'stdout' | 'stderr']> = [];
  #open = false;
  readonly reader: (chunk: Buffer, stream: 'stdout' | 'stderr') => void;
  readonly started: () => void;

  constructor(onOutput: (chunk: Buffer, stream: 'stdout' | 'stderr') => void) {
    this.reader = (chunk, stream) => (this.#open ? onOutput(chunk, stream) : void this.#held.push([chunk, stream]));
    this.started = () => {
      this.#open = true;
      for (const [chunk, stream] of this.#held.splice(0)) {
        onOutput(chunk, stream);
      }
    };
  }
}

const stopEnding = (stop: 'sandbox_unavailable' | 'sandbox_integrity_changed', extra: Partial<Ending> = {}): Ending => ({
  exit_code: null, timed_out: false, outcome: 'unavailable', reason: stop === 'sandbox_unavailable' ? SANDBOX_UNAVAILABLE_REASON : INTEGRITY_CHANGED_REASON, stop_code: stop, ...extra,
});

const HOOK_ENDING: Ending = { exit_code: null, timed_out: false, outcome: 'unavailable', reason: 'hook_failed', stop_code: 'hook_failed' };

// An own command can take the permissions of a folder that it made. Then the folders are given back to
// their owner, and the removal is tried once more.
async function removeOwnScratch(scratch: string): Promise<void> {
  try {
    await rm(scratch, { recursive: true, force: true });
  } catch { // a folder in it is closed: open them all, and what stays closed fails the removal below
    await reopenFolders(scratch).catch(() => undefined);
    await rm(scratch, { recursive: true, force: true });
  }
}

// Report a refusal before creating its record. Hook errors can propagate, and so does what the
// scratch's stage says of an earlier step's files.
// Only a workspace's own step with the handler run passes own and scratch. See prepare and guardMounts.
export async function runGuardedCommand(launch: WorkflowCommandLaunch, run: TestRun, onRefusal: (refusal: CommandRefusal) => void, readOnly = false, own = false, scratch?: GuardedScratch): Promise<TestsResult> {
  const clock = run.now ?? Date.now;
  const startedAt = new Date(run.since ?? clock());
  const deadline = startedAt.getTime() + run.timeoutMs;
  const finish = (fields: Ending): TestsResult => {
    const ended = new Date(clock());
    const { output = '', output_truncated = false, reason, stop_code: stop, ...rest } = fields;
    return {
      aborted: false,
      record: {
        command: run.command, started_at: startedAt.toISOString(), ended_at: ended.toISOString(), duration_ms: ended.getTime() - startedAt.getTime(), ...rest,
        ...(reason !== undefined ? { reason } : {}), output, output_truncated, ...(stop !== undefined ? { stop_code: stop } : {}),
      },
    };
  };
  const refuse = (reason: CommandRefusalReason): TestsResult => {
    onRefusal(commandRefusal(launch, reason));
    return finish(stopEnding('sandbox_unavailable'));
  };
  const hookEnding = (stop: AttemptStop | undefined, tail: Partial<Ending> = {}): TestsResult => {
    if (stop?.kind !== 'held') {
      return finish({ ...HOOK_ENDING, ...tail });
    }
    if (stop.held.refusal !== undefined) {
      onRefusal(stop.held.refusal);
    }
    return finish(stopEnding(stop.held.stop, tail));
  };
  if (run.signal.aborted) {
    return { aborted: true };
  }
  const early = launchRefusal(launch);
  if (early !== undefined) {
    return refuse(early);
  }
  // Before hooks run after launch admission and before sandbox preparation.
  // A skipped or reused command never reaches them.
  const hooks = launch.hooks;
  if (hooks !== undefined) {
    hooks.link(run.signal);
    const ran = await hooks.before();
    if (ran === 'cancelled') {
      return { aborted: true };
    }
    if (ran !== 'ok') {
      return hookEnding(hooks.stopped);
    }
  }
  let heapMb: number | 'off';
  try {
    heapMb = (await import('../config.js')).testHeapMb(run.env ?? process.env);
  } catch { // Invalid heap setting. Refuse startup.
    return refuse('preparation_failed');
  }
  const prepared = await prepare(launch, run.cwd, run.hidden, !readOnly, own);
  if (typeof prepared === 'string') {
    return refuse(prepared);
  }
  try {
    let staged;
    try {
      staged = await scratch?.stage(prepared.scratch);
    } catch (error) {
      if (error instanceof OwnFileInputError) {
        throw error;
      }
      console.error(`A command's scratch folder could not be prepared (${(error as NodeJS.ErrnoException).code ?? 'error'}).`);
      return refuse('scratch_unsafe');
    }
    if (clock() >= deadline) {
      return refuse('deadline_before_start');
    }
    const output = new CommandOutput(run.onOutput);
    const gate = new StartGate(output.reader);
    // Signal during.started only after the sandbox handshake. A failed hook cancels the command.
    const hooked = new AbortController();
    const unhook = hooks?.onCancel(() => hooked.abort());
    const end = await spawnCommandSandbox({
      bwrap: launch.bwrapPath, args: bwrapArgs({ command: run.command, cwd: prepared.cwd, hidden: prepared.hidden, mounts: [...guardMounts(prepared, !readOnly, own), ...(run.mounts ?? []), ...(staged?.mounts ?? [])], wrapper: run.wrapper, readOnly }),
      cwd: prepared.cwd, env: runEnvironment({ ...run, extraEnv: { ...run.extraEnv, ...staged?.extraEnv } }, heapMb), deadline, clock, signal: AbortSignal.any([run.signal, hooked.signal]), onOutput: gate.reader,
      ...(run.onFd3 !== undefined ? { onFd3: run.onFd3 } : {}),
      onStarted: () => {
        gate.started();
        void hooks?.onStarted();
      },
    }).finally(() => unhook?.());
    // Check for changed or newly created protected paths, even on cancellation.
    // Wait for started hooks unless cancelled by the caller. A path change outranks a hook stop.
    const changed = firstChange(prepared.before, await pathsFingerprint(prepared.cwd, prepared.names));
    const stopped = run.signal.aborted ? undefined : await hooks?.settled();
    if (end.aborted && stopped === undefined) {
      return changed === undefined ? { aborted: true } : { aborted: true, changed };
    }
    if (changed !== undefined) {
      return finish(stopEnding('sandbox_integrity_changed', { exit_code: end.kind === 'exited' ? end.code : null, ...output.tail() }));
    }
    if (stopped !== undefined) {
      return hookEnding(stopped, output.tail());
    }
    if (end.kind === 'spawn_error') {
      return refuse((end.error as NodeJS.ErrnoException).code === 'ENOENT' ? 'bwrap_missing' : 'startup_failed');
    }
    if (!end.started) {
      return refuse(end.timedOut ? 'deadline_before_start' : 'startup_failed');
    }
    if (end.timedOut) {
      return finish({ exit_code: null, timed_out: true, outcome: 'failed', ...output.tail() });
    }
    if (end.code === 0 && !run.signal.aborted) {
      await scratch?.succeeded(prepared.scratch);
    }
    const ending = startedEnding(end.code, output.heapFailed());
    return finish({ ...ending, ...(ending.outcome === 'unavailable' ? { stop_code: 'command_unavailable' } : {}), ...output.tail() });
  } finally {
    await (own ? removeOwnScratch(prepared.scratch) : rm(prepared.scratch, { recursive: true, force: true })).catch((error: unknown) => console.error(`A command's scratch folder could not be removed (${(error as NodeJS.ErrnoException).code ?? 'error'}).`));
  }
}

export interface GuardedHook {
  script: Buffer;
  scriptSha256: string;
  stdin: Buffer;
  cwd: string;
  hidden: readonly string[];
  timeoutMs: number;
  signal: AbortSignal;
  now?: () => number;
  // Byte limits per stream. Omit a limit to leave that stream unbounded.
  maxStdout?: number;
  maxStderr?: number;
}

// Rejected script bytes fail the hook before sandbox startup. They do not create a sandbox hold.
export type GuardedHookResult =
  | { kind: 'exited'; exit_code: number | null; timed_out: boolean; stdout: Buffer; stderr: Buffer }
  | { kind: 'cancelled'; stdout: Buffer; stderr: Buffer }
  | { kind: 'overflow'; stream: 'stdout' | 'stderr' }
  | { kind: 'rejected'; reason: 'script_changed' | 'script_invalid' }
  | { kind: 'stopped'; code: 'sandbox_unavailable' | 'sandbox_integrity_changed'; message: string; refusal?: CommandRefusal };

export const HOOK_SANDBOX_MESSAGE = WORKFLOW_COMMAND_SANDBOX_STOP;
export const HOOK_CHANGED_MESSAGE = 'The hook changed a protected file.';

// Run the verified script with the test environment and a read-only worktree.
export async function runGuardedHook(launch: WorkflowCommandLaunch, hook: GuardedHook): Promise<GuardedHookResult> {
  const refuse = (reason: CommandRefusalReason): GuardedHookResult => ({ kind: 'stopped', code: 'sandbox_unavailable', message: HOOK_SANDBOX_MESSAGE, refusal: commandRefusal(launch, reason) });
  const text = hook.script.toString('utf8');
  if (createHash('sha256').update(hook.script).digest('hex') !== hook.scriptSha256) {
    return { kind: 'rejected', reason: 'script_changed' };
  }
  if (!Buffer.from(text, 'utf8').equals(hook.script) || text.includes('\0')) {
    return { kind: 'rejected', reason: 'script_invalid' };
  }
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  const raw = (): { stdout: Buffer; stderr: Buffer } => ({ stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) });
  // Discard both streams on overflow.
  const sizes = { stdout: 0, stderr: 0 };
  const bounds = { stdout: hook.maxStdout ?? Infinity, stderr: hook.maxStderr ?? Infinity };
  const over = new AbortController();
  let overflow: 'stdout' | 'stderr' | undefined;
  const gate = new StartGate((chunk, stream) => {
    sizes[stream] += chunk.length;
    if (sizes[stream] > bounds[stream]) {
      overflow ??= stream;
      stdout.length = 0;
      stderr.length = 0;
      over.abort();
    } else if (overflow === undefined) {
      (stream === 'stdout' ? stdout : stderr).push(chunk);
    }
  });
  if (hook.signal.aborted) {
    return { kind: 'cancelled', ...raw() };
  }
  const early = launchRefusal(launch);
  if (early !== undefined) {
    return refuse(early);
  }
  const clock = hook.now ?? Date.now;
  const deadline = clock() + hook.timeoutMs;
  const prepared = await prepare(launch, hook.cwd, hook.hidden, false);
  if (typeof prepared === 'string') {
    return refuse(prepared);
  }
  try {
    if (clock() >= deadline) {
      return refuse('deadline_before_start');
    }
    const end = await spawnCommandSandbox({
      bwrap: launch.bwrapPath, args: bwrapArgs({ command: text, cwd: prepared.cwd, hidden: prepared.hidden, mounts: guardMounts(prepared, false) }), cwd: prepared.cwd,
      env: testEnvironment(launch.env), deadline, clock, signal: AbortSignal.any([hook.signal, over.signal]), stdin: hook.stdin, onOutput: gate.reader, onStarted: gate.started,
    });
    const changed = firstChange(prepared.before, await pathsFingerprint(prepared.cwd, prepared.names));
    if (changed !== undefined) {
      return { kind: 'stopped', code: 'sandbox_integrity_changed', message: HOOK_CHANGED_MESSAGE };
    }
    if (overflow !== undefined && !hook.signal.aborted) {
      return { kind: 'overflow', stream: overflow };
    }
    if (end.aborted) {
      return { kind: 'cancelled', ...raw() };
    }
    if (end.kind === 'spawn_error' || !end.started) {
      return refuse(end.kind === 'spawn_error' ? ((end.error as NodeJS.ErrnoException).code === 'ENOENT' ? 'bwrap_missing' : 'startup_failed') : end.timedOut ? 'deadline_before_start' : 'startup_failed');
    }
    return { kind: 'exited', exit_code: end.timedOut ? null : end.code, timed_out: end.timedOut, ...raw() };
  } finally {
    await rm(prepared.scratch, { recursive: true, force: true }).catch((error: unknown) => console.error(`A hook's scratch folder could not be removed (${(error as NodeJS.ErrnoException).code ?? 'error'}).`));
  }
}
