// The guarded launch of a workflow claim's command steps (ADR 0006, "Guards and protected paths"):
// the workspace's test and e2e commands (runGuardedCommand, through runTestCommand's guard) and the
// workflow's hooks (runGuardedHook). Selected by the job's frozen claim (jobEngine: job.engine
// workflow, whatever the step's command binding is, a registered shell binding included); a classic
// claim keeps the classic sandbox of src/test-command.ts exactly as it is.
//
// A guarded run is the classic run's bubblewrap sandbox (bwrapArgs: the system read-only, the job's
// path denials hidden, the worktree and the e2e run directory bound) with the protected path policy
// of src/protected-paths.ts on top, built for the run's actual folder (the job's worktree, or the
// detached worktree of a run on the merge): after the worktree and e2e binds, the run's private
// scratch folder is its /tmp; the settings, the state and the provider homes (secrets, credentials
// and the runner's records) are hidden again wherever a writable bind would show them; the
// worktree's workflow templates and selected skills and its watched paths (WATCHED_PATHS) are bound
// read-only. The command may write its worktree and the e2e artifact folder; a hook gets the
// worktree read-only. Nothing protected is in a writable bind: the overlay, the snapshot and the
// settings live in the hidden settings and state folders, the installed templates outside the worktree.
//
// Refusals before the command's handshake (the sandbox's fd 3) are sandbox_unavailable with a typed
// reason (COMMAND_REFUSAL_REASONS, kept with the refusal and never in the record): a credential
// mapping pending its scoped grant, a named lock or a port declaration other than the runner's exact
// e2e_ports on the e2e binding, a host without Linux or bwrap, a watched path that is a link (a
// dangling one too), an unsafe scratch folder, mount or overlap, a preparation that failed, and a
// sandbox that failed or ran out of time before its handshake. SF_SANDBOX=off changes nothing here.
// After the handshake: exit 126 or 127 is command_unavailable; a protected path that changed by the
// run's end (its exit or its cancellation; a path absent before counts) is sandbox_integrity_changed.
// Every one of them is an unavailable record (timed_out false, no output for a refusal: no startup
// diagnostic and no path), which earns no failure and no floor credit and forbids Fix and Accept.
import { createHash, randomBytes } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { lstat, mkdtemp, realpath, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { spawnCommandSandbox } from '../command-sandbox.js';
import { FactoryError } from '../errors.js';
import { findBwrap } from '../gate.js';
import type { Job } from '../jobs.js';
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
import { isGroup } from '../workflow-schema.js';
import type { EffectiveWorkflow } from '../workflow.js';
import type { WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { stepHandler } from './workflow-dispatch-adapters.js';
import { validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import type { AttemptHooks, AttemptStop } from './workflow-hooks.js';

// Why a guarded command or hook refused before its command started (kept with the decision records).
export { COMMAND_REFUSAL_REASONS };
export type CommandRefusalReason = (typeof COMMAND_REFUSAL_REASONS)[number];

// The command steps a guarded launch runs, by their handler.
export type CommandHandler = 'tests' | 'e2e';

// The record's reasons of each typed stop: a refusal and an integrity change say
// their code; command_unavailable says why (test-command.ts's unavailableExitReason, or the port:
// e2e-command.ts's E2E_PORT_LOST).
export const SANDBOX_UNAVAILABLE_REASON = 'sandbox_unavailable';
export const INTEGRITY_CHANGED_REASON = 'sandbox_integrity_changed';

// Where a guarded command launch belongs: the run, the frozen snapshot, the step and its attempt
// (null before the attempt began: the prelaunch position, its iterations counter) and the frozen
// executor (the command step's handler).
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

// A refusal the launch saw before its command started: its reason, the launch's own ID and time,
// and where it belonged.
export interface CommandRefusal {
  reason: CommandRefusalReason;
  launch_id: string;
  refused_at: string;
  context: CommandLaunchContext;
}

// What a guarded launch is built from (commandLaunchFor): where it belongs, the job's folders, the
// host's environment and bwrap, the protected skill sources, the step's command binding (its
// credential mappings), its lock and ports as the frozen workflow declares them, and the runner's
// resolved e2e_ports.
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
  // Where the scratch folders are made (default: os.tmpdir()).
  tmpRoot?: string | undefined;
  // A refusal decided when the launch was built (its data could not be read): every run refuses.
  refused?: CommandRefusalReason | undefined;
  // The attempt's before and during.started hooks (src/execution/workflow-hooks.ts); absent: none.
  hooks?: AttemptHooks | undefined;
}

// The guard of a workflow claim's command step (commandLaunchFor), or none for a classic claim. A
// launch that cannot be built for a workflow claim fails closed: a guard that refuses every run
// (preparation_failed), never the classic sandbox.
export async function commandGuardFor(ports: WorkflowPorts, job: Job, handler: CommandHandler, resolvedPorts: readonly number[] = []): Promise<GuardedCommand | undefined> {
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

// The step of the frozen workflow whose handler is handler that runs now, and its position in the
// checkpoint (a workflow may have more than one such step): the cursor's own step and attempt when
// it is one; else, of the cursor's join's children of that handler in plan order, the first whose
// attempt is active (MR preparation's tests and e2e children run one at a time in that order); else
// the flow's first such step with the prelaunch position.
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
  // The join's children by plan order (childAttempts is made from the plan's childIds, in their order).
  const children = attempt === null ? [] : Object.entries(checkpoint.joins?.[attempt]?.childAttempts ?? {});
  const child = children.find(([id, each]) => stepHandler(workflow, id) === handler && checkpoint.attempts[each]?.disposition === 'active');
  return child === undefined ? { stepId: step.id, attempt: null } : { stepId: child[0], attempt: child[1] };
}

// The guarded launch of a job's command step: none for a classic claim; for a workflow claim, the
// step the frozen workflow runs the handler as (the paired screenshots' visual too,
// src/execution/workflow-visual.ts), its binding, lock and ports. Recovery data that does
// not verify still launches guarded: the policy refuses without a verified snapshot (fail closed).
export async function commandLaunchFor(ports: WorkflowPorts, job: Job, handler: CommandHandler | 'visual', resolvedPorts: readonly number[] = []): Promise<WorkflowCommandLaunch | undefined> {
  if (job.engine !== 'workflow' || job.worktree === null) {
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
  // Recovery data that does not verify, or a frozen step or binding that cannot be found, proves no
  // declaration: the launch refuses rather than read the missing ones as empty.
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

// Whether two port lists are the same ports in the same order.
const samePorts = (a: readonly number[], b: readonly number[]): boolean => a.length === b.length && a.every((port, index) => port === b[index]);

// The refusal a launch gets before any reuse, lock, probe or spawn, or undefined: a credential mapping
// waits for its scoped grant; until guarded runs support them, a named lock and a nonempty port
// declaration other than exactly the runner's resolved e2e_ports on the e2e binding; then a host
// without Linux or bwrap (whatever SF_SANDBOX says).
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

// A refusal of a launch now, with a fresh launch ID.
export function commandRefusal(launch: WorkflowCommandLaunch, reason: CommandRefusalReason): CommandRefusal {
  return { reason, launch_id: randomBytes(16).toString('hex'), refused_at: new Date().toISOString(), context: launch.context };
}

// The guard of one run (runTestCommand's CommandGuard): the launch, the refusal it saw (if any),
// and whether the worktree is writable (a command's is, a hook's is not).
export class GuardedCommand implements CommandGuard {
  refusal: CommandRefusal | undefined;
  constructor(readonly launch: WorkflowCommandLaunch) {}

  run(run: TestRun): Promise<TestsResult> {
    return runGuardedCommand(this.launch, run, (refusal) => (this.refusal = refusal));
  }

  // A run whose preparation failed before the guard got to it (the job's path denials could not be
  // built): the guard's own prelaunch refusal (preparation_failed, or the launch's earlier one), its
  // typed record without the failure's diagnostics, and its refusal kept for the guarded hold.
  refuse(run: TestRun): Promise<TestsResult> {
    return runGuardedCommand({ ...this.launch, refused: launchRefusal(this.launch) ?? 'preparation_failed' }, run, (refusal) => (this.refusal = refusal));
  }
}

// What a prepared guarded sandbox is: the run's real folder, the classic hidden mounts, the policy,
// the private scratch, the paths fingerprinted (relative to the folder) and their fingerprint.
interface Prepared {
  cwd: string;
  hidden: HiddenMount[];
  policy: ProtectedPathPolicy;
  scratch: string;
  names: string[];
  before: Map<string, string>;
}

// The guarded sandbox prepared for a run's folder (the file's header), or the refusal's reason. The
// scratch folder is made only once everything before it holds; the caller removes it.
async function prepare(launch: WorkflowCommandLaunch, folder: string, classicHidden: readonly string[], writable: boolean): Promise<Prepared | CommandRefusalReason> {
  let cwd: string;
  let hidden: HiddenMount[];
  try {
    cwd = await realpath(folder);
    hidden = await hiddenMounts([...RUNTIME_DIRS, ...classicHidden], cwd);
  } catch { // the folder or a denial could not be resolved: no run without them
    return 'preparation_failed';
  }
  // A watched path that is a link, dangling or not: no sandbox can keep it from being replaced.
  for (const name of WATCHED_PATHS) {
    if ((await lstat(join(cwd, name)).catch(() => undefined))?.isSymbolicLink() === true) {
      return 'watched_path_unsafe';
    }
  }
  let scratch: string;
  try {
    scratch = await mkdtemp(join(launch.tmpRoot ?? tmpdir(), 'sf-command-'));
  } catch { // no private scratch folder: nothing starts
    return 'scratch_unsafe';
  }
  try {
    const home = launch.env.HOME || homedir();
    const policy = await protectedPaths({
      workspace: launch.context.workspace, worktree: cwd, jobDir: launch.jobDir, stateDir: launch.stateDir, configDir: launch.configDir, home, env: launch.env,
      role: writable ? 'implementer' : 'review', restore: [], skillSources: launch.skillSources, scratch, denyWrite: [],
    });
    const names = [...new Set([...WATCHED_PATHS, ...policy.protectedInWorktree.map((path) => relative(cwd, path))])].filter((name) => name !== '' && !name.startsWith('..'));
    return { cwd, hidden, policy, scratch, names, before: await pathsFingerprint(cwd, names) };
  } catch (error) {
    await rm(scratch, { recursive: true, force: true });
    return error instanceof GuardRefusal && (COMMAND_REFUSAL_REASONS as readonly string[]).includes(error.reason) ? (error.reason as CommandRefusalReason) : 'mount_unsafe';
  }
}

// Whether a path exists now (a missing hidden root needs no mount).
function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch { // missing: nothing to hide
    return false;
  }
}

// The guard's mounts, after the classic worktree binds and before the e2e run directory's: the
// scratch folder writable at its own path (the run's /tmp stays the classic private tmpfs, mounted
// before the worktree, so a worktree or an e2e folder under the host's /tmp stays reachable); every
// hidden root of the policy that holds none of the run's folders hidden and made read-only (hiding;
// one under the host's /tmp is already under the private tmpfs); the worktree read-only for a hook;
// the worktree's protected folders and files, shallowest first, and its watched paths read-only; then
// the classic hidden paths inside the worktree hidden again over all of those binds, for a command and
// a hook alike (a bind of a protected folder brings back what an earlier mount hid inside it: its
// .env, a selected skill's secret), so a read denial always wins.
export function guardMounts(prepared: Pick<Prepared, 'cwd' | 'hidden' | 'policy' | 'scratch'>, writable: boolean): string[] {
  const { cwd, policy, scratch } = prepared;
  const args = ['--bind', scratch, scratch];
  const keep = [cwd, scratch];
  const roots = [...new Set(policy.hidden.map(mountPoint))].filter((path) => path !== '/' && exists(path) && !within(path, '/tmp') && !keep.some((each) => within(each, path)));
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

// The output of a guarded run as its reader may see it: nothing before the sandbox's handshake (what
// bwrap says before it starts the command, its diagnostics and paths, is held), then what was held
// and everything after it, in order. A run that never started hands nothing on.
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

// A record's fields for a typed stop: unavailable, no exit, not timed out (an integrity change keeps
// its exit and output), the stop's code and its reason.
const stopEnding = (stop: 'sandbox_unavailable' | 'sandbox_integrity_changed', extra: Partial<Ending> = {}): Ending => ({
  exit_code: null, timed_out: false, outcome: 'unavailable', reason: stop === 'sandbox_unavailable' ? SANDBOX_UNAVAILABLE_REASON : INTEGRITY_CHANGED_REASON, stop_code: stop, ...extra,
});

// A record's fields for a failed hook of the step: unavailable, no exit, no failure or floor credit.
const HOOK_ENDING: Ending = { exit_code: null, timed_out: false, outcome: 'unavailable', reason: 'hook_failed', stop_code: 'hook_failed' };

// Runs one guarded command (the file's header) in place of runTestCommand's classic sandbox, with
// the same record, limit and cancellation; onRefusal: told the refusal before the record is made.
// readOnly: its folder is bound read-only, its protected paths built for a reviewer (the paired
// screenshots' change export, src/execution/workflow-visual.ts). Never throws. The scratch folder
// goes however the run ends.
export async function runGuardedCommand(launch: WorkflowCommandLaunch, run: TestRun, onRefusal: (refusal: CommandRefusal) => void, readOnly = false): Promise<TestsResult> {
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
  // The record of a stop the step's hooks made: hook_failed, or their sandbox's typed stop (its
  // refusal told first, as the command's own would be).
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
  // The step's before hooks once nothing refuses it (after its skips and reuses, which never get
  // here): a failure starts nothing (hook_failed), its sandbox's typed stop is the run's (its refusal
  // kept for the guarded hold), a cancellation is the run's.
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
  } catch { // an invalid heap setting: the run cannot be prepared
    return refuse('preparation_failed');
  }
  const prepared = await prepare(launch, run.cwd, run.hidden, !readOnly);
  if (typeof prepared === 'string') {
    return refuse(prepared);
  }
  try {
    // The preparation took the whole limit: the sandbox does not start.
    if (clock() >= deadline) {
      return refuse('deadline_before_start');
    }
    const output = new CommandOutput(run.onOutput);
    const gate = new StartGate(output.reader);
    // The handshake is the step's confirmed startup: its during.started hooks signalled once; a failed one cancels the run.
    const hooked = new AbortController();
    const unhook = hooks?.onCancel(() => hooked.abort());
    const end = await spawnCommandSandbox({
      bwrap: launch.bwrapPath, args: bwrapArgs({ command: run.command, cwd: prepared.cwd, hidden: prepared.hidden, mounts: [...guardMounts(prepared, !readOnly), ...(run.mounts ?? [])], wrapper: run.wrapper, readOnly }),
      cwd: prepared.cwd, env: runEnvironment(run, heapMb), deadline, clock, signal: AbortSignal.any([run.signal, hooked.signal]), onOutput: gate.reader,
      ...(run.onFd3 !== undefined ? { onFd3: run.onFd3 } : {}),
      onStarted: () => {
        gate.started();
        void hooks?.onStarted();
      },
    }).finally(() => unhook?.());
    // After its exit or its cancellation, a path absent before included. The started hooks are
    // waited for even when the run ended first; a protected path's change outranks their failure.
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
    const ending = startedEnding(end.code, output.heapFailed());
    return finish({ ...ending, ...(ending.outcome === 'unavailable' ? { stop_code: 'command_unavailable' } : {}), ...output.tail() });
  } finally {
    await rm(prepared.scratch, { recursive: true, force: true }).catch((error: unknown) => console.error(`A command's scratch folder could not be removed (${(error as NodeJS.ErrnoException).code ?? 'error'}).`));
  }
}

// One hook run: its verified script (its bytes and their SHA-256), its stdin bytes, its folder (the
// job's worktree, read-only), the job's path denials, its limit and cancellation.
export interface GuardedHook {
  script: Buffer;
  scriptSha256: string;
  stdin: Buffer;
  cwd: string;
  hidden: readonly string[];
  timeoutMs: number;
  signal: AbortSignal;
  now?: () => number;
  // The most stdout and stderr bytes it may write, each counted as they stream: one byte more kills
  // it (overflow). Absent: unbounded.
  maxStdout?: number;
  maxStderr?: number;
}

// How a hook ended, once its sandbox and scratch are gone: its exit (code, timeout, its raw output),
// its cancellation (the output so far), an output over its bound (the stream, nothing kept), a
// script its own check rejected before any sandbox (script_changed: its SHA-256 is not the
// registered one; script_invalid: its bytes are not UTF-8 or hold a NUL; a hook failure, never a
// hold), or a typed stop of its sandbox with its message.
export type GuardedHookResult =
  | { kind: 'exited'; exit_code: number | null; timed_out: boolean; stdout: Buffer; stderr: Buffer }
  | { kind: 'cancelled'; stdout: Buffer; stderr: Buffer }
  | { kind: 'overflow'; stream: 'stdout' | 'stderr' }
  | { kind: 'rejected'; reason: 'script_changed' | 'script_invalid' }
  | { kind: 'stopped'; code: 'sandbox_unavailable' | 'sandbox_integrity_changed'; message: string; refusal?: CommandRefusal };

// The words of a hook's typed stops: a refusal's are the command sandbox's (stops.ts).
export const HOOK_SANDBOX_MESSAGE = WORKFLOW_COMMAND_SANDBOX_STOP;
export const HOOK_CHANGED_MESSAGE = 'The hook changed a protected file.';

// Runs one hook (the file's header): /bin/sh with the verified script, its stdin, the worktree
// read-only, the exact testEnvironment, the limit and the signal. Never throws.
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
  // The bound of each stream, counted as it streams: past it, the run is killed and nothing kept.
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
