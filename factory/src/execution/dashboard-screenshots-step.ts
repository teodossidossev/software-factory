// MR preparation's dashboard screenshots step, after its test and e2e steps and before the MR text
// turn: for an iteration that changes the dashboard of the factory's own workspace
// (src/dashboard-screenshots.ts dashboardEligiblePaths), the capture of the pages those paths show
// by the change's own fixture, in both themes (captureDashboard: sandboxed, offline, on the change's
// fixture data), registered as the job's running review so
// abort and stop() cancel it and the runner waits for it. It runs outside the operation lock; its end
// applies under it, only for the run that is still the job's (the same job, iteration, preparation
// and running review): the screenshots published as one attempt with the labels the capture took
// (saveDashboardScreenshots), the
// iteration's last review removed (it saw none of them, or older ones), the dashboard_screenshots
// event, a workflow job's gate (bound to that attempt), then the MR text turn. A capture that gave
// no complete set stops the job (dashboard_screenshots_missing, Retry captures again); a cancelled
// one leaves no trace. A replay (a workflow job's pickup) uses the iteration's complete published
// set when there is one instead of capturing again.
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

// What the step uses: the test step's ports (no Fix: a capture never asks for one).
export type DashboardScreenshotsPorts = Omit<TestStepPorts, 'fix'>;

// What comes after the step: the MR text turn, with the job as the step left it.
export type AfterScreenshots = (job: Job, workspace: Workspace) => Promise<void>;

// How a capture ended: its screenshots, why there are none, or cancelled.
type Captured = { capture: CaptureResult } | { reason: string } | { aborted: true };

// The result file of an attempt, for a decision row's note.
const resultFile = (iteration: number, attempt: string): string => `dashboard-screenshots-${iteration}.result-${attempt}.json`;

export class DashboardScreenshotsStep {
  readonly #ports: DashboardScreenshotsPorts;
  // The job store, held apart so every state change of the step is written as
  // this.#store.transition, the call form factory/test/transitions.test.ts finds.
  readonly #store: JobStorePort;

  constructor(ports: DashboardScreenshotsPorts) {
    this.#ports = ports;
    this.#store = ports.store;
  }

  // The step for the job's iteration, then next: nothing to capture (no dashboard change, another
  // workspace) goes on at once; with reuse (a replay), the iteration's complete published capture
  // goes on through its gate, verified against its recorded labels before any capture starts;
  // otherwise the capture starts and this returns (its end goes on). The workspace's name and product
  // as the registry holds them now, else as in hand. Only under the lock, in the runner.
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

  // A workflow job's gate of the step: its pass bound to the published attempt.
  #gate(job: Job, attempt: string): Promise<{ go: boolean } | undefined> {
    return this.#ports.settings.steps?.gate(job, 'dashboard_screenshots', { status: 'pass', attempt }, { expect: ['mr_text'], note: { results: [resultFile(job.iteration, attempt)] } }) ?? Promise.resolve(undefined);
  }

  // The capture started, registered as the job's running review (one an earlier step left is
  // cancelled), outside the lock.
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

  // The capture with the job's path denials hidden (as the Implementer's), then its end under the
  // lock, however it went.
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
        // Not one of the capture's own reasons: logged whole, named by its code only (its message may hold a host path).
        console.error(error);
        captured = { reason: `the capture failed inside the factory (${(error as NodeJS.ErrnoException).code ?? (error as Error).name}).` };
      }
    }
    await this.#ports.locks.locked(() => this.#ended(job, running, startedAt, captured, next));
  }

  // The end of a capture, for the run that is still the job's only (the same running review, not
  // cancelled; the same job, still preparing_mr at the iteration and preparation it began in). Its
  // screenshots published, the last review removed, the event, the gate, then next; no complete set,
  // a stop (dashboard_screenshots_missing) through the gate first.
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
      // from: preparing_mr (the dashboard capture)
      await this.#store.transition(current, 'needs_human', 'mr_turn_end', classic);
    } catch (error) {
      console.error(error);
      const latest = await this.#store.jobs.read(name, ticket);
      if (latest?.state === 'preparing_mr') {
        // from: preparing_mr (the dashboard capture)
        await this.#store.transition(latest, 'needs_human', 'mr_turn_end', { code: 'mr_failed', message: `MR preparation failed inside the factory: ${(error as Error).message}`.slice(0, 1000) });
      }
    }
  }
}
