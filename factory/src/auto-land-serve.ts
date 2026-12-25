// sf serve's side of the automatic landing (src/execution/auto-land.ts) and of the automatic update (src/auto-update.ts): both made after the
// recovery with the ports sf serve gives them, the timer of the landing's passes with a look of the update after each, and the release of a
// hold that a landing of an earlier version left on the run queue. The timer also starts the looks of the sender of the workspaces' messages
// after the merge (src/landing-messages.ts), beside each pass and not after it, as a pass can last long.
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
import { updateMarked } from './update.js';

export interface ServeLanding {
  stateDir: string; queueStore: QueueStore; runQueue: RunQueue; setup: Setup;
  // What the update must not cut off: the plan checks and revisions, the digest and the worklog.
  checks: { runningCount(): number }; revisions: { running: boolean }; digests: { running: boolean }; worklog: { running: boolean; writing: boolean };
  // This package's root, in the clone that is updated, and the cli.js the updater runs (sf update --auto) with its environment.
  packageRoot: string; cli: string; updaterEnv: NodeJS.ProcessEnv;
}

// The hold that a landing of an earlier version took for its own update: nobody else releases it.
const OLD_HOLD = /^auto_land:[^/\s]+\/\S+ [0-9a-f]{12} holds the run queue until its update's outcome is applied$/u;

// That hold released, in one step of the queue. Every other hold stays: a user's, a usage limit's, a failed update's.
export async function releaseOldHold(queue: Pick<RunQueue, 'changeHold'>): Promise<void> {
  await queue.changeHold((hold) => {
    if (hold.held && OLD_HOLD.test(hold.hold_reason ?? '')) {
      [hold.held, hold.hold_reason] = [false, null];
    }
  });
}

// The automatic landing, the automatic update and the sender of the messages after the merge, made after the recovery: once an old hold is
// released, a pass of the landing now and every PASS_EVERY_MS until stop, after each one a look of the update, and beside it a look of the sender. An archived job's Task file no longer there is done.
export function startAutoLand(execution: Execution, serve: ServeLanding): { autoLand: AutoLand; updates: AutoUpdate; stop: () => void } {
  const { stateDir, queueStore, setup } = serve;
  const notify = landingNotifier(notifyConfig(), workspaceNotifyMode);
  const queueHeld = async (): Promise<boolean> => (await queueStore.read()).held;
  const ports: AutoUpdatePorts = {
    stateDir, cli: serve.cli, env: serve.updaterEnv, clone: () => installedClone(serve.packageRoot), registry: () => loadRegistry(),
    // A usage limit holds the queue too, without a word in queue.json (src/queue.ts). The jobs first: a reset may hold it by hand after its resume.
    queueHeld: async () => parkedJobs(await execution.jobs.list()).length > 0 || (await queueHeld()),
    planning: () => serve.checks.runningCount() > 0 || serve.revisions.running, handingOver: () => execution.handoversRunning().length > 0,
    mergeChecking: () => execution.mergeChecksRunning() > 0, reporting: () => serve.digests.running || serve.worklog.running || serve.worklog.writing,
    plannerActivity: () => plannerActivity(stateDir), jobs: execution.jobs, exclusive: (work) => execution.exclusive(work), notify: notifyUpdate,
  };
  const updates = new AutoUpdate(ports);
  const autoLand = execution.autoLand({
    dependencyStates: (refs, how) => setup.dependencyStates(refs, how), updating: () => updateMarked(stateDir) || updates.starting(), queueHeld,
    notify: (workspace, ticket, action, detail) => void notify(workspace, ticket, action, detail),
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
