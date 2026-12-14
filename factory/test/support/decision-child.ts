// A child process for the decision crash tests (workflow-decision-flow.test.ts): as the job's runner
// (it takes runner.pid), it resolves one answer of the world the parent test made, with the fault
// preload (test/support/fault.ts) set to SIGKILL it right after one write. A classic route goes on as
// the dispatch does: its native command (a stand-in: MR preparation's state change) run pinned in the
// continuation's journal, then the route's end. SF_TEST_DECISION: { root, answer }.
import type { Config } from '../../src/config.js';
import { Core } from '../../src/execution/core.js';
import { withJournal } from '../../src/execution/continuation-journal.js';
import { classicRouteEnded, resolveDecision } from '../../src/execution/workflow-decisions.js';
import type { Job } from '../../src/jobs.js';
import { tryLock } from '../../src/pid-lock.js';
import { lockPath } from '../../src/runner.js';

// The world's Core (workflow-decision-flow.test.ts's world): its config, no registry.
export function worldCore(stateDir: string): Core {
  const config = { stateDir, worktreeRoot: `${stateDir}/worktrees`, checkAfterStartMin: 15, checkAfterFixMin: 5, review: true, gate: { on: true }, maxIterations: 3, gateMaxRounds: 5 } as Config;
  return new Core(config, async () => {
    throw new Error('not resolved here');
  }, () => undefined, '', {});
}

// The native command a classic route runs, as a stand-in: MR preparation's state change, pinned (command) at its first change, in the journal.
export function nativeCommand(core: Core, job: Job, key: string): Promise<unknown> {
  return withJournal(core.jobs, core.config.stateDir, job, key, () => core.pinOnFirstChange(job, 'command', async () => core.transition((await core.jobs.read(job.workspace, job.ticket))!, 'preparing_mr', 'prepare_mr')));
}

if (process.env.SF_TEST_DECISION !== undefined) {
  const { root, answer } = JSON.parse(process.env.SF_TEST_DECISION) as { root: string; answer: Parameters<typeof resolveDecision>[3] };
  const core = worldCore(root);
  const ports = { store: core, locks: core, settings: core };
  const taken = await tryLock(lockPath(core.jobs.dir('app', 'T-1')));
  if (!('held' in taken)) {
    throw new Error('the runner lock is held');
  }
  const job = (await core.jobs.read('app', 'T-1'))!;
  const resolved = await core.locked(() => resolveDecision(ports, { goOn: async () => undefined, publish: async (current: Job) => current }, job, answer));
  if (resolved.classic !== undefined) {
    await nativeCommand(core, (await core.jobs.read('app', 'T-1'))!, resolved.classic.key);
    await core.locked(async () => classicRouteEnded(ports, (await core.jobs.read('app', 'T-1'))!, answer.request, resolved.classic!.key));
  }
  await taken.held.release();
}
