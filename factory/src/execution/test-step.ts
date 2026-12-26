// Runs the workspace's tests during MR preparation.
// When testing a merge, remove the temporary worktree before applying the result.
import { sitsOnPart } from '../builds-on.js';
import { targetBranch } from '../continues.js';
import type { DecisionNote } from '../decision-records.js';
import { FactoryError } from '../errors.js';
import type { Onto } from '../fix-history.js';
import { type Job, now } from '../jobs.js';
import { addCheckWorktree, type CheckWorktreeOptions, checkWorktreePath, GIT_TIMEOUT_MS, headTree, mergeHead, removeCheckWorktree, removeLeftovers } from '../merge-check.js';
import type { Workspace } from '../registry.js';
import { pathDenials } from '../sandbox-denials.js';
import { failureText, type GithubRun, inlineCommand, type MergedInto, reusableRun, type ReusedRun, runTestCommand, TEST_FIX_ROUNDS, TESTS_FAILED, type TestsMergeOutcome, type TestsRecord, type TestsResult, TESTS_UNAVAILABLE } from '../test-command.js';
import { OutputTail } from '../result-evidence.js';
import { scrubText } from './auto-land.js';
import { CONFLICT_TITLE, conflictAt, conflictFixContent, failedRunFix, mergeTreeAt, movesOnto, submodulesChanged } from './onto-target.js';
import { attachCommandResult, type CommandRun, recordCommandRun, worktreeProofTree } from './test-result-hooks.js';
import { changeCommit, changeMessage, testsOnGithub } from './github-tests.js';
import { awaitLandings, GIT_LOCK_WAIT_MS, gitLockWithin, landingBefore, landsNext, RunLane, type RunWait, TargetNotSaved, targetNow, ToldWaits, worktreeLocks } from './landing-turn.js';
import { reusedSource } from './workflow-command-adapters.js';
import { commandGuardFor, type GuardedCommand, launchRefusal } from './workflow-command-launch.js';
import { type TestLaunchSettings, testLaunchSettings } from './workflow-command-settings.js';
import type { WorkflowPorts } from './workflow-dispatch-recovery.js';
import { guardedHold, guardedStopMessage } from './workflow-guarded-decisions.js';
import type { JobStorePort, LivePort, LockPort, RunnerPort, SettingsPort, StopPort } from './ports.js';
import { TESTS_RUNNER, testsEvent } from './events.js';
import type { FixOptions, RunningReview } from './shared.js';

export interface TestsContext {
  attempts: number; // The preparation's mr_attempts to restore on a stop or Fix.
  passed: (job: Job, workspace: Workspace) => void | Promise<void>; // Under the operation lock.
  // Skip saved passes so a workflow Retry earns credit only from its own run.
  fresh?: boolean;
  // Skip the merge because a quality floor Retry needs proof on the iteration's commit_tree.
  onWorktree?: true;
}

export interface TestStepPorts {
  store: JobStorePort;
  locks: LockPort;
  sessions: LivePort;
  runner: RunnerPort;
  settings: SettingsPort;
  stop: StopPort;
  gitLockWaitMs?: number;
  fix: (current: Job, content: string, options: FixOptions, note?: DecisionNote) => Promise<unknown>;
}

export const TESTS_TITLE = 'Tests';

function commandInMessage(command: string): string {
  return inlineCommand(command.length > 200 ? `${command.slice(0, 199)}…` : command);
}

// Keep the reason on its own first line for the dashboard's stop summary.
function unavailableMessage(record: TestsRecord, iteration: number): string {
  const merged = record.merged_into;
  const where = merged === undefined ? '' : ` It ran on the change merged into ${merged.ref} (${merged.commit.slice(0, 12)}), in a new worktree: the command must install or link what it needs there.`;
  return `${record.reason ?? 'the command could not run'}.\nThe workspace's test command ${commandInMessage(record.command)} could not run on iteration ${iteration}.${where} Fix it on this machine and run sf retry.`;
}

const TESTS_MERGE_PREFIX = '.tests-merge-';

type RunPlace =
  | { kind: 'aborted' }
  | { kind: 'left'; reason: string }
  | { kind: 'conflict'; into: MergedInto; reviewed: string; onto: Onto; said: string[] }
  | { kind: 'run'; cwd: string; merge?: { options: CheckWorktreeOptions; path: string; into: MergedInto } };
type Conflict = Extract<RunPlace, { kind: 'conflict' }>;

type RunEnd = TestsResult | { aborted: false; conflict: Conflict };

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

interface Run {
  job: Job;
  readonly workspace: Workspace;
  readonly command: string;
  id: string;
  github: boolean;
  readonly running: RunningReview;
  readonly context: TestsContext;
  readonly shadow: CommandRun;
  readonly guard: GuardedCommand | undefined;
  readonly refused: boolean;
  readonly launch: TestLaunchSettings;
  readonly lands: boolean;
  place?: RunPlace | undefined;
  // The tree used for reuse lookup. The live worktree's proof is captured separately.
  tree?: string | undefined;
  readonly lane: RunLane;
  // Keep a GitHub pass across a restart only while the tree matches.
  kept?: { tree: string; record: TestsRecord } | undefined;
  readonly waited: ToldWaits;
  reached?: true;
  // Once the command runner is called, an error cannot prove that nothing started.
  launched?: true;
}

function unavailableRecord(command: string, start: string, reason: string): TestsRecord {
  const at = now();
  return { command, started_at: start, ended_at: at, duration_ms: Date.parse(at) - Date.parse(start), exit_code: null, timed_out: false, outcome: 'unavailable', reason, output: '', output_truncated: false };
}

const unavailableResult = (command: string, run: string, reason: string): TestsResult => ({ aborted: false, record: unavailableRecord(command, run, reason) });

function reusedResult(command: string, reused: ReusedRun): TestsResult {
  const at = now();
  return { aborted: false, record: { command, started_at: at, ended_at: at, duration_ms: 0, exit_code: 0, timed_out: false, outcome: 'passed', output: '', output_truncated: false, reused } };
}

function failedMessage(record: TestsRecord, iteration: number): string {
  return `The workspace's tests still fail after ${TEST_FIX_ROUNDS} Tests Fix rounds: ${commandInMessage(record.command)} (${failureText(record)}) on iteration ${iteration}. Accept the iteration without passing tests (sf accept), or tell the Implementer what to do (sf say).`;
}

// An unavailable run needs Retry, including an E2E timeout classified as unavailable.
export function checkAcceptable(record: TestsRecord | undefined, kind: 'tests' | 'e2e', iteration: number): asserts record is TestsRecord & { outcome: 'failed' } {
  const what = kind === 'e2e' ? 'e2e command' : 'test command';
  if (record === undefined || (record.outcome !== 'failed' && record.outcome !== 'unavailable')) {
    throw new FactoryError('invalid_state', `sf accept needs a failed run of the ${what} on the last iteration (${iteration}); ${record === undefined ? 'it has none' : `its run says ${record.outcome}`}.`);
  }
  if (record.outcome === 'unavailable') {
    throw new FactoryError('invalid_state', `The ${what} could not run on iteration ${iteration}${record.timed_out === true ? ' (its timeout was found to be the environment\'s)' : ''}; an Accept counts only over a failed run. Run it again with sf retry.`);
  }
}

export class TestStep {
  readonly #ports: TestStepPorts;
  // Use #store.transition so transitions.test.ts can find the calls.
  readonly #store: JobStorePort;
  readonly #gitWaitMs: number;

  constructor(ports: TestStepPorts) {
    this.#ports = ports;
    this.#store = ports.store;
    this.#gitWaitMs = ports.gitLockWaitMs ?? GIT_LOCK_WAIT_MS;
  }

  async settled(job: Job): Promise<boolean> {
    const record = await this.#store.jobs.readTests(job.workspace, job.ticket, job.iteration).catch((error: unknown) => (console.error(error), undefined));
    return record?.outcome === 'passed' || record?.outcome === 'accepted_failing';
  }

  // Call in the runner under the operation lock.
  // Register the run so abort and runner shutdown can cancel it.
  // The command runs outside the lock. Its result applies under the lock.
  start(job: Job, workspace: Workspace, command: string, context: TestsContext): void {
    const { runner, stop, sessions } = this.#ports;
    runner.runnerJob();
    if (stop.isStopping()) {
      throw new FactoryError('runner_stopping', 'The runner of the job is stopping; no test run starts.');
    }
    const key = `${job.workspace}/${job.ticket}`;
    sessions.reviews.get(key)?.controller.abort();
    const running: RunningReview = { reviewer: TESTS_RUNNER, iteration: job.iteration, controller: new AbortController() };
    sessions.reviews.set(key, running);
    this.#run(job, workspace, command, running, context).catch((error: unknown) => console.error(error));
  }

  async #run(job: Job, workspace: Workspace, command: string, running: RunningReview, context: TestsContext): Promise<void> {
    const { locks } = this.#ports;
    const { signal } = running.controller;
    const started = now();
    let result: RunEnd;
    let ended: (value: RunEnd) => void = () => undefined;
    const end = new Promise<RunEnd>((resolve) => (ended = resolve));
    let queued: Promise<void> | undefined;
    const shadow: CommandRun = { cwd: job.worktree ?? '' };
    // Queue completion on abort so shutdown waits for cleanup. Read steps only after end settles.
    signal.addEventListener('abort', () => (queued = locks.locked(async () => {
      const value = await end;
      return this.#tested(job, running, steps.id, value, context, shadow, lane, guard);
    })), { once: true });
    const guard = await commandGuardFor(this.#workflowPorts(), job, 'tests');
    const refused = guard !== undefined && launchRefusal(guard.launch) !== undefined;
    const launch = await testLaunchSettings(this.#workflowPorts(), job, guard);
    const lane = new RunLane(job, {
      stateDir: this.#ports.settings.config.stateDir, signal, onWait: (wait, holder) => this.#waits(steps, wait, holder),
      onSkip: (reason) => this.#store.jobs.appendEvent(job.workspace, job.ticket, { ts: now(), iteration: job.iteration, type: 'tests_lane_skipped', run: steps.id, reason }),
    });
    const steps: Run = {
      job, workspace, command, id: started, github: launch.github, running, context, shadow, guard, refused, launch, lane, waited: new ToldWaits(),
      lands: !refused && context.onWorktree !== true && (await landsNext(this.#ports, job, launch)),
    };
    try {
      result = await this.#steps(steps);
    } catch (error) {
      // Report a guarded setup failure without exposing its diagnostics. Refuse only before launch.
      result = error instanceof TargetNotSaved ? unavailableResult(command, steps.id, error.message) : guard !== undefined && steps.launched !== true
        ? await guard.refuse({ command, cwd: steps.place?.kind === 'run' ? steps.place.cwd : job.worktree!, hidden: [], timeoutMs: 0, signal })
        : unavailableResult(command, steps.id, `the sandbox could not be built: ${error instanceof FactoryError ? error.message : (error as Error).message}`.slice(0, 300));
    }
    // Release a cancelled run's lane before cleanup once its command has ended.
    lane.busy = false;
    await lane.letGoAborted();
    const { place, tree, reached } = steps;
    // Failed cleanup makes the test result unavailable. An aborted run stays aborted.
    // Name the merge only if the command returned or a pass was reused, so setup failures
    // do not suggest that the test command needs dependencies installed in the new worktree.
    if (place?.kind === 'run' && place.merge !== undefined) {
      const left = await removeCheckWorktree(place.merge.options, place.merge.path);
      if ('record' in result && left !== undefined) {
        // Clear the reuse and guarded stop so the cleanup failure takes precedence.
        const { reused, stop_code: guardedStop, ...record } = result.record;
        const ran = `${record.outcome}${reused !== undefined ? ' without a run' : ''}${record.reason !== undefined ? `: ${record.reason}` : ''}`;
        result = { aborted: false, record: { ...record, outcome: 'unavailable', reason: `${left}; the run (${ran}) is not applied` } };
      } else if (reached === true && 'record' in result) {
        result = { aborted: false, record: { ...result.record, merged_into: place.merge.into } };
      }
    }
    if ('record' in result && tree !== undefined) {
      result = { aborted: false, record: { ...result.record, tree } };
    }
    ended(result);
    try {
      await (queued ?? locks.locked(() => this.#tested(job, running, steps.id, result, context, shadow, lane, guard)));
    } finally {
      await lane.letGo();
    }
  }

  // When waiting for landings, recheck their order and the target after getting a lane.
  // Recheck after a GitHub pass too. If the run starts over, keep the pass only on the same tree.
  async #steps(r: Run): Promise<RunEnd> {
    const { settings } = this.#ports;
    const { workspace, command, context, shadow, guard, launch, running: { controller: { signal } } } = r;
    const { workspace: name, ticket, iteration } = r.job;
    for (;;) {
      if (r.lands) {
        if (await awaitLandings(this.#store.jobs, r.job, signal, (first) => this.#waits(r, 'landing', `${first}, which lands first`))) {
          r.job = await targetNow(this.#ports, r.job, workspace.workCheckout, r.running);
        }
        if (signal.aborted) {
          return { aborted: true };
        }
      }
      const place = (r.place = r.refused || context.onWorktree === true ? { kind: 'run', cwd: r.job.worktree! } : await this.#place(r.job, workspace, r.id, signal, launch));
      if (place.kind === 'aborted') {
        return { aborted: true };
      }
      if (place.kind === 'left') {
        return unavailableResult(command, r.id, `${place.reason}; the test command did not run`);
      }
      if (place.kind === 'conflict') {
        if (r.kept !== undefined) {
          const { record } = r.kept;
          r.kept = undefined;
          await this.#goOn(r, record.github!, record.started_at, `passed on GitHub, but ${place.into.ref} moved meanwhile and now conflicts with the change`);
        }
        return { aborted: false, conflict: place };
      }
      shadow.cwd = place.cwd;
      // A saved pass must never let a refused launch proceed.
      if (r.refused) {
        return guard!.run({ command, cwd: place.cwd, hidden: [], timeoutMs: 0, signal });
      }
      const tree = (r.tree = await this.#tree(r.job, place, signal));
      // Save the merge tree before removing its worktree.
      shadow.proof = place.merge !== undefined && tree !== undefined ? { tree } : undefined;
      if (r.kept !== undefined && !signal.aborted) {
        const { tree: passedOn, record } = r.kept;
        if (tree === passedOn) {
          return this.#ended(r, passedOn, record);
        }
        r.kept = undefined;
        await this.#goOn(r, record.github!, record.started_at, `passed on GitHub, but origin/${targetBranch(r.job)} moved meanwhile; they run again`);
      }
      const selected: { hit?: { iteration: number; record: TestsRecord } } = {};
      const reused = tree === undefined || signal.aborted || context.fresh === true ? undefined : await reusableRun((n) => this.#store.jobs.readTests(name, ticket, n), iteration, tree, command, (at, record) => (selected.hit = { iteration: at, record }));
      if (signal.aborted) {
        return { aborted: true };
      }
      if (reused !== undefined) {
        // Attach the original pass only if its result proves the same tree.
        const proofTree = place.merge !== undefined ? tree : await this.#proofTree(r);
        if (signal.aborted) {
          return { aborted: true };
        }
        const source = selected.hit === undefined ? undefined : await reusedSource(this.#store.jobs, r.job, 'tests', selected.hit, proofTree, command);
        shadow.proof = { ...(proofTree !== undefined ? { tree: proofTree } : {}), ...(source !== undefined ? { source } : {}) };
        r.reached = true;
        return reusedResult(command, reused);
      }
      const turn = r.github ? await this.#turn(r, place, 'github') : undefined;
      if (turn === 'again') {
        continue;
      }
      const record = r.github && turn === undefined ? await this.#onGithub(r, place) : undefined;
      if (signal.aborted || turn !== undefined) {
        return turn ?? { aborted: true };
      }
      if (record !== undefined) {
        if (record.outcome !== 'passed' || !(await this.#overtaken(r))) {
          return signal.aborted ? { aborted: true } : this.#ended(r, tree!, record);
        }
        r.kept = { tree: tree!, record };
        const left = await this.#leave(r, place, 'the pass on GitHub is not applied');
        if (left === 'again') {
          continue;
        }
        return left;
      }
      await r.lane.giveUp();
      const denials = await pathDenials({ session: 'job', workspace: name, checkout: workspace.workCheckout, worktree: place.cwd, stateDir: settings.config.stateDir, worktreeRoot: settings.config.worktreeRoot });
      const here = await this.#turn(r, place, 'tests');
      if (here === 'again') {
        continue;
      }
      if (here !== undefined) {
        return here;
      }
      const result = await this.#inLane(r, place, denials.sandbox.denyRead);
      r.reached = true;
      return result;
    }
  }

  // Undefined means the run can proceed in the same worktree.
  async #turn(r: Run, place: Extract<RunPlace, { kind: 'run' }>, kind: 'tests' | 'github'): Promise<'again' | RunEnd | undefined> {
    const overtaken = (!r.launch.lane || (await r.lane.take(kind))) && (await this.#overtaken(r));
    if (r.running.controller.signal.aborted) {
      return { aborted: true };
    }
    return overtaken ? this.#leave(r, place, 'the test command did not run') : undefined;
  }

  async #overtaken(r: Run): Promise<boolean> {
    if (!r.lands) {
      return false;
    }
    const next = (await landingBefore(this.#store.jobs, r.job)) === undefined ? await targetNow(this.#ports, r.job, r.workspace.workCheckout, r.running) : undefined;
    if (r.running.controller.signal.aborted || next === r.job) {
      return false;
    }
    r.job = next ?? r.job;
    return true;
  }

  async #leave(r: Run, place: Extract<RunPlace, { kind: 'run' }>, then: string): Promise<'again' | RunEnd> {
    await r.lane.giveUp();
    r.tree = undefined;
    const left = place.merge === undefined ? undefined : await removeCheckWorktree(place.merge.options, place.merge.path);
    r.place = undefined;
    return left === undefined ? 'again' : unavailableResult(r.command, r.id, `${left}; ${then}`);
  }

  // Log the end of a displaced GitHub run before logging its replacement's start.
  async #onGithub(r: Run, place: Extract<RunPlace, { kind: 'run' }>): Promise<TestsRecord | undefined> {
    const { workspace, command, launch, job: { workspace: name, ticket, iteration } } = r;
    let started: { at: string; github: GithubRun } | undefined;
    const end = await testsOnGithub(this.#ports, {
      job: r.job, workspace, command, cwd: place.cwd, merged: place.merge?.into, tree: r.tree, hooks: r.guard?.launch.hooks !== undefined, timeoutMs: launch.timeoutMs, signal: r.running.controller.signal,
      onWaiting: () => this.#waits(r, 'github', 'GitHub'),
      onStarted: async (at, github) => {
        if (started !== undefined) {
          await this.#goOn(r, started.github, started.at, 'GitHub gave no result: a newer run of the same commit counts instead');
        }
        started = { at: new Date(at).toISOString(), github };
        await this.#store.jobs.appendEvent(name, ticket, { ts: started.at, iteration, type: 'tests_started', run: r.id, command, github });
      },
    });
    r.waited.clear();
    if (end.kind === 'ended') {
      return end.record;
    }
    r.github = false;
    if (end.kind === 'here' && started === undefined) {
      await this.#store.jobs.appendEvent(name, ticket, { ts: now(), iteration, type: 'tests_github_skipped', run: r.id, reason: end.reason });
    } else if (end.kind === 'here') {
      await this.#goOn(r, started!.github, started!.at, `GitHub gave no result: ${end.reason}; they run on this machine now`);
    }
    return undefined;
  }

  // Close the GitHub attempt in the log only. Its result has no effect on the test step.
  async #goOn(r: Run, { url, commit }: GithubRun, startedAt: string, reason: string): Promise<void> {
    const { workspace, ticket, iteration } = r.job;
    await this.#store.jobs.appendEvent(workspace, ticket, testsEvent(iteration, r.id, { ...unavailableRecord(r.command, startedAt, reason), github: { url, commit } }));
    r.id = now();
    r.waited.clear();
  }

  #ended(r: Run, tree: string, record: TestsRecord): TestsResult {
    const output = new OutputTail();
    output.push(Buffer.from(record.output, 'utf8'));
    r.shadow.output = output;
    r.shadow.proof = { tree };
    r.reached = true;
    return { aborted: false, record };
  }

  async #waits(r: Run, wait: RunWait, holder: string): Promise<void> {
    if (r.waited.tells(wait, holder)) {
      await this.#store.jobs.appendEvent(r.job.workspace, r.job.ticket, { ts: now(), iteration: r.job.iteration, type: 'tests_waiting', run: r.id, holder });
    }
  }

  #workflowPorts(): WorkflowPorts {
    const { store, locks, settings } = this.#ports;
    return { store, locks, settings };
  }

  async #place(job: Job, workspace: Workspace, run: string, signal: AbortSignal, launch: TestLaunchSettings): Promise<RunPlace> {
    const { settings, locks } = this.#ports;
    const { workspace: name, ticket, iteration, base_commit: base, target_commit: target } = job;
    const onWorktree: RunPlace = { kind: 'run', cwd: job.worktree! };
    const part = job.builds_on !== null;
    if (base === null || target === null || target === base || (part && sitsOnPart(job))) {
      return onWorktree;
    }
    if ((launch.merged ??(await settings.resolve(name).catch(() => undefined))?.testMerged) !== true) {
      return onWorktree;
    }
    const meta = await this.#store.jobs.readMeta(name, ticket, iteration).catch((error: unknown) => (console.error(error), undefined));
    const tree = meta?.commit_tree;
    // A tree from before a rebase could undo changes from the new base.
    if (tree === undefined || meta?.base_commit !== base) {
      return onWorktree;
    }
    const ref = `origin/${targetBranch(job)}`;
    const options: CheckWorktreeOptions = {
      checkout: workspace.workCheckout, worktreeRoot: settings.config.worktreeRoot, workspace: name, ticket, signal, prefix: TESTS_MERGE_PREFIX,
      ...worktreeLocks(locks, name, signal, launch.lane ? this.#gitWaitMs : undefined),
    };
    let path: string | undefined;
    const remove = async (): Promise<string | undefined> => (path === undefined ? undefined : removeCheckWorktree(options, path));
    const into: MergedInto = { ref, commit: target, base };
    let change = '';
    let outcome: TestsMergeOutcome;
    let reason: string | undefined;
    try {
      const leftover = await removeLeftovers(options);
      if (leftover !== undefined) {
        throw new Error(`an earlier run on the merge left a worktree that could not be removed (${leftover})`);
      }
      change = await changeCommit(options, tree, base, changeMessage(job));
      // The target may contain only a squash of the ticket this part builds on. Give Git its base.
      const made = part ? await mergeTreeAt(options, into, change, base) : undefined;
      if (made?.clean === false) {
        outcome = 'conflict';
      } else {
        // Adding a worktree at the merged tree would initialize submodules using that tree's URLs.
        const changed = made === undefined ? undefined : await submodulesChanged(options, into, made.tree);
        if (changed !== undefined) {
          throw new Error(`the change has other submodules than ${ref} (${scrubText(changed)})`);
        }
        const at = made === undefined ? target : await changeCommit(options, made.tree, target, changeMessage(job));
        path = checkWorktreePath(options);
        await addCheckWorktree(options, path, at).catch((error: unknown) => {
          throw new Error(`the worktree could not be created: ${messageOf(error)}`);
        });
        const merged = made === undefined ? await mergeHead(path, job.branch, change, signal, GIT_TIMEOUT_MS) : undefined;
        outcome = merged === undefined ? 'merged' : merged.outcome === 'conflict' ? 'conflict' : 'failed';
        reason = outcome === 'failed' ? merged?.failure : undefined;
      }
    } catch (error) {
      outcome = 'failed';
      reason = messageOf(error);
    }
    if (signal.aborted) {
      await remove();
      return { kind: 'aborted' };
    }
    let left: string | undefined;
    let conflict: Conflict | undefined;
    if (outcome === 'conflict') {
      left = await remove();
      if (left === undefined) {
        path = undefined;
        conflict = await this.#conflictOf(options, job, into, tree, change);
      }
      if (signal.aborted) {
        return { kind: 'aborted' };
      }
    }
    try {
      await this.#store.jobs.appendEvent(name, ticket, {
        ts: now(), iteration, type: 'tests_merge', run, ref, commit: target, outcome,
        ...(reason !== undefined ? { reason: reason.split('\n')[0]! } : {}), ...(conflict?.onto.files !== undefined ? { files: conflict.onto.files.map(scrubText) } : {}),
      });
    } catch (error) {
      left ??= await remove();
      throw left === undefined ? error : new Error(`${messageOf(error)}; ${left}`);
    }
    if (outcome !== 'merged') {
      // Fall back to the job's worktree only after verifying the temporary worktree is gone.
      left ??= await remove();
      return left === undefined ? conflict ?? onWorktree : { kind: 'left', reason: left };
    }
    return { kind: 'run', cwd: path!, merge: { options, path: path!, into } };
  }

  // Check whether the worktree can move using Git's conflict tree, which can add paths
  // absent from both sides.
  async #conflictOf(options: CheckWorktreeOptions, job: Job, into: MergedInto, reviewed: string, change: string): Promise<Conflict | undefined> {
    const locks: Pick<LockPort, 'gitLocked'> = { gitLocked: (_workspace, work) => options.gitLocked(work) };
    const may = async (tree?: string): Promise<boolean> => !options.signal.aborted && (await movesOnto({ ...this.#ports, locks }, job, into, tree)) && !options.signal.aborted;
    if (!(await may())) {
      return undefined;
    }
    try {
      const { onto, said } = await conflictAt(options, into, change, job.builds_on === null ? undefined : into.base);
      return (await may(onto.tree)) ? { kind: 'conflict', into, reviewed, onto, said } : undefined;
    } catch (error) {
      if (!options.signal.aborted) {
        console.error(`${job.workspace}/${job.ticket}: the conflict with ${into.ref} could not be read, so the tests run on the worktree: ${messageOf(error)}`);
      }
      return undefined;
    }
  }

  // A rebase can invalidate the saved commit_tree. Undefined means the tree is unknown.
  // Never throws.
  async #tree(job: Job, place: Extract<RunPlace, { kind: 'run' }>, signal: AbortSignal): Promise<string | undefined> {
    if (place.merge !== undefined) {
      return headTree(place.cwd, signal, GIT_TIMEOUT_MS);
    }
    const meta = await this.#store.jobs.readMeta(job.workspace, job.ticket, job.iteration).catch((error: unknown) => (console.error(error), undefined));
    return meta?.base_commit !== undefined && meta.base_commit === job.base_commit ? meta.commit_tree : undefined;
  }

  // Bound the Git lock wait when the run uses a lane so it cannot hold up the next run.
  #proofTree({ job, tree, launch, running }: Run): Promise<string | undefined> {
    const { locks } = this.#ports;
    return worktreeProofTree(launch.lane ? gitLockWithin(locks, { waitMs: this.#gitWaitMs, signal: running.controller.signal }) : locks, job, tree);
  }

  // Capture worktree proof before starting the command timeout.
  async #inLane(r: Run, place: Extract<RunPlace, { kind: 'run' }>, hidden: readonly string[]): Promise<TestsResult> {
    const { job, command, shadow, guard, launch, running: { controller: { signal } } } = r;
    if (place.merge === undefined) {
      const tree = await this.#proofTree(r);
      shadow.proof = tree === undefined ? {} : { tree };
      if (signal.aborted) {
        return { aborted: true };
      }
    }
    const granted = Date.now();
    await this.#store.jobs.appendEvent(job.workspace, job.ticket, { ts: new Date(granted).toISOString(), iteration: job.iteration, type: 'tests_started', run: r.id, command });
    const output = new OutputTail();
    shadow.output = output;
    r.launched = true;
    r.lane.busy = true;
    return runTestCommand({ command, cwd: place.cwd, hidden, timeoutMs: launch.timeoutMs, since: granted, signal, onOutput: (chunk) => output.push(chunk), ...(guard !== undefined ? { guard } : {}) });
  }

  // Keep the lane until the test record and event are visible to the next run.
  // Attach the command result before the event. Publication or attachment failures are logged.
  // The test record's outcome still applies if its command result is missing or unattached.
  async #tested(job: Job, running: RunningReview, run: string, result: RunEnd, context: TestsContext, shadow: CommandRun, lane: RunLane, guard?: GuardedCommand): Promise<void> {
    const { sessions, settings, fix } = this.#ports;
    const { workspace: name, ticket, iteration } = job;
    const key = `${name}/${ticket}`;
    const latest = result.aborted && result.changed !== undefined ? await this.#store.jobs.read(name, ticket) : undefined;
    // A cancelled run can stop the job for changed paths only while it owns the step.
    const owned = latest?.created_at === job.created_at && latest.iteration === iteration && (sessions.reviews.get(key) ?? running) === running;
    if (owned && latest?.state === 'preparing_mr' && result.aborted) {
      const error = guard === undefined ? { code: TESTS_FAILED, message: `an aborted test run changed ${result.changed}` } : { code: 'sandbox_integrity_changed', message: guardedStopMessage('sandbox_integrity_changed') };
      await this.#store.transition({ ...latest, mr_attempts: context.attempts }, 'needs_human', 'tests', error);
    }
    if (sessions.reviews.get(key) !== running || running.controller.signal.aborted || result.aborted) {
      return;
    }
    lane.busy = true;
    sessions.reviews.delete(key);
    const current = await this.#store.jobs.read(name, ticket);
    if (current === undefined || current.created_at !== job.created_at || current.state !== 'preparing_mr' || current.iteration !== iteration) {
      return;
    }
    const back: Job = { ...current, mr_attempts: context.attempts };
    try {
      // A merge conflict that goes to Fix produces no test record and uses no failed-run slot.
      if ('conflict' in result) {
        await this.#conflicted(back, result.conflict);
        return;
      }
      const { record } = result;
      await this.#store.jobs.writeTests(name, ticket, iteration, record);
      const published = await recordCommandRun(this.#store.jobs, current, 'tests', shadow, record);
      if (published !== undefined) {
        await attachCommandResult(this.#store.jobs, current, 'tests', shadow, record, published);
      }
      const { reused, tree } = record;
      await this.#store.jobs.appendEvent(name, ticket, record.outcome === 'passed' && reused !== undefined && tree !== undefined
        ? { ts: now(), iteration, type: 'tests_reused', run, command: record.command, tree, reused }
        : testsEvent(iteration, run, record));
      await lane.letGo();
      const unavailable = unavailableMessage(record, iteration);
      if (record.stop_code !== undefined) {
        const words = { reason: record.reason, message: unavailable };
        // Use the guarded stop code even when a stale refusal cannot stage a decision request.
        const held = (await guardedHold(this.#workflowPorts(), back, record.stop_code, guard?.refusal, words)) ?? { code: record.stop_code, message: guardedStopMessage(record.stop_code, words) };
        await this.#store.transition(back, 'needs_human', 'tests', held, undefined, { results: [`tests-${iteration}.json`] });
        return;
      }
      const failed = record.outcome === 'failed' ? await this.#store.jobs.failedTests(name, ticket) : 0;
      const classic = record.outcome === 'unavailable' ? { code: TESTS_UNAVAILABLE, message: unavailable }
        : failed > TEST_FIX_ROUNDS ? { code: TESTS_FAILED, message: failedMessage(record, iteration) } : undefined;
      const status = record.outcome === 'passed' ? 'pass' : record.outcome === 'unavailable' ? 'needs_human' : 'fail';
      const failure = record.outcome === 'failed' ? { failedMessage: failedMessage(record, iteration), expect: ['fix'] } : {};
      if ((await settings.steps?.gate(back, 'tests', { status }, { ...(classic !== undefined ? { classic } : {}), ...failure, note: { results: [`tests-${iteration}.json`] } }))?.go === false) {
        return;
      }
      if (record.outcome === 'passed') {
        await context.passed(current, sessions.live.get(key)?.workspace ?? (await settings.resolve(name)));
        return;
      }
      if (record.outcome === 'unavailable') {
        await this.#store.transition(back, 'needs_human', 'tests', { code: TESTS_UNAVAILABLE, message: unavailable }, undefined, { results: [`tests-${iteration}.json`] });
        return;
      }
      if (failed > TEST_FIX_ROUNDS) {
        await this.#store.transition(back, 'needs_human', 'tests', { code: TESTS_FAILED, message: failedMessage(record, iteration) }, undefined, { results: [`tests-${iteration}.json`] });
        return;
      }
      const { content, ...onto } = await failedRunFix(this.#ports, back, record);
      await fix(back, content, { title: TESTS_TITLE, fromTests: true, ...onto }, { results: [`tests-${iteration}.json`] });
    } catch (error) {
      console.error(error);
      const latest = await this.#store.jobs.read(name, ticket);
      if (latest?.state === 'preparing_mr') {
        await this.#store.transition({ ...latest, mr_attempts: context.attempts }, 'needs_human', 'tests', { code: 'mr_failed', message: `MR preparation failed inside the factory: ${(error as Error).message}`.slice(0, 1000) });
      }
    }
  }

  // Recheck that the worktree can move onto the target under the operation lock.
  // If the move is no longer possible, stop MR preparation instead of saving the Conflict Fix.
  async #conflicted(back: Job, { into, reviewed, onto, said }: Conflict): Promise<void> {
    if (!(await movesOnto(this.#ports, back, into, onto.tree))) {
      throw new Error(`the worktree can no longer take the merge with ${into.ref}`);
    }
    await this.#ports.fix(back, conflictFixContent(into, reviewed, said), { title: CONFLICT_TITLE, fromTests: true, onto }, { by: 'rule' });
  }
}
