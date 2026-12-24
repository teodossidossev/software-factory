// A child process for the decision crash tests (workflow-decision-flow.test.ts): as the job's runner
// (it takes runner.pid), it resolves one answer of the world the parent test made, with the fault
// preload (test/support/fault.ts) set to SIGKILL it right after one write. SF_TEST_DECISION: { root, answer }.
import type { Config } from '../../src/config.js';
import { Core } from '../../src/execution/core.js';
import { resolveDecision } from '../../src/execution/workflow-decisions.js';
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

if (process.env.SF_TEST_DECISION !== undefined) {
  const { root, answer } = JSON.parse(process.env.SF_TEST_DECISION) as { root: string; answer: Parameters<typeof resolveDecision>[3] };
  const core = worldCore(root);
  const ports = { store: core, locks: core, settings: core };
  const taken = await tryLock(lockPath(core.jobs.dir('app', 'T-1')));
  if (!('held' in taken)) {
    throw new Error('the runner lock is held');
  }
  const job = (await core.jobs.read('app', 'T-1'))!;
  await core.locked(() => resolveDecision(ports, { goOn: async () => undefined, publish: async (current: Job) => current }, job, answer));
  await taken.held.release();
}
