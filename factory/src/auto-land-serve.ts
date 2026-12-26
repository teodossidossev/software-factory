// Wire automatic landing and updates after serve recovery.
// Send merge messages independently so a long landing pass cannot delay them.
import { type AutoUpdatePorts, AutoUpdate, installedClone, notifyUpdate } from './auto-update.js';
import { FactoryError } from './errors.js';
import type { Execution } from './execution.js';
import { type AutoLand, PASS_EVERY_MS } from './execution/auto-land.js';
import { LandingMessages } from './landing-messages.js';
import { landingNotifier, notifyConfig, sendNotification } from './notify.js';
import { plannerActivity } from './planner-session.js';
import { parkedJobs, type QueueStore, type RunQueue } from './queue.js';
import { loadRegistry, workspaceNotifyMode } from './registry.js';
import type { Setup } from './setup.js';

export interface ServeLanding {
  stateDir: string; queueStore: QueueStore; runQueue: RunQueue; setup: Setup;
  checks: { runningCount(): number }; revisions: { running: boolean }; digests: { running: boolean }; worklog: { running: boolean; writing: boolean };
  packageRoot: string; cli: string; updaterEnv: NodeJS.ProcessEnv;
}

const OLD_HOLD = /^auto_land:[^/\s]+\/\S+ [0-9a-f]{12} holds the run queue until its update's outcome is applied$/u;

// Check for OLD_HOLD inside the queue change so a concurrent hold cannot be cleared by mistake.
export async function releaseOldHold(queue: Pick<RunQueue, 'changeHold'>): Promise<void> {
  await queue.changeHold((hold) => {
    if (hold.held && OLD_HOLD.test(hold.hold_reason ?? '')) {
      [hold.held, hold.hold_reason] = [false, null];
    }
  });
}

export function startAutoLand(execution: Execution, serve: ServeLanding): { autoLand: AutoLand; updates: AutoUpdate; stop: () => void } {
  const { stateDir, queueStore, setup } = serve;
  const notify = landingNotifier(notifyConfig(), workspaceNotifyMode);
  const queueHeld = async (): Promise<boolean> => (await queueStore.read()).held;
  const ports: AutoUpdatePorts = {
    stateDir, cli: serve.cli, env: serve.updaterEnv, clone: () => installedClone(serve.packageRoot), registry: () => loadRegistry(),
    // Jobs parked at a usage limit hold the queue even when queue.json says it is free.
    // Read jobs first so the queue read can see an explicit hold set after a job resumes.
    queueHeld: async () => parkedJobs(await execution.jobs.list()).length > 0 || (await queueHeld()),
    planning: () => serve.checks.runningCount() > 0 || serve.revisions.running, handingOver: () => execution.handoversRunning().length > 0,
    mergeChecking: () => execution.mergeChecksRunning() > 0, reporting: () => serve.digests.running || serve.worklog.running || serve.worklog.writing,
    plannerActivity: () => plannerActivity(stateDir), jobs: execution.jobs, exclusive: (work) => execution.exclusive(work), notify: notifyUpdate,
  };
  const updates = new AutoUpdate(ports);
  const autoLand = execution.autoLand({
    dependencyStates: (refs, how) => setup.dependencyStates(refs, how), updating: updates.moving, queueHeld,
    notify: (workspace, ticket, action, detail) => void notify(workspace, ticket, action, detail),
    // A missing Task file can mean a previous archive attempt already moved it.
    archiveTask: async (workspace, ticket, id) => void await setup.archiveTicket(workspace, ticket, id).catch((error: unknown) => (error instanceof FactoryError && error.code === 'task_not_found' ? undefined : Promise.reject(error))),
  });
  const messages = new LandingMessages({
    jobsDir: execution.jobs.root, fetch: (url, init) => fetch(url, init), now: () => new Date(), notifyModeOf: workspaceNotifyMode, notifyConfig: notifyConfig(), sendNotification,
  });
  const pass = (): void => {
    void messages.look();
    void autoLand.pass().then(() => updates.pass());
  };
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  void releaseOldHold(serve.runQueue).catch((error: unknown) => console.error('the hold of an earlier landing could not be looked at:', error)).then(() => {
    if (!stopped) {
      pass();
      timer = setInterval(pass, PASS_EVERY_MS).unref();
    }
  });
  return { autoLand, updates, stop: () => {
    stopped = true;
    clearInterval(timer);
    messages.stop();
    autoLand.close();
    updates.close();
  } };
}
