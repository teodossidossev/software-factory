// The last review after a clean round (ReviewsPart's): one read-only session per clean iteration
// (src/last-review.ts) that starts as MR preparation starts and runs beside the test step and the
// MR text turn, in a slot of its own (the test step aborts the job's running review). An MR
// preparation that started none (an Accept over a stop, a Retry) starts it when its MR text turn
// ends (holds); so does one of a dashboard change, whose run waits for the iteration's published
// screenshots and reads them as its images. A failed session (an error, no output, the time limit) runs once more with the same
// input; the end of the last one, under the lock, writes iterations/NNN/last-review.json and the
// last_review event, and lets an MR preparation that waited for it go on (holds). Whether the job has
// a last review, and what it follows, is lastReviewSkills' answer (src/skills.ts): the list its claim
// recorded for the step, else the workspace's last_review_skill. A commit waits for a successful run:
// where the job has a last review, an MR preparation whose iteration has none stops the job
// (lastReviewStop, last_review_failed) and its Retry runs it again. A quick fix and the move of a part
// on the classic engine (its conflict turn too) run none. A cancelled run (abort, reset,
// stop(), a newer iteration's run) is not run again and leaves no classic trace. Each session
// that ran, cancelled or not, has its unified result written once (#recordSession, or #ended for the
// last session of a run that still counts), and the runs and those results still under way keep the
// runner (running) and stop() (stopAll) waiting.
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { VerifiedImage } from '../attachments.js';
import { screenshotsReady } from '../dashboard-screenshots.js';
import { FactoryError } from '../errors.js';
import { dashboardEvidence } from '../review-results.js';
import { type Job, type JobStore, now } from '../jobs.js';
import { copySkill, LAST_REVIEW_TIMEOUT_MS, LAST_REVIEWER, lastReviewComments, type LastReviewOutput, lastReviewPrompt, type LastReviewRecord, runLastReview, skillMethod, type SkillCopy, skillsMethod } from '../last-review.js';
import { Redactor } from '../redact.js';
import type { StructuredOutcome } from '../review.js';
import { pathDenials } from '../sandbox-denials.js';
import { factoryTokens } from '../secrets.js';
import { lastReviewHasSkill, type LastReviewSkills, lastReviewSkills } from '../skills.js';
import { TASK_DIR } from '../task-file.js';
import type { JobStorePort, LivePort, LockPort, RunnerPort, SettingsPort, StopPort } from './ports.js';
import { messagesUpTo } from './review-attempt-input.js';
import { type ClaudeSettings, recordLastReview } from './review-result-hooks.js';
import { launchModel } from './workflow-step-model.js';
import { publishHold } from './agent-holds.js';
import { agentLaunchFor } from './workflow-agent-launch.js';
import { admittedLaunch } from './workflow-stock-launch.js';
import { type EngineSelector, jobEngine, runEngine } from './workflow-dispatch.js';
import { exists } from './shared.js';

// What LastReviewStep uses: ReviewsPart's ports.
export interface LastReviewStepPorts {
  store: JobStorePort;
  locks: LockPort;
  sessions: LivePort;
  runner: RunnerPort;
  settings: SettingsPort;
  stop: StopPort;
}

// The outcome of one run (runLastReview's).
export type LastReviewOutcome = StructuredOutcome<LastReviewOutput> & { timedOut: boolean };

// One session of a run as its end records it; settings: the model and effort it was launched with (no effort: it failed before it was given one).
interface LastReviewSession { skill: SkillCopy | null; outcome: LastReviewOutcome; settings: ClaudeSettings }

// A run of the job's last review: the iteration it reads, what cancels it, and the MR
// preparation that waits for its end (holds).
interface LastReviewRun {
  iteration: number;
  controller: AbortController;
  held?: (job: Job) => Promise<void>;
}

// The record of a run: its comments (lastReviewComments) with the skill's copy, or its error (the
// time limit's own sentence when it timed out). A success comes with the copy (the session runs only
// after it), or with null for a run by the step's list or by pinned skills, which makes none.
export function lastReviewRecord(outcome: LastReviewOutcome, skill: SkillCopy | null): LastReviewRecord {
  const times = { started_at: outcome.startedAt, ended_at: outcome.endedAt };
  if (outcome.ok) {
    return { reviewer: LAST_REVIEWER, ...lastReviewComments(outcome.output), skill, cost_usd: outcome.costUsd, model: outcome.model, ...times };
  }
  const error = outcome.timedOut ? `The last review timed out after ${LAST_REVIEW_TIMEOUT_MS / 60_000} minutes.` : outcome.message;
  return { reviewer: LAST_REVIEWER, error, timed_out: outcome.timedOut, skill, ...times };
}

const keyOf = (job: Job): string => `${job.workspace}/${job.ticket}`;

// Whether dispatch runs the job on the workflow engine (the engine selector dispatch itself uses,
// select, by default the claim's: classic once pinned): its last review is dispatch's
// (workflow-dispatch-steps.ts's last_review step), never launched or required early.
const workflowRun = (job: Job, select: EngineSelector = jobEngine): boolean => runEngine(select, job) === 'workflow';

// The stop of a classic run's MR preparation before its commit (mrIdle): the message of
// last_review_failed when the job has a last review (follows: lastReviewSkills' answer), the job is
// no quick fix, no conflict turn ended (mr_conflict_turn: the move of a part, which runs no last
// review, or a preparation whose commit passed this check) and its iteration has no successful last
// review (a failed record, none, or one that cannot be read); undefined when the commit may go on. The way out of a failed one is where the job's skill comes from: the step's list in the workflow
// file, which a job keeps until a Restart, or last_review_skill. A workflow run: undefined, dispatch's
// last_review step passes only on a review that ran and passed.
export async function lastReviewStop(jobs: JobStore, job: Job, follows: LastReviewSkills | undefined, select?: EngineSelector): Promise<string | undefined> {
  if (follows === undefined || job.quick_fix !== undefined || job.mr_conflict_turn || workflowRun(job, select)) {
    return undefined;
  }
  const record = await jobs.readLastReview(job.workspace, job.ticket, job.iteration).catch((error: unknown) => (console.error(error), undefined));
  if (record !== undefined && 'comments' in record) {
    return undefined;
  }
  if (record === undefined) {
    return `The last review of iteration ${job.iteration} did not run. The MR was not prepared. Retry runs it with the MR preparation.`;
  }
  const listed = 'skills' in follows;
  const error = listed && !record.error.endsWith('.') ? `${record.error}.` : record.error;
  const without = listed ? 'turn the step last_review off in the workflow file, then restart the job and keep its files' : 'remove last_review_skill from the workspace in workspaces.json, then Retry';
  return `The last review of iteration ${job.iteration} failed after one retry: ${error} The MR was not prepared. Retry runs it again with the MR preparation; to go on without it, ${without}.`.slice(0, 1000);
}

// The message of mr_failed when dispatch reached the last review and no run started. skill: whether the
// job has one to follow (src/skills.ts's lastReviewHasSkill); without one a Retry alone cannot
// help, and the message says where to name it.
export const lastReviewNotStarted = (iteration: number, skill: boolean): string => `The last review of iteration ${iteration} could not start${skill
  ? '. Retry prepares the MR again.' : ': the job has no skill for it. Name one in steps.last_review.skills of the workflow file, then restart the job and keep its files.'}`;

// Removes the iteration's last-review.json (the Retry of last_review_failed), so its MR preparation
// runs the last review again.
export function removeLastReview(jobs: JobStore, job: Job): Promise<void> {
  return rm(join(jobs.iterationDir(job.workspace, job.ticket, job.iteration), 'last-review.json'), { force: true });
}

export class LastReviewStep {
  readonly #ports: LastReviewStepPorts;
  readonly #store: JobStorePort;
  // The runs under way, by "<workspace>/<ticket>": at most one per job.
  readonly #runs = new Map<string, LastReviewRun>();
  // Every run still under way to its last session's result, cancelled and replaced ones too.
  readonly #pending = new Set<Promise<void>>();

  constructor(ports: LastReviewStepPorts) {
    this.#ports = ports;
    this.#store = ports.store;
  }

  // Starts the last review of the job's iteration, once per iteration: nothing when the runner
  // stops, the job has no worktree, a run of this iteration is under way or ended (its
  // last-review.json), or the job has no last review (lastReviewSkills, with the registry as it is now).
  // A run of an earlier iteration is replaced. It runs outside the lock; its end applies under it
  // (#ended). afterText: called once the MR text turn ended (holds). reached: the start of the
  // last_review attempt dispatch began once its own evaluation found the step eligible (the mr_text
  // boundary's wait): a workflow run starts only then, and only when no record of a review that
  // started since is there (an earlier attempt's record is replaced); a pin-bearing one whatever
  // lastReviewSkills says, a pinless one only with its answer (without, nothing starts and MR
  // preparation stops: lastReviewNotStarted). A classic run starts early, with that answer. Only under
  // the lock, in the runner.
  async start(job: Job, afterText = false, reached?: string): Promise<void> {
    const { runner, stop, settings } = this.#ports;
    runner.runnerJob();
    if (stop.isStopping() || job.worktree === null) {
      return;
    }
    const key = keyOf(job);
    const earlier = this.#runs.get(key);
    if (earlier?.iteration === job.iteration) {
      return;
    }
    // A record that cannot be read is no run: the new run's record replaces it.
    const record = await this.#store.jobs.readLastReview(job.workspace, job.ticket, job.iteration).catch((error: unknown) => (console.error(error), undefined));
    const workflow = workflowRun(job, settings.engine);
    if (record !== undefined && !(workflow && reached !== undefined && record.started_at < reached)) {
      return;
    }
    // A workspace that cannot be resolved counts as one without a last review.
    const workspace = await settings.resolve(job.workspace).catch(() => undefined);
    if (workspace === undefined || (workflow && reached === undefined)) {
      return;
    }
    const follows = await lastReviewSkills(settings.config.stateDir, this.#store.jobs.eventsPath(job.workspace, job.ticket), workspace.lastReviewSkill);
    if (workflow ? !(await lastReviewHasSkill(follows, this.#store.jobs.dir(job.workspace, job.ticket))) : follows === undefined) {
      return;
    }
    // A dashboard change waits for this preparation's screenshots (an older capture of the iteration may be
    // replaced): the run starts only when the MR text turn ends (holds, afterText), which follows the capture,
    // and only with a complete one. An iteration whose files cannot be read waits too.
    const shots = await screenshotsReady(this.#store.jobs, job, workspace).catch((error: unknown) => (console.error(error), undefined));
    if (shots === undefined || (shots.eligible && (!afterText || shots.capture === undefined))) {
      return;
    }
    // The run of an earlier iteration is replaced: cancelled, it leaves no classic trace.
    earlier?.controller.abort();
    const run: LastReviewRun = { iteration: job.iteration, controller: new AbortController() };
    this.#runs.set(key, run);
    const pending: Promise<void> = this.#run(job, run, follows, workspace.workCheckout)
      .catch((error: unknown) => console.error(error))
      .finally(() => this.#pending.delete(pending));
    this.#pending.add(pending);
  }

  // Whether an MR preparation of the job has to wait for its iteration's last review: true while a
  // run of job.iteration is under way, which then calls resume, under the lock, at its end. With
  // startRun (its MR text turn ended ok, with no conflict turn and no rebase in progress), a job that
  // is no quick fix first starts the run its preparation did not (an Accept over a stop, a Retry), as
  // start does: only when the iteration has no record of one, or one that cannot be read; reached: as
  // start's (dispatch's last_review attempt's start). Only under the lock, in the runner.
  async holds(job: Job, resume: (job: Job) => Promise<void>, startRun: boolean, reached?: string): Promise<boolean> {
    if (startRun && job.quick_fix === undefined) {
      await this.start(job, true, reached);
    }
    const run = this.#runs.get(keyOf(job));
    if (run === undefined || run.iteration !== job.iteration) {
      return false;
    }
    run.held = resume;
    return true;
  }

  // Whether a run is under way, or a cancelled or replaced one has not written its last session's
  // result yet (the runner stays while one is).
  running(): boolean {
    return this.#runs.size > 0 || this.#pending.size > 0;
  }

  // Cancels every run (stop()): their end is never applied, and no MR preparation they held goes on.
  // Resolves once every run, a replaced one too, has written its sessions' results; it takes the
  // lock for them, so it is awaited outside it.
  async stopAll(): Promise<void> {
    for (const run of this.#runs.values()) {
      run.controller.abort();
    }
    this.#runs.clear();
    await Promise.all([...this.#pending]);
  }

  // The job's copy of the workspace's last_review_skill (source): the one it has, else a new one (a
  // folder its runner left without last-review-skill.json is removed first).
  async #skill(job: Job, source: string): Promise<SkillCopy> {
    const { workspace, ticket } = job;
    const dir = this.#store.jobs.lastReviewSkillDir(workspace, ticket);
    const copy = await this.#store.jobs.readLastReviewSkill(workspace, ticket);
    if (copy !== undefined && (await exists(dir))) {
      return copy;
    }
    await rm(dir, { recursive: true, force: true });
    const made = await copySkill(source, dir);
    await this.#store.jobs.writeLastReviewSkill(workspace, ticket, made);
    return made;
  }

  // The run: a session (#session); a failed one runs once more with the same input, once its
  // sandbox's leftovers are gone, unless the run was cancelled. The first failure goes to the runner
  // log and its session's unified result (#recordSession) only; the last session's outcome applies
  // under the lock (#ended). follows: what the job's last review follows (undefined only for a
  // pin-bearing run).
  async #run(job: Job, run: LastReviewRun, follows: LastReviewSkills | undefined, checkout: string): Promise<void> {
    const redactor = new Redactor({ cwd: job.worktree!, secrets: await factoryTokens(this.#ports.settings.config) });
    if (!(await this.#admitted(job, run))) {
      return;
    }
    let ended = await this.#session(job, run, follows, checkout, redactor);
    // A guarded launch's hold is never retried: it waits for the user.
    if (!ended.outcome.ok && !run.controller.signal.aborted && ended.outcome.hold === undefined) {
      const first = ended;
      await this.#ports.locks.locked(() => this.#recordSession(job, run, first));
      console.error(`${job.workspace}/${job.ticket}: the last review of iteration ${job.iteration} failed; it runs once more: ${ended.outcome.message}`);
      if (!(await this.#admitted(job, run))) {
        return;
      }
      ended = await this.#session(job, run, follows, checkout, redactor);
    }
    const last = ended;
    await this.#ports.locks.locked(() => this.#ended(job, run, last));
  }

  // The budget's final admission of a workflow job's session (src/execution/workflow-stock-launch.ts's
  // admittedLaunch: a retry's first session counted, its recorded reading): refused, the budget stop
  // published and the run let go; a classic job's always goes on.
  async #admitted(job: Job, run: LastReviewRun): Promise<boolean> {
    if (await admittedLaunch({ store: this.#store, locks: this.#ports.locks, settings: this.#ports.settings }, job, 'last_review')) {
      return true;
    }
    if (this.#runs.get(keyOf(job)) === run) {
      this.#runs.delete(keyOf(job));
    }
    return false;
  }

  // One session: the input (the factory's copy of the Task file, the iteration's Patch, the user's
  // messages up to that iteration, the method: of the listed skills in the job's snapshot, else of
  // last_review_skill's copy, made first), then the session (its step's model and the job's review turn cap on the
  // workflow engine, else the settings: workflow-step-model.ts; the review's settings, the job's path denials; no live
  // messages; as images only the iteration's dashboard screenshots, #screenshots).
  // Any error before the session ends is a failed one.
  // The output and a failure message are redacted; then the sandbox's leftovers go.
  async #session(job: Job, run: LastReviewRun, follows: LastReviewSkills | undefined, checkout: string, redactor: Redactor): Promise<LastReviewSession> {
    const { settings, sessions } = this.#ports;
    const { config } = settings;
    const { workspace, ticket, iteration } = job;
    const worktree = job.worktree!;
    let skill: SkillCopy | null = null;
    let outcome: LastReviewOutcome;
    let effort: ClaudeSettings['reviewEffort'];
    const { model, maxTurns } = await launchModel({ store: this.#store, settings }, job, 'last_review');
    try {
      // A workflow claim's guarded launch (workflow-agent-launch.ts); none on a classic claim. A pin-bearing one's
      // skills are its step's pinned ones: no review method. Only a run by last_review_skill makes a copy
      // (a success of any other records skill null).
      const launch = await agentLaunchFor({ store: this.#store, locks: this.#ports.locks, settings }, job, 'last_review');
      const pinned = launch.agentLaunch?.pinned;
      if (pinned === undefined && follows === undefined) {
        throw new Error('the job has no skill for it');
      }
      skill = pinned === undefined && follows !== undefined && 'key' in follows ? await this.#skill(job, follows.key) : null;
      const task = await this.#store.jobs.readReviewTask(workspace, ticket);
      if (task === undefined) {
        throw new Error(`the job has no copy of ${TASK_DIR}/${ticket}.md`);
      }
      const [{ patch }, meta, userMessages] = await Promise.all([
        this.#store.jobs.readIteration(workspace, ticket, iteration), this.#store.jobs.readMeta(workspace, ticket, iteration), messagesUpTo(this.#store.jobs, job),
      ]);
      const method = pinned !== undefined ? { pinned: pinned.skills.length }
        : follows !== undefined && 'skills' in follows ? await skillsMethod(follows.folder, follows.skills) : await skillMethod(this.#store.jobs.lastReviewSkillDir(workspace, ticket));
      // A workflow step's own effort (workflow-dispatch-steps.ts), else SF_REVIEW_EFFORT.
      effort = (await settings.steps?.override(job, 'last_review'))?.effort ?? config.reviewEffort;
      const images = await this.#screenshots(job);
      outcome = await runLastReview(lastReviewPrompt({ ticket, iteration, task, patch, patchTruncated: meta.patch_truncated, method, userMessages }), {
        cwd: worktree, claudePath: config.claudePath, sandbox: config.sandbox, model, effort, maxTurns, signal: run.controller.signal, images,
        pathDenials: (sessionTmp) => pathDenials({ session: 'job', workspace, checkout, worktree, stateDir: config.stateDir, worktreeRoot: config.worktreeRoot, sessionTmp }),
        ...launch,
      });
    } catch (error) {
      const at = now();
      const text = error instanceof Error ? error.message : String(error);
      const message = error instanceof FactoryError && error.code === 'last_review_skill' ? text : `The last review could not start: ${text}`;
      outcome = { ok: false, message: message.slice(0, 1000), model: null, startedAt: at, endedAt: at, timedOut: false };
    }
    outcome = outcome.ok ? { ...outcome, output: redactor.output(outcome.output) } : { ...outcome, message: redactor.failure(outcome.message) };
    await sessions.afterSession(job).catch((error: unknown) => console.error(error));
    return { skill, outcome, settings: { reviewModel: model, reviewEffort: effort } };
  }

  // The iteration's dashboard screenshots as the session's images, verified (verifiedScreenshots),
  // each with its page and theme as its alt text; none for an iteration without a dashboard change.
  // Throws when a dashboard change has no complete capture: the session fails, it never runs blind.
  async #screenshots(job: Job): Promise<VerifiedImage[]> {
    const registry = await this.#ports.settings.resolve(job.workspace).catch(() => undefined);
    const shots = await screenshotsReady(this.#store.jobs, job, { name: job.workspace, product: registry?.product });
    if (shots.eligible && shots.capture === undefined) {
      throw new Error(`the dashboard screenshots of iteration ${job.iteration} are missing`);
    }
    return (shots.capture?.shots ?? []).map((shot, index) => ({ name: dashboardEvidence(index + 1), alt: shot.label, type: 'image/png', data: shot.png }));
  }

  // The unified result of one session of a run that is not the end of a counting run (#ended): a
  // first session that failed and runs once more, or any session of a run cancelled or replaced
  // (then as cancelled, and only when its session was launched: a cancel before that leaves none).
  // Written only for the job that started the run (its created_at), into the run's iteration's
  // directory as it is; nothing else of it is written. Only under the lock, as #ended.
  async #recordSession(started: Job, run: LastReviewRun, { outcome, settings }: LastReviewSession): Promise<void> {
    const cancelled = this.#runs.get(keyOf(started)) !== run || run.controller.signal.aborted;
    if (cancelled && outcome.usage === undefined) {
      return;
    }
    const job = await this.#store.jobs.read(started.workspace, started.ticket).catch((error: unknown) => void console.error(error));
    if (job !== undefined && job.created_at === started.created_at) {
      await recordLastReview(this.#store.jobs, job, run.iteration, outcome, settings, cancelled);
    }
  }

  // The end of a run. A cancelled one leaves only its session's unified result (#recordSession);
  // one of a job that is gone or another leaves no trace. Otherwise the last session's unified
  // result, the iteration's last-review.json and the last_review event are written (ignored: the
  // job is past the run's iteration); then an MR preparation it held goes on, when the job is still
  // preparing_mr at the run's iteration, with the job as it is now.
  async #ended(started: Job, run: LastReviewRun, session: LastReviewSession): Promise<void> {
    const { skill, outcome, settings } = session;
    const { workspace, ticket } = started;
    const key = keyOf(started);
    if (this.#runs.get(key) !== run || run.controller.signal.aborted) {
      await this.#recordSession(started, run, session);
      return;
    }
    this.#runs.delete(key);
    const job = await this.#store.jobs.read(workspace, ticket);
    if (job === undefined || job.created_at !== started.created_at) {
      return;
    }
    // A guarded launch's hold: no record, no last-review.json, no event; MR preparation at the run's
    // iteration stops with the hold instead of going on (agent-holds.ts).
    if (!outcome.ok && outcome.hold !== undefined) {
      const preparing = job.state === 'preparing_mr' && job.iteration === run.iteration;
      const site = { action: 'mr_turn_end' as const };
      await (preparing ? publishHold({ store: this.#store, locks: this.#ports.locks, settings: this.#ports.settings }, job, outcome, site) : undefined);
      return;
    }
    // The publication that won is saved with a success (result_attempt): what the workflow binds for its triage.
    const published = await recordLastReview(this.#store.jobs, job, run.iteration, outcome, settings);
    try {
      const made = lastReviewRecord(outcome, skill);
      const record: LastReviewRecord = 'comments' in made && published !== undefined ? { ...made, result_attempt: published } : made;
      await this.#store.jobs.writeLastReview(workspace, ticket, run.iteration, record);
      await this.#store.jobs.appendEvent(workspace, ticket, {
        ts: now(), iteration: run.iteration, type: 'last_review', comments: 'comments' in record ? record.comments.length : 0,
        ...('error' in record ? { error: record.error } : {}), ...('error' in record && record.timed_out ? { timed_out: true as const } : {}),
        ...(job.iteration !== run.iteration ? { ignored: true as const } : {}),
      });
    } catch (error) {
      console.error(error);
    }
    if (run.held !== undefined && job.state === 'preparing_mr' && job.iteration === run.iteration) {
      // mrIdle stops the job itself on its own failures.
      await run.held(job).catch((error: unknown) => console.error(error));
    }
  }
}
