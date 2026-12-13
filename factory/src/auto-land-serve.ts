// sf serve's side of the automatic landing (src/execution/auto-land.ts): the landings' holds settled at sf serve's start, and the
// automatic landing made after the recovery with the ports sf serve gives it beyond Execution's own (the run queue's holds, the updater,
// the installed smoke after a restart by hand, the notifications) and the timer of its passes.
import { spawn } from 'node:child_process';
import { FactoryError } from './errors.js';
import type { Execution } from './execution.js';
import { type AutoLand, listLandings, PASS_EVERY_MS } from './execution/auto-land.js';
import { landingHolds, serveStartHolds } from './execution/auto-land-holds.js';
import { landingNotifier, notifyConfig } from './notify.js';
import { ownerAlive } from './pid-lock.js';
import { plannerActivity } from './planner-session.js';
import type { QueueStore, RunQueue } from './queue.js';
import { workspaceNotifyMode } from './registry.js';
import type { Setup } from './setup.js';
import { smokeAfterRestart, spawnLandingUpdater, updateMarked } from './update.js';

export interface ServeLanding {
  stateDir: string; queueStore: QueueStore; runQueue: RunQueue; setup: Setup;
  // This package's bin/sf (the installed smoke after a restart by hand) and the cli.js the updater runs (sf update --landing <id>).
  sf: string; cli: string;
}

// sf serve's start, before the run queue may start anything: the landings' holds settled (serveStartHolds).
export async function settleLandingHolds(serve: Pick<ServeLanding, 'stateDir' | 'queueStore' | 'runQueue'>): Promise<void> {
  await serveStartHolds(await listLandings(serve.stateDir), (await serve.queueStore.read()).hold_reason, landingHolds(serve.runQueue));
}

// The automatic landing, made after the recovery: a pass now and every PASS_EVERY_MS until stop. An archived job's Task file no longer
// there is done. A restart by hand counts from this process's start (smokeAfterRestart).
export function startAutoLand(execution: Execution, serve: ServeLanding): { autoLand: AutoLand; stop: () => void } {
  const { stateDir, queueStore, setup } = serve;
  const servedAt = Date.now() - process.uptime() * 1000;
  const notify = landingNotifier(notifyConfig(), workspaceNotifyMode);
  const autoLand = execution.autoLand({
    dependencyStates: (refs, how) => setup.dependencyStates(refs, how), updating: () => updateMarked(stateDir),
    queueHeld: async () => (await queueStore.read()).held, holdReason: async () => (await queueStore.read()).hold_reason, plannerActivity: () => plannerActivity(stateDir),
    ...landingHolds(serve.runQueue),
    verifyRestart: (id) => smokeAfterRestart(stateDir, id, servedAt, () => new Promise((resolve) => {
      const child = spawn(serve.sf, ['smoke'], { stdio: 'ignore' }).once('close', (code) => resolve(code === 0));
      child.once('error', () => resolve(false));
    })),
    spawnUpdater: (id) => spawnLandingUpdater(stateDir, id, serve.cli),
    updaterAlive: (updater) => ownerAlive({ pid: updater.pid, start: updater.start === '' ? undefined : updater.start }),
    notify: (workspace, ticket, action, detail) => void notify(workspace, ticket, action, detail),
    archiveTask: async (workspace, ticket, id) => void await setup.archiveTicket(workspace, ticket, id).catch((error: unknown) => (error instanceof FactoryError && error.code === 'task_not_found' ? undefined : Promise.reject(error))),
  });
  void autoLand.pass();
  const timer = setInterval(() => void autoLand.pass(), PASS_EVERY_MS).unref();
  return { autoLand, stop: () => {
    clearInterval(timer);
    autoLand.close();
  } };
}
