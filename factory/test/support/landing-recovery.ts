// What the two files of a failed landing's recovery (workflow-landing-recovery.test.ts,
// workflow-landing-kill.test.ts) share beside landing.ts.
import assert from 'node:assert/strict';
import type { Job } from '../../src/jobs.js';
import { jobOf, T, type World, WS } from './landing.js';

export const TIMEOUT = { timeout: 300_000 };

// The request changed on the host and refreshed on the job (sf mr status).
export async function refreshed(w: World, state: 'closed' | 'merged'): Promise<void> {
  w.fake.mrs[0]!.state = state;
  await w.execution.mergeRequestStatus(WS, T);
  assert.equal((await jobOf(w)).mr?.state, state);
}

export const approve = (w: World, ready: Job): Promise<unknown> => w.execution.approve(WS, T, false, { commit: ready.prepared_commit! });
