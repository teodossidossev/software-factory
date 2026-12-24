// The workspace's whole test on GitHub's machines (run_on: github, workflow-command-settings.ts), for the
// test step (test-step.ts): the change as a commit on a temporary branch of origin, the run of
// .github/workflows/whole-test.yml that its push starts, that run's result, and the branch deleted.
// docs/guide/tests-on-github.md says it for the user, docs/adr/0006 why the setting approves the push.
//
// GitHub never stops a job: wherever it gives no result, the end says why (here) and the step runs the
// tests on this machine. Up to the push nothing of the change leaves the machine: the checks come first,
// the guard's last (#commits, #guard), and then the questions to GitHub (the ticket's branches, the runs
// of the commit).
//
// The branch is deleted however the try ends, before the end is returned, so before a record of it is
// written: a runner killed between the two costs one more run, where the other order would leave the
// branch behind for good. The commit has a fixed identity and date (MERGE_IDENTITY), so the same change
// on the same target is the same commit, and a runner after a killed one finds its branch and run.
import { FactoryError } from '../errors.js';
import { chooseForge, type ForgeChoice } from '../forge.js';
import { runGit } from '../git.js';
import { GithubRuns, PAGE_SIZE, type RunJob, type WorkflowRun } from '../github-runs.js';
import { commitsToCheck, guardMessage, scanBranch, scanCommits } from '../guard.js';
import { pause } from '../host-lock.js';
import type { Job } from '../jobs.js';
import { type CheckWorktreeOptions, GIT_TIMEOUT_MS, MERGE_IDENTITY } from '../merge-check.js';
import { gitFailure, originUrl, pushBranch, refuseGuardedLfs } from '../mr.js';
import type { Workspace } from '../registry.js';
import { durationText, FIX_TAIL_BYTES, FIX_TAIL_LINES, type GithubRun, lastLines, type MergedInto, type TestsRecord } from '../test-command.js';
import { GIT_LOCK_WAIT_MS, gitLockWithin } from './landing-turn.js';
import { guardTermsOf } from './mr-guards.js';
import type { LockPort, SettingsPort } from './ports.js';

const WORKFLOW_FILE = 'whole-test.yml';
const WORKFLOW_PATH = `.github/workflows/${WORKFLOW_FILE}`;
const MAX_REASON = 300;
// The most characters of a job's or a step's name, and the most jobs a list names.
const MAX_NAME = 60;
const MAX_NAMED = 5;

// How the try waits, in ms (the tests give shorter ones).
export interface GithubWaits {
  ask: number; // between two questions
  noRun: number; // after the push, until an answer without a run ends the try
  noAnswer: number; // after the push, without a usable answer
  noMachine: number; // after the push, for a run that has no machine yet
  deleteBranch: number; // the deletion of a branch on GitHub
  deleteRef: number; // the deletion of its tracking reference, the wait for the Git lock included
}

const GITHUB_WAITS: GithubWaits = { ask: 15_000, noRun: 3 * 60_000, noAnswer: 5 * 60_000, noMachine: 20 * 60_000, deleteBranch: 8000, deleteRef: 3000 };

// The test step's own ports; gitLockWaitMs: how long the push waits for the Git lock.
export interface GithubTestsPorts {
  locks: LockPort;
  settings: SettingsPort;
  gitLockWaitMs?: number;
}

// What the test step knows of the run.
export interface GithubTestsRun {
  job: Job;
  workspace: Workspace;
  command: string;
  // The run's folder: the merge's worktree with what it was merged into, or the job's worktree.
  cwd: string;
  merged?: MergedInto | undefined;
  tree: string | undefined;
  // Whether the step has before or during hooks.
  hooks: boolean;
  // How long the run on GitHub may take from the moment it is seen, GitHub's queue included.
  timeoutMs: number;
  signal: AbortSignal;
  // The step's events: tests_waiting, right before the push (or the first question about a branch left
  // behind), and tests_started, once the run is seen (at: the moment, in ms). onStarted is called again
  // for a newer run of the commit, which counts instead: the one before it has then ended without a result.
  onWaiting: () => Promise<void>;
  onStarted: (at: number, github: GithubRun) => Promise<void>;
}

// aborted: the run's signal. here: no result, and why (one line, without a full stop); url: a run had
// started there. ended: the record of a pass or a failure, without its tree and merge, which the step adds.
export type GithubTestsEnd =
  | { kind: 'aborted' }
  | { kind: 'here'; reason: string; url?: string }
  | { kind: 'ended'; record: TestsRecord };

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

// A text on one line: every run of white space and control characters is one space.
// eslint-disable-next-line no-control-regex
const oneLine = (text: string): string => text.replace(/[\s\u0000-\u001f\u007f-\u009f]+/gu, ' ').trim();

// A text as a reason: its first line with words, at most max characters, without a full stop at its end.
function reasonOf(text: string, max = MAX_REASON): string {
  const line = (text.split('\n').map(oneLine).find((each) => each !== '') ?? 'no reason given').replace(/\.+$/u, '');
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

// The tests run on this machine: why, thrown out of the try.
class Here extends Error {}

// The reviewed change as a commit in the checkout, under the workspace's Git lock: tree on parent,
// the tree and the parent of the commit the factory will make (src/mr.ts); only its message, identity
// and date (the merge check's) differ. Unsigned, without automatic gc or maintenance, bounded by the
// merge check's Git bound and stopped by the run's cancellation; no ref points to it. Throws why it
// could not.
export async function changeCommit(options: Pick<CheckWorktreeOptions, 'checkout' | 'gitLocked' | 'signal'>, tree: string, parent: string, message: string): Promise<string> {
  const args = ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', 'commit-tree', '--no-gpg-sign', tree, '-p', parent, '-m', message];
  const made = await options.gitLocked(() => runGit(options.checkout, args, 1024 * 1024, GIT_TIMEOUT_MS, MERGE_IDENTITY, undefined, options.signal));
  if (options.signal.aborted) {
    throw new Error('the run was cancelled');
  }
  const commit = made.stdout.toString('utf8').trim();
  if (made.code !== 0 || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(commit)) {
    throw new Error(`the change could not be made a commit: ${made.code === null ? `git commit-tree did not finish within ${durationText(GIT_TIMEOUT_MS)}` : made.code !== 0 ? gitFailure(args, made) : 'git commit-tree named no commit'}`);
  }
  return commit;
}

// The message of the change's commit, the same for a run on the merge and one on the worktree.
export const changeMessage = ({ ticket, iteration }: Pick<Job, 'ticket' | 'iteration'>): string => `tests of ${ticket}, iteration ${iteration}`;

// Runs the workspace's whole test on GitHub, or says why it does not. Never rejects, except when one of
// the step's events could not be written; the branch is deleted first then too.
export async function testsOnGithub(ports: GithubTestsPorts, run: GithubTestsRun, waits: Partial<GithubWaits> = {}): Promise<GithubTestsEnd> {
  return new GithubTry(ports, run, { ...GITHUB_WAITS, ...waits }).end();
}

class GithubTry {
  readonly #ports: GithubTestsPorts;
  readonly #run: GithubTestsRun;
  readonly #waits: GithubWaits;
  // The questions to GitHub, once the origin is known to be there.
  #runs: GithubRuns | undefined;
  // The temporary branch, once origin may have it: to be deleted at the end.
  #branch: string | undefined;
  // The run on GitHub, once it was seen (at: when).
  #started: { id: number; at: number; github: GithubRun } | undefined;
  // When the time limit of that run ends; undefined before it was seen, and once it is over.
  #deadline: number | undefined;
  // When GitHub last gave a usable answer after the push (at first: the push).
  #answered = 0;
  // The failure of an event's write, which the step gets.
  #untold: { error: unknown } | undefined;

  constructor(ports: GithubTestsPorts, run: GithubTestsRun, waits: GithubWaits) {
    this.#ports = ports;
    this.#run = run;
    this.#waits = waits;
  }

  async end(): Promise<GithubTestsEnd> {
    let end: GithubTestsEnd;
    try {
      end = { kind: 'ended', record: await this.#record() };
    } catch (error) {
      end = { kind: 'here', reason: reasonOf(messageOf(error)), ...(this.#started !== undefined ? { url: this.#started.github.url } : {}) };
    }
    if (this.#branch !== undefined) {
      await this.#drop(this.#branch);
    }
    if (this.#untold !== undefined) {
      throw this.#untold.error;
    }
    return this.#run.signal.aborted ? { kind: 'aborted' } : end;
  }

  // The try itself, up to the record; what ends it without one is thrown.
  async #record(): Promise<TestsRecord> {
    const { job, signal } = this.#run;
    const runs = (this.#runs = new GithubRuns(await this.#github()));
    const made = await this.#commits();
    const commit = made.at(-1)!;
    const branch = `sf-tests/${job.ticket}-${commit.slice(0, 12)}`;
    await this.#guard(made, branch);
    const left = await this.#leftovers(runs, branch, commit);
    // A second push of the same commit starts a new run, and GitHub goes on listing the old one.
    const old = left ? [] : (await runs.runs(WORKFLOW_FILE, commit, signal)).map(({ id }) => id);
    await this.#tell(this.#run.onWaiting());
    if (!left) {
      await this.#push(branch, commit);
    }
    const { over, at } = await this.#watch(runs, commit, old);
    return this.#judge(runs, over, at);
  }

  // The GitHub the origin is on, once nothing the step knows keeps the run here.
  async #github(): Promise<Extract<ForgeChoice, { ok: true }>> {
    const { job, workspace, hooks, tree } = this.#run;
    if (hooks) {
      throw new Here('the step has hooks, which run on this machine only');
    }
    const choice = chooseForge(await originUrl(workspace.workCheckout), this.#ports.settings.config.forge);
    if (choice.kind === 'gitlab') {
      throw new Here('the origin is not on github.com');
    }
    if (!choice.ok) {
      throw new Here(choice.reason);
    }
    if (tree === undefined || job.base_commit === null) {
      throw new Here('the tree of the change is not known');
    }
    if (job.builds_on !== null) {
      throw new Here('the change builds on another ticket');
    }
    return choice;
  }

  // The commits made here, the last one the commit to test: the change on the job's base, or the change
  // and its merge into the target (the HEAD of the merge's worktree). Refused when origin lacks one of
  // the commits below them, and when the change touches .github (it could change what the run does) or
  // has no workflow file.
  async #commits(): Promise<string[]> {
    const { job, workspace: { name, workCheckout: checkout }, cwd, merged, tree, signal } = this.#run;
    let made: string[];
    if (merged === undefined) {
      made = [await changeCommit({ checkout, signal, gitLocked: (work) => this.#gitLock().gitLocked(name, work) }, tree!, job.base_commit!, changeMessage(job))];
    } else {
      made = (await this.#git(cwd, ['rev-parse', '--verify', 'HEAD^2^{commit}'])).concat(await this.#git(cwd, ['rev-parse', '--verify', 'HEAD^{commit}']));
    }
    const commit = made.at(-1)!;
    if ((await commitsToCheck(checkout, { rev: commit, remote: 'origin', history: false })).some((each) => !made.includes(each))) {
      throw new Here('the change stands on a commit that origin does not have');
    }
    const entry = async (at: string, path: string): Promise<string> => (await this.#git(checkout, ['ls-tree', '--full-tree', at, '--', path])).join('\n');
    if ((await entry(commit, '.github')) !== (await entry(merged?.commit ?? job.base_commit!, '.github'))) {
      throw new Here('the change touches .github');
    }
    if (!/^100\d{3} blob /u.test(await entry(commit, WORKFLOW_PATH))) {
      throw new Here(`the change has no ${WORKFLOW_PATH}`);
    }
    return made;
  }

  // The lines a Git command of the checks prints.
  async #git(cwd: string, args: string[]): Promise<string[]> {
    const result = await runGit(cwd, args, 1024 * 1024, GIT_TIMEOUT_MS, {}, undefined, this.#run.signal);
    if (result.code !== 0) {
      throw new Here(gitFailure(args, result));
    }
    return result.stdout.toString('utf8').split('\n').filter((line) => line !== '');
  }

  // The guard reads what a push would publish: the commits made here, named by the try itself (a leftover
  // tracking reference would hide them from commitsToCheck), and the branch's name.
  async #guard(made: readonly string[], branch: string): Promise<void> {
    const { job, workspace } = this.#run;
    const refused = (message: string): Here => new Here(`the guard refuses the push: ${message}`);
    let found: string | undefined;
    try {
      const { terms, guarded } = await guardTermsOf(this.#ports.settings, workspace);
      if (guarded) {
        await refuseGuardedLfs(workspace.workCheckout, job.base, made.at(-1)!);
      }
      const hits = [...(await scanCommits(workspace.workCheckout, made, terms)), ...scanBranch(branch, terms)];
      found = hits.length > 0 ? guardMessage(hits, terms) : undefined;
    } catch (error) {
      throw refused(messageOf(error));
    }
    if (found !== undefined) {
      throw refused(found);
    }
  }

  // Whether origin has the branch of this very commit already, left by a killed runner. The ticket's
  // other temporary branches are deleted (the name's end tells them from those of <ticket>-2).
  async #leftovers(runs: GithubRuns, branch: string, commit: string): Promise<boolean> {
    const { job: { ticket }, signal } = this.#run;
    const prefix = `sf-tests/${ticket}-`;
    const mine = (await runs.branches(prefix, signal)).filter(({ name }) => name.startsWith(prefix) && /^[0-9a-f]{12}$/u.test(name.slice(prefix.length)));
    const left = mine.some((each) => each.name === branch && each.commit === commit);
    if (left) {
      this.#branch = branch;
    }
    for (const { name } of mine) {
      if (!(left && name === branch) && !signal.aborted) {
        await this.#drop(name, signal);
      }
    }
    return left;
  }

  // From the moment the push may begin, origin may have the branch. No tag and no
  // submodule goes with it: the guard has not read them, and #drop would leave them there. An abort waits
  // for a push under way.
  async #push(branch: string, commit: string): Promise<void> {
    const { job, workspace: { name, workCheckout: checkout } } = this.#run;
    const failure = await this.#gitLock().gitLocked(name, () => {
      this.#branch = branch;
      return pushBranch(checkout, branch, job.base, commit, { alone: true });
    });
    if (failure !== undefined) {
      throw new Here(failure.message);
    }
  }

  // The commit's run once it is over, and the moment it was seen so: the newest that is not among old.
  // The run's own time limit counts from the moment it is first seen, and an answer after it counts for
  // nothing. A newer run that appears meanwhile (the branch was pushed more than once) is a start of its own.
  async #watch(runs: GithubRuns, commit: string, old: readonly number[]): Promise<{ over: WorkflowRun; at: number }> {
    const { timeoutMs, onStarted } = this.#run;
    const since = (this.#answered = Date.now());
    for (;;) {
      const run = await this.#ask(async (signal) => {
        const newest = (await runs.runs(WORKFLOW_FILE, commit, signal)).find(({ id }) => !old.includes(id));
        if (this.#started !== undefined && (newest === undefined || newest.id < this.#started.id)) {
          throw new Error('the run is no longer listed');
        }
        return newest;
      });
      this.#inTime();
      const at = Date.now();
      if (run === undefined) {
        if (at - since >= this.#waits.noRun) {
          throw new Here(`GitHub started no run within ${durationText(this.#waits.noRun)}`);
        }
      } else {
        if (run.id !== this.#started?.id) {
          const github = { url: run.url, commit };
          this.#started = { id: run.id, at, github };
          this.#deadline = at + timeoutMs;
          await this.#tell(onStarted(at, github));
        }
        if (run.status === 'completed') {
          this.#deadline = undefined;
          return { over: run, at };
        }
        if (run.status !== 'in_progress' && at - since >= this.#waits.noMachine) {
          throw new Here(`GitHub gave the run no machine within ${durationText(this.#waits.noMachine)}`);
        }
      }
      await this.#pause();
    }
  }

  // Ends the try once the time limit of the run is over and the run was not seen over within it.
  #inTime(): void {
    if (this.#deadline !== undefined && Date.now() >= this.#deadline) {
      throw new Here(`the run was not over within ${durationText(this.#run.timeoutMs)}`);
    }
  }

  // What the run says, by its jobs: the record of a pass (the run and every job of it ended with
  // success) or of a failure (a job failed at a step of the workflow's own); anything else is thrown.
  async #judge(runs: GithubRuns, over: WorkflowRun, at: number): Promise<TestsRecord> {
    const { total, jobs } = await this.#ask(async (signal) => {
      const answer = await runs.jobs(over.id, signal);
      const open = answer.jobs.find(({ conclusion }) => conclusion === null);
      if (answer.total <= PAGE_SIZE && open !== undefined) {
        throw new Error(`${shortName(open.name)} has no end yet`);
      }
      return answer;
    });
    if (total > PAGE_SIZE) {
      throw new Here(`the run has more than ${PAGE_SIZE} jobs`);
    }
    const failed = jobs.flatMap((job) => {
      const step = job.conclusion === 'failure' ? job.steps.find(({ name, conclusion }) => conclusion === 'failure' && isOwnStep(name)) : undefined;
      return step === undefined ? [] : [{ job, step: shortName(step.name) }];
    });
    if (failed.length > 0) {
      const logs: FailedJob[] = [];
      for (const { job, step } of failed) {
        logs.push({ name: shortName(job.name), step, ...failedPart(await this.#ask((signal) => runs.log(job.id, signal))) });
      }
      return this.#ended(at, over.url, { exit_code: 1, outcome: 'failed', ...failureOutput(logs) }, namesOf(logs.map(({ name }) => name)));
    }
    const other = jobs.find(({ conclusion }) => conclusion !== 'success');
    if (other !== undefined) {
      throw new Here(noResult(other));
    }
    if (over.conclusion !== 'success' || jobs.length === 0) {
      throw new Here(`the run ended as ${shortName(over.conclusion ?? 'nothing')}, and no job says why`);
    }
    const lines = jobs.map((job) => `${shortName(job.name)}: passed in ${durationText(job.ms ?? 0)}`);
    return this.#ended(at, over.url, { exit_code: 0, outcome: 'passed', output: [...lines, over.url, ''].join('\n'), output_truncated: false });
  }

  #ended(at: number, url: string, end: Pick<TestsRecord, 'exit_code' | 'outcome' | 'output' | 'output_truncated'>, failed?: string): TestsRecord {
    const { at: from, github: { commit } } = this.#started!;
    return {
      command: this.#run.command, started_at: new Date(from).toISOString(), ended_at: new Date(at).toISOString(), duration_ms: at - from,
      timed_out: false, ...end, github: { url, commit, ...(failed !== undefined ? { failed } : {}) },
    };
  }

  // A question after the push, asked again until it is answered. The try ends once there was no usable
  // answer for too long (noAnswer, since the last one): that moment cuts the wait and the question under
  // way (its signal) short, and an answer after it counts for nothing.
  async #ask<T>(question: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const { signal } = this.#run;
    const until = this.#answered + this.#waits.noAnswer;
    let last = 'GitHub did not answer in time';
    for (let left = until - Date.now(); left > 0; left = until - Date.now()) {
      const late = AbortSignal.timeout(left);
      try {
        const answer = await question(AbortSignal.any([signal, late]));
        const at = Date.now();
        if (at < until) {
          this.#answered = at;
          return answer;
        }
      } catch (error) {
        if (signal.aborted) {
          throw error;
        }
        // The failure of a question that was cut short says only that it was.
        last = late.aborted ? last : messageOf(error);
      }
      await this.#pause(until);
    }
    throw new Here(`no usable answer from GitHub for ${durationText(this.#waits.noAnswer)} (${reasonOf(last, MAX_REASON - 60)})`);
  }

  // The wait before the next question, no longer than until and the run's time limit, which may end the
  // try here.
  async #pause(until = Infinity): Promise<void> {
    const left = Math.max(Math.min(until, this.#deadline ?? Infinity) - Date.now(), 0);
    if (!(await pause(Math.min(this.#waits.ask, left), this.#run.signal))) {
      throw new Error('the run was cancelled');
    }
    this.#inTime();
  }

  // An event of the step: its failure ends the try and is the step's to handle (end).
  async #tell(written: Promise<void>): Promise<void> {
    try {
      await written;
    } catch (error) {
      this.#untold = { error };
      throw error;
    }
  }

  #gitLock(): Pick<LockPort, 'gitLocked'> {
    return gitLockWithin(this.#ports.locks, { waitMs: this.#ports.gitLockWaitMs ?? GIT_LOCK_WAIT_MS, signal: this.#run.signal });
  }

  // Deletes a temporary branch: on GitHub, then its tracking reference in the checkout, each within its
  // own time, so that both are over before a stopping runner is killed. The run's signal ends neither
  // unless it is given (another try's branch). A failure is logged and changes nothing.
  async #drop(branch: string, signal?: AbortSignal): Promise<void> {
    const { job, workspace: { name, workCheckout: checkout } } = this.#run;
    const { deleteBranch, deleteRef } = this.#waits;
    const failed = (what: string, error: unknown): void => console.error(`${name}/${job.ticket}: ${what} could not be deleted: ${messageOf(error)}`);
    const within = AbortSignal.timeout(deleteBranch);
    try {
      await this.#runs!.deleteBranch(branch, signal === undefined ? within : AbortSignal.any([signal, within]));
    } catch (error) {
      failed(`the temporary branch ${branch} on GitHub`, within.aborted ? new FactoryError('mr_host_unreachable', `GitHub did not answer within ${durationText(deleteBranch)}`) : error);
    }
    const args = ['update-ref', '-d', `refs/remotes/origin/${branch}`];
    const until = Date.now() + deleteRef;
    try {
      const result = await gitLockWithin(this.#ports.locks, { waitMs: deleteRef, signal }).gitLocked(name, () => runGit(checkout, args, 1024 * 1024, Math.max(until - Date.now(), 1)));
      if (result.code !== 0) {
        throw new Error(result.code === null ? `git update-ref did not finish within ${durationText(deleteRef)}` : gitFailure(args, result));
      }
    } catch (error) {
      failed(`the tracking reference of ${branch}`, error);
    }
  }
}

// A job's or a step's name as GitHub gives it: one line, at most MAX_NAME characters.
function shortName(name: string): string {
  const line = [...oneLine(name)];
  return line.length > MAX_NAME ? `${line.slice(0, MAX_NAME - 1).join('')}…` : line.join('');
}

// Names as a list: "A", "A and B", "A, B and C"; of more than MAX_NAMED the first ones "and 3 more".
function namesOf(names: readonly string[]): string {
  const shown = names.length > MAX_NAMED ? [...names.slice(0, MAX_NAMED), `${names.length - MAX_NAMED} more`] : names;
  return shown.length < 2 ? shown.join('') : `${shown.slice(0, -1).join(', ')} and ${shown.at(-1)!}`;
}

// Whether a step is the workflow's own, whose failure is the change's: not one that prepares the
// machine (the workflow file names those "Set up ..."), nor one of GitHub's ("Set up job", "Post ...",
// "Complete job"). The space after Post tells GitHub's from a step such as "Postgres tests".
const isOwnStep = (name: string): boolean => !name.startsWith('Set up') && !name.startsWith('Post ') && name !== 'Complete job';

// Why a job without success and without a failed step of the workflow's own gives no result.
function noResult({ name, conclusion, steps }: RunJob): string {
  if (conclusion !== 'failure') {
    return `${shortName(name)} ended as ${shortName(conclusion ?? 'nothing')}`;
  }
  const step = steps.find((each) => each.conclusion === 'failure');
  return step === undefined ? `${shortName(name)} failed without a failed step` : `${shortName(name)} failed at "${shortName(step.name)}"`;
}

interface FailedJob {
  name: string;
  step: string;
  // The failed step's part of the job's log; cut: its beginning is missing.
  text: string;
  cut: boolean;
}

// What GitHub puts before each line of a log: the time, and the byte-order mark before the first.
const LINE_START = /^\u{feff}?(?:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z ?)?/u;

// The failed step's part of a log's end: after the head of the last step that ran a command, and before
// the last line GitHub marks as an error. A mark that is missing leaves its side of the log whole.
function failedPart(log: { text: string; cut: boolean }): { text: string; cut: boolean } {
  const lines = log.text.split('\n').map((line) => line.replace(LINE_START, ''));
  const group = lines.findLastIndex((line) => line.startsWith('##[group]Run '));
  const head = group < 0 ? -1 : lines.findIndex((line, index) => index > group && line.startsWith('##[endgroup]'));
  const error = lines.findLastIndex((line) => line.startsWith('##[error]'));
  return { text: lines.slice(head + 1, error > head ? error : undefined).join('\n').replace(/\n+$/u, ''), cut: head < 0 && log.cut };
}

// The output of a failure: one block per text (jobs with the same text at the same step share it), its
// heading and its last lines. Together the blocks fit what a Fix section quotes (FIX_TAIL_LINES,
// FIX_TAIL_BYTES), each with an equal share of it. When their shares would be too small for a heading
// and some text (MIN_TEXT_BYTES), only the first blocks are there, and a last line counts the other jobs.
function failureOutput(jobs: readonly FailedJob[]): Pick<TestsRecord, 'output' | 'output_truncated'> {
  const blocks = new Map<string, FailedJob[]>();
  for (const job of jobs) {
    const key = JSON.stringify([job.step, job.text]);
    blocks.set(key, [...(blocks.get(key) ?? []), job]);
  }
  const all = [...blocks.values()].map((same) => {
    const heading = `${namesOf(same.map(({ name }) => name))}, step ${same[0]!.step}:`;
    // The line ends of the heading and of the empty line after the block count too.
    return { heading, room: Buffer.byteLength(heading, 'utf8') + 2, text: same[0]!.text, jobs: same.length };
  });
  // The shares of count blocks, without the last line about the others.
  const shares = (count: number): { lines: number; bytes: number } => {
    const [lines, bytes] = count === all.length ? [0, 0] : [1, OTHERS_BYTES];
    return { lines: Math.floor((FIX_TAIL_LINES - lines) / count) - 2, bytes: Math.floor((FIX_TAIL_BYTES - bytes) / count) };
  };
  const fits = (count: number): boolean => {
    const { lines, bytes } = shares(count);
    return lines >= 1 && all.slice(0, count).every(({ room }) => bytes >= room + MIN_TEXT_BYTES);
  };
  let count = all.length;
  while (count > 1 && !fits(count)) {
    count -= 1;
  }
  const { lines, bytes } = shares(count);
  const others = all.slice(count).reduce((sum, block) => sum + block.jobs, 0);
  let cut = others > 0 || jobs.some((job) => job.cut);
  const parts = all.slice(0, count).map(({ heading, room, text }) => {
    const kept = lastLines(text, lines, bytes - room);
    cut ||= kept !== text;
    return `${heading}\n${kept}`;
  });
  return { output: `${[...parts, ...(others > 0 ? [othersLine(others)] : [])].join('\n\n')}\n`, output_truncated: cut };
}

// The least bytes of text a block is worth its heading for.
const MIN_TEXT_BYTES = 80;
// The last line of an output without the blocks of count failed jobs, and the most bytes it takes.
const othersLine = (count: number): string => `${count} more failed ${count === 1 ? 'job is' : 'jobs are'} not shown here.`;
const OTHERS_BYTES = 80;
