// Runs e2e during MR preparation. The host-wide e2e lock also covers the target comparison.
// Only the job's own e2e run receives its saved state. Restart starts without it.
// Saved state bytes stay private to the job and are never published as command evidence.
import { join } from 'node:path';
import { writeFileAtomic } from '../atomic.js';
import { CypressProgress } from '../cypress-progress.js';
import { readState, type StateRead } from '../e2e-artifacts.js';
import { E2E_FAILED, E2E_FIX_ROUNDS, E2E_UNAVAILABLE, e2eFixContent, type E2eRecord, type E2eResult, type EndedE2eRun, runE2eCommand } from '../e2e-command.js';
import { E2E_LOCK_FILE, type E2eLock, takeE2eLock } from '../e2e-lock.js';
import { FactoryError } from '../errors.js';
import { type IterationMeta, type Job, now } from '../jobs.js';
import type { Workspace } from '../registry.js';
import { pathDenials } from '../sandbox-denials.js';
import { failureText, inlineCommand } from '../test-command.js';
import { E2E_RUNNER, e2eEvent } from './events.js';
import type { JobStorePort } from './ports.js';
import type { RunningReview } from './shared.js';
import { OutputTail } from '../result-evidence.js';
import { attachCommandResult, type CommandRun, recordCommandRun, worktreeProofTree } from './test-result-hooks.js';
import type { TestsContext, TestStepPorts } from './test-step.js';
import { baselineFixContent, baselineOptIn, runE2eBaseline } from './e2e-baseline.js';
import { commandGuardFor, type GuardedCommand, INTEGRITY_CHANGED_REASON, launchRefusal } from './workflow-command-launch.js';
import { type E2eLaunchSettings, e2eLaunchSettings } from './workflow-command-settings.js';
import { stopInvalidRecovery, type WorkflowPorts } from './workflow-dispatch-recovery.js';
import { E2E_BASELINE_INCONCLUSIVE } from './workflow-dispatch.js';
import { guardedHold, guardedStopMessage } from './workflow-guarded-decisions.js';

export type E2eStepPorts = TestStepPorts;

export interface E2eRunSettings {
  command: string;
  ports: readonly number[];
}

export const E2E_TITLE = 'E2E';

// Kept in the job directory with mode 0600.
export const E2E_STATE_FILE = 'e2e-state';

function commandInMessage(command: string): string {
  return inlineCommand(command.length > 200 ? `${command.slice(0, 199)}…` : command);
}

// Keep the reason on the first line for the dashboard. Accept requires a failed run.
export function unavailableMessage(record: E2eRecord, iteration: number): string {
  return `${record.reason ?? 'the command could not run'}.\nThe workspace's e2e command ${commandInMessage(record.command)} could not run on iteration ${iteration}. Fix it on this machine (for example start the backend), then run sf retry.`;
}

function failedMessage(record: E2eRecord, iteration: number): string {
  return `The workspace's e2e specs still fail after ${E2E_FIX_ROUNDS} E2E Fix rounds: ${commandInMessage(record.command)} (${failureText(record)}) on iteration ${iteration}. Accept the iteration without passing e2e specs (sf accept), or tell the Implementer what to do (sf say).`;
}

// The workflow caps Fix rounds for compared runs.
export const classicRoundsStop = (compared: boolean, failed: number): boolean => !compared && failed > E2E_FIX_ROUNDS;

const upperFirst = (text: string): string => `${text.charAt(0).toUpperCase()}${text.slice(1)}`;

// Older iteration records may have only changed_files.
function changedPaths(meta: IterationMeta): string[] {
  if (meta.files !== undefined) {
    return meta.files.flatMap((change) => (change.from !== undefined ? [change.path, change.from] : [change.path]));
  }
  return meta.changed_files.map((change) => change.path);
}

// Unexpected errors can expose host paths. Log their details and show only the error code.
function errorMessage(error: unknown): string {
  if (error instanceof FactoryError) {
    return error.message;
  }
  console.error(error);
  return (error as NodeJS.ErrnoException | undefined)?.code ?? 'an error inside the factory';
}

export class E2eStep {
  readonly #ports: E2eStepPorts;
  // Keep the store here so transitions.test.ts can find calls to this.#store.transition.
  readonly #store: JobStorePort;

  constructor(ports: E2eStepPorts) {
    this.#ports = ports;
    this.#store = ports.store;
  }

  // An unreadable record counts as unsettled so the command can run again.
  async settled(job: Job): Promise<boolean> {
    const record = await this.#store.jobs.readTests<E2eRecord>(job.workspace, job.ticket, job.iteration, 'e2e').catch((error: unknown) => (console.error(error), undefined));
    return record?.outcome === 'passed' || record?.outcome === 'accepted_failing';
  }

  // Call under the runner's operation lock. The running review lets abort cancel the lock wait too.
  start(job: Job, workspace: Workspace, run: E2eRunSettings, context: TestsContext): void {
    const { runner, stop, sessions } = this.#ports;
    runner.runnerJob();
    if (stop.isStopping()) {
      throw new FactoryError('runner_stopping', 'The runner of the job is stopping; no e2e run starts.');
    }
    const key = `${job.workspace}/${job.ticket}`;
    sessions.reviews.get(key)?.controller.abort();
    const running: RunningReview = { reviewer: E2E_RUNNER, iteration: job.iteration, controller: new AbortController() };
    sessions.reviews.set(key, running);
    this.#run(job, workspace, { command: run.command, ports: [...new Set(run.ports)] }, running, context).catch((error: unknown) => console.error(error));
  }

  // Use the step start as the run ID so waiting events can name it before the command starts.
  async #run(job: Job, workspace: Workspace, settings: E2eRunSettings, running: RunningReview, context: TestsContext): Promise<void> {
    const { locks } = this.#ports;
    const run = now();
    // On abort, queue the run's completion on the operation lock so stop() waits for it.
    let ended: (value: E2eResult) => void = () => undefined;
    const end = new Promise<E2eResult>((resolve) => (ended = resolve));
    let queued: Promise<void> | undefined;
    const output = new OutputTail();
    const shadow: CommandRun = { cwd: job.worktree ?? '', output };
    // Await end before reading guard, which is assigned below.
    running.controller.signal.addEventListener('abort', () => (queued = locks.locked(async () => this.#tested(job, running, run, await end, context, shadow, guard))), { once: true });
    const progress = this.#progress(job, run);
    const guard = await commandGuardFor(this.#workflowPorts(), job, 'e2e', settings.ports);
    // Use the launched step's opt-in. A workflow can have more than one e2e step.
    const baseline = guard !== undefined && (await baselineOptIn(this.#workflowPorts(), job, guard.launch.context.step_id));
    // Missing or unreadable frozen e2e settings use the default timeout selection without throwing.
    const launch = await e2eLaunchSettings(this.#workflowPorts(), job, guard);
    let result: E2eResult;
    try {
      result = await this.#locked(job, workspace, settings, launch,running.controller.signal, run, shadow, progress.reader, guard, baseline);
    } catch (error) {
      result = this.#unavailable(settings, run, `the e2e run could not be prepared: ${errorMessage(error)}`);
    }
    // Drain queued progress before publishing the end.
    await progress.appended();
    ended(result);
    await (queued ?? locks.locked(() => this.#tested(job, running, run, result, context, shadow, guard)));
  }

  #workflowPorts(): WorkflowPorts {
    const { store, locks, settings } = this.#ports;
    return { store, locks, settings };
  }

  // Queue progress writes so they never hold up command output. Log a failed write and continue.
  #progress(job: Job, run: string): { reader: CypressProgress; appended: () => Promise<void> } {
    const { workspace: name, ticket, iteration } = job;
    let queue = Promise.resolve();
    const reader = new CypressProgress(({ n, m, spec }) => {
      const record = { ts: now(), iteration, type: 'e2e_progress' as const, run, n, m, spec };
      queue = queue.then(() => this.#store.jobs.appendEvent(name, ticket, record))
        .catch((error: unknown) => console.error(`${name}/${ticket}: an e2e_progress event could not be written: ${errorMessage(error)}`));
    });
    return { reader, appended: () => queue };
  }

  // Refuse an invalid launch before probing ports or taking the host-wide lock.
  // Keep the lock through any comparison so another e2e run cannot use the same ports.
  async #locked(job: Job, workspace: Workspace, settings: E2eRunSettings, { timeoutMs, boundedProbes }: E2eLaunchSettings, signal: AbortSignal, run: string, shadow: CommandRun, progress: CypressProgress, guard?: GuardedCommand, baseline = false): Promise<E2eResult> {
    const { config } = this.#ports.settings;
    const { workspace: name, ticket, iteration } = job;
    if (guard !== undefined && launchRefusal(guard.launch) !== undefined) {
      const refused = await guard.run({ command: settings.command, cwd: job.worktree!, hidden: [], timeoutMs: 0, signal });
      return refused.aborted ? refused : { aborted: false, record: { ...refused.record, ports: [...settings.ports], failed_tests: [] } };
    }
    let meta: IterationMeta;
    try {
      meta = await this.#store.jobs.readMeta(name, ticket, iteration);
    } catch (error) {
      console.error(error);
      return this.#unavailable(settings, run, `the changed paths of iteration ${iteration} could not be read`);
    }
    const baseCommit = meta.base_commit ?? job.base_commit;
    if (baseCommit === null) {
      return this.#unavailable(settings, run, `the base commit of iteration ${iteration} is not known`);
    }
    let hidden: string[];
    try {
      const denials = await pathDenials({ session: 'job', workspace: name, checkout: workspace.workCheckout, worktree: job.worktree!, stateDir: config.stateDir, worktreeRoot: config.worktreeRoot });
      hidden = denials.sandbox.denyRead;
    } catch (error) {
      if (guard !== undefined) {
        // Use the guarded refusal to keep path-denial diagnostics out of the job record.
        const refused = await guard.refuse({ command: settings.command, cwd: job.worktree!, hidden: [], timeoutMs: 0, signal });
        return refused.aborted ? refused : { aborted: false, record: { ...refused.record, ports: [...settings.ports], failed_tests: [] } };
      }
      return this.#unavailable(settings, run, `the sandbox could not be built: ${errorMessage(error)}`.slice(0, 300));
    }
    let lock: E2eLock | undefined;
    try {
      lock = await takeE2eLock({
        file: join(config.stateDir, E2E_LOCK_FILE), holder: `${name}/${ticket} iteration ${iteration}`, signal,
        onWait: (holder) => this.#store.jobs.appendEvent(name, ticket, { ts: now(), iteration, type: 'e2e_waiting', run, holder }),
      });
    } catch (error) {
      if (signal.aborted) {
        return { aborted: true };
      }
      if (error instanceof FactoryError) {
        return this.#unavailable(settings, run, error.message);
      }
      throw error;
    }
    if (lock === undefined) {
      return { aborted: true };
    }
    // Keep a guarded result, including a refusal or cancellation, if releasing the lock fails.
    let ran: E2eResult | undefined;
    try {
      // Compare trees only on the same base. Different trees leave the run without proof.
      const classicTree = meta.base_commit !== undefined && meta.base_commit === job.base_commit ? meta.commit_tree : undefined;
      const tree = await worktreeProofTree(this.#ports.locks, job, classicTree);
      shadow.proof = tree === undefined ? {} : { tree };
      const seed = await this.#loadState(job);
      // Start the clock after the lock, proof capture and state read. Setup and the first probes
      // count. A frozen step limit also bounds the probes after failure.
      const granted = Date.now();
      const ports = [...settings.ports];
      // Compare before reading new state so cancellation or an integrity stop keeps the old file.
      const settle = async (own: Omit<EndedE2eRun, 'state'>): Promise<E2eResult> => {
        if (guard === undefined || own.record.outcome !== 'failed' || own.record.stop_code !== undefined) {
          return own;
        }
        const compared = await runE2eBaseline({
          job, checkout: workspace.workCheckout, worktreeRoot: config.worktreeRoot, stateDir: config.stateDir, gitLocked: (work) => this.#ports.locks.gitLocked(name, work),
          command: settings.command, ports, primary: shadow.artifacts?.specReport, primaryTimedOut: own.record.timed_out, primaryHidden: hidden, guard, signal, timeoutMs,
        });
        if (compared.kind === 'aborted') {
          // Carry any watched-path change into cancellation settlement.
          return compared.changed === undefined ? { aborted: true } : { aborted: true, changed: compared.changed };
        }
        if (compared.kind === 'integrity') {
          console.error(`${name}/${ticket}: the e2e comparison of iteration ${iteration} changed ${compared.changed}.`);
          return { aborted: false, record: { ...own.record, outcome: 'unavailable', reason: INTEGRITY_CHANGED_REASON, stop_code: 'sandbox_integrity_changed' } };
        }
        shadow.comparison = compared.comparison;
        return own;
      };
      await this.#store.jobs.appendEvent(name, ticket, { ts: now(), iteration, type: 'e2e_started', run, command: settings.command, ports, timeout_ms: timeoutMs });
      ran = await runE2eCommand({
        command: settings.command, cwd: job.worktree!, hidden, ports, changed: changedPaths(meta), baseCommit, timeoutMs, since: granted, signal, state: { seed },
        onOutput: (chunk, stream) => {
          shadow.output?.push(chunk);
          try {
            progress.push(chunk, stream);
          } catch (error) {
            console.error(`${name}/${ticket}: the e2e output could not be read for its progress: ${errorMessage(error)}`);
          }
        },
        onArtifacts: (artifacts) => (shadow.artifacts = artifacts), ...(guard !== undefined ? { guard } : {}), ...(baseline ? { specReport: true, settle } : {}), ...(boundedProbes ? { boundedProbes } : {}),
      });
      return ran;
    } finally {
      await lock.release().catch((error: unknown) => {
        if (guard === undefined || ran === undefined) {
          throw error;
        }
        console.error(`${name}/${ticket}: the e2e lock could not be released after the run of iteration ${iteration}; its result stands: ${errorMessage(error)}`);
      });
    }
  }

  #unavailable(settings: E2eRunSettings, run: string, reason: string): E2eResult {
    const at = now();
    return {
      aborted: false,
      record: {
        command: settings.command, started_at: run, ended_at: at, duration_ms: Date.parse(at) - Date.parse(run), exit_code: null, timed_out: false,
        outcome: 'unavailable', reason, output: '', output_truncated: false, ports: [...settings.ports], failed_tests: [],
      },
    };
  }

  async #loadState({ workspace, ticket }: Job): Promise<Buffer | undefined> {
    const read = await readState(this.#store.jobs.dir(workspace, ticket), E2E_STATE_FILE);
    if ('reason' in read) {
      console.error(`${workspace}/${ticket}: the job's e2e state could not be read (${read.reason}); the e2e command starts without it.`);
    }
    return 'bytes' in read ? read.bytes : undefined;
  }

  // Call under the operation lock while the run owns the step. Missing or rejected state keeps
  // the previous file. A write failure is logged and leaves the run's result intact.
  async #keepState({ workspace, ticket }: Job, state: StateRead | undefined, shadow: CommandRun): Promise<void> {
    if (state === undefined || 'absent' in state) {
      return;
    }
    if ('reason' in state) {
      const report = shadow.artifacts ?? { screenshots: [], omissions: [] };
      shadow.artifacts = { ...report, omissions: [...report.omissions, { kind: 'artifacts', reason: state.reason }] };
      return;
    }
    try {
      await writeFileAtomic(join(this.#store.jobs.dir(workspace, ticket), E2E_STATE_FILE), state.bytes);
    } catch (error) {
      console.error(`${workspace}/${ticket}: the job's e2e state could not be replaced: ${errorMessage(error)}`);
    }
  }

  // A cancelled run can stop its job for a watched-path change while it owns the step.
  // Publish and attach command evidence before the end event. Evidence failures are logged.
  // A typed stop bypasses the gate and does not start a Fix.
  async #tested(job: Job, running: RunningReview, run: string, result: E2eResult, context: TestsContext, shadow: CommandRun, guard?: GuardedCommand): Promise<void> {
    const { sessions, settings, fix } = this.#ports;
    const { workspace: name, ticket, iteration } = job;
    const key = `${name}/${ticket}`;
    const latest = result.aborted && result.changed !== undefined ? await this.#store.jobs.read(name, ticket) : undefined;
    const owned = latest?.created_at === job.created_at && latest.iteration === iteration && (sessions.reviews.get(key) ?? running) === running;
    if (owned && latest?.state === 'preparing_mr' && result.aborted) {
      const error = guard === undefined ? { code: E2E_FAILED, message: `an aborted e2e run changed ${result.changed}` } : { code: 'sandbox_integrity_changed', message: guardedStopMessage('sandbox_integrity_changed') };
      await this.#store.transition({ ...latest, mr_attempts: context.attempts }, 'needs_human', 'tests', error);
    }
    if (sessions.reviews.get(key) !== running || running.controller.signal.aborted || result.aborted) {
      return;
    }
    sessions.reviews.delete(key);
    const current = await this.#store.jobs.read(name, ticket);
    if (current === undefined || current.created_at !== job.created_at || current.state !== 'preparing_mr' || current.iteration !== iteration) {
      return;
    }
    const { record } = result;
    const back: Job = { ...current, mr_attempts: context.attempts };
    try {
      // Save state first. If the runner dies before writing the record, the next run has the state.
      await this.#keepState(current, result.state, shadow);
      await this.#store.jobs.writeTests(name, ticket, iteration, record, 'e2e');
      const published = await recordCommandRun(this.#store.jobs, current, 'e2e', shadow, record);
      if (published !== undefined) {
        await attachCommandResult(this.#store.jobs, current, 'e2e', shadow, record, published);
      }
      await this.#store.jobs.appendEvent(name, ticket, e2eEvent(iteration, run, record));
      const unavailable = unavailableMessage(record, iteration);
      if (record.stop_code !== undefined) {
        const words = { reason: record.reason, message: unavailable };
        // A stale refusal can lack a decision request. Stop with its own code in that case.
        const held = (await guardedHold(this.#workflowPorts(), back, record.stop_code, guard?.refusal, words)) ?? { code: record.stop_code, message: guardedStopMessage(record.stop_code, words) };
        await this.#store.transition(back, 'needs_human', 'tests', held, undefined, { results: [`e2e-${iteration}.json`] });
        return;
      }
      const failed = record.outcome === 'failed' ? await this.#store.jobs.failedTests(name, ticket, 'e2e') : 0;
      // Put an inconclusive comparison's reason on the first line for the dashboard.
      const classic = record.outcome === 'unavailable' ? { code: E2E_UNAVAILABLE, message: unavailable }
        : shadow.comparison?.disposition === 'inconclusive' ? { code: E2E_UNAVAILABLE, message: `${upperFirst(shadow.comparison.reason)}.\n${E2E_BASELINE_INCONCLUSIVE}` }
          : failed > E2E_FIX_ROUNDS ? { code: E2E_FAILED, message: failedMessage(record, iteration) } : undefined;
      const status = record.outcome === 'passed' ? 'pass' : record.outcome === 'unavailable' ? 'needs_human' : 'fail';
      const failure = record.outcome === 'failed' ? { failedMessage: failedMessage(record, iteration), expect: ['fix'] } : {};
      const compared = shadow.comparison === undefined ? {} : { e2eBaseline: { disposition: shadow.comparison.disposition, target_commit: shadow.comparison.target_commit } };
      // Give the gate the launched step ID so it settles the right join child.
      const stepOf = guard === undefined ? {} : { stepId: guard.launch.context.step_id };
      if ((await settings.steps?.gate(back, 'e2e', { status, ...compared, ...stepOf }, { ...(classic !== undefined ? { classic } : {}), ...failure, note: { results: [`e2e-${iteration}.json`] } }))?.go === false) {
        return;
      }
      if (record.outcome === 'passed') {
        await context.passed(current, sessions.live.get(key)?.workspace ?? (await settings.resolve(name)));
        return;
      }
      if (record.outcome === 'unavailable') {
        await this.#store.transition(back, 'needs_human', 'tests', { code: E2E_UNAVAILABLE, message: unavailable }, undefined, { results: [`e2e-${iteration}.json`] });
        return;
      }
      if (classicRoundsStop(shadow.comparison !== undefined, failed)) {
        await this.#store.transition(back, 'needs_human', 'tests', { code: E2E_FAILED, message: failedMessage(record, iteration) }, undefined, { results: [`e2e-${iteration}.json`] });
        return;
      }
      if (shadow.comparison !== undefined) {
        // Use the verified comparison to name specs that passed on the target. Stop if proof fails.
        const content = await baselineFixContent(this.#workflowPorts(), back, record);
        if (content === undefined) {
          await stopInvalidRecovery(this.#workflowPorts(), back);
          return;
        }
        await fix(back, content, { title: E2E_TITLE, fromTests: true }, { results: [`e2e-${iteration}.json`] });
        return;
      }
      await fix(back, e2eFixContent(record), { title: E2E_TITLE, fromTests: true }, { results: [`e2e-${iteration}.json`] });
    } catch (error) {
      console.error(error);
      const latest = await this.#store.jobs.read(name, ticket);
      if (latest?.state === 'preparing_mr') {
        await this.#store.transition({ ...latest, mr_attempts: context.attempts }, 'needs_human', 'tests', { code: 'mr_failed', message: `MR preparation failed inside the factory: ${(error as Error).message}`.slice(0, 1000) });
      }
    }
  }
}
