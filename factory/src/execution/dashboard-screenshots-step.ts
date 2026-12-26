// Capture dashboard changes from the job's fixtures before drafting the MR text.
// Register capture as a running review so abort and runner shutdown can cancel it.
// Capture outside the operation lock and publish under it only for the owning preparation.
import { FactoryError } from '../errors.js';
import { type Job, now } from '../jobs.js';
import type { Workspace } from '../registry.js';
import { saveDashboardScreenshots } from '../result-evidence.js';
import { CaptureAborted, DASHBOARD_SCREENSHOTS_MISSING, dashboardEligiblePaths, missingMessage, verifiedScreenshots } from '../dashboard-screenshots.js';
import { captureDashboard, type CaptureResult } from '../dashboard-capture-host.js';
import { pathDenials } from '../sandbox-denials.js';
import { DASHBOARD_STEP, type ReviewResult } from '../review-results.js';
import { removeLastReview } from './last-review-step.js';
import type { JobStorePort } from './ports.js';
import { DASHBOARD_SCREENSHOTS_RUNNER, type RunningReview } from './shared.js';
import type { TestStepPorts } from './test-step.js';

export type DashboardScreenshotsPorts = Omit<TestStepPorts, 'fix'>;

export type AfterScreenshots = (job: Job, workspace: Workspace) => Promise<void>;

type Captured = { capture: CaptureResult } | { reason: string } | { aborted: true };

const resultFile = (iteration: number, attempt: string): string => `dashboard-screenshots-${iteration}.result-${attempt}.json`;

export class DashboardScreenshotsStep {
  readonly #ports: DashboardScreenshotsPorts;
  // The transition test discovers calls written as this.#store.transition.
  readonly #store: JobStorePort;

  constructor(ports: DashboardScreenshotsPorts) {
    this.#ports = ports;
    this.#store = ports.store;
  }

  // Call under the runner's operation lock. A new capture finishes asynchronously.
  // When reuse is allowed, verify the newest attempt's screenshots against its recorded labels.
  async continue(job: Job, workspace: Workspace, reuse: boolean, next: AfterScreenshots): Promise<void> {
    const registry = await this.#ports.settings.resolve(job.workspace).catch(() => workspace);
    const paths = await dashboardEligiblePaths(this.#store.jobs, job, registry);
    if (paths.length === 0) {
      await next(job, workspace);
      return;
    }
    const found = reuse ? await verifiedScreenshots(this.#store.jobs, job) : undefined;
    if (found !== undefined) {
      if ((await this.#gate(job, found.result.attempt))?.go === false) {
        return;
      }
      await next(job, workspace);
      return;
    }
    this.#start(job, workspace, paths, next);
  }

  #gate(job: Job, attempt: string): Promise<{ go: boolean } | undefined> {
    return this.#ports.settings.steps?.gate(job, 'dashboard_screenshots', { status: 'pass', attempt }, { expect: ['mr_text'], note: { results: [resultFile(job.iteration, attempt)] } }) ?? Promise.resolve(undefined);
  }

  #start(job: Job, workspace: Workspace, paths: string[], next: AfterScreenshots): void {
    const { runner, stop, sessions } = this.#ports;
    runner.runnerJob();
    if (stop.isStopping()) {
      throw new FactoryError('runner_stopping', 'The runner of the job is stopping; no dashboard capture starts.');
    }
    const key = `${job.workspace}/${job.ticket}`;
    sessions.reviews.get(key)?.controller.abort();
    const running: RunningReview = { reviewer: DASHBOARD_SCREENSHOTS_RUNNER, iteration: job.iteration, controller: new AbortController() };
    sessions.reviews.set(key, running);
    this.#run(job, workspace, paths, running, next).catch((error: unknown) => console.error(error));
  }

  async #run(job: Job, workspace: Workspace, paths: string[], running: RunningReview, next: AfterScreenshots): Promise<void> {
    const { config } = this.#ports.settings;
    const startedAt = now();
    let captured: Captured;
    try {
      const denials = await pathDenials({ session: 'job', workspace: job.workspace, checkout: workspace.workCheckout, worktree: job.worktree!, stateDir: config.stateDir, worktreeRoot: config.worktreeRoot });
      captured = { capture: await captureDashboard({ worktree: job.worktree!, paths, hidden: denials.sandbox.denyRead, signal: running.controller.signal }) };
    } catch (error) {
      if (error instanceof CaptureAborted || running.controller.signal.aborted) {
        captured = { aborted: true };
      } else if (error instanceof FactoryError) {
        captured = { reason: error.message };
      } else {
        // Unexpected error messages may expose host paths. Return only the code or name.
        console.error(error);
        captured = { reason: `the capture failed inside the factory (${(error as NodeJS.ErrnoException).code ?? (error as Error).name}).` };
      }
    }
    await this.#ports.locks.locked(() => this.#ended(job, running, startedAt, captured, next));
  }

  async #ended(started: Job, running: RunningReview, startedAt: string, captured: Captured, next: AfterScreenshots): Promise<void> {
    const { sessions, settings } = this.#ports;
    const { workspace: name, ticket, iteration } = started;
    const key = `${name}/${ticket}`;
    if (sessions.reviews.get(key) !== running || running.controller.signal.aborted || 'aborted' in captured) {
      return;
    }
    sessions.reviews.delete(key);
    const current = await this.#store.jobs.read(name, ticket);
    if (current === undefined || current.created_at !== started.created_at || current.state !== 'preparing_mr' || current.iteration !== iteration || current.mr_attempts !== started.mr_attempts) {
      return;
    }
    let reason = 'reason' in captured ? captured.reason : '';
    let result: ReviewResult | undefined;
    if ('capture' in captured) {
      try {
        result = await saveDashboardScreenshots(this.#store.jobs.dir(name, ticket), iteration, startedAt, captured.capture.expectedLabels, captured.capture.shots);
      } catch (error) {
        if (!(error instanceof FactoryError)) {
          console.error(error);
        }
        reason = error instanceof FactoryError ? error.message : `the screenshots could not be kept (${(error as NodeJS.ErrnoException).code ?? (error as Error).name}).`;
      }
    }
    try {
      if (result !== undefined) {
        // Clear the last review so the reviewer sees the new screenshots.
        await removeLastReview(this.#store.jobs, current);
        await this.#store.jobs.appendEvent(name, ticket, { ts: now(), iteration, type: DASHBOARD_STEP, attempt: result.attempt, shots: result.evidence.length });
        if ((await this.#gate(current, result.attempt))?.go !== false) {
          await next(current, sessions.live.get(key)?.workspace ?? (await settings.resolve(name)));
        }
        return;
      }
      const classic = { code: DASHBOARD_SCREENSHOTS_MISSING, message: missingMessage(iteration, reason) };
      if ((await settings.steps?.gate(current, 'dashboard_screenshots', { status: 'needs_human', unpublished: true }, { classic }))?.go === false) {
        return;
      }
      await this.#store.transition(current, 'needs_human', 'mr_turn_end', classic);
    } catch (error) {
      console.error(error);
      const latest = await this.#store.jobs.read(name, ticket);
      if (latest?.state === 'preparing_mr') {
        await this.#store.transition(latest, 'needs_human', 'mr_turn_end', { code: 'mr_failed', message: `MR preparation failed inside the factory: ${(error as Error).message}`.slice(0, 1000) });
      }
    }
  }
}
