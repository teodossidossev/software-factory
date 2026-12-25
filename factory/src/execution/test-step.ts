// MR preparation's test step: the run of the workspace's test command on the job's worktree, in the
// sandbox built from the job's path denials, in the machine-wide test lane when SF_TEST_LANE is on,
// registered as the job's running review, and its end under the lock (a pass goes on through the
// caller's passed; a failure is a Tests Fix; the bound or a run that could not happen stops the job).
// In a workspace with test_merged, once the target moved since the job's base, the run is on the
// reviewed change merged into the target instead: the iteration's commit_tree as a commit on the
// job's base (the tree and parent of the commit the factory will make), merged as the merge check
// merges (src/merge-check.ts) in a temporary detached worktree at the target's commit
// (<worktreeRoot>/<workspace>/.tests-merge-<ticket>-<random>), removed however the run ends and
// before its end applies. A part (a job that builds on another ticket) runs there on the workflow engine
// alone, once it targets its base branch, and its worktree is at a commit of the merge that mergeTreeAt
// (onto-target.ts) makes with the part's base. A conflict is the result of the run where the worktree may
// go onto the target (onto-target.ts's movesOnto: the workflow engine alone): no test runs, and its Fix
// asks the Implementer to resolve it there; the Fix of a run on the merge that failed takes the worktree onto the
// target too. Any other conflict, and any other failure to build the merge, runs on the worktree,
// as does the quality floor's Retry (TestsContext.onWorktree). Where jobs land by themselves the run
// waits for the landing before it and reads the target again (landing-turn.ts). A frozen workflow's own
// limit, lane and merged choice come before these settings (workflow-command-settings.ts).
// Where that workflow says run_on: github, the run goes to GitHub's machines first (github-tests.ts), on the
// same tree and in the lane for those machines, not in this one's; without a result there it goes on here.
// A run whose tree (the commit_tree, or the merge's) an earlier run of the job passed on with exactly
// the same command runs nothing: its record and its tests_reused event say which run it took over.
// The run's unified result carries its command's proof: the tree the command saw (on the worktree
// captured under the Git lock before the command's clock starts, or at a reuse's lookup; on the
// merge its tree), and a reuse's original pass when its result proves it (reusedSource); its id
// goes back onto the record (attachCommandResult) before the tests event.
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
import { type Engine, jobEngine, runEngine } from './workflow-dispatch.js';
import type { WorkflowPorts } from './workflow-dispatch-recovery.js';
import { guardedHold, guardedStopMessage } from './workflow-guarded-decisions.js';
import type { JobStorePort, LivePort, LockPort, RunnerPort, SettingsPort, StopPort } from './ports.js';
import { TESTS_RUNNER, testsEvent } from './events.js';
import type { FixOptions, RunningReview } from './shared.js';

// What the end of a test run needs of the preparation that started it: mr_attempts before it
// (a stop or a Tests Fix writes it back), and what follows a pass, under the lock.
export interface TestsContext {
  attempts: number;
  passed: (job: Job, workspace: Workspace) => void | Promise<void>;
  // The test run takes over no earlier pass on its tree (a workflow Retry: only its own run earns credit).
  fresh?: boolean;
  // The run goes on the job's worktree, never on the merge with the target, test_merged or not (the
  // quality floor's Retry: only a run on the iteration's commit_tree meets the floor). No merge is
  // built and no tests_merge event written.
  onWorktree?: true;
  // The run stays in the classic sandbox on every engine (a Move's test after its rebase).
  classic?: boolean;
}

// What TestStep uses: MrPart's ports, and the Tests Fix (TurnsPart's fix, reached late).
export interface TestStepPorts {
  store: JobStorePort;
  locks: LockPort;
  sessions: LivePort;
  runner: RunnerPort;
  settings: SettingsPort;
  stop: StopPort;
  gitLockWaitMs?: number; // How long the lane waits for the Git lock (default: GIT_LOCK_WAIT_MS).
  // note: the Fix's decision row (the run's result file).
  fix: (current: Job, content: string, options: FixOptions, note?: DecisionNote) => Promise<unknown>;
}

// The title of the Fix section of a failed test run: ## Fix N: Tests.
export const TESTS_TITLE = 'Tests';

// A command in a stop's message: inline code, cut to 200 characters.
function commandInMessage(command: string): string {
  return inlineCommand(command.length > 200 ? `${command.slice(0, 199)}…` : command);
}

// The stop of a test run that could not happen (tests_unavailable, or a guarded run's
// command_unavailable): its reason first, on a line of its own (the dashboard's sentence quotes the
// first line); a run on the merge says where it ran. engine: the job's run's; only a classic run
// offers the Accept, and never at a typed stop (record.stop_code), which a run pinned to classic
// reaches too.
function unavailableMessage(record: TestsRecord, iteration: number, engine: Engine): string {
  const merged = record.merged_into;
  const where = merged === undefined ? '' : ` It ran on the change merged into ${merged.ref} (${merged.commit.slice(0, 12)}), in a new worktree: the command must install or link what it needs there.`;
  const accept = engine === 'classic' && record.stop_code === undefined ? ', or accept the iteration without tests (sf accept)' : '';
  return `${record.reason ?? 'the command could not run'}.\nThe workspace's test command ${commandInMessage(record.command)} could not run on iteration ${iteration}.${where} Fix it on this machine and run sf retry${accept}.`;
}

// The folder name of a run on the merge's worktree starts with this, then the ticket, "-" and 12 hex
// digits (checkWorktreePath).
const TESTS_MERGE_PREFIX = '.tests-merge-';

// Where a run goes: on the merge (its worktree, removed at the run's end, and what the record says
// of it), or on the job's worktree (cwd only); aborted when the run was cancelled during the merge;
// left when the merge's worktree of a fallback could not be removed (why): no command runs then; nowhere
// for a conflict that ends the run: the merge it was, the iteration's reviewed tree, where the worktree
// goes for the Fix, and what Git says of the conflict.
type RunPlace =
  | { kind: 'aborted' }
  | { kind: 'left'; reason: string }
  | { kind: 'conflict'; into: MergedInto; reviewed: string; onto: Onto; said: string[] }
  | { kind: 'run'; cwd: string; merge?: { options: CheckWorktreeOptions; path: string; into: MergedInto } };
type Conflict = Extract<RunPlace, { kind: 'conflict' }>;

// How a run ended: its result, or the conflict that is its end without a record.
type RunEnd = TestsResult | { aborted: false; conflict: Conflict };

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

// One run as it goes (#steps), read by its end (#run). job: with the target the run is on. lands: it
// waits for the landings before it and reads the target itself (landing-turn.ts's landsNext).
// id: what its events share, its start; a new one once a run on GitHub ended without a record.
// github: the tests go to GitHub first; false for good once a try there gave no result.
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
  // The tree the run sees, when known (#tree).
  tree?: string | undefined;
  readonly lane: RunLane;
  // A pass on GitHub while the run begins again: it stands when the run comes to the same tree.
  kept?: { tree: string; record: TestsRecord } | undefined;
  readonly waited: ToldWaits; // The waits its tests_waiting events told; emptied after a try on GitHub.
  // The run got as far as the command (its record is runTestCommand's) or took over an earlier pass.
  reached?: true;
  // Set just before runTestCommand is entered: past it, a failure is never a prelaunch refusal.
  launched?: true;
}

// The record of a run since start that could not happen (unavailable): no exit, no output, the reason.
function unavailableRecord(command: string, start: string, reason: string): TestsRecord {
  const at = now();
  return { command, started_at: start, ended_at: at, duration_ms: Date.parse(at) - Date.parse(start), exit_code: null, timed_out: false, outcome: 'unavailable', reason, output: '', output_truncated: false };
}

const unavailableResult = (command: string, run: string, reason: string): TestsResult => ({ aborted: false, record: unavailableRecord(command, run, reason) });

// The result of a run that took over an earlier pass (reused): passed now, no time, no exit but 0,
// no output, and the run it stands for.
function reusedResult(command: string, reused: ReusedRun): TestsResult {
  const at = now();
  return { aborted: false, record: { command, started_at: at, ended_at: at, duration_ms: 0, exit_code: 0, timed_out: false, outcome: 'passed', output: '', output_truncated: false, reused } };
}

// The stop at the bound of the Tests Fix rounds (tests_failed): the command and how it ended.
function failedMessage(record: TestsRecord, iteration: number): string {
  return `The workspace's tests still fail after ${TEST_FIX_ROUNDS} Tests Fix rounds: ${commandInMessage(record.command)} (${failureText(record)}) on iteration ${iteration}. Accept the iteration without passing tests (sf accept), or tell the Implementer what to do (sf say).`;
}

// The Accept of a stop of the test or e2e step needs a failed run of its command on the iteration
// (invalid_state otherwise). On the classic engine a run that could not happen may be accepted too;
// on the workflow engine an Accept counts only over a proved failure: an unavailable run (an e2e
// timeout the port probe reclassified as unavailable included) earns credit only from a new run,
// so its Accept is refused (sf retry runs it again).
export function checkAcceptable(record: TestsRecord | undefined, kind: 'tests' | 'e2e', iteration: number, workflow: boolean): asserts record is TestsRecord & { outcome: 'failed' | 'unavailable' } {
  const what = kind === 'e2e' ? 'e2e command' : 'test command';
  if (record === undefined || (record.outcome !== 'failed' && record.outcome !== 'unavailable')) {
    throw new FactoryError('invalid_state', `sf accept needs a failed run of the ${what} on the last iteration (${iteration}); ${record === undefined ? 'it has none' : `its run says ${record.outcome}`}.`);
  }
  if (workflow && record.outcome === 'unavailable') {
    throw new FactoryError('invalid_state', `The ${what} could not run on iteration ${iteration}${record.timed_out === true ? ' (its timeout was found to be the environment\'s)' : ''}; an Accept counts only over a failed run. Run it again with sf retry.`);
  }
}

export class TestStep {
  readonly #ports: TestStepPorts;
  // The job store, held apart so every state change of the step is written as
  // this.#store.transition, the call form factory/test/transitions.test.ts finds.
  readonly #store: JobStorePort;
  readonly #gitWaitMs: number;

  constructor(ports: TestStepPorts) {
    this.#ports = ports;
    this.#store = ports.store;
    this.#gitWaitMs = ports.gitLockWaitMs ?? GIT_LOCK_WAIT_MS;
  }

  // Whether the test step of the job's iteration is done: its record passed, or the user accepted
  // it without passing tests. A record that cannot be read counts as none: the tests run again.
  async settled(job: Job): Promise<boolean> {
    const record = await this.#store.jobs.readTests(job.workspace, job.ticket, job.iteration).catch((error: unknown) => (console.error(error), undefined));
    return record?.outcome === 'passed' || record?.outcome === 'accepted_failing';
  }

  // Starts the run of the workspace's test command on the job's worktree, registered as the
  // job's running review, so abort and stop() cancel it and the runner waits for it. It runs outside
  // the lock; its end applies under it (#tested). Only under the lock, in the runner.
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

  // The run itself: its steps up to the command's end (#steps), the merge's worktree removed, its end
  // under the lock, whatever fails, which lets the lane go once the record and its event are written (the
  // next job finds a pass on record); an aborted run lets it go at once when no command of it runs (RunLane).
  async #run(job: Job, workspace: Workspace, command: string, running: RunningReview, context: TestsContext): Promise<void> {
    const { locks } = this.#ports;
    const { signal } = running.controller;
    const started = now();
    let result: RunEnd;
    // An abort (stop() too) queues the run's end on the lock at once, so stop() waits for it.
    let ended: (value: RunEnd) => void = () => undefined;
    const end = new Promise<RunEnd>((resolve) => (ended = resolve));
    let queued: Promise<void> | undefined;
    // Where the command runs and its output, for the run's shadow result (#tested).
    const shadow: CommandRun = { cwd: job.worktree ?? '' };
    // (steps, lane and guard are read once end settles, after they are set below.)
    signal.addEventListener('abort', () => (queued = locks.locked(async () => {
      const value = await end;
      return this.#tested(job, running, steps.id, value, context, shadow, lane, guard);
    })), { once: true });
    // A workflow claim's guarded launch (src/execution/workflow-command-launch.ts), selected by the
    // frozen claim (a Move's test stays classic); its prelaunch refusal comes before any reuse, lane or spawn.
    const guard = context.classic === true ? undefined : await commandGuardFor(this.#workflowPorts(), job, 'tests');
    const refused = guard !== undefined && launchRefusal(guard.launch) !== undefined;
    // The run's limit, lane and merged-tree choice, selected once for the guard's step (never throws).
    const launch = await testLaunchSettings(this.#workflowPorts(), job, guard);
    // Without a usable flock the run goes on without a lane (tests_lane_skipped, one for each lane).
    const lane = new RunLane(job, {
      stateDir: this.#ports.settings.config.stateDir, signal, onWait: (wait, holder) => this.#waits(steps, wait, holder),
      onSkip: (reason) => this.#store.jobs.appendEvent(job.workspace, job.ticket, { ts: now(), iteration: job.iteration, type: 'tests_lane_skipped', run: steps.id, reason }),
    });
    const steps: Run = {
      job, workspace, command, id: started, github: launch.github, running, context, shadow, guard, refused, launch, lane, waited: new ToldWaits(),
      lands: !refused && context.onWorktree !== true && context.classic !== true && (await landsNext(this.#ports, job, launch)),
    };
    try {
      result = await this.#steps(steps);
    } catch (error) {
      // The path denials could not be built (or an event written, tests_merge included): no run
      // without them. A guarded run that was not launched yet stops at its sanitized prelaunch refusal
      // (sandbox_unavailable, held as every guarded refusal), never with the failure's diagnostics; one
      // launched already is never turned into a refusal (proof that nothing started).
      result = error instanceof TargetNotSaved ? unavailableResult(command, steps.id, error.message) : guard !== undefined && steps.launched !== true
        ? await guard.refuse({ command, cwd: steps.place?.kind === 'run' ? steps.place.cwd : job.worktree!, hidden: [], timeoutMs: 0, signal })
        : unavailableResult(command, steps.id, `the sandbox could not be built: ${error instanceof FactoryError ? error.message : (error as Error).message}`.slice(0, 300));
    }
    // The command has ended. Nothing of an aborted run is applied, now or during the removal: its lane does not wait for it.
    lane.busy = false;
    await lane.letGoAborted();
    const { place, tree, reached } = steps;
    // The merge's worktree goes however the run ended, before its end applies (stop() and Abort
    // wait for it); the record of a run whose command ran there says where it ran (one whose sandbox
    // could not be built does not: its stop is not about the new worktree's dependencies). A
    // worktree that cannot be removed, or whose removal cannot be verified, applies nothing of the
    // run: it is unavailable with why (the job stops), its exit and output kept; an aborted run
    // stays aborted (the removal logged it).
    // (A conflict's end has no record and no worktree: #place removed it.)
    if (place?.kind === 'run' && place.merge !== undefined) {
      const left = await removeCheckWorktree(place.merge.options, place.merge.path);
      if ('record' in result && left !== undefined) {
        // A reuse is not applied either: the record is no longer one.
        // A guarded run's typed stop goes too: the classic stop of the left worktree is the job's.
        const { reused, stop_code: guardedStop, ...record } = result.record;
        const ran = `${record.outcome}${reused !== undefined ? ' without a run' : ''}${record.reason !== undefined ? `: ${record.reason}` : ''}`;
        result = { aborted: false, record: { ...record, outcome: 'unavailable', reason: `${left}; the run (${ran}) is not applied` } };
      } else if (reached === true && 'record' in result) {
        result = { aborted: false, record: { ...result.record, merged_into: place.merge.into } };
      }
    }
    // The record of a run on a known tree names it: one that ran or took over a pass, and one that
    // stopped after the tree was known (its sandbox could not be built, an event not written, its
    // merge's worktree not removed).
    if ('record' in result && tree !== undefined) {
      result = { aborted: false, record: { ...result.record, tree } };
    }
    ended(result);
    try {
      await (queued ?? locks.locked(() => this.#tested(job, running, steps.id, result, context, shadow, lane, guard)));
    } finally {
      // An end that wrote no event.
      await lane.letGo();
    }
  }

  // The steps of a run up to its command's end: where it runs (#place: the merge with the target, or
  // the job's worktree; always the worktree for a refused launch, which runs nothing, and for
  // context.onWorktree), its tree (#tree) and an earlier pass of the job on it with the same command to
  // take over (then nothing below runs), the sandbox built from the job's path denials for that folder
  // (session job, as the Implementer's), the test lane when it is on, then the command (#inLane).
  // A run that lands next (r.lands) first waits for the landings before it and reads the target again,
  // and asks both again once it has the lane: when another job is about to land or the target moved, it
  // lets the lane go, removes the merge's worktree and begins again.
  // With r.github the tests go to GitHub (#onGithub) before the sandbox and the lane, in the lane for
  // GitHub's machines, which the run holds from before its first question there until its end is on record,
  // it begins again or its tests stay here. The look once it has that lane is the same, before anything is
  // sent. A pass there is looked at so too: it is kept while the run begins again, and stands when the run
  // comes to the same tree; on another tree it no longer counts, and the tests run again, on GitHub first.
  // A merge whose conflict ends the run (#place's conflict) ends it right there, the first time or when it
  // began again: no earlier pass is looked up, nothing goes to GitHub, no lane is taken and no command
  // runs; a pass kept until then gets its end in the log.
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
        // A worktree of the merge that may still be there: no command runs, the job stops.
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
      if (r.refused) {
        return guard!.run({ command, cwd: place.cwd, hidden: [], timeoutMs: 0, signal });
      }
      const tree = (r.tree = await this.#tree(r.job, place, signal));
      // On the merge the proof's tree is the merge's, known before its worktree goes.
      shadow.proof = place.merge !== undefined && tree !== undefined ? { tree } : undefined;
      if (r.kept !== undefined && !signal.aborted) {
        const { tree: passedOn, record } = r.kept;
        if (tree === passedOn) {
          return this.#ended(r, passedOn, record);
        }
        r.kept = undefined;
        await this.#goOn(r, record.github!, record.started_at, `passed on GitHub, but origin/${targetBranch(r.job)} moved meanwhile; they run again`);
      }
      // Only a run whose own tree is known looks for an earlier pass to take over, never a fresh one.
      const selected: { hit?: { iteration: number; record: TestsRecord } } = {};
      const reused = tree === undefined || signal.aborted || context.fresh === true ? undefined : await reusableRun((n) => this.#store.jobs.readTests(name, ticket, n), iteration, tree, command, (at, record) => (selected.hit = { iteration: at, record }));
      if (signal.aborted) {
        return { aborted: true };
      }
      if (reused !== undefined) {
        // No sandbox, no lane, no run: a pass as the earlier run's, said so, its proof's tree
        // captured at the lookup on the worktree, its source the original pass when proved.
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
        // A failure counts at once. A pass came from a commit of tree, which is known then.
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

  // The kind's lane, when the lanes are on, and the look once the run has it: undefined when the run goes on
  // in place, again when it has let the lane go and begins again (#overtaken), else the run's end.
  async #turn(r: Run, place: Extract<RunPlace, { kind: 'run' }>, kind: 'tests' | 'github'): Promise<'again' | RunEnd | undefined> {
    const overtaken = (!r.launch.lane || (await r.lane.take(kind))) && (await this.#overtaken(r));
    if (r.running.controller.signal.aborted) {
      return { aborted: true };
    }
    return overtaken ? this.#leave(r, place, 'the test command did not run') : undefined;
  }

  // Whether a run that lands next has to begin again: another job is about to land, or the target moved
  // (r.job has the new one then). An aborted run keeps its job, and the answer says nothing.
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

  // Lets the lane and the place of a run that begins again go: again once the merge's worktree is removed, else
  // the run's end, with why it may still be there and what comes of that (then).
  async #leave(r: Run, place: Extract<RunPlace, { kind: 'run' }>, then: string): Promise<'again' | RunEnd> {
    await r.lane.giveUp();
    r.tree = undefined;
    const left = place.merge === undefined ? undefined : await removeCheckWorktree(place.merge.options, place.merge.path);
    r.place = undefined;
    return left === undefined ? 'again' : unavailableResult(r.command, r.id, `${left}; ${then}`);
  }

  // The tests on GitHub's machines (github-tests.ts), in the order of their events: the record of a pass
  // or a failure there, or undefined, of an aborted run, or once the rest of the run stays on this
  // machine: nothing had started there (tests_github_skipped), or a run there gave no result (#goOn).
  // A run there that a newer one of the same commit replaces ends without a result too; its end is written
  // before the newer one's start. The wait for GitHub is told unless an earlier one was, a wait for the turn
  // there apart (ToldWaits); the next wait is told again after the try.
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

  // The end of a run on GitHub that counts for nothing, as an event only: no record is written and
  // nothing stops. The run goes on under a new id.
  async #goOn(r: Run, { url, commit }: GithubRun, startedAt: string, reason: string): Promise<void> {
    const { workspace, ticket, iteration } = r.job;
    await this.#store.jobs.appendEvent(workspace, ticket, testsEvent(iteration, r.id, { ...unavailableRecord(r.command, startedAt, reason), github: { url, commit } }));
    r.id = now();
    r.waited.clear();
  }

  // The result of a run on GitHub: its record, whose output is the evidence, and the tree its commit was made from.
  #ended(r: Run, tree: string, record: TestsRecord): TestsResult {
    const output = new OutputTail();
    output.push(Buffer.from(record.output, 'utf8'));
    r.shadow.output = output;
    r.shadow.proof = { tree };
    r.reached = true;
    return { aborted: false, record };
  }

  // The run's tests_waiting event of a wait it tells: holder is who it waits for.
  async #waits(r: Run, wait: RunWait, holder: string): Promise<void> {
    if (r.waited.tells(wait, holder)) {
      await this.#store.jobs.appendEvent(r.job.workspace, r.job.ticket, { ts: now(), iteration: r.job.iteration, type: 'tests_waiting', run: r.id, holder });
    }
  }

  // The ports of the workflow's side the guarded launch and its holds read.
  #workflowPorts(): WorkflowPorts {
    const { store, locks, settings } = this.#ports;
    return { store, locks, settings };
  }

  // Where the run goes. On the merge when launch.merged says so (the workflow's own literal, or false for a
  // quality floor's Retry replayed after its runner ended, workflow-command-settings.ts; undefined: when
  // the workspace has test_merged, as the registry holds it now; one that cannot be read counts as
  // without), its target moved since its base and the iteration has a commit_tree built against that
  // very base (#tree's rule: after a rebase onto a newer commit of the ticket a part builds on, a merge of
  // the older tree would take back what that ticket changed since); a part (a job that
  // builds on another ticket) only on the workflow engine, and once it no longer sits on that ticket's
  // commit (sitsOnPart). The leftovers of earlier runs on the merge are removed and the change is made a
  // commit (changeCommit); then a detached worktree at the target's commit and the merge of that commit in
  // it, as the merge check builds its own. A part's base is the other ticket's commit, which the target may
  // have only as a squash, so Git is given it as the merge base: mergeTreeAt makes the merge first, and the
  // worktree is added at a commit of its tree on the target. The worktree's submodules are then set up from that
  // tree, not from the target, so a part that changes them counts as a merge that could not be built
  // (submodulesChanged). Then one tests_merge event. After a conflict
  // the merge's worktree is removed before the event, and the answer is conflict, its files in the event,
  // where the job's worktree may go onto the target (#conflictOf: a look, which #tested takes again under
  // the operation lock). Any other conflict, and any other failure to build it:
  // the job's worktree, once the merge's is removed (left, with why, when that removal fails or cannot be
  // verified). An abort during it: aborted, no event, its worktree removed. Otherwise: the job's worktree.
  // Removes its worktree before it throws (only a failed tests_merge append throws; a failed removal
  // joins its message).
  async #place(job: Job, workspace: Workspace, run: string, signal: AbortSignal, launch: TestLaunchSettings): Promise<RunPlace> {
    const { settings, locks } = this.#ports;
    const { workspace: name, ticket, iteration, base_commit: base, target_commit: target } = job;
    const onWorktree: RunPlace = { kind: 'run', cwd: job.worktree! };
    const part = job.builds_on !== null;
    if (base === null || target === null || target === base || (part && (sitsOnPart(job) || runEngine(settings.engine ?? jobEngine, job) !== 'workflow'))) {
      return onWorktree;
    }
    if ((launch.merged ??(await settings.resolve(name).catch(() => undefined))?.testMerged) !== true) {
      return onWorktree;
    }
    const meta = await this.#store.jobs.readMeta(name, ticket, iteration).catch((error: unknown) => (console.error(error), undefined));
    const tree = meta?.commit_tree;
    if (tree === undefined || meta?.base_commit !== base) {
      return onWorktree;
    }
    const ref = `origin/${targetBranch(job)}`;
    const options: CheckWorktreeOptions = {
      checkout: workspace.workCheckout, worktreeRoot: settings.config.worktreeRoot, workspace: name, ticket, signal, prefix: TESTS_MERGE_PREFIX,
      ...worktreeLocks(locks, name, signal, launch.lane ? this.#gitWaitMs : undefined),
    };
    let path: string | undefined;
    // Why the merge's worktree may still be there, or undefined once it is known to be gone.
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
      const made = part ? await mergeTreeAt(options, into, change, base) : undefined;
      if (made?.clean === false) {
        outcome = 'conflict';
      } else {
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
      // Nothing of an aborted run applies; a failed removal is logged by removeCheckWorktree.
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
      left ??= await remove();
      return left === undefined ? conflict ?? onWorktree : { kind: 'left', reason: left };
    }
    return { kind: 'run', cwd: path!, merge: { options, path: path!, into } };
  }

  // The conflict of the merge of the commit change (reviewed: its tree) as the run's end: only where the
  // job's worktree may go onto the target, and only as Git gives it (conflictAt, with a part's base; an end of
  // another kind is logged), looked at once more with the tree it gives, whose files may have names that
  // neither side has. Undefined otherwise, and once the run was aborted. It waits for the Git lock as the merge does.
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

  // The tree a run in place sees: on the merge, its worktree's HEAD tree after the merge (bounded and
  // cancelled as the merge's Git calls are); on the job's worktree, the iteration's commit_tree, the
  // tree the factory's commit gets, while the job's base_commit is still the one it was built against
  // (the meta's base_commit): once the base moved (a part rebased onto a newer commit of the ticket it
  // builds on, or by a classic run's move onto origin/<base>), the worktree is no longer that tree. Undefined, never thrown,
  // when it is not known: a base that moved, a meta without commit_tree or base_commit, a meta that
  // could not be read, or a Git call that failed (both logged).
  async #tree(job: Job, place: Extract<RunPlace, { kind: 'run' }>, signal: AbortSignal): Promise<string | undefined> {
    if (place.merge !== undefined) {
      return headTree(place.cwd, signal, GIT_TIMEOUT_MS);
    }
    const meta = await this.#store.jobs.readMeta(job.workspace, job.ticket, job.iteration).catch((error: unknown) => (console.error(error), undefined));
    return meta?.base_commit !== undefined && meta.base_commit === job.base_commit ? meta.commit_tree : undefined;
  }

  // The proof's tree of a run on the job's worktree, a command's or a reuse's (worktreeProofTree). A run
  // of the lane waits for the Git lock a limited time and until an abort, others as long as it takes.
  #proofTree({ job, tree, launch, running }: Run): Promise<string | undefined> {
    const { locks } = this.#ports;
    return worktreeProofTree(launch.lane ? gitLockWithin(locks, { waitMs: this.#gitWaitMs, signal: running.controller.signal }) : locks, job, tree);
  }

  // The command, in the lane when it is held. On the worktree the proof's tree is captured first,
  // before the clock. Then the tests_started event and the command in place's folder, guarded by a
  // workflow claim's launch; its record and limit (launch.timeoutMs) start here, and its output is also
  // kept in shadow.output.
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

  // The end of a test run. A cancelled one (abort, stop(); its result is aborted only then) leaves no
  // trace, but one that changed a watched path stops its job still in this step (tests_failed: no
  // turn starts on that worktree). Otherwise, for the job's step, the record and the tests event are
  // written; a pass goes on through the caller's passed; one that could not run stops the job
  // (tests_unavailable); a failure is a Tests Fix, or past TEST_FIX_ROUNDS a stop (tests_failed). After
  // a run on the merge the Fix takes the worktree onto the target where it may go there (failedRunFix).
  // A conflict that ended the run has no record, no result, no tests event and no gate, and counts no
  // failed run: only its Fix is written (#conflicted).
  // The run's shadow result (shadow: where it ran, its output, its proof) goes between the record and
  // the event: published, then attached to the record by a second write (attachCommandResult); a
  // result or an attachment that fails is logged, and the classic outcome goes on.
  // A guarded run's typed stop (record.stop_code) is published through its hold (guardedHold): no
  // gate, no Fix, no failure counted; a guarded run cancelled after a protected path changed stops
  // its attempt as sandbox_integrity_changed.
  // The lane goes right after the event: what follows does not hold it.
  async #tested(job: Job, running: RunningReview, run: string, result: RunEnd, context: TestsContext, shadow: CommandRun, lane: RunLane, guard?: GuardedCommand): Promise<void> {
    const { sessions, settings, fix } = this.#ports;
    const { workspace: name, ticket, iteration } = job;
    const key = `${name}/${ticket}`;
    const latest = result.aborted && result.changed !== undefined ? await this.#store.jobs.read(name, ticket) : undefined;
    // Only while the cancelled run still owns the step: the same run and iteration, no other run in its slot.
    const owned = latest?.created_at === job.created_at && latest.iteration === iteration && (sessions.reviews.get(key) ?? running) === running;
    if (owned && latest?.state === 'preparing_mr' && result.aborted) {
      const error = guard === undefined ? { code: TESTS_FAILED, message: `an aborted test run changed ${result.changed}` } : { code: 'sandbox_integrity_changed', message: guardedStopMessage('sandbox_integrity_changed') };
      // from: preparing_mr (the test step)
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
      // A reuse is said as one: no run started, none ended.
      await this.#store.jobs.appendEvent(name, ticket, record.outcome === 'passed' && reused !== undefined && tree !== undefined
        ? { ts: now(), iteration, type: 'tests_reused', run, command: record.command, tree, reused }
        : testsEvent(iteration, run, record));
      await lane.letGo();
      const unavailable = unavailableMessage(record, iteration, runEngine(settings.engine ?? jobEngine, back));
      if (record.stop_code !== undefined) {
        const words = { reason: record.reason, message: unavailable };
        // A refusal that proves no request (stale to the checkpoint) still stops the job, at its native stop: the step never hangs.
        const held = (await guardedHold(this.#workflowPorts(), back, record.stop_code, guard?.refusal, words)) ?? { code: record.stop_code, message: guardedStopMessage(record.stop_code, words) };
        // from: preparing_mr (the test step)
        await this.#store.transition(back, 'needs_human', 'tests', held, undefined, { results: [`tests-${iteration}.json`] });
        return;
      }
      const failed = record.outcome === 'failed' ? await this.#store.jobs.failedTests(name, ticket) : 0;
      // A workflow job's gate (workflow-dispatch-steps.ts): the tests' child settled; false: it stopped the job.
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
        // from: preparing_mr (the test step)
        await this.#store.transition(back, 'needs_human', 'tests', { code: TESTS_UNAVAILABLE, message: unavailable }, undefined, { results: [`tests-${iteration}.json`] });
        return;
      }
      if (failed > TEST_FIX_ROUNDS) {
        // from: preparing_mr (the test step)
        await this.#store.transition(back, 'needs_human', 'tests', { code: TESTS_FAILED, message: failedMessage(record, iteration) }, undefined, { results: [`tests-${iteration}.json`] });
        return;
      }
      const { content, ...onto } = await failedRunFix(this.#ports, back, record);
      await fix(back, content, { title: TESTS_TITLE, fromTests: true, ...onto }, { results: [`tests-${iteration}.json`] });
    } catch (error) {
      console.error(error);
      const latest = await this.#store.jobs.read(name, ticket);
      if (latest?.state === 'preparing_mr') {
        // from: preparing_mr (the test step)
        await this.#store.transition({ ...latest, mr_attempts: context.attempts }, 'needs_human', 'tests', { code: 'mr_failed', message: `MR preparation failed inside the factory: ${(error as Error).message}`.slice(0, 1000) });
      }
    }
  }

  // The Fix of a merge's conflict, on the target. Whether the worktree may go there is asked again, now
  // under the operation lock, and a no throws (mr_failed): the run looked at a state that is gone.
  async #conflicted(back: Job, { into, reviewed, onto, said }: Conflict): Promise<void> {
    if (!(await movesOnto(this.#ports, back, into, onto.tree))) {
      throw new Error(`the worktree can no longer take the merge with ${into.ref}`);
    }
    await this.#ports.fix(back, conflictFixContent(into, reviewed, said), { title: CONFLICT_TITLE, fromTests: true, onto }, { by: 'rule' });
  }
}
