// The last review has its own slot when the workflow reaches it after MR text.
// Dashboard changes need a complete screenshot capture. A failed session can get one retry.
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
import { exists } from './shared.js';

export interface LastReviewStepPorts {
  store: JobStorePort;
  locks: LockPort;
  sessions: LivePort;
  runner: RunnerPort;
  settings: SettingsPort;
  stop: StopPort;
}

export type LastReviewOutcome = StructuredOutcome<LastReviewOutput> & { timedOut: boolean };

interface LastReviewSession { skill: SkillCopy | null; outcome: LastReviewOutcome; settings: ClaudeSettings }

interface LastReviewRun {
  iteration: number;
  controller: AbortController;
  held?: (job: Job) => Promise<void>;
}

// The skill field describes the copy of last_review_skill. Listed or pinned skills leave it null.
export function lastReviewRecord(outcome: LastReviewOutcome, skill: SkillCopy | null): LastReviewRecord {
  const times = { started_at: outcome.startedAt, ended_at: outcome.endedAt };
  if (outcome.ok) {
    return { reviewer: LAST_REVIEWER, ...lastReviewComments(outcome.output), skill, cost_usd: outcome.costUsd, model: outcome.model, ...times };
  }
  const error = outcome.timedOut ? `The last review timed out after ${LAST_REVIEW_TIMEOUT_MS / 60_000} minutes.` : outcome.message;
  return { reviewer: LAST_REVIEWER, error, timed_out: outcome.timedOut, skill, ...times };
}

const keyOf = (job: Job): string => `${job.workspace}/${job.ticket}`;

export const lastReviewNotStarted = (iteration: number, skill: boolean): string => `The last review of iteration ${iteration} could not start${skill
  ? '. Retry prepares the MR again.' : ': the job has no skill for it. Name one in steps.last_review.skills of the workflow file, then restart the job and keep its files.'}`;

// Clear the saved outcome so MR preparation can run the review again.
export function removeLastReview(jobs: JobStore, job: Job): Promise<void> {
  return rm(join(jobs.iterationDir(job.workspace, job.ticket, job.iteration), 'last-review.json'), { force: true });
}

export class LastReviewStep {
  readonly #ports: LastReviewStepPorts;
  readonly #store: JobStorePort;
  readonly #runs = new Map<string, LastReviewRun>();
  // Keep cancelled and replaced runs pending until their session records are settled.
  readonly #pending = new Set<Promise<void>>();

  constructor(ports: LastReviewStepPorts) {
    this.#ports = ports;
    this.#store = ports.store;
  }

  // Call under the runner lock. reached is the start time of the last_review attempt.
  // Keep a saved review that started at or after reached to avoid running it twice.
  async start(job: Job, reached: string | undefined): Promise<void> {
    const { runner, stop, settings } = this.#ports;
    runner.runnerJob();
    if (stop.isStopping() || job.worktree === null || reached === undefined) {
      return;
    }
    const key = keyOf(job);
    const earlier = this.#runs.get(key);
    if (earlier?.iteration === job.iteration) {
      return;
    }
    // An unreadable record can be replaced.
    const record = await this.#store.jobs.readLastReview(job.workspace, job.ticket, job.iteration).catch((error: unknown) => (console.error(error), undefined));
    if (record !== undefined && !(record.started_at < reached)) {
      return;
    }
    const workspace = await settings.resolve(job.workspace).catch(() => undefined);
    if (workspace === undefined) {
      return;
    }
    const follows = await lastReviewSkills(settings.config.stateDir, this.#store.jobs.eventsPath(job.workspace, job.ticket), workspace.lastReviewSkill);
    if (!(await lastReviewHasSkill(follows, this.#store.jobs.dir(job.workspace, job.ticket)))) {
      return;
    }
    // Require a complete capture before launching a dashboard review.
    const shots = await screenshotsReady(this.#store.jobs, job, workspace).catch((error: unknown) => (console.error(error), undefined));
    if (shots === undefined || (shots.eligible && shots.capture === undefined)) {
      return;
    }
    earlier?.controller.abort();
    const run: LastReviewRun = { iteration: job.iteration, controller: new AbortController() };
    this.#runs.set(key, run);
    const pending: Promise<void> = this.#run(job, run, follows, workspace.workCheckout)
      .catch((error: unknown) => console.error(error))
      .finally(() => this.#pending.delete(pending));
    this.#pending.add(pending);
  }

  // Call under the runner lock. If true, wait for the review to resume MR preparation.
  async holds(job: Job, resume: (job: Job) => Promise<void>, startRun: boolean, reached?: string): Promise<boolean> {
    if (startRun && job.quick_fix === undefined) {
      await this.start(job, reached);
    }
    const run = this.#runs.get(keyOf(job));
    if (run === undefined || run.iteration !== job.iteration) {
      return false;
    }
    run.held = resume;
    return true;
  }

  running(): boolean {
    return this.#runs.size > 0 || this.#pending.size > 0;
  }

  // Await outside the lock so cancelled runs can finish recording their sessions.
  async stopAll(): Promise<void> {
    for (const run of this.#runs.values()) {
      run.controller.abort();
    }
    this.#runs.clear();
    await Promise.all([...this.#pending]);
  }

  // A crash between copying and saving last-review-skill.json leaves a folder to replace.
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

  async #run(job: Job, run: LastReviewRun, follows: LastReviewSkills | undefined, checkout: string): Promise<void> {
    const redactor = new Redactor({ cwd: job.worktree!, secrets: await factoryTokens(this.#ports.settings.config) });
    if (!(await this.#admitted(job, run))) {
      return;
    }
    let ended = await this.#session(job, run, follows, checkout, redactor);
    // A launch hold needs user action.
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

  // On retry, budget admission counts the failed session before allowing another.
  async #admitted(job: Job, run: LastReviewRun): Promise<boolean> {
    if (await admittedLaunch({ store: this.#store, locks: this.#ports.locks, settings: this.#ports.settings }, job, 'last_review')) {
      return true;
    }
    if (this.#runs.get(keyOf(job)) === run) {
      this.#runs.delete(keyOf(job));
    }
    return false;
  }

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

  // Check the capture again so a dashboard review cannot run blind.
  async #screenshots(job: Job): Promise<VerifiedImage[]> {
    const registry = await this.#ports.settings.resolve(job.workspace).catch(() => undefined);
    const shots = await screenshotsReady(this.#store.jobs, job, { name: job.workspace, product: registry?.product });
    if (shots.eligible && shots.capture === undefined) {
      throw new Error(`the dashboard screenshots of iteration ${job.iteration} are missing`);
    }
    return (shots.capture?.shots ?? []).map((shot, index) => ({ name: dashboardEvidence(index + 1), alt: shot.label, type: 'image/png', data: shot.png }));
  }

  // Call under the lock. A cancelled session needs a usage reading to leave a result.
  // Check the run identity before writing to a ticket that may have been restarted.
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

  // Check the run identity under the lock before publishing or resuming MR preparation.
  async #ended(started: Job, run: LastReviewRun, session: LastReviewSession): Promise<void> {
    const { skill, outcome, settings } = session;
    const { workspace, ticket } = started;
    const key = keyOf(started);
    if (this.#runs.get(key) !== run || run.controller.signal.aborted) {
      // Keep session accounting for cancelled runs without publishing a review for MR preparation.
      await this.#recordSession(started, run, session);
      return;
    }
    this.#runs.delete(key);
    const job = await this.#store.jobs.read(workspace, ticket);
    if (job === undefined || job.created_at !== started.created_at) {
      return;
    }
    // A launch hold stops MR preparation without publishing a review outcome.
    if (!outcome.ok && outcome.hold !== undefined) {
      const preparing = job.state === 'preparing_mr' && job.iteration === run.iteration;
      const site = { action: 'mr_turn_end' as const };
      await (preparing ? publishHold({ store: this.#store, locks: this.#ports.locks, settings: this.#ports.settings }, job, outcome, site) : undefined);
      return;
    }
    // Publish the unified result first so last-review.json can name the result triage must bind.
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
      await run.held(job).catch((error: unknown) => console.error(error));
    }
  }
}
