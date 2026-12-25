// The paired screenshots (ADR 0006, "Paired screenshots"): the workflow's optional visual step, a
// private overlay's command step after the last review (executor command, action handler visual,
// a frozen shell binding, its action setting on_unavailable: evidence). MR preparation's gate at the
// MR text (WorkflowSteps) begins its attempt and returns it; MrPart starts the capture (VisualStep),
// registered as the job's running review so abort and stop() cancel it, outside the operation lock.
//
// The capture (runWorkflowVisual): the frozen step's settings checked first (a positive timeout_ms,
// no credential, a null lock, no ports, the shell binding and the action setting) and the launch's
// own refusals (the host, bwrap): an incompatible one is the step's sandbox_unavailable before any
// lock, probe or spawn. Then, under the workspace's Git lock, its inputs: Clean's stored target
// commit resolved by its SHA, equal to job.base_commit and to the iteration's meta.json base_commit,
// and the meta's commit_tree verified with worktreeTree; both trees exported into a private folder
// (missing, stale, mismatched or unexportable: "Visual inputs are unavailable.", nothing spawned).
// The run: the guarded command sandbox (runGuardedCommand) from the change export, read-only, with
// SF_VISUAL_BASE_DIR, SF_VISUAL_CHANGE_DIR and SF_VISUAL_ARTIFACT_DIR; the original worktree hidden;
// only the worktree's own root node_modules (a folder of its own, no link) bound read-only into
// both, and the job's denials inside the worktree hidden again in both after every bind; private scratch and
// artifacts. Local servers run inside the sandbox; with the workspace's e2e_ports, the e2e lock is
// taken and the runner's loopback bridges and forwarder (src/e2e-command.ts) open, a failure of
// either "Visual capture is unavailable.". The attempt's before and during hooks run as a command's.
// After the sandbox and its process group ended, collectVisualArtifacts reads the report.
//
// The end (VisualStep), under the operation lock, only for the run that is still the job's (the same
// running capture, not cancelled; the same run, iteration and preparation; the checkpoint's cursor
// still at the step with this attempt active): a typed stop of the guard holds the job at its native
// stop (guardedHold; Retry begins a fresh attempt); otherwise the attempt's evidence folder is
// claimed and its result published (recordVisualResult). A publication that fails rolls back what
// it owned and publishes the result with no cases and "Visual evidence could not be saved." instead;
// when that fails too, the attempt completes as an advisory needs_human with no result, its after
// hooks skipped. Either failure writes the visual_unsaved notice once. The visual gate then completes
// the attempt and walks on through the evidence check to the commit, whose attempt MrPart delivers.
// A cancelled or superseded capture publishes nothing.
//
// The advisory verdicts: a capture of a workflow run whose own result was published with differences
// (an incomplete one's usable pairs too) starts its screenshot judgement (src/execution/screenshot-
// judgement.ts) in the background, under a handle of its own (never a running review), while the gate
// goes on at once. Abort, Restart, the runner's stop() and a newer capture cancel it (MrPart exposes
// the handle for that and for the runner's liveness); a pickup that settles an already published
// capture never judges it again.
import { constants as fsConstants } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { Bridges, FORWARDER, MAX_SOCKET_PATH_BYTES, socketPath } from '../e2e-command.js';
import { E2E_LOCK_FILE, type E2eLock, takeE2eLock } from '../e2e-lock.js';
import { FactoryError } from '../errors.js';
import { runGit } from '../git.js';
import { worktreeTree } from '../guard.js';
import { type Job, now } from '../jobs.js';
import { Redactor } from '../redact.js';
import type { Workspace } from '../registry.js';
import { recordVisualResult } from '../result-evidence.js';
import { readCommandAttempt } from '../review-result-store.js';
import { pathDenials } from '../sandbox-denials.js';
import { factoryTokens } from '../secrets.js';
import { type TestsResult, within } from '../test-command.js';
import { type CollectedCase, collectVisualArtifacts, type VisualCollection } from '../visual-artifacts.js';
import { VISUAL_REASONS, type VisualReason } from '../visual-result.js';
import { place } from '../workflow-graph.js';
import { isGroup } from '../workflow-schema.js';
import type { EffectiveWorkflow } from '../workflow.js';
import type { DeliveryAttempt } from './delivery-effects.js';
import type { JobStorePort, LivePort, LockPort, RunnerPort, SettingsPort, StopPort } from './ports.js';
import { codexJudgement, judgeScreenshots, type JudgementSession, recordJudgement } from './screenshot-judgement.js';
import { type RunningReview, VISUAL_RUNNER } from './shared.js';
import { type CommandRefusal, type CommandRefusalReason, commandLaunchFor, commandRefusal, launchRefusal, runGuardedCommand, type WorkflowCommandLaunch } from './workflow-command-launch.js';
import { jobEngine, runEngine } from './workflow-dispatch.js';
import { stepHandler } from './workflow-dispatch-adapters.js';
import { validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import type { GateAnswer, StepOutcome } from './workflow-dispatch-steps.js';
import { guardedHold, guardedStopMessage, type GuardedStop } from './workflow-guarded-decisions.js';

// The step's handler and the environment its command reads.
export const VISUAL_HANDLER = 'visual';
export const VISUAL_ENV = { base: 'SF_VISUAL_BASE_DIR', change: 'SF_VISUAL_CHANGE_DIR', artifacts: 'SF_VISUAL_ARTIFACT_DIR' } as const;

// The frozen visual step's command and limit, as the capture runs them.
export interface VisualSettings {
  command: string;
  timeoutMs: number;
}

// The frozen step's settings (the file's header), or the refusal an incompatible one is: a
// credential mapping, a named lock, a port declaration, or anything else that is not the visual
// step's (an omitted lock or ports, another executor kind, no shell binding, no on_unavailable:
// evidence, no positive timeout).
export function visualSettings(workflow: EffectiveWorkflow, stepId: string): VisualSettings | CommandRefusalReason {
  const node = place(workflow.flow).find((placed) => placed.node.id === stepId)?.node;
  if (node === undefined || isGroup(node)) {
    return 'preparation_failed';
  }
  const executors = workflow.bindings.executors ?? {};
  const actions = workflow.bindings.actions ?? {};
  const commands = workflow.bindings.commands ?? {};
  const action = Object.hasOwn(actions, node.action) ? actions[node.action]! : undefined;
  const binding = node.command !== undefined && Object.hasOwn(commands, node.command) ? commands[node.command]! : undefined;
  if (binding !== undefined && Object.keys(binding.credentials ?? {}).length > 0) {
    return 'credentials_pending';
  }
  // The lock explicitly null and the ports explicitly none: a named lock or declared ports are their
  // own refusals, an omitted declaration an incompatible setting.
  if (node.lock !== null) {
    return node.lock === undefined ? 'preparation_failed' : 'lock_unsupported';
  }
  if (!Array.isArray(node.ports) || node.ports.length > 0) {
    return node.ports === undefined ? 'preparation_failed' : 'ports_unsupported';
  }
  const timeout = node.timeout_ms;
  if (!Object.hasOwn(executors, node.executor) || executors[node.executor]!.kind !== 'command' || action?.handler !== VISUAL_HANDLER || action.settings?.on_unavailable !== 'evidence'
    || binding === undefined || !('shell' in binding) || typeof timeout !== 'number' || !Number.isSafeInteger(timeout) || timeout <= 0) {
    return 'preparation_failed';
  }
  return { command: binding.shell, timeoutMs: timeout };
}

// What the capture compared: the pinned target commit and the change's tree (null until resolved).
export interface Compared {
  target_commit: string | null;
  change_tree: string | null;
}

// How a capture ended: its report collected (or a fixed reason instead), a typed stop of its guard
// (its refusal, a post-handshake reason), or cancelled (nothing published).
export type Captured =
  | { kind: 'collected'; compared: Compared; collection: VisualCollection }
  | { kind: 'reason'; compared: Compared; reason: VisualReason }
  | { kind: 'held'; stop: GuardedStop; refusal?: CommandRefusal; reason?: string }
  | { kind: 'cancelled' };

// The trees a capture compares, resolved under the workspace's Git lock (the file's header).
interface Inputs {
  targetCommit: string;
  baseTree: string;
  changeTree: string;
}

// One line of Git's output, trimmed; undefined when Git failed.
async function gitLine(cwd: string, args: string[], signal?: AbortSignal): Promise<string | undefined> {
  const result = await runGit(cwd, args, 64 * 1024, undefined, {}, undefined, signal);
  return result.code === 0 && !result.truncated ? result.stdout.toString('utf8').trim() : undefined;
}

// The capture's inputs, or what of them is known when they are missing, stale or mismatched.
export async function visualInputs(ports: Pick<WorkflowPorts, 'store' | 'locks'>, job: Job, signal?: AbortSignal): Promise<Inputs | Compared> {
  const worktree = job.worktree;
  const target = job.target_commit;
  const meta = await ports.store.jobs.readMeta(job.workspace, job.ticket, job.iteration).catch(() => undefined);
  const known: Compared = { target_commit: target !== null && /^[0-9a-f]{40,64}$/.test(target) ? target : null, change_tree: meta?.commit_tree ?? null };
  if (worktree === null || target === null || known.target_commit === null || target !== job.base_commit || meta?.base_commit !== target || meta.commit_tree === undefined) {
    return known;
  }
  return ports.locks.gitLocked(job.workspace, async () => {
    const commit = await gitLine(worktree, ['rev-parse', '--verify', '--quiet', `${target}^{commit}`], signal);
    const baseTree = commit === target ? await gitLine(worktree, ['rev-parse', '--verify', '--quiet', `${target}^{tree}`], signal) : undefined;
    const tree = baseTree === undefined ? undefined : await worktreeTree(worktree, target).catch(() => undefined);
    return baseTree === undefined || tree === undefined || tree !== meta.commit_tree ? known : { targetCommit: target, baseTree, changeTree: tree };
  });
}

// The tree's files written into dir (an empty folder of its own) through a temporary index, as Git
// checks them out; throws when Git fails.
async function exportTree(worktree: string, tree: string, dir: string, scratch: string, signal: AbortSignal): Promise<void> {
  const env = { GIT_INDEX_FILE: join(scratch, `index-${tree}`) };
  for (const args of [['read-tree', tree], ['checkout-index', '--all', '--force', `--prefix=${dir}/`]]) {
    const result = await runGit(worktree, args, 64 * 1024, undefined, env, undefined, signal);
    if (result.code !== 0) {
      throw new FactoryError('visual_inputs', 'A tree could not be exported.');
    }
  }
}

// The worktree's own root node_modules: a folder of its own (no link), inside the worktree; none
// otherwise.
async function rootModules(worktree: string): Promise<string | undefined> {
  const path = join(worktree, 'node_modules');
  const found = await lstat(path).catch(() => undefined);
  if (found === undefined || found.isSymbolicLink() || !found.isDirectory()) {
    return undefined;
  }
  const real = await realpath(path).catch(() => undefined);
  const root = await realpath(worktree).catch(() => undefined);
  return real !== undefined && root !== undefined && real === join(root, 'node_modules') ? real : undefined;
}

// The mounts that bind modules read-only into an export as its node_modules, when the export has
// none or a folder there (any other entry is left: the wrapper reports the setup failure).
async function modulesMounts(modules: string | undefined, exported: string): Promise<string[]> {
  if (modules === undefined) {
    return [];
  }
  const target = join(exported, 'node_modules');
  const found = await lstat(target).catch(() => undefined);
  if (found !== undefined && (found.isSymbolicLink() || !found.isDirectory())) {
    return [];
  }
  await mkdir(target, { recursive: true });
  return ['--ro-bind', modules, target];
}

// The mounts that hide again, inside an export, what the job's denials hide inside the worktree;
// they go after every bind. Under node_modules bound into the export (modulesBound), a denied path
// shows through the bind: it is hidden by what it is in the worktree, present in the export or not.
async function exportDenials(worktree: string, hidden: readonly string[], exported: string, modulesBound: boolean): Promise<string[]> {
  const mounts: string[] = [];
  for (const path of hidden.filter((each) => each !== worktree && within(each, worktree))) {
    const inside = join(exported, relative(worktree, path));
    const found = await lstat(modulesBound && within(path, join(worktree, 'node_modules')) ? path : inside).catch(() => undefined);
    if (found !== undefined) {
      mounts.push(...(found.isDirectory() && !found.isSymbolicLink() ? ['--tmpfs', inside, '--remount-ro', inside] : ['--ro-bind', '/dev/null', inside]));
    }
  }
  return mounts;
}

// What runWorkflowVisual needs beside the workflow's ports.
export interface VisualRun {
  job: Job;
  workspace: Workspace;
  attempt: string;
  signal: AbortSignal;
  // Where the capture's private folder is made (default: os.tmpdir()).
  tmpRoot?: string;
  // The launch, when the caller built it (a test's); default: commandLaunchFor's.
  launch?: WorkflowCommandLaunch;
}

// The capture of one attempt (the file's header). Never throws: a failure it cannot name is the
// step's preparation_failed.
export async function runWorkflowVisual(ports: WorkflowPorts, run: VisualRun): Promise<Captured> {
  const { job, workspace, attempt, signal } = run;
  let launch: WorkflowCommandLaunch | undefined;
  try {
    launch = run.launch ?? (await commandLaunchFor(ports, job, VISUAL_HANDLER, workspace.e2ePorts ?? []));
  } catch (error) {
    console.error(error);
  }
  if (launch === undefined || launch.context.attempt !== attempt) {
    // Not the job's workflow claim, or the cursor is no longer at this attempt: nothing of it runs.
    return { kind: 'cancelled' };
  }
  const held = (reason: CommandRefusalReason): Captured => ({ kind: 'held', stop: 'sandbox_unavailable', refusal: commandRefusal(launch!, reason) });
  const recovery = await validateRecovery(ports, job).catch(() => undefined);
  const settings = recovery === undefined ? 'preparation_failed' : visualSettings(recovery.snapshot.payload.workflow, launch.context.step_id);
  const early = typeof settings === 'string' ? settings : launchRefusal(launch);
  if (early !== undefined || typeof settings === 'string') {
    return held(early ?? 'preparation_failed');
  }
  try {
    return await captureWith(ports, run, launch, settings);
  } catch (error) {
    console.error(error);
    return signal.aborted ? { kind: 'cancelled' } : held('preparation_failed');
  }
}

// The capture with its settings checked: its inputs, its folder, the run, the collection.
async function captureWith(ports: WorkflowPorts, run: VisualRun, launch: WorkflowCommandLaunch, settings: VisualSettings): Promise<Captured> {
  const { job, workspace, signal } = run;
  const { config } = ports.settings;
  const inputs = await visualInputs(ports, job, signal);
  if (signal.aborted) {
    return { kind: 'cancelled' };
  }
  if (!('baseTree' in inputs)) {
    return { kind: 'reason', compared: inputs, reason: VISUAL_REASONS.inputs };
  }
  const compared: Compared = { target_commit: inputs.targetCommit, change_tree: inputs.changeTree };
  const worktree = job.worktree!;
  const folder = await realpath(await mkdtemp(join(run.tmpRoot ?? tmpdir(), 'sf-visual-')));
  let lock: E2eLock | undefined;
  const bridges = new Bridges();
  try {
    await chmod(folder, 0o700);
    const [base, change, artifacts, scratch, bridge] = ['base', 'change', 'artifacts', 'index', 'bridge'].map((name) => join(folder, name)) as [string, string, string, string, string];
    for (const dir of [base, change, artifacts, scratch, bridge]) {
      await mkdir(dir, { mode: 0o700 });
    }
    try {
      await exportTree(worktree, inputs.baseTree, base, scratch, signal);
      await exportTree(worktree, inputs.changeTree, change, scratch, signal);
    } catch { // an unexportable tree is the inputs' fixed reason (Git's diagnostic may name host paths)
      return signal.aborted ? { kind: 'cancelled' } : { kind: 'reason', compared, reason: VISUAL_REASONS.inputs };
    }
    await rm(scratch, { recursive: true, force: true });
    let hidden: string[];
    try {
      const denials = await pathDenials({ session: 'job', workspace: job.workspace, checkout: workspace.workCheckout, worktree, stateDir: config.stateDir, worktreeRoot: config.worktreeRoot });
      hidden = denials.sandbox.denyRead;
    } catch { // no run without the job's denials: the guard's own prelaunch refusal, as a command's
      return { kind: 'held', stop: 'sandbox_unavailable', refusal: commandRefusal(launch, 'preparation_failed') };
    }
    const modules = await rootModules(worktree);
    // The runner's resolved e2e_ports: loopback bridges only, under the host-wide e2e lock.
    const loopback = [...new Set(workspace.e2ePorts ?? [])];
    let wrapper: string[] | undefined;
    if (loopback.length > 0) {
      try {
        lock = await takeE2eLock({ file: join(config.stateDir, E2E_LOCK_FILE), holder: `${job.workspace}/${job.ticket} paired screenshots`, signal });
        if (lock === undefined) {
          return { kind: 'cancelled' };
        }
        if (loopback.some((port) => Buffer.byteLength(socketPath(bridge, port)) > MAX_SOCKET_PATH_BYTES)) {
          throw new Error('socket path too long');
        }
        const forwarder = join(bridge, 'forward.mjs');
        await copyFile(FORWARDER, forwarder, fsConstants.COPYFILE_EXCL);
        await bridges.open(bridge, loopback);
        wrapper = [process.execPath, forwarder, bridge, ...loopback.map(String), '--'];
      } catch (error) {
        console.error(`The paired screenshots' bridges could not be set up (${(error as NodeJS.ErrnoException).code ?? (error as Error).name}).`);
        return signal.aborted ? { kind: 'cancelled' } : { kind: 'reason', compared, reason: VISUAL_REASONS.unavailable };
      }
    }
    // The base export and the modules of both; the change export (the folder) gets the denials mapped
    // into it as hidden paths too. Last, over every bind (a node_modules bind included), the job's
    // denials inside the worktree hidden again in both exports.
    const mapped = hidden.filter((each) => each !== worktree && within(each, worktree)).map((path) => join(change, relative(worktree, path)));
    const [baseModules, changeModules] = [await modulesMounts(modules, base), await modulesMounts(modules, change)];
    const mounts = [
      ...(wrapper !== undefined ? ['--ro-bind', bridge, bridge] : []),
      '--ro-bind', base, base, ...baseModules, ...changeModules,
      '--bind', artifacts, artifacts,
      ...(await exportDenials(worktree, hidden, base, baseModules.length > 0)), ...(await exportDenials(worktree, hidden, change, changeModules.length > 0)),
    ];
    let refusal: CommandRefusal | undefined;
    const result: TestsResult = await runGuardedCommand(launch, {
      command: settings.command, cwd: change, hidden: [...hidden.filter((each) => !within(each, worktree)), worktree, ...mapped], timeoutMs: settings.timeoutMs, signal, mounts,
      ...(wrapper !== undefined ? { wrapper } : {}), extraEnv: { [VISUAL_ENV.base]: base, [VISUAL_ENV.change]: change, [VISUAL_ENV.artifacts]: artifacts },
      // The output stays private: neither kept nor shown.
      onOutput: () => undefined,
    }, (refused) => (refusal = refused), true);
    await bridges.close();
    if (result.aborted) {
      return { kind: 'cancelled' };
    }
    const { record } = result;
    if (record.stop_code !== undefined) {
      return { kind: 'held', stop: record.stop_code, ...(refusal !== undefined ? { refusal } : {}), ...(record.reason !== undefined ? { reason: record.reason } : {}) };
    }
    const redactor = await factoryTokens({ stateDir: config.stateDir }).then((secrets) => new Redactor({ cwd: change, secrets }), () => undefined);
    const collection = await collectVisualArtifacts({ dir: artifacts, exitCode: record.timed_out ? null : record.exit_code, redactor });
    return record.timed_out ? { kind: 'collected', compared, collection: { ...collection, complete: false, reason: VISUAL_REASONS.timedOut } } : { kind: 'collected', compared, collection };
  } finally {
    await bridges.close();
    await lock?.release().catch((error: unknown) => console.error(error));
    await rm(folder, { recursive: true, force: true, maxRetries: 3 }).catch((error: unknown) => console.error(`The paired screenshots' folder could not be removed (${(error as NodeJS.ErrnoException).code ?? 'error'}).`));
  }
}

// The published visual result of an attempt of the job's iteration, as the visual gate settles it
// (its status, bound by its attempt); undefined while none is.
export async function visualOutcome(jobs: JobStorePort['jobs'], job: Job, attempt: string): Promise<StepOutcome | undefined> {
  const result = await readCommandAttempt(jobs, job, 'visual', job.iteration, attempt);
  return result === undefined ? undefined : { status: result.status, attempt };
}

// What VisualStep uses: the test step's ports.
export interface VisualStepPorts {
  store: JobStorePort;
  locks: LockPort;
  sessions: LivePort;
  runner: RunnerPort;
  settings: SettingsPort;
  stop: StopPort;
}

// What comes after the visual gate let the job go on: the commit's delivery with its attempt, or the Design review it waits for.
export type AfterVisual = (job: Job, gated: GateAnswer) => Promise<void>;

// The result file of an attempt, for a decision row's note.
const resultFile = (iteration: number, attempt: string): string => `visual-${iteration}.result-${attempt}.json`;

// What VisualStep takes beside its ports: the session that judges a job's capture (default: the
// configured Codex's, codexJudgement) and where the judgement's private copies go (default: os.tmpdir()).
export interface VisualStepOptions {
  judge?: (job: Job) => JudgementSession;
  tmpRoot?: string;
}

// A publication's summary for the gate and its event, and, for the capture's own result (not the
// unsaved one), the result, its SHA-256 and the PNGs recordVisualResult verified.
interface Published {
  status: 'pass' | 'needs_human';
  cases: number;
  different: number;
  judged?: { result: Awaited<ReturnType<typeof recordVisualResult>>['result']; sha256: string; cases: readonly CollectedCase[] };
}

export class VisualStep {
  readonly #ports: VisualStepPorts;
  // The job store, held apart so every state change of the step is written as this.#store.transition.
  readonly #store: JobStorePort;
  readonly #options: VisualStepOptions;
  // The running screenshot judgements by job ("<workspace>/<ticket>"): each its own cancellation
  // handle, never a running review, so later steps, merge checks and landings never wait for it.
  readonly #judgements = new Map<string, AbortController>();
  // Every judgement not ended yet, a cancelled or replaced one still cleaning up among them.
  readonly #running = new Set<Promise<void>>();

  constructor(ports: VisualStepPorts, options: VisualStepOptions = {}) {
    this.#ports = ports;
    this.#store = ports.store;
    this.#options = options;
  }

  // Whether a screenshot judgement runs or is still cleaning up after its cancellation (the runner
  // stays while one does).
  judging(): boolean {
    return this.#running.size > 0;
  }

  // The job's running screenshot judgement cancelled (abort, Restart, a newer capture); it records nothing.
  cancelJudgement(workspace: string, ticket: string): void {
    const key = `${workspace}/${ticket}`;
    this.#judgements.get(key)?.abort();
    this.#judgements.delete(key);
  }

  // Every running screenshot judgement cancelled (the runner's stop()).
  cancelJudgements(): void {
    for (const handle of this.#judgements.values()) {
      handle.abort();
    }
    this.#judgements.clear();
  }

  // Resolves once every judgement started has ended, its private copies and scratch removed (the
  // runner's stop() waits for it before the process exits). Never rejects.
  async drainJudgements(): Promise<void> {
    while (this.#running.size > 0) {
      await Promise.allSettled([...this.#running]);
    }
  }

  #workflowPorts(): WorkflowPorts {
    return { store: this.#store, locks: this.#ports.locks, settings: this.#ports.settings };
  }

  // The capture of the attempt the gate began, registered as the job's running review (one an
  // earlier step left is cancelled), started outside the lock; its end goes on under it. Only under
  // the lock, in the runner.
  start(job: Job, workspace: Workspace, attempt: DeliveryAttempt, next: AfterVisual): void {
    const { runner, stop, sessions } = this.#ports;
    runner.runnerJob();
    if (stop.isStopping()) {
      throw new FactoryError('runner_stopping', 'The runner of the job is stopping; no paired screenshots start.');
    }
    const key = `${job.workspace}/${job.ticket}`;
    sessions.reviews.get(key)?.controller.abort();
    // A newer capture replaces the judgement of an earlier one.
    this.cancelJudgement(job.workspace, job.ticket);
    const running: RunningReview = { reviewer: VISUAL_RUNNER, iteration: job.iteration, controller: new AbortController() };
    sessions.reviews.set(key, running);
    const startedAt = now();
    runWorkflowVisual(this.#workflowPorts(), { job, workspace, attempt: attempt.id, signal: running.controller.signal })
      .then((captured) => this.#ports.locks.locked(() => this.#ended(job, attempt, running, startedAt, captured, next)))
      .catch((error: unknown) => console.error(error));
  }

  // Whether the capture is still the job's (the file's header).
  async #current(started: Job, attempt: DeliveryAttempt, running: RunningReview): Promise<Job | undefined> {
    const { sessions } = this.#ports;
    const key = `${started.workspace}/${started.ticket}`;
    if (sessions.reviews.get(key) !== running || running.controller.signal.aborted) {
      return undefined;
    }
    sessions.reviews.delete(key);
    const current = await this.#store.jobs.read(started.workspace, started.ticket);
    if (current === undefined || current.created_at !== started.created_at || current.state !== 'preparing_mr' || current.iteration !== started.iteration || current.mr_attempts !== started.mr_attempts) {
      return undefined;
    }
    const recovery = await validateRecovery(this.#workflowPorts(), current).catch(() => undefined);
    const checkpoint = recovery?.checkpoint;
    const cursor = checkpoint?.position;
    return checkpoint !== undefined && checkpoint.superseded === undefined && cursor?.attempt === attempt.id && checkpoint.attempts[attempt.id]?.disposition === 'active'
      && stepHandler(recovery!.snapshot.payload.workflow, cursor.stepId) === VISUAL_HANDLER ? current : undefined;
  }

  // The end of a capture (the file's header). Only under the lock.
  async #ended(started: Job, attempt: DeliveryAttempt, running: RunningReview, startedAt: string, captured: Captured, next: AfterVisual): Promise<void> {
    const current = captured.kind === 'cancelled' ? undefined : await this.#current(started, attempt, running);
    if (current === undefined || captured.kind === 'cancelled') {
      return;
    }
    const { name, ticket, iteration } = { name: current.workspace, ticket: current.ticket, iteration: current.iteration };
    try {
      if (captured.kind === 'held') {
        // A refusal that proves no request (stale to the checkpoint) still stops the job at its native stop: the step never hangs.
        const words = { reason: captured.reason };
        const held = (await guardedHold(this.#workflowPorts(), current, captured.stop, captured.refusal, words)) ?? { code: captured.stop, message: guardedStopMessage(captured.stop, words) };
        // from: preparing_mr (the paired screenshots)
        await this.#store.transition(current, 'needs_human', 'mr_turn_end', held);
        return;
      }
      const collection = captured.kind === 'collected' ? captured.collection : { complete: false, profile_sha256: null, cases: null, reason: captured.reason, omissions: [] };
      const published = await this.#publish(current, attempt.id, startedAt, captured.compared, collection);
      const outcome: StepOutcome = published === undefined ? { status: 'needs_human', unpublished: true } : { status: published.status, attempt: attempt.id };
      if (published !== undefined) {
        await this.#store.jobs.appendEvent(name, ticket, { ts: now(), iteration, type: 'visual_capture', attempt: attempt.id, status: published.status, cases: published.cases, different: published.different });
      }
      // The advisory verdicts on its differences, in the background: the gate below goes on at once.
      if (published?.judged !== undefined && published.different > 0) {
        this.#judge(current, attempt.id, published.judged);
      }
      const gated = await this.#ports.settings.steps?.gate(current, 'visual', outcome, { expect: ['last_review_triage', 'commit'], ...(published !== undefined ? { note: { results: [resultFile(iteration, attempt.id)] } } : {}) });
      // A Design review after the capture waits to run: MR preparation starts it (the gate's answer handed on).
      if (gated?.go === true || gated?.wait === 'design_review') {
        await next(gated.job, gated);
      }
    } catch (error) {
      console.error(error);
      const latest = await this.#store.jobs.read(name, ticket);
      if (latest?.state === 'preparing_mr' && latest.created_at === current.created_at) {
        // from: preparing_mr (the paired screenshots)
        await this.#store.transition(latest, 'needs_human', 'mr_turn_end', { code: 'mr_failed', message: `MR preparation failed inside the factory: ${(error as Error).message}`.slice(0, 1000) });
      }
    }
  }

  // The attempt's result published (recordVisualResult), else the one with no cases and the unsaved
  // reason; undefined when neither could be. A failure writes the visual_unsaved notice once.
  async #publish(job: Job, attempt: string, startedAt: string, compared: Compared, collection: Pick<VisualCollection, 'complete' | 'profile_sha256' | 'cases' | 'reason' | 'omissions'>): Promise<Published | undefined> {
    const jobs = this.#store.jobs;
    const summary = (result: Awaited<ReturnType<typeof recordVisualResult>>['result']): Published => ({
      status: result.status === 'pass' ? 'pass' : 'needs_human', cases: result.visual?.cases?.length ?? 0, different: (result.visual?.cases ?? []).filter((entry) => entry.status === 'different').length,
    });
    try {
      const recorded = await recordVisualResult(jobs, job, attempt, startedAt, compared, collection);
      return { ...summary(recorded.result), judged: { result: recorded.result, sha256: recorded.sha256, cases: collection.cases ?? [] } };
    } catch (error) {
      console.error(`${job.workspace}/${job.ticket}: the paired screenshots of attempt ${attempt} could not be saved (${(error as NodeJS.ErrnoException).code ?? (error as Error).name}).`);
    }
    await unsavedNoticeOnce(jobs, job, attempt);
    try {
      return summary((await recordVisualResult(jobs, job, attempt, startedAt, compared, { complete: false, profile_sha256: null, cases: null, reason: VISUAL_REASONS.unsaved, omissions: [] })).result);
    } catch (error) {
      console.error(`${job.workspace}/${job.ticket}: the paired screenshots' result of attempt ${attempt} could not be saved (${(error as NodeJS.ErrnoException).code ?? (error as Error).name}).`);
      return undefined;
    }
  }

  // The advisory verdicts of a just-published capture with differences (src/execution/screenshot-judgement.ts), only
  // for a run on the workflow engine (the caller checked it is not superseded): started outside the operation and Git
  // locks under the job's own handle, recorded under the operation lock while that handle is still this one's. Its
  // failures stay its own: the capture's settlement never sees them. Only under the lock (the handle is set at once).
  #judge(job: Job, attempt: string, judged: NonNullable<Published['judged']>): void {
    let engine: string;
    try {
      engine = runEngine(this.#ports.settings.engine ?? jobEngine, job);
    } catch (error) { // a selector that fails judges nothing; the capture's settlement never sees it
      console.error(`${job.workspace}/${job.ticket}: no screenshot judgement (${(error as Error).name}).`);
      return;
    }
    // A runner that is stopping (its stop() may have cancelled every judgement already) starts none.
    if (engine !== 'workflow' || this.#ports.stop.isStopping()) {
      return;
    }
    const key = `${job.workspace}/${job.ticket}`;
    this.#judgements.get(key)?.abort();
    const handle = new AbortController();
    this.#judgements.set(key, handle);
    const owned = (): boolean => this.#judgements.get(key) === handle && !handle.signal.aborted;
    const { config } = this.#ports.settings;
    const ran: Promise<void> = (async () => {
      try {
        const redactor = await factoryTokens({ stateDir: config.stateDir }).then((secrets) => new Redactor({ cwd: job.worktree ?? this.#store.jobs.dir(job.workspace, job.ticket), secrets }), () => undefined);
        const verdicts = await judgeScreenshots({
          jobs: this.#store.jobs, job, result: judged.result, pngs: new Map(judged.cases.map((entry) => [entry.index, entry.pngs])), redactor,
          session: (this.#options.judge ?? ((of: Job) => codexJudgement(config, of)))(job), signal: handle.signal, ...(this.#options.tmpRoot !== undefined ? { tmpRoot: this.#options.tmpRoot } : {}),
        });
        if (verdicts !== undefined && owned()) {
          await recordJudgement({ store: this.#store, locks: this.#ports.locks }, { workspace: job.workspace, ticket: job.ticket, created_at: job.created_at, iteration: job.iteration, attempt, sha256: judged.sha256 }, verdicts, owned);
        }
      } catch (error) {
        console.error(`${key}: the screenshot judgement of attempt ${attempt} failed (${(error as NodeJS.ErrnoException).code ?? (error as Error).name}).`);
      } finally {
        if (this.#judgements.get(key) === handle) {
          this.#judgements.delete(key);
        }
      }
    })();
    this.#running.add(ran);
    void ran.finally(() => this.#running.delete(ran));
  }
}

// Writes the visual_unsaved notice of the attempt unless the job's events hold it already.
export async function unsavedNoticeOnce(jobs: JobStorePort['jobs'], job: Job, attempt: string): Promise<void> {
  const text = await readFile(jobs.eventsPath(job.workspace, job.ticket), 'utf8').catch(() => '');
  const written = text.split('\n').some((line) => {
    try {
      const event = JSON.parse(line) as { type?: unknown; attempt?: unknown };
      return event.type === 'visual_unsaved' && event.attempt === attempt;
    } catch { // a line that is no record (a cut last line): not the notice
      return false;
    }
  });
  if (!written) {
    await jobs.appendEvent(job.workspace, job.ticket, { ts: now(), iteration: job.iteration, type: 'visual_unsaved', attempt });
  }
}

// Whether the job's run holds the visual step at its cursor, with an active attempt.
export async function atVisual(ports: WorkflowPorts, job: Job): Promise<{ attempt: DeliveryAttempt } | undefined> {
  const recovery = await validateRecovery(ports, job).catch(() => undefined);
  const checkpoint = recovery?.checkpoint;
  const attempt = checkpoint?.position.attempt;
  if (checkpoint === undefined || attempt === null || attempt === undefined || checkpoint.attempts[attempt]?.disposition !== 'active' || stepHandler(recovery!.snapshot.payload.workflow, checkpoint.position.stepId) !== VISUAL_HANDLER) {
    return undefined;
  }
  return { attempt: { id: attempt, startedAt: checkpoint.attempts[attempt]!.startedAt } };
}
