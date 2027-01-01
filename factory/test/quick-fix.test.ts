// Unit tests of the record of a quick fix that an earlier release left in job.json (src/quick-fix.ts).
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { type Job, JobStore } from '../src/jobs.js';
import { withoutQuickFix } from '../src/quick-fix.js';
import { temp } from './support/harness.js';

test('job.json keeps quick_fix and refuses an invalid one; withoutQuickFix drops it', async () => {
  const jobs = new JobStore(await mkdtemp(join(temp, 'quick-fix-state-')));
  const at = '2026-11-24T10:00:00.000Z';
  const job: Job = {
    workspace: 'app', ticket: 'Q-1', branch: 'Q-1-quick', base: 'main', continues: null, builds_on: null, builds_on_commit: null,
    base_commit: null, state: 'working', worktree: null, prepared_commit: null, iteration: 1, fixes: 0, gate_fixes: 0, gate_tokens: 0,
    session_id: null, mr: null, target_commit: null, mr_attempts: 1, mr_conflict_turn: false, created_at: at, updated_at: at,
  };
  const quick: Job = { ...job, quick_fix: { from: 'handed_over', tree: 'a'.repeat(40), accepted: ['extra.txt'] } };
  await jobs.write(quick);
  assert.deepEqual(await jobs.read('app', 'Q-1'), quick);
  assert.deepEqual(withoutQuickFix(quick), job);
  assert.equal('quick_fix' in withoutQuickFix(quick), false);
  const path = join(jobs.dir('app', 'Q-1'), 'job.json');
  for (const invalid of [{ from: 'needs_human', tree: 'a'.repeat(40), accepted: [] }, { from: 'handed_over', tree: 'HEAD', accepted: [] }, { from: 'handed_over', tree: 'a'.repeat(40) }]) {
    await writeFile(path, `${JSON.stringify({ ...job, quick_fix: invalid }, null, 2)}\n`);
    await assert.rejects(jobs.read('app', 'Q-1'), { code: 'job_invalid' });
  }
});
