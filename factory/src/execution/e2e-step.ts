// MR preparation's e2e step, after its test step: the run of the workspace's e2e command on the
// job's worktree (src/e2e-command.ts: the test command's sandbox, built from the job's path
// denials, reaching only the workspace's e2e ports), one at a time on the machine (the host-wide
// e2e lock, src/e2e-lock.ts, held around the run only), registered as the job's running review, and
// its end under the lock: a pass goes on through the caller's passed; a failure is an E2E Fix, past
// E2E_FIX_ROUNDS a stop (e2e_failed); a run that could not happen stops the job (e2e_unavailable).
// Its e2e_started event names the run's limit (timeout_ms: on the workflow engine the frozen step's
// own before SF_E2E_TIMEOUT_MS, workflow-command-settings.ts), and each first Cypress spec header of
// its output is an e2e_progress event (src/cypress-progress.ts), written before the run's end.
// The run's unified result carries its command's proof, its tree captured under the Git lock once
// the e2e lock is held, before the command's clock starts; its id goes back onto the record
// (attachCommandResult) before the e2e event.
// What the command remembers between the job's runs (src/e2e-artifacts.ts's state) is the job's private
// file E2E_STATE_FILE, whatever worktree the job has: copied into each run of the job's own command,
// and replaced by what a run that may leave a state left (#keepState). The comparison's run has none
// of it, a Restart starts without it, an Archive takes it with the job's directory, and its bytes go
// nowhere else.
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
import { E2E_BASELINE_INCONCLUSIVE, type Engine, jobEngine, runEngine } from './workflow-dispatch.js';
import { guardedHold, guardedStopMessage } from './workflow-guarded-decisions.js';

// What E2eStep uses: the test step's ports.
export type E2eStepPorts = TestStepPorts;

// What one e2e run is given: the workspace's e2e command and the host ports its sandbox reaches.
export interface E2eRunSettings {
  command: string;
  ports: readonly number[];
}

// The title of the Fix section of a failed e2e run: ## Fix N: E2E.
export const E2E_TITLE = 'E2E';

// The state the job's e2e command left last, in the job's directory (0600).
export const E2E_STATE_FILE = 'e2e-state';

// A command in a stop's message: inline code, cut to 200 characters (as the test step's).
function commandInMessage(command: string): string {
  return inlineCommand(command.length > 200 ? `${command.slice(0, 199)}…` : command);
}

// The stop of an e2e run that could not happen (e2e_unavailable, or a guarded run's
// command_unavailable): its reason first, on a line of its own (the dashboard's sentence quotes the
// first line). engine: the job's run's; only a classic run offers the Accept, and never at a typed
// stop (record.stop_code), which a run pinned to classic reaches too.
export function unavailableMessage(record: E2eRecord, iteration: number, engine: Engine): string {
  const accept = engine === 'classic' && record.stop_code === undefined ? ', or accept the iteration without e2e specs (sf accept)' : '';
  return `${record.reason ?? 'the command could not run'}.\nThe workspace's e2e command ${commandInMessage(record.command)} could not run on iteration ${iteration}. Fix it on this machine (for example start the backend), then run sf retry${accept}.`;
}

// The stop at the bound of the E2E Fix rounds (e2e_failed): the command and how it ended.
function failedMessage(record: E2eRecord, iteration: number): string {
  return `The workspace's e2e specs still fail after ${E2E_FIX_ROUNDS} E2E Fix rounds: ${commandInMessage(record.command)} (${failureText(record)}) on iteration ${iteration}. Accept the iteration without passing e2e specs (sf accept), or tell the Implementer what to do (sf say).`;
}

// Whether a failed run that its gate let go on stops at the classic bound of E2E Fix rounds (failed:
// the job's failed e2e records): never for a compared run (compared), whose Fix rounds are the
// workflow's own (its capped e2e_fix, e2e_baseline_no_fix past it); past E2E_FIX_ROUNDS for any other.
export const classicRoundsStop = (compared: boolean, failed: number): boolean => !compared && failed > E2E_FIX_ROUNDS;

// A sentence's first letter in upper case.
const upperFirst = (text: string): string => `${text.charAt(0).toUpperCase()}${text.slice(1)}`;

// The paths an iteration changed, relative to the worktree: each file of meta.json's files (a
// rename's old path too), or its changed_files when it has no files.
function changedPaths(meta: IterationMeta): string[] {
  if (meta.files !== undefined) {
    return meta.files.flatMap((change) => (change.from !== undefined ? [change.path, change.from] : [change.path]));
  }
  return meta.changed_files.map((change) => change.path);
}

// Why a run could not be prepared, from an error: a FactoryError's message, else only the error's
// code (its message may name a path of the host, and the job's page and the stop's message show the
// reason); the whole error goes to the runner's log.
function errorMessage(error: unknown): string {
  if (error instanceof FactoryError) {
    return error.message;
  }
  console.error(error);
  return (error as NodeJS.ErrnoException | undefined)?.code ?? 'an error inside the factory';
}

export class E2eStep {
  readonly #ports: E2eStepPorts;
  // The job store, held apart so every state change of the step is written as
  // this.#store.transition, the call form factory/test/transitions.test.ts finds.
  readonly #store: JobStorePort;

  constructor(ports: E2eStepPorts) {
    this.#ports = ports;
    this.#store = ports.store;
  }

  // Whether the e2e step of the job's iteration is done: its record passed, or the user accepted it
  // without passing e2e specs. A record that cannot be read counts as none: the e2e command runs again.
  async settled(job: Job): Promise<boolean> {
    const record = await this.#store.jobs.readTests<E2eRecord>(job.workspace, job.ticket, job.iteration, 'e2e').catch((error: unknown) => (console.error(error), undefined));
    return record?.outcome === 'passed' || record?.outcome === 'accepted_failing';
  }

  // Starts the e2e step on the job's worktree, registered as the job's running review, so abort and
  // stop() cancel it, a wait for the e2e lock included, and the runner waits for it. It runs outside
  // the lock; its end applies under it (#tested). Only under the lock, in the runner.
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
    // Each port once, in order: as the record and the events list them.
    this.#run(job, workspace, { command: run.command, ports: [...new Set(run.ports)] }, running, context).catch((error: unknown) => console.error(error));
  }

  // The step itself: the iteration's changed paths and base commit, the sandbox's path denials
  // (session job, as the Implementer's), the e2e lock (an e2e_waiting event when another holds
  // it), the e2e_started event and the command, the lock let go; then its end under the lock,
  // whatever fails. run (the events' run) is when the step started.
  async #run(job: Job, workspace: Workspace, settings: E2eRunSettings, running: RunningReview, context: TestsContext): Promise<void> {
    const { locks } = this.#ports;
    const run = now();
    // An abort (stop() too) queues the step's end on the lock at once, so stop() waits for it.
    let ended: (value: E2eResult) => void = () => undefined;
    const end = new Promise<E2eResult>((resolve) => (ended = resolve));
    let queued: Promise<void> | undefined;
    // Where the command runs, its output as it comes and its runner's report, for the run's shadow
    // result (#tested).
    const output = new OutputTail();
    const shadow: CommandRun = { cwd: job.worktree ?? '', output };
    // (guard is read once end settles, after it is set below.)
    running.controller.signal.addEventListener('abort', () => (queued = locks.locked(async () => this.#tested(job, running, run, await end, context, shadow, guard))), { once: true });
    const progress = this.#progress(job, run);
    // A workflow claim's guarded launch (src/execution/workflow-command-launch.ts), with the runner's resolved e2e_ports.
    const guard = await commandGuardFor(this.#workflowPorts(), job, 'e2e', settings.ports);
    // The E2E comparison of a workflow claim whose frozen workflow opts its e2e command into it (src/execution/e2e-baseline.ts),
    // asked of the step the guarded launch runs (its declarations, hooks and attempt), never another e2e step of the workflow.
    const baseline = guard !== undefined && (await baselineOptIn(this.#workflowPorts(), job, guard.launch.context.step_id));
    // The run's limit and its comparison's, selected once for the guard's step (never throws).
    const launch = await e2eLaunchSettings(this.#workflowPorts(), job, guard);
    let result: E2eResult;
    try {
      result = await this.#locked(job, workspace, settings, launch,running.controller.signal, run, shadow, progress.reader, guard, baseline);
    } catch (error) {
      // Not one of the reasons #locked gives (an event that could not be written): no run.
      result = this.#unavailable(settings, run, `the e2e run could not be prepared: ${errorMessage(error)}`);
    }
    // The progress events the run queued go before its end's.
    await progress.appended();
    ended(result);
    await (queued ?? locks.locked(() => this.#tested(job, running, run, result, context, shadow, guard)));
  }

  // The ports of the workflow's side the guarded launch and its holds read.
  #workflowPorts(): WorkflowPorts {
    const { store, locks, settings } = this.#ports;
    return { store, locks, settings };
  }

  // The run's Cypress progress (src/cypress-progress.ts): each new spec header of its output an
  // e2e_progress event stamped as it is read, appended one after the other beside the run, which
  // never waits for them; one that cannot be written is logged and passed over. appended: settles
  // once every append queued so far settled.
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

  // The run's inputs, then the run under the host-wide e2e lock, which is let go before this
  // returns, however the run ends (its command's output also to shadow's output and to progress,
  // its runner's report to shadow's artifacts, the worktree's tree to shadow's proof once the lock
  // is held: the iteration's commit_tree, while the job's base_commit is the meta's, must agree with
  // it). A run that cannot happen is unavailable with its reason; the signal's abort, during the
  // wait for the lock too, is aborted.
  // guard: a workflow claim's guarded launch; its prelaunch refusal comes before the inputs, the
  // lock and the probes, and its run is handed to runE2eCommand.
  // baseline: the claim's e2e command opts into the E2E comparison (a guarded run only): its run
  // reads the runner's spec report, and a failed run (not one that could not run, nor a typed stop)
  // is compared with the job's frozen target in the same grant, before the lock is let go
  // (runE2eBaseline: the comparison to shadow.comparison; a cancellation during it is aborted, an
  // integrity change the guard's sandbox_integrity_changed stop on the run's record).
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
        // A guarded run stops at its sanitized prelaunch refusal (sandbox_unavailable, held as every
        // guarded refusal), never with the failure's diagnostics.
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
    // A guarded run's result once runE2eCommand returned (completed or cancelled): a lock that cannot be
    // released then is logged, and the result stands, a sandbox_integrity_changed stop included.
    let ran: E2eResult | undefined;
    try {
      const classicTree = meta.base_commit !== undefined && meta.base_commit === job.base_commit ? meta.commit_tree : undefined;
      const tree = await worktreeProofTree(this.#ports.locks, job, classicTree);
      shadow.proof = tree === undefined ? {} : { tree };
      const seed = await this.#loadState(job);
      // The limit (timeoutMs) and the run's record start once the lock is held and the tree captured,
      // by the clock: the e2e_started event, the port probes, the setup and the sandbox's
      // preparation count, and with the frozen step's own limit the probes after a failure
      // (boundedProbes).
      const granted = Date.now();
      const ports = [...settings.ports];
      // The comparison, before the run's state is read: a run it ends otherwise leaves none.
      const settle = async (own: Omit<EndedE2eRun, 'state'>): Promise<E2eResult> => {
        if (guard === undefined || own.record.outcome !== 'failed' || own.record.stop_code !== undefined) {
          return own;
        }
        const compared = await runE2eBaseline({
          job, checkout: workspace.workCheckout, worktreeRoot: config.worktreeRoot, stateDir: config.stateDir, gitLocked: (work) => this.#ports.locks.gitLocked(name, work),
          command: settings.command, ports, primary: shadow.artifacts?.specReport, primaryTimedOut: own.record.timed_out, primaryHidden: hidden, guard, signal, timeoutMs,
        });
        if (compared.kind === 'aborted') {
          // Cancelled during the comparison: nothing of it applies; a watched path it changed stops the job (#tested).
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

  // The record of a run that could not happen, from the step's start to now.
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

  // The state the job's earlier runs left; undefined when there is none, or when it cannot be read
  // (logged): the command then starts as on the job's first run.
  async #loadState({ workspace, ticket }: Job): Promise<Buffer | undefined> {
    const read = await readState(this.#store.jobs.dir(workspace, ticket), E2E_STATE_FILE);
    if ('reason' in read) {
      console.error(`${workspace}/${ticket}: the job's e2e state could not be read (${read.reason}); the e2e command starts without it.`);
    }
    return 'bytes' in read ? read.bytes : undefined;
  }

  // The job's state after its run: what a run that may leave a state left (state: read only of such a
  // run, once it was compared) replaces the job's file; a missing one, a refused one (an omission of
  // the run's report, shadow's artifacts) and every other run (undefined) keep it. Only under the job
  // lock, while the run owns the job's step. Never throws: a state that cannot be kept is logged.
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

  // The end of an e2e step. A cancelled one (abort, stop(); its result is aborted only then) leaves
  // no trace, but one whose run changed a watched path stops its job still in this step
  // (e2e_failed: no turn starts on that worktree). Otherwise, for the job's step, the record and
  // the e2e event are written; a pass goes on through the caller's passed; one that could not run
  // stops the job (e2e_unavailable); a failure is an E2E Fix, or past E2E_FIX_ROUNDS a stop
  // (e2e_failed). The run's shadow result (shadow: where it ran, its output, its proof) goes between
  // the record and the event: published, then attached to the record by a second write
  // (attachCommandResult); a result or an attachment that fails is logged, and the classic outcome
  // goes on.
  // A guarded run's typed stop (record.stop_code) is published through its hold (guardedHold), as
  // the test step's: no gate, no Fix, no failure counted.
  async #tested(job: Job, running: RunningReview, run: string, result: E2eResult, context: TestsContext, shadow: CommandRun, guard?: GuardedCommand): Promise<void> {
    const { sessions, settings, fix } = this.#ports;
    const { workspace: name, ticket, iteration } = job;
    const key = `${name}/${ticket}`;
    const latest = result.aborted && result.changed !== undefined ? await this.#store.jobs.read(name, ticket) : undefined;
    // Only while the cancelled run still owns the step: the same run and iteration, no other run in its slot.
    const owned = latest?.created_at === job.created_at && latest.iteration === iteration && (sessions.reviews.get(key) ?? running) === running;
    if (owned && latest?.state === 'preparing_mr' && result.aborted) {
      const error = guard === undefined ? { code: E2E_FAILED, message: `an aborted e2e run changed ${result.changed}` } : { code: 'sandbox_integrity_changed', message: guardedStopMessage('sandbox_integrity_changed') };
      // from: preparing_mr (the e2e step)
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
      // Before the record: a runner that ends between the two runs the command again, with its state.
      await this.#keepState(current, result.state, shadow);
      await this.#store.jobs.writeTests(name, ticket, iteration, record, 'e2e');
      const published = await recordCommandRun(this.#store.jobs, current, 'e2e', shadow, record);
      if (published !== undefined) {
        await attachCommandResult(this.#store.jobs, current, 'e2e', shadow, record, published);
      }
      await this.#store.jobs.appendEvent(name, ticket, e2eEvent(iteration, run, record));
      const unavailable = unavailableMessage(record, iteration, runEngine(settings.engine ?? jobEngine, back));
      if (record.stop_code !== undefined) {
        const words = { reason: record.reason, message: unavailable };
        // A refusal that proves no request (stale to the checkpoint) still stops the job, at its native stop: the step never hangs.
        const held = (await guardedHold(this.#workflowPorts(), back, record.stop_code, guard?.refusal, words)) ?? { code: record.stop_code, message: guardedStopMessage(record.stop_code, words) };
        // from: preparing_mr (the e2e step)
        await this.#store.transition(back, 'needs_human', 'tests', held, undefined, { results: [`e2e-${iteration}.json`] });
        return;
      }
      const failed = record.outcome === 'failed' ? await this.#store.jobs.failedTests(name, ticket, 'e2e') : 0;
      // A workflow job's gate (workflow-dispatch-steps.ts): the e2e specs' child settled; false: it stopped the job.
      // An inconclusive comparison's stop (e2e_baseline_inconclusive) says why, on its first line.
      const classic = record.outcome === 'unavailable' ? { code: E2E_UNAVAILABLE, message: unavailable }
        : shadow.comparison?.disposition === 'inconclusive' ? { code: E2E_UNAVAILABLE, message: `${upperFirst(shadow.comparison.reason)}.\n${E2E_BASELINE_INCONCLUSIVE}` }
          : failed > E2E_FIX_ROUNDS ? { code: E2E_FAILED, message: failedMessage(record, iteration) } : undefined;
      const status = record.outcome === 'passed' ? 'pass' : record.outcome === 'unavailable' ? 'needs_human' : 'fail';
      const failure = record.outcome === 'failed' ? { failedMessage: failedMessage(record, iteration), expect: ['fix'] } : {};
      // A compared failure's verdict goes with its outcome: the gate keeps it on the attempt and routes by it (src/workflow-e2e-baseline.ts).
      const compared = shadow.comparison === undefined ? {} : { e2eBaseline: { disposition: shadow.comparison.disposition, target_commit: shadow.comparison.target_commit } };
      // The step the run belongs to (its guarded launch's own), so the gate completes that child of a join.
      const stepOf = guard === undefined ? {} : { stepId: guard.launch.context.step_id };
      if ((await settings.steps?.gate(back, 'e2e', { status, ...compared, ...stepOf }, { ...(classic !== undefined ? { classic } : {}), ...failure, note: { results: [`e2e-${iteration}.json`] } }))?.go === false) {
        return;
      }
      if (record.outcome === 'passed') {
        await context.passed(current, sessions.live.get(key)?.workspace ?? (await settings.resolve(name)));
        return;
      }
      if (record.outcome === 'unavailable') {
        // from: preparing_mr (the e2e step)
        await this.#store.transition(back, 'needs_human', 'tests', { code: E2E_UNAVAILABLE, message: unavailable }, undefined, { results: [`e2e-${iteration}.json`] });
        return;
      }
      if (classicRoundsStop(shadow.comparison !== undefined, failed)) {
        // from: preparing_mr (the e2e step)
        await this.#store.transition(back, 'needs_human', 'tests', { code: E2E_FAILED, message: failedMessage(record, iteration) }, undefined, { results: [`e2e-${iteration}.json`] });
        return;
      }
      if (shadow.comparison !== undefined) {
        // A compared failure's Fix (the gate allowed only a verified fixable one): the specs that pass at the target, read back
        // verified from the comparison's evidence, without the output's tail; a proof lost since the gate stops the job.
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
        // from: preparing_mr (the e2e step)
        await this.#store.transition({ ...latest, mr_attempts: context.attempts }, 'needs_human', 'tests', { code: 'mr_failed', message: `MR preparation failed inside the factory: ${(error as Error).message}`.slice(0, 1000) });
      }
    }
  }
}
