// The paired screenshot step compares the pinned target and reviewed tree (ADR 0006,
// Paired screenshots). The command sees read-only exports while the worktree stays hidden.
// Screenshot judgement is advisory and runs independently of MR preparation.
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
import { stepHandler } from './workflow-dispatch-adapters.js';
import { validateRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import type { GateAnswer, StepOutcome } from './workflow-dispatch-steps.js';
import { guardedHold, guardedStopMessage, type GuardedStop } from './workflow-guarded-decisions.js';

export const VISUAL_HANDLER = 'visual';
export const VISUAL_ENV = { base: 'SF_VISUAL_BASE_DIR', change: 'SF_VISUAL_CHANGE_DIR', artifacts: 'SF_VISUAL_ARTIFACT_DIR' } as const;

export interface VisualSettings {
  command: string;
  timeoutMs: number;
}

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
  // The frozen step must explicitly declare no lock and no ports.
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

// On input failure these fields can contain recorded IDs that have not been verified.
export interface Compared {
  target_commit: string | null;
  change_tree: string | null;
}

export type Captured =
  | { kind: 'collected'; compared: Compared; collection: VisualCollection }
  | { kind: 'reason'; compared: Compared; reason: VisualReason }
  | { kind: 'held'; stop: GuardedStop; refusal?: CommandRefusal; reason?: string }
  | { kind: 'cancelled' };

interface Inputs {
  targetCommit: string;
  baseTree: string;
  changeTree: string;
}

async function gitLine(cwd: string, args: string[], signal?: AbortSignal): Promise<string | undefined> {
  const result = await runGit(cwd, args, 64 * 1024, undefined, {}, undefined, signal);
  return result.code === 0 && !result.truncated ? result.stdout.toString('utf8').trim() : undefined;
}

// Verify the reviewed tree under the Git lock before exporting it.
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

// Supply an empty directory. Use a temporary index to keep the worktree index untouched.
async function exportTree(worktree: string, tree: string, dir: string, scratch: string, signal: AbortSignal): Promise<void> {
  const env = { GIT_INDEX_FILE: join(scratch, `index-${tree}`) };
  for (const args of [['read-tree', tree], ['checkout-index', '--all', '--force', `--prefix=${dir}/`]]) {
    const result = await runGit(worktree, args, 64 * 1024, undefined, env, undefined, signal);
    if (result.code !== 0) {
      throw new FactoryError('visual_inputs', 'A tree could not be exported.');
    }
  }
}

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

// Keep an export's file or symlink at node_modules and skip the dependency mount there.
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

// Mask denied paths after the binds so node_modules cannot expose them again.
// For a path under a node_modules bind, inspect the worktree copy to choose the mask.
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

export interface VisualRun {
  job: Job;
  workspace: Workspace;
  attempt: string;
  signal: AbortSignal;
  // Defaults to os.tmpdir().
  tmpRoot?: string;
  launch?: WorkflowCommandLaunch;
}

// Report unexpected capture errors as preparation_failed unless cancelled.
export async function runWorkflowVisual(ports: WorkflowPorts, run: VisualRun): Promise<Captured> {
  const { job, workspace, attempt, signal } = run;
  let launch: WorkflowCommandLaunch | undefined;
  try {
    launch = run.launch ?? (await commandLaunchFor(ports, job, VISUAL_HANDLER, workspace.e2ePorts ?? []));
  } catch (error) {
    console.error(error);
  }
  if (launch === undefined || launch.context.attempt !== attempt) {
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
    } catch { // Export failed. Use a fixed reason because Git may name host paths.
      return signal.aborted ? { kind: 'cancelled' } : { kind: 'reason', compared, reason: VISUAL_REASONS.inputs };
    }
    await rm(scratch, { recursive: true, force: true });
    let hidden: string[];
    try {
      const denials = await pathDenials({ session: 'job', workspace: job.workspace, checkout: workspace.workCheckout, worktree, stateDir: config.stateDir, worktreeRoot: config.worktreeRoot });
      hidden = denials.sandbox.denyRead;
    } catch { // Missing path denials make the sandbox unsafe to start.
      return { kind: 'held', stop: 'sandbox_unavailable', refusal: commandRefusal(launch, 'preparation_failed') };
    }
    const modules = await rootModules(worktree);
    // Use the workspace's loopback bridges under the e2e lock, separate from step ports.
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
    // Map worktree denials into both exports. Apply the masks last so no bind can undo them.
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
      // Keep capture logs out of the job's stream and evidence.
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

export async function visualOutcome(jobs: JobStorePort['jobs'], job: Job, attempt: string): Promise<StepOutcome | undefined> {
  const result = await readCommandAttempt(jobs, job, 'visual', job.iteration, attempt);
  return result === undefined ? undefined : { status: result.status, attempt };
}

export interface VisualStepPorts {
  store: JobStorePort;
  locks: LockPort;
  sessions: LivePort;
  runner: RunnerPort;
  settings: SettingsPort;
  stop: StopPort;
}

export type AfterVisual = (job: Job, gated: GateAnswer) => Promise<void>;

const resultFile = (iteration: number, attempt: string): string => `visual-${iteration}.result-${attempt}.json`;

export interface VisualStepOptions {
  judge?: (job: Job) => JudgementSession;
  tmpRoot?: string;
}

interface Published {
  status: 'pass' | 'needs_human';
  cases: number;
  different: number;
  // Only the original result supplies verified screenshots for judgement.
  judged?: { result: Awaited<ReturnType<typeof recordVisualResult>>['result']; sha256: string; cases: readonly CollectedCase[] };
}

export class VisualStep {
  readonly #ports: VisualStepPorts;
  readonly #store: JobStorePort;
  readonly #options: VisualStepOptions;
  // Keep judgements out of the running review registry so they cannot delay merge or landing.
  readonly #judgements = new Map<string, AbortController>();
  // Keep cancelled judgements here until cleanup finishes.
  readonly #running = new Set<Promise<void>>();

  constructor(ports: VisualStepPorts, options: VisualStepOptions = {}) {
    this.#ports = ports;
    this.#store = ports.store;
    this.#options = options;
  }

  judging(): boolean {
    return this.#running.size > 0;
  }

  cancelJudgement(workspace: string, ticket: string): void {
    const key = `${workspace}/${ticket}`;
    this.#judgements.get(key)?.abort();
    this.#judgements.delete(key);
  }

  cancelJudgements(): void {
    for (const handle of this.#judgements.values()) {
      handle.abort();
    }
    this.#judgements.clear();
  }

  // Wait for all judgements to finish cleanup before exit. A failed judgement never rejects this.
  async drainJudgements(): Promise<void> {
    while (this.#running.size > 0) {
      await Promise.allSettled([...this.#running]);
    }
  }

  #workflowPorts(): WorkflowPorts {
    return { store: this.#store, locks: this.#ports.locks, settings: this.#ports.settings };
  }

  // Call under the runner's operation lock. Capture runs asynchronously as a running review
  // so shutdown can cancel it. Publication takes the lock again and checks ownership.
  start(job: Job, workspace: Workspace, attempt: DeliveryAttempt, next: AfterVisual): void {
    const { runner, stop, sessions } = this.#ports;
    runner.runnerJob();
    if (stop.isStopping()) {
      throw new FactoryError('runner_stopping', 'The runner of the job is stopping; no paired screenshots start.');
    }
    const key = `${job.workspace}/${job.ticket}`;
    sessions.reviews.get(key)?.controller.abort();
    this.cancelJudgement(job.workspace, job.ticket);
    const running: RunningReview = { reviewer: VISUAL_RUNNER, iteration: job.iteration, controller: new AbortController() };
    sessions.reviews.set(key, running);
    const startedAt = now();
    runWorkflowVisual(this.#workflowPorts(), { job, workspace, attempt: attempt.id, signal: running.controller.signal })
      .then((captured) => this.#ports.locks.locked(() => this.#ended(job, attempt, running, startedAt, captured, next)))
      .catch((error: unknown) => console.error(error));
  }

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
    return checkpoint !== undefined && cursor?.attempt === attempt.id && checkpoint.attempts[attempt.id]?.disposition === 'active'
      && stepHandler(recovery!.snapshot.payload.workflow, cursor.stepId) === VISUAL_HANDLER ? current : undefined;
  }

  async #ended(started: Job, attempt: DeliveryAttempt, running: RunningReview, startedAt: string, captured: Captured, next: AfterVisual): Promise<void> {
    const current = captured.kind === 'cancelled' ? undefined : await this.#current(started, attempt, running);
    if (current === undefined || captured.kind === 'cancelled') {
      return;
    }
    const { name, ticket, iteration } = { name: current.workspace, ticket: current.ticket, iteration: current.iteration };
    try {
      if (captured.kind === 'held') {
        // Fall back to the native stop when the refusal cannot prove a request.
        const words = { reason: captured.reason };
        const held = (await guardedHold(this.#workflowPorts(), current, captured.stop, captured.refusal, words)) ?? { code: captured.stop, message: guardedStopMessage(captured.stop, words) };
        await this.#store.transition(current, 'needs_human', 'mr_turn_end', held);
        return;
      }
      const collection = captured.kind === 'collected' ? captured.collection : { complete: false, profile_sha256: null, cases: null, reason: captured.reason, omissions: [] };
      const published = await this.#publish(current, attempt.id, startedAt, captured.compared, collection);
      const outcome: StepOutcome = published === undefined ? { status: 'needs_human', unpublished: true } : { status: published.status, attempt: attempt.id };
      if (published !== undefined) {
        await this.#store.jobs.appendEvent(name, ticket, { ts: now(), iteration, type: 'visual_capture', attempt: attempt.id, status: published.status, cases: published.cases, different: published.different });
      }
      if (published?.judged !== undefined && published.different > 0) {
        this.#judge(current, attempt.id, published.judged);
      }
      const gated = await this.#ports.settings.steps?.gate(current, 'visual', outcome, { expect: ['last_review_triage', 'commit'], ...(published !== undefined ? { note: { results: [resultFile(iteration, attempt.id)] } } : {}) });
      if (gated?.go === true || gated?.wait === 'design_review') {
        await next(gated.job, gated);
      }
    } catch (error) {
      console.error(error);
      const latest = await this.#store.jobs.read(name, ticket);
      if (latest?.state === 'preparing_mr' && latest.created_at === current.created_at) {
        await this.#store.transition(latest, 'needs_human', 'mr_turn_end', { code: 'mr_failed', message: `MR preparation failed inside the factory: ${(error as Error).message}`.slice(0, 1000) });
      }
    }
  }

  // If evidence cannot be saved, try a result with no cases. With neither result, the gate
  // receives an unpublished outcome and skips after hooks.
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

  // Install the handle under the operation lock. Recheck ownership under that lock before
  // recording any verdict. Pickup of a published capture does not rejudge it.
  #judge(job: Job, attempt: string, judged: NonNullable<Published['judged']>): void {
    // Do not start a judgement after shutdown has cancelled the existing ones.
    if (this.#ports.stop.isStopping()) {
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

export async function unsavedNoticeOnce(jobs: JobStorePort['jobs'], job: Job, attempt: string): Promise<void> {
  const text = await readFile(jobs.eventsPath(job.workspace, job.ticket), 'utf8').catch(() => '');
  const written = text.split('\n').some((line) => {
    try {
      const event = JSON.parse(line) as { type?: unknown; attempt?: unknown };
      return event.type === 'visual_unsaved' && event.attempt === attempt;
    } catch { // Skip malformed event lines, including a torn last line.
      return false;
    }
  });
  if (!written) {
    await jobs.appendEvent(job.workspace, job.ticket, { ts: now(), iteration: job.iteration, type: 'visual_unsaved', attempt });
  }
}

export async function atVisual(ports: WorkflowPorts, job: Job): Promise<{ attempt: DeliveryAttempt } | undefined> {
  const recovery = await validateRecovery(ports, job).catch(() => undefined);
  const checkpoint = recovery?.checkpoint;
  const attempt = checkpoint?.position.attempt;
  if (checkpoint === undefined || attempt === null || attempt === undefined || checkpoint.attempts[attempt]?.disposition !== 'active' || stepHandler(recovery!.snapshot.payload.workflow, checkpoint.position.stepId) !== VISUAL_HANDLER) {
    return undefined;
  }
  return { attempt: { id: attempt, startedAt: checkpoint.attempts[attempt]!.startedAt } };
}
