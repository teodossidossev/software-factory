// The state format version (SF-101): missing, equal, lower with a fake migration, higher refused;
// and sf run (a job's runner) and sf serve refuse a newer state with state_too_new; and the job
// store keeps job.json's limit counts and important mark and refuses invalid ones.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Config } from '../src/config.js';
import { INPUTS_DIR, readInput, saveInput } from '../src/continuation-inputs.js';
import { FactoryError } from '../src/errors.js';
import { type Job, JobStore } from '../src/jobs.js';
import { QueueStore } from '../src/queue.js';
import { type RecheckBoundary, type RevisionAttempt, RevisionFiles, type RevisionState } from '../src/queue-store.js';
import { readReviewerResult } from '../src/review-result-store.js';
import { parseResult } from '../src/review-results.js';
import { markedAnswer } from '../src/execution/workflow-gate-reads.js';
import { jobSkills, lastReviewSkills, turnSkills } from '../src/skills.js';
import { checkStateVersion, type Migration, MIGRATIONS, STATE_VERSION, STATE_VERSION_FILE } from '../src/state-version.js';
import { parseCheckpoint, parseDecision } from '../src/workflow-checkpoint-schema.js';
import { place } from '../src/workflow-graph.js';
import { readersAfter } from '../src/workflow-readers.js';
import type { Step } from '../src/workflow-schema.js';
import { prepareWorkflowSnapshot, readVerifiedSnapshot, SNAPSHOT_FILE, workflowSnapshotDigest, type WorkflowSnapshotV1, writeWorkflowSnapshot } from '../src/workflow-snapshot.js';
import { newEnv, runCli } from './support/harness.js';

async function stateDir(): Promise<string> {
  return mkdtemp(join(process.env.TMPDIR ?? tmpdir(), 'sf-state-version-'));
}

// The versions whose migrations run for a state of the version found.
const since = (found: number): number[] => Array.from({ length: STATE_VERSION - found }, (_, index) => found + index);

const versionIn = async (dir: string): Promise<string> => (await readFile(join(dir, STATE_VERSION_FILE), 'utf8')).trim();

test('a missing state-version gets the current version', async () => {
  const dir = await stateDir();
  try {
    assert.equal(STATE_VERSION, 50);
    const result = await checkStateVersion(dir);
    assert.deepEqual(result, { found: undefined, version: STATE_VERSION, migrated: [] });
    assert.equal(await versionIn(dir), String(STATE_VERSION));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('an equal state-version goes on and runs no migration', async () => {
  const dir = await stateDir();
  try {
    await writeFile(join(dir, STATE_VERSION_FILE), '3\n');
    const ran: number[] = [];
    const migrations: Migration[] = [{ from: 2, run: async () => void ran.push(2) }];
    assert.deepEqual(await checkStateVersion(dir, { current: 3, migrations }), { found: 3, version: 3, migrated: [] });
    assert.deepEqual(ran, []);
    assert.equal(await versionIn(dir), '3');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a lower state-version runs the migrations from it to the current one in order, then writes the new number', async () => {
  const dir = await stateDir();
  try {
    await writeFile(join(dir, STATE_VERSION_FILE), '1\n');
    const ran: string[] = [];
    // Out of order on purpose: the steps run by their from.
    const migrations: Migration[] = [
      { from: 2, run: async (state) => void ran.push(`2->3 ${state === dir}`) },
      { from: 1, run: async (state) => void ran.push(`1->2 ${state === dir}`) },
      { from: 3, run: async () => void ran.push('3->4') },
    ];
    assert.deepEqual(await checkStateVersion(dir, { current: 3, migrations }), { found: 1, version: 3, migrated: [1, 2] });
    assert.deepEqual(ran, ['1->2 true', '2->3 true']);
    assert.equal(await versionIn(dir), '3');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a migration that fails leaves the number of the last step done', async () => {
  const dir = await stateDir();
  try {
    await writeFile(join(dir, STATE_VERSION_FILE), '1\n');
    const migrations: Migration[] = [
      { from: 1, run: async () => undefined },
      { from: 2, run: async () => Promise.reject(new Error('broken')) },
    ];
    await assert.rejects(checkStateVersion(dir, { current: 3, migrations }), /broken/);
    assert.equal(await versionIn(dir), '2');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a higher state-version is refused with state_too_new and left as it is', async () => {
  const dir = await stateDir();
  try {
    await writeFile(join(dir, STATE_VERSION_FILE), `${STATE_VERSION + 1}\n`);
    await assert.rejects(checkStateVersion(dir), (error: unknown) => {
      assert.ok(error instanceof FactoryError);
      assert.equal(error.code, 'state_too_new');
      assert.match(error.message, /the state was written by a newer factory; update the factory|written by a newer factory/);
      return true;
    });
    assert.equal(await versionIn(dir), `${STATE_VERSION + 1}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('14 → 15: a populated queue.json of version 14 stays byte for byte and reads as before; an entry with revision reads back, null and absent alike; an unknown field anywhere in it is refused', async () => {
  const dir = await stateDir();
  try {
    const queue = `${JSON.stringify({
      version: 1, max_running: 2, held: true, hold_reason: 'lunch', on_limit: 'wait',
      entries: [
        { workspace: 'app', ticket: 'Q-1', queued_at: '2026-12-12T10:00:00.000Z', force: true },
        { workspace: 'app', ticket: 'Q-2', queued_at: '2026-12-12T10:01:00.000Z', retry_at: '2026-12-12T10:06:00.000Z', retries: 1 },
        { workspace: 'web', ticket: 'Q-3', queued_at: '2026-12-12T10:02:00.000Z' },
      ],
      errors: [{ workspace: 'app', ticket: 'Q-9', code: 'start_failed', message: 'The start failed inside the factory.', at: '2026-12-12T09:00:00.000Z' }],
      last_start: '2026-12-12T09:59:00.000Z',
    }, null, 2)}\n`;
    await writeFile(join(dir, 'queue.json'), queue);
    await writeFile(join(dir, STATE_VERSION_FILE), '14\n');
    assert.deepEqual(await checkStateVersion(dir), { found: 14, version: STATE_VERSION, migrated: since(14) });
    assert.equal(await versionIn(dir), String(STATE_VERSION));
    assert.equal(await readFile(join(dir, 'queue.json'), 'utf8'), queue);
    const store = new QueueStore(dir, 3);
    const read = await store.read();
    assert.deepEqual(read.entries.map((entry) => entry.revision), [undefined, undefined, undefined]);
    assert.equal(read.entries[1]!.retries, 1);
    // revision: null and a full one read back as written.
    const revision: RevisionState = {
      text_sha256: 'a'.repeat(64), rounds: 2, failures: 1, retry_at: '2026-12-12T10:20:00.000Z', recheck_after: [{ workspace: 'app', ticket: 'Q-0' }],
      question_id: 'q7', forced: { text_sha256: 'a'.repeat(64), majors: 3, at: '2026-12-12T10:15:00.000Z' }, apply: { intent_sha256: 'b'.repeat(64), new_sha256: 'a'.repeat(64), at: '2026-12-12T10:14:00.000Z' },
    };
    await store.write({ ...read, entries: [{ ...read.entries[0]!, revision: null }, { ...read.entries[1]!, revision }, read.entries[2]!] });
    assert.deepEqual((await store.read()).entries.map((entry) => entry.revision), [null, revision, undefined]);
    // An unknown field in revision, in its objects or in a recheck_after ticket is refused (queue_invalid).
    const raw = JSON.parse(await readFile(join(dir, 'queue.json'), 'utf8')) as { entries: Array<{ revision?: Record<string, any> | null }> };
    for (const change of [
      (state: Record<string, any>) => ({ ...state, extra: 1 }),
      (state: Record<string, any>) => ({ ...state, forced: { ...state.forced, extra: 1 } }),
      (state: Record<string, any>) => ({ ...state, apply: { ...state.apply, extra: 1 } }),
      (state: Record<string, any>) => ({ ...state, recheck_after: [{ workspace: 'app', ticket: 'Q-0', extra: 1 }] }),
      (state: Record<string, any>) => ({ ...state, rounds: 1.5 }),
      (state: Record<string, any>) => ({ ...state, retry_at: 'later' }),
    ]) {
      const bad = { ...raw, entries: raw.entries.map((entry, index) => (index === 1 ? { ...entry, revision: change(entry.revision!) } : entry)) };
      await writeFile(join(dir, 'queue.json'), JSON.stringify(bad));
      await assert.rejects(store.read(), (error: unknown) => error instanceof FactoryError && error.code === 'queue_invalid');
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the real migrations 1 → 2 (SF-131: claude_review in job.json), 2 → 3 (SF-153: last_start in queue.json), 3 → 4 (SF-210: the digest record\'s texts and in_progress), 4 → 5 (SF-236: retry_at and retries of a queue entry), 5 → 6 (the limits\' counts and the important mark in job.json) , 6 → 7 (a pin of another page, with url, in pins.json), 7 → 8 (SF-316: the fix session and the carried costs in job.json), 8 → 9 (SF-318-2: findings_checklist in job.json), 9 → 10 (SF-313: quick_fix in job.json), 10 → 11 (SF-314: job.json clean, meta.json delta, item outside_delta), 11 → 12 (SF-355: comment_char in a job\'s handover record), 12 → 13 (SF-381: engine and canary_revision in job.json), 13 → 14 (SF-407: limit.kind and login_retries in job.json), 14 → 15 (SF-406: revision of a queue entry) and 15 → 16 (SF-405: landing_recovery in job.json, the automatic landing\'s records) change nothing in the state directory', async () => {
  const dir = await stateDir();
  try {
    const jobDir = join(dir, 'jobs', 'app', 'V-1');
    await mkdir(jobDir, { recursive: true });
    const job = '{"state":"working"}\n';
    await writeFile(join(jobDir, 'job.json'), job);
    const queue = '{"version":1,"max_running":3,"held":false,"hold_reason":null,"entries":[],"errors":[]}\n';
    await writeFile(join(dir, 'queue.json'), queue);
    const digestDir = join(dir, 'digest');
    await mkdir(digestDir);
    const record = '{"id":"20261101T060000Z-scheduled","output":{"repos":[{"name":"app","headline":"Plain."}]}}\n';
    await writeFile(join(digestDir, '20261101T060000Z-scheduled.json'), record);
    const pins = '{"version":1,"next":2,"pins":[{"id":1,"route":"","selector":"#buy","text":"Place order","rect":{"x":1,"y":2,"w":3,"h":4,"vw":1280,"vh":800},"note":"","url":"http://localhost:3000/orders?id=42","at":"2026-11-16T10:00:00.000Z","resolved":false}]}\n';
    await writeFile(join(dir, 'pins.json'), pins);
    await writeFile(join(dir, STATE_VERSION_FILE), '1\n');
    assert.deepEqual(MIGRATIONS.map((migration) => migration.from), since(1));
    assert.deepEqual(await checkStateVersion(dir), { found: 1, version: STATE_VERSION, migrated: since(1) });
    assert.equal(await versionIn(dir), String(STATE_VERSION));
    assert.equal(await readFile(join(jobDir, 'job.json'), 'utf8'), job);
    assert.equal(await readFile(join(dir, 'queue.json'), 'utf8'), queue);
    assert.equal(await readFile(join(digestDir, '20261101T060000Z-scheduled.json'), 'utf8'), record);
    assert.equal(await readFile(join(dir, 'pins.json'), 'utf8'), pins);
    // From 3: the steps 3 → 4 to 12 → 13.
    await writeFile(join(dir, STATE_VERSION_FILE), '3\n');
    assert.deepEqual(await checkStateVersion(dir), { found: 3, version: STATE_VERSION, migrated: since(3) });
    assert.equal(await readFile(join(digestDir, '20261101T060000Z-scheduled.json'), 'utf8'), record);
    // From 4: the steps 4 → 5 to 12 → 13.
    await writeFile(join(dir, STATE_VERSION_FILE), '4\n');
    assert.deepEqual(await checkStateVersion(dir), { found: 4, version: STATE_VERSION, migrated: since(4) });
    assert.equal(await readFile(join(dir, 'queue.json'), 'utf8'), queue);
    // From 5: the steps 5 → 6 to 12 → 13.
    await writeFile(join(dir, STATE_VERSION_FILE), '5\n');
    assert.deepEqual(await checkStateVersion(dir), { found: 5, version: STATE_VERSION, migrated: since(5) });
    assert.equal(await readFile(join(jobDir, 'job.json'), 'utf8'), job);
    // From 6: the steps 6 → 7 to 12 → 13.
    await writeFile(join(dir, STATE_VERSION_FILE), '6\n');
    assert.deepEqual(await checkStateVersion(dir), { found: 6, version: STATE_VERSION, migrated: since(6) });
    assert.equal(await readFile(join(dir, 'pins.json'), 'utf8'), pins);
    // From 7: the steps 7 → 8 to 12 → 13.
    await writeFile(join(dir, STATE_VERSION_FILE), '7\n');
    assert.deepEqual(await checkStateVersion(dir), { found: 7, version: STATE_VERSION, migrated: since(7) });
    assert.equal(await readFile(join(jobDir, 'job.json'), 'utf8'), job);
    // From 8: the steps 8 → 9 to 12 → 13.
    await writeFile(join(dir, STATE_VERSION_FILE), '8\n');
    assert.deepEqual(await checkStateVersion(dir), { found: 8, version: STATE_VERSION, migrated: since(8) });
    assert.equal(await readFile(join(jobDir, 'job.json'), 'utf8'), job);
    // From 9: the steps 9 → 10 to 12 → 13.
    await writeFile(join(dir, STATE_VERSION_FILE), '9\n');
    assert.deepEqual(await checkStateVersion(dir), { found: 9, version: STATE_VERSION, migrated: since(9) });
    assert.equal(await readFile(join(jobDir, 'job.json'), 'utf8'), job);
    // From 10: the steps 10 → 11 to 12 → 13.
    await writeFile(join(dir, STATE_VERSION_FILE), '10\n');
    assert.deepEqual(await checkStateVersion(dir), { found: 10, version: STATE_VERSION, migrated: since(10) });
    assert.equal(await readFile(join(jobDir, 'job.json'), 'utf8'), job);
    // From 11: the steps 11 → 12 and 12 → 13. A handed-over job as version 11 wrote it, its handover
    // record without comment_char, stays as written and reads as before.
    const jobs = new JobStore(dir);
    const at = '2026-12-10T10:00:00.000Z';
    const saved = 'a'.repeat(40);
    const handed: Job = {
      workspace: 'app', ticket: 'V-2', branch: 'V-2-hand', base: 'main', continues: null, builds_on: null, builds_on_commit: null,
      base_commit: saved, state: 'handed_over', worktree: null, prepared_commit: saved, iteration: 1, fixes: 0, gate_fixes: 0, gate_tokens: 0,
      session_id: null, mr: null, target_commit: null, mr_attempts: 1, mr_conflict_turn: false, created_at: at, updated_at: at,
      handover: { branch: 'V-2-hand', saved, base: saved, previous: { branch: 'main' }, untracked: [], template: null, cleanup: null, at, checked_at: null, step: null },
    };
    await jobs.write(handed);
    const handedPath = join(dir, 'jobs', 'app', 'V-2', 'job.json');
    const handedText = await readFile(handedPath, 'utf8');
    assert.doesNotMatch(handedText, /comment_char/);
    await writeFile(join(dir, STATE_VERSION_FILE), '11\n');
    assert.deepEqual(await checkStateVersion(dir), { found: 11, version: STATE_VERSION, migrated: since(11) });
    assert.equal(await readFile(join(jobDir, 'job.json'), 'utf8'), job);
    assert.equal(await readFile(handedPath, 'utf8'), handedText);
    assert.deepEqual(await jobs.read('app', 'V-2'), handed);
    // Migration 12 → 13 preserves an old record and one with engine and canary_revision.
    assert.doesNotMatch(handedText, /engine|canary_revision/);
    await writeFile(join(dir, STATE_VERSION_FILE), '12\n');
    assert.deepEqual(await checkStateVersion(dir), { found: 12, version: STATE_VERSION, migrated: since(12) });
    assert.equal(await readFile(handedPath, 'utf8'), handedText);
    assert.equal((await jobs.read('app', 'V-2'))?.engine, undefined);
    const canary: Job = { ...handed, ticket: 'V-3', engine: 'workflow', canary_revision: 0 };
    await jobs.write(canary);
    assert.deepEqual(await jobs.read('app', 'V-3'), canary);
    // From 13 alone: the one step 13 → 14. A job as version 13 wrote it, parked on a usage limit
    // without limit.kind and login_retries, stays byte for byte as written; one with them reads back.
    const { handover: _handover, ...unhanded } = handed;
    const parked: Job = {
      ...unhanded, ticket: 'V-4', state: 'waiting_limit', paused: { from: 'working', step: 'turn', at },
      limit: { provider: 'claude', resets_at: '2026-12-10T10:30:00.000Z' },
    };
    await jobs.write(parked);
    const parkedPath = join(dir, 'jobs', 'app', 'V-4', 'job.json');
    const parkedText = await readFile(parkedPath, 'utf8');
    assert.doesNotMatch(parkedText, /login/);
    await writeFile(join(dir, STATE_VERSION_FILE), '13\n');
    assert.deepEqual(await checkStateVersion(dir), { found: 13, version: STATE_VERSION, migrated: since(13) });
    assert.equal(await versionIn(dir), String(STATE_VERSION));
    assert.equal(await readFile(parkedPath, 'utf8'), parkedText);
    assert.equal(await readFile(handedPath, 'utf8'), handedText);
    assert.deepEqual(await jobs.read('app', 'V-4'), parked);
    const login: Job = {
      ...parked, ticket: 'V-5', limit: { provider: 'claude', resets_at: '2026-12-10T10:02:00.000Z', kind: 'login' },
      login_retries: ['2026-12-10T09:40:00.000Z', '2026-12-10T09:50:00.000Z', at],
    };
    await jobs.write(login);
    assert.deepEqual(await jobs.read('app', 'V-5'), login);
    // At most three times are kept, each a timestamp.
    await assert.rejects(jobs.write({ ...login, ticket: 'V-6', login_retries: [...login.login_retries!, at] }));
    await assert.rejects(jobs.write({ ...login, ticket: 'V-6', login_retries: ['yesterday'] }));
    // From 15 alone: the one step 15 → 16. Every job as version 15 wrote it, without
    // landing_recovery, stays byte for byte as written; a recovering one reads back.
    const v15Texts = await Promise.all(['V-2', 'V-3', 'V-4', 'V-5'].map((ticket) => readFile(join(dir, 'jobs', 'app', ticket, 'job.json'), 'utf8')));
    v15Texts.forEach((text) => assert.doesNotMatch(text, /landing_recovery/));
    await writeFile(join(dir, STATE_VERSION_FILE), '15\n');
    assert.deepEqual(await checkStateVersion(dir), { found: 15, version: STATE_VERSION, migrated: since(15) });
    assert.equal(await versionIn(dir), String(STATE_VERSION));
    assert.deepEqual(await Promise.all(['V-2', 'V-3', 'V-4', 'V-5'].map((ticket) => readFile(join(dir, 'jobs', 'app', ticket, 'job.json'), 'utf8'))), v15Texts);
    assert.equal(await readFile(join(jobDir, 'job.json'), 'utf8'), job);
    const recovering: Job = {
      ...unhanded, ticket: 'V-7', state: 'working',
      landing_recovery: { landing_id: 'a'.repeat(64), pushed_sha: 'b'.repeat(40), base_sha: 'c'.repeat(40), fix_parent_sha: null, mr: { host: 'github', number: 7, url: 'https://github.com/o/r/pull/7' } },
    };
    await jobs.write(recovering);
    assert.deepEqual(await jobs.read('app', 'V-7'), recovering);
    await assert.rejects(jobs.write({ ...recovering, ticket: 'V-8', landing_recovery: { ...recovering.landing_recovery!, pushed_sha: 'abc' } }));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the migration 16 → 17 (the arbiter\'s version 2 resolutions, arbitrations, notices, ledger settlements and events) leaves every state file as written', async () => {
  const dir = await stateDir();
  try {
    const jobDir = join(dir, 'jobs', 'app', 'V-9');
    await mkdir(jobDir, { recursive: true });
    // A checkpoint with a version 1 resolution, a ledger settled by the user and an event log, as
    // version 16 wrote them: none is rewritten, the version 1 record keeps its untagged shape.
    const files: Record<string, string> = {
      'workflow.checkpoint.json': `${JSON.stringify({ decision_requests: { ['a'.repeat(64)]: { resolutions: [{ id: 'b'.repeat(64), actor: 'user' }] } } })}\n`,
      'ledger.json': `${JSON.stringify([{ id: 'R1', status: 'accepted_risk', settled: { decision: 'accept', note: '', at: '2026-12-12T10:00:00.000Z' } }])}\n`,
      'events.jsonl': `${JSON.stringify({ ts: '2026-12-12T10:00:00.000Z', iteration: 1, type: 'decision_requested' })}\n`,
    };
    for (const [name, text] of Object.entries(files)) {
      await writeFile(join(jobDir, name), text);
    }
    await writeFile(join(dir, STATE_VERSION_FILE), '16\n');
    assert.deepEqual(await checkStateVersion(dir), { found: 16, version: STATE_VERSION, migrated: since(16) });
    assert.equal(await versionIn(dir), String(STATE_VERSION));
    for (const [name, text] of Object.entries(files)) {
      assert.equal(await readFile(join(jobDir, name), 'utf8'), text, name);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the migration 17 → 18 (a workflow claim\'s write grant, agent scratch) leaves a job.json without the grant byte for byte as written', async () => {
  const dir = await stateDir();
  try {
    const jobs = new JobStore(dir);
    const at = '2026-12-13T10:00:00.000Z';
    const legacy: Job = {
      workspace: 'app', ticket: 'V-1', branch: 'V-1-grant', base: 'main', continues: null, builds_on: null, builds_on_commit: null,
      base_commit: null, state: 'working', worktree: null, prepared_commit: null, iteration: 1, fixes: 0, gate_fixes: 0, gate_tokens: 0,
      session_id: null, mr: null, target_commit: null, mr_attempts: 0, mr_conflict_turn: false, created_at: at, updated_at: at, engine: 'workflow',
    };
    const jobDir = jobs.dir('app', 'V-1');
    await mkdir(jobDir, { recursive: true });
    // Version 17's bytes, in its own layout (two-space JSON and a newline): read back unchanged.
    const bytes = `${JSON.stringify(legacy, null, 2)}\n`;
    await writeFile(join(jobDir, 'job.json'), bytes);
    await writeFile(join(dir, STATE_VERSION_FILE), '17\n');
    assert.deepEqual(await checkStateVersion(dir), { found: 17, version: STATE_VERSION, migrated: since(17) });
    assert.equal(await versionIn(dir), String(STATE_VERSION));
    assert.equal(await readFile(join(jobDir, 'job.json'), 'utf8'), bytes);
    const read = await jobs.read('app', 'V-1');
    assert.deepEqual(read, legacy);
    assert.equal('workflow_write_grant' in read!, false);
    // A granted job reads back, and a later write of the same run without the grant keeps it frozen.
    const grant = { task_sha256: 'a'.repeat(64), paths: ['factory/workflows/classic.yaml', 'docs/a file.md'] };
    await jobs.write({ ...legacy, workflow_write_grant: grant });
    await jobs.write({ ...legacy, iteration: 2 });
    assert.deepEqual((await jobs.read('app', 'V-1'))!.workflow_write_grant, grant);
    const path = join(jobDir, 'job.json');
    for (const invalid of [{ task_sha256: 'abc', paths: [] }, { task_sha256: 'a'.repeat(64), paths: ['/etc/passwd'] }, { task_sha256: 'a'.repeat(64), paths: ['a/../b'] }, { task_sha256: 'a'.repeat(64), paths: [], extra: 1 }]) {
      await writeFile(path, `${JSON.stringify({ ...legacy, workflow_write_grant: invalid }, null, 2)}\n`);
      await assert.rejects(jobs.read('app', 'V-1'), { code: 'job_invalid' });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the job store keeps job.json\'s limit counts and important mark, and refuses invalid ones', async () => {
  const dir = await stateDir();
  try {
    const jobs = new JobStore(dir);
    const at = '2026-11-16T10:00:00.000Z';
    const job: Job = {
      workspace: 'app', ticket: 'V-1', branch: 'V-1-limits', base: 'main', continues: null, builds_on: null, builds_on_commit: null,
      base_commit: null, state: 'working', worktree: null, prepared_commit: null, iteration: 1, fixes: 0, gate_fixes: 0, gate_tokens: 0,
      session_id: null, mr: null, target_commit: null, mr_attempts: 1, mr_conflict_turn: false, created_at: at, updated_at: at,
    };
    const counted: Job = { ...job, stalled_fixes: 2, least_open: 3, gate_stalled: 1, gate_budget_from: 900000, important: true };
    await jobs.write(counted);
    const read = await jobs.read('app', 'V-1');
    assert.deepEqual(read, counted);
    await jobs.write(job);
    const plain = await jobs.read('app', 'V-1');
    assert.deepEqual(plain, job);
    for (const field of ['stalled_fixes', 'least_open', 'gate_stalled', 'gate_budget_from', 'important']) {
      assert.equal(field in (plain as object), false, field);
    }
    const path = join(jobs.dir('app', 'V-1'), 'job.json');
    for (const invalid of [{ stalled_fixes: -1 }, { least_open: 1.5 }, { important: false }]) {
      await writeFile(path, `${JSON.stringify({ ...job, ...invalid }, null, 2)}\n`);
      await assert.rejects(jobs.read('app', 'V-1'), { code: 'job_invalid' });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the job store keeps job.json\'s findings_checklist (SF-318-2): a sha256 or null, absent in an older job.json; anything else refused', async () => {
  const dir = await stateDir();
  try {
    const jobs = new JobStore(dir);
    const at = '2026-11-24T10:00:00.000Z';
    const job: Job = {
      workspace: 'app', ticket: 'V-1', branch: 'V-1-findings', base: 'main', continues: null, builds_on: null, builds_on_commit: null,
      base_commit: null, state: 'working', worktree: null, prepared_commit: null, iteration: 1, fixes: 0, gate_fixes: 0, gate_tokens: 0,
      session_id: null, mr: null, target_commit: null, mr_attempts: 0, mr_conflict_turn: false, created_at: at, updated_at: at,
    };
    for (const value of ['a'.repeat(64), null]) {
      await jobs.write({ ...job, findings_checklist: value });
      assert.equal((await jobs.read('app', 'V-1'))!.findings_checklist, value);
    }
    await jobs.write(job);
    assert.equal('findings_checklist' in (await jobs.read('app', 'V-1'))!, false);
    const path = join(jobs.dir('app', 'V-1'), 'job.json');
    for (const invalid of ['', 'A'.repeat(64), 'a'.repeat(63), true]) {
      await writeFile(path, `${JSON.stringify({ ...job, findings_checklist: invalid }, null, 2)}\n`);
      await assert.rejects(jobs.read('app', 'V-1'), { code: 'job_invalid' });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the job store keeps job.json\'s fix session and carried costs (SF-316), and refuses invalid ones', async () => {
  const dir = await stateDir();
  try {
    const jobs = new JobStore(dir);
    const at = '2026-11-23T10:00:00.000Z';
    const job: Job = {
      workspace: 'app', ticket: 'V-1', branch: 'V-1-fresh', base: 'main', continues: null, builds_on: null, builds_on_commit: null,
      base_commit: null, state: 'working', worktree: null, prepared_commit: null, iteration: 1, fixes: 0, gate_fixes: 0, gate_tokens: 0,
      session_id: null, mr: null, target_commit: null, mr_attempts: 0, mr_conflict_turn: false, created_at: at, updated_at: at,
    };
    const fresh: Job = { ...job, fix_session: 'fresh', session_cost_usd: { session_id: 's-1', usd: 1.25 }, unpublished_cost_usd: 0.5 };
    await jobs.write(fresh);
    assert.deepEqual(await jobs.read('app', 'V-1'), fresh);
    await jobs.write(job);
    const plain = await jobs.read('app', 'V-1');
    for (const field of ['fix_session', 'session_cost_usd', 'unpublished_cost_usd']) {
      assert.equal(field in (plain as object), false, field);
    }
    const path = join(jobs.dir('app', 'V-1'), 'job.json');
    for (const invalid of [{ fix_session: 'alternate' }, { session_cost_usd: { usd: 1 } }, { unpublished_cost_usd: -1 }]) {
      await writeFile(path, `${JSON.stringify({ ...job, ...invalid }, null, 2)}\n`);
      await assert.rejects(jobs.read('app', 'V-1'), { code: 'job_invalid' });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a state-version that is not a whole number is refused', async () => {
  const dir = await stateDir();
  try {
    await writeFile(join(dir, STATE_VERSION_FILE), 'two\n');
    await assert.rejects(checkStateVersion(dir), (error: unknown) => error instanceof FactoryError && error.code === 'state_version_invalid');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the migration 23 → 24 (a snapshot\'s resolved_limits) rewrites nothing; a runner of format 23 refuses the state it leaves', async () => {
  const dir = await stateDir();
  try {
    const jobDir = join(dir, 'jobs', 'app', 'B-1');
    await mkdir(jobDir, { recursive: true });
    // Version 23's snapshot, its workflow's limits the template's and no resolved_limits: left byte for byte.
    const snapshot = `${JSON.stringify({ digest: 'a'.repeat(64), payload: { schema_version: 1, workflow: { limits: { implementer_max_turns: 150 } } } }, null, 2)}\n`;
    await writeFile(join(jobDir, 'workflow.snapshot.json'), snapshot);
    await writeFile(join(dir, STATE_VERSION_FILE), '23\n');
    assert.deepEqual(await checkStateVersion(dir), { found: 23, version: STATE_VERSION, migrated: since(23) });
    assert.equal(await readFile(join(jobDir, 'workflow.snapshot.json'), 'utf8'), snapshot);
    // An older runner (format 23) refuses what this one wrote, before it reads a snapshot with resolved limits.
    await assert.rejects(checkStateVersion(dir, { current: 23 }), (error: unknown) => error instanceof FactoryError && error.code === 'state_too_new');
    assert.equal(await versionIn(dir), String(STATE_VERSION));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a runner (sf run) and sf serve refuse a newer state version with state_too_new', async () => {
  const env = await newEnv('state-too-new');
  await mkdir(env.state, { recursive: true });
  await writeFile(join(env.state, STATE_VERSION_FILE), `${STATE_VERSION + 1}\n`);
  const run = await runCli(env, ['run', 'app', 'V-1']);
  assert.equal(run.code, 1);
  assert.match(run.stderr, /state_too_new/);
  const served = await runCli(env, ['serve']);
  assert.equal(served.code, 1);
  assert.match(served.stderr, /state_too_new/);
  assert.equal(await versionIn(env.state), String(STATE_VERSION + 1));
});

test('the migration 18 → 19 (the budget fuse) rewrites nothing; a runner of format 18 refuses the state it leaves', async () => {
  const dir = await stateDir();
  try {
    const jobDir = join(dir, 'jobs', 'app', 'B-1');
    await mkdir(jobDir, { recursive: true });
    // Version 18's files, a legacy snapshot and checkpoint among them: read back byte for byte.
    const files = {
      'workflow.snapshot.json': `${JSON.stringify({ digest: 'a'.repeat(64), payload: { schema_version: 1 } }, null, 2)}\n`,
      'workflow.checkpoint.json': `${JSON.stringify({ schema_version: 1, workspace: 'app', ticket: 'B-1' }, null, 2)}\n`,
      'events.jsonl': '{"ts":"2026-12-15T10:00:00.000Z","iteration":0,"state":{"from":null,"to":"starting"}}\n',
    };
    for (const [name, text] of Object.entries(files)) {
      await writeFile(join(jobDir, name), text);
    }
    await writeFile(join(dir, STATE_VERSION_FILE), '18\n');
    assert.deepEqual(await checkStateVersion(dir), { found: 18, version: STATE_VERSION, migrated: since(18) });
    for (const [name, text] of Object.entries(files)) {
      assert.equal(await readFile(join(jobDir, name), 'utf8'), text, name);
    }
    // An older runner (format 18) refuses what this one wrote, before it reads a fuse or a warning.
    await assert.rejects(checkStateVersion(dir, { current: 18 }), (error: unknown) => error instanceof FactoryError && error.code === 'state_too_new');
    assert.equal(await versionIn(dir), String(STATE_VERSION));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the migration 19 → 20 (a parked MR preparation) leaves a parked job.json byte for byte; the new pause reads back, an invalid one is refused, and a runner of format 19 refuses the state', async () => {
  const dir = await stateDir();
  try {
    const jobs = new JobStore(dir);
    const at = '2026-12-18T10:00:00.000Z';
    const legacy: Job = {
      workspace: 'app', ticket: 'V-2', branch: 'V-2-park', base: 'main', continues: null, builds_on: null, builds_on_commit: null,
      base_commit: null, state: 'waiting_limit', worktree: null, prepared_commit: null, iteration: 1, fixes: 0, gate_fixes: 0, gate_tokens: 0,
      session_id: null, mr: null, target_commit: null, mr_attempts: 0, mr_conflict_turn: false, created_at: at, updated_at: at,
      paused: { from: 'working', step: 'turn', at }, limit: { provider: 'claude', resets_at: at },
    };
    const jobDir = join(dir, 'jobs', 'app', 'V-2');
    await mkdir(jobDir, { recursive: true });
    const bytes = `${JSON.stringify(legacy, null, 2)}\n`;
    await writeFile(join(jobDir, 'job.json'), bytes);
    await writeFile(join(dir, STATE_VERSION_FILE), '19\n');
    assert.deepEqual(await checkStateVersion(dir), { found: 19, version: STATE_VERSION, migrated: since(19) });
    assert.equal(await readFile(join(jobDir, 'job.json'), 'utf8'), bytes);
    assert.deepEqual(await jobs.read('app', 'V-2'), legacy);
    // A parked MR preparation: from preparing_mr, each of its steps, with and without the writer's inputs.
    for (const [step, mr] of [['mr_text', { target_ref: 'origin/main', guard_turns: 1, previous_error: 'The guard found text.' }], ['mr_rebase', { target_ref: 'origin/main', source_commit: 'a'.repeat(40) }], ['move_rebase', { target_ref: 'origin/main', source_commit: 'b'.repeat(64) }]] as const) {
      const parked: Job = { ...legacy, state: 'waiting_limit', paused: { from: 'preparing_mr', step, at, mr } };
      await jobs.write(parked);
      assert.deepEqual((await jobs.read('app', 'V-2'))!.paused, parked.paused);
    }
    const path = join(jobDir, 'job.json');
    for (const invalid of [{ from: 'preparing_mr', step: 'mr_text', at, mr: { target_ref: '' } }, { from: 'preparing_mr', step: 'mr_text', at, mr: { target_ref: 'main', guard_turns: -1 } }, { from: 'preparing_mr', step: 'mr_text', at, mr: { target_ref: 'main', extra: 1 } }, { from: 'preparing_mr', step: 'mr_rebase', at, mr: { target_ref: 'main', source_commit: 'HEAD' } },{ from: 'ready_for_human_review', step: 'mr_text', at }, { from: 'preparing_mr', step: 'push', at }]) {
      await writeFile(path, `${JSON.stringify({ ...legacy, paused: invalid }, null, 2)}\n`);
      await assert.rejects(jobs.read('app', 'V-2'), { code: 'job_invalid' }, JSON.stringify(invalid));
    }
    await assert.rejects(checkStateVersion(dir, { current: 19 }), (error: unknown) => error instanceof FactoryError && error.code === 'state_too_new');
    assert.equal(await versionIn(dir), String(STATE_VERSION));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the migration 20 → 21 (a stamped Implementer turn, admitted_turn) rewrites nothing; a runner of format 20 refuses the state it leaves', async () => {
  const dir = await stateDir();
  try {
    const jobDir = join(dir, 'jobs', 'app', 'B-1');
    await mkdir(jobDir, { recursive: true });
    // Version 20's checkpoint, an admitted attempt without admitted_turn: read back byte for byte.
    const attempt = { stepId: 'implement', startedAt: '2026-12-15T10:00:00.000Z', usageKeys: ['claude'], disposition: 'active', artifacts: [], admitted_at: '2026-12-15T10:00:00.000Z' };
    const checkpoint = `${JSON.stringify({ schema_version: 1, workspace: 'app', ticket: 'B-1', attempts: { '20261215T100000000Z-0000abcd': attempt } }, null, 2)}\n`;
    await writeFile(join(jobDir, 'workflow.checkpoint.json'), checkpoint);
    await writeFile(join(dir, STATE_VERSION_FILE), '20\n');
    assert.deepEqual(await checkStateVersion(dir), { found: 20, version: STATE_VERSION, migrated: since(20) });
    assert.equal(await readFile(join(jobDir, 'workflow.checkpoint.json'), 'utf8'), checkpoint);
    // An older runner (format 20) refuses what this one wrote, before it reads a stamped turn.
    await assert.rejects(checkStateVersion(dir, { current: 20 }), (error: unknown) => error instanceof FactoryError && error.code === 'state_too_new');
    assert.equal(await versionIn(dir), String(STATE_VERSION));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the migration 21 → 22 (ledger_id of a gate finding and of an override\'s item) leaves the stored evidence byte for byte, still read; a runner of format 21 refuses the state it leaves', async () => {
  const dir = await stateDir();
  try {
    const jobs = new JobStore(dir);
    const at = '2026-12-20T10:00:00.000Z';
    const attempt = '20261220T100000000Z-0000abcd';
    const iterationDir = jobs.iterationDir('app', 'B-1', 1);
    await mkdir(iterationDir, { recursive: true });
    // Version 21's gate result, override and saved continuation input, none with ledger_id.
    const finding = { severity: 'major', path: 'a.ts', line: null, text: 'Wrong. Expected: Right.', source: 'codex' };
    const result = {
      schema_version: 1, step: 'codex_gate', attempt, iteration: 1, status: 'findings', reason: null, classic_reason: null, reused_from: null, findings: [finding], omissions: [], evidence: [],
      metrics: { seconds: null, cost_usd: null, tokens: null, model: null, model_version: null, effort: null, role: 'joint' },
    };
    const override = { at, code: 'review_churn', unapplied: [{ id: 'R1', path: 'a.ts', problem: 'Wrong.', expected: 'Right.', severity: 'major' as const }] };
    const input = { source_iteration: 1, override };
    const sha256 = await saveInput(jobs.dir('app', 'B-1'), 'gate_override', input);
    const files = [join(iterationDir, `gate.result-${attempt}.json`), join(iterationDir, 'gate-override.json'), join(jobs.dir('app', 'B-1'), INPUTS_DIR, `${sha256}.json`)];
    await writeFile(files[0]!, `${JSON.stringify(result, null, 2)}\n`);
    await writeFile(files[1]!, `${JSON.stringify(override, null, 2)}\n`);
    const before = await Promise.all(files.map((path) => readFile(path)));
    await writeFile(join(dir, STATE_VERSION_FILE), '21\n');
    assert.deepEqual(await checkStateVersion(dir), { found: 21, version: STATE_VERSION, migrated: since(21) });
    assert.deepEqual(await Promise.all(files.map((path) => readFile(path))), before);
    const read = await readReviewerResult(jobs, { workspace: 'app', ticket: 'B-1' }, 'codex_gate', 1, { id: attempt, path: `iterations/001/gate.result-${attempt}.json` });
    assert.deepEqual(read?.findings, [finding]);
    assert.deepEqual(await jobs.readGateOverride('app', 'B-1', 1), override);
    assert.deepEqual(await readInput(jobs.dir('app', 'B-1'), 'gate_override', sha256), input);
    // A finding's ledger_id reads back; one that is no string makes the result unreadable.
    assert.deepEqual(parseResult({ ...result, findings: [{ ...finding, ledger_id: 'R1' }] })?.findings, [{ ...finding, ledger_id: 'R1' }]);
    assert.equal(parseResult({ ...result, findings: [{ ...finding, ledger_id: null }] }), undefined);
    // An older runner (format 21) refuses the state, before it judges an Accept by text alone.
    await assert.rejects(checkStateVersion(dir, { current: 21 }), (error: unknown) => error instanceof FactoryError && error.code === 'state_too_new');
    assert.equal(await versionIn(dir), String(STATE_VERSION));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the migration 22 → 23 (a rebase conflict at Commit: its review decision rule, its turn stamp and refusal, commit-conflict.json) rewrites nothing; a runner of format 22 refuses the state it leaves', async () => {
  const dir = await stateDir();
  try {
    const jobDir = join(dir, 'jobs', 'app', 'B-1');
    await mkdir(jobDir, { recursive: true });
    // Version 22's checkpoint, a commit attempt without turn_stamp or turn_refusal and no commit-conflict.json: read back byte for byte.
    const attempt = { stepId: 'commit', startedAt: '2026-12-20T10:00:00.000Z', usageKeys: [], disposition: 'active', artifacts: [] };
    const checkpoint = `${JSON.stringify({ schema_version: 1, workspace: 'app', ticket: 'B-1', attempts: { '20261220T100000000Z-0000abcd': attempt } }, null, 2)}\n`;
    await writeFile(join(jobDir, 'workflow.checkpoint.json'), checkpoint);
    await writeFile(join(dir, STATE_VERSION_FILE), '22\n');
    assert.deepEqual(await checkStateVersion(dir), { found: 22, version: STATE_VERSION, migrated: since(22) });
    assert.equal(await readFile(join(jobDir, 'workflow.checkpoint.json'), 'utf8'), checkpoint);
    await assert.rejects(readFile(join(jobDir, 'commit-conflict.json')), (error: NodeJS.ErrnoException) => error.code === 'ENOENT');
    // The new rule reads back; an unknown one is still refused.
    const back = { source: { stepId: 'commit', attempt: '20261220T100000000Z-0000abcd', iterations: 1, edgeUses: {} }, findings: [], iterationDelta: 0, kind: 'back', to: 'review_round' };
    assert.deepEqual(parseDecision({ ...back, rule: { kind: 'commit_conflict_review' } }), { ...back, rule: { kind: 'commit_conflict_review' } });
    assert.throws(() => parseDecision({ ...back, rule: { kind: 'commit_conflict' } }));
    // An older runner (format 22) refuses what this one wrote, before it reads a conflict's stamp or record.
    await assert.rejects(checkStateVersion(dir, { current: 22 }), (error: unknown) => error instanceof FactoryError && error.code === 'state_too_new');
    assert.equal(await versionIn(dir), String(STATE_VERSION));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the migration 24 → 25 (a checkpoint\'s design proof and its proved commit, both optional) rewrites nothing: a checkpoint without them reads as one without proof; a runner of format 24 refuses the state it leaves', async () => {
  const dir = await stateDir();
  try {
    const jobDir = join(dir, 'jobs', 'app', 'B-1');
    await mkdir(jobDir, { recursive: true });
    const id = '20261221T100000000Z-0000abcd';
    const totals = { total: 0, complete: true };
    const old = {
      schema_version: 1, workspace: 'app', ticket: 'B-1', created_at: '2026-12-21T10:00:00.000Z', snapshot_digest: 'a'.repeat(64), position: { stepId: 'commit', attempt: id },
      counters: { iterations: 1, edgeUses: {} }, context: { facts: {}, edgeCapSettings: {} }, usage: { claude_usd: totals, codex_tokens: totals }, results: {},
      attempts: { [id]: { stepId: 'commit', startedAt: '2026-12-21T10:00:00.000Z', usageKeys: [], disposition: 'active', artifacts: [] } },
      decisions: { pending: null, last: null, applied: [] }, effects: {}, sessions: {},
    };
    const text = `${JSON.stringify(old, null, 2)}\n`;
    await writeFile(join(jobDir, 'workflow.checkpoint.json'), text);
    await writeFile(join(dir, STATE_VERSION_FILE), '24\n');
    assert.deepEqual(await checkStateVersion(dir), { found: 24, version: STATE_VERSION, migrated: since(24) });
    assert.equal(await readFile(join(jobDir, 'workflow.checkpoint.json'), 'utf8'), text);
    const read = parseCheckpoint(JSON.parse(text));
    assert.deepEqual([read.delivered_commit, read.attempts[id]!.design_proof], [undefined, undefined]);
    // An older runner (format 24) refuses the state: its strict reader knows neither field.
    await assert.rejects(checkStateVersion(dir, { current: 24 }), (error: unknown) => error instanceof FactoryError && error.code === 'state_too_new');
    assert.equal(await versionIn(dir), String(STATE_VERSION));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the migration 25 → 26 (the steps\' own skill lists in a job\'s skills event, optional) rewrites nothing: an event without them gives every step its role\'s; a runner of format 25 refuses the state it leaves', async () => {
  const dir = await stateDir();
  try {
    const jobDir = join(dir, 'jobs', 'app', 'B-1');
    await mkdir(jobDir, { recursive: true });
    const roles = { implementer: ['tdd'], claude_review: ['code-review'], codex_gate: [], task_check: [], planner: [] };
    const event = (more: Record<string, unknown> = {}): string => `${JSON.stringify({ ts: '2026-12-24T10:00:00.000Z', iteration: 0, type: 'skills', versions: { tdd: 'a1', 'code-review': 'b2' }, folder: 'skills-abc', roles, ...more })}\n`;
    const events = join(jobDir, 'events.jsonl');
    await writeFile(events, event());
    await writeFile(join(dir, STATE_VERSION_FILE), '25\n');
    assert.deepEqual(await checkStateVersion(dir), { found: 25, version: STATE_VERSION, migrated: since(25) });
    assert.equal(await readFile(events, 'utf8'), event());
    const old = await jobSkills(dir, events);
    assert.deepEqual([turnSkills(old, 'implement'), turnSkills(old, 'fix'), old.roles.claude_review], [['tdd'], ['tdd'], ['code-review']]);
    // What this format adds: a step's own list goes before its role's, an empty one too.
    await writeFile(events, event({ steps: { fix: [], claude_review: ['tdd'] } }));
    const own = await jobSkills(dir, events);
    assert.deepEqual([turnSkills(own, 'implement'), turnSkills(own, 'fix'), own.roles.claude_review, own.roles.codex_gate], [['tdd'], [], ['tdd'], []]);
    // An older runner (format 25) refuses the state: it would give those steps their roles' lists.
    await assert.rejects(checkStateVersion(dir, { current: 25 }), (error: unknown) => error instanceof FactoryError && error.code === 'state_too_new');
    assert.equal(await versionIn(dir), String(STATE_VERSION));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the migration 26 → 27 (a workspace\'s own step\'s results and events) rewrites nothing: a job\'s results, events and checkpoint stay byte for byte; a runner of format 26 refuses the state it leaves', async () => {
  const dir = await stateDir();
  try {
    const jobDir = join(dir, 'jobs', 'app', 'B-1');
    const iteration = join(jobDir, 'iterations', '001');
    await mkdir(iteration, { recursive: true });
    const id = '20261224T100000000Z-0000abcd';
    const files = new Map([
      [join(iteration, `last-review.result-${id}.json`), `${JSON.stringify({ schema_version: 1, step: 'last_review', attempt: id, iteration: 1, status: 'pass' }, null, 2)}\n`],
      [join(jobDir, 'events.jsonl'), '{"ts":"2026-12-24T10:00:00.000Z","iteration":1,"type":"last_review","comments":2}\n'],
      [join(jobDir, 'workflow.checkpoint.json'), '{ "schema_version": 1 }\n'],
    ]);
    for (const [path, text] of files) {
      await writeFile(path, text);
    }
    await writeFile(join(dir, STATE_VERSION_FILE), '26\n');
    assert.deepEqual(await checkStateVersion(dir), { found: 26, version: STATE_VERSION, migrated: since(26) });
    for (const [path, text] of files) {
      assert.equal(await readFile(path, 'utf8'), text, path);
    }
    assert.deepEqual([(await readdir(iteration)).length, (await readdir(jobDir)).sort()], [1, ['events.jsonl', 'iterations', 'workflow.checkpoint.json']]);
    // An older runner (format 26) refuses the state: it would leave a step's result out and refuse a checkpoint bound to one.
    await assert.rejects(checkStateVersion(dir, { current: 26 }), (error: unknown) => error instanceof FactoryError && error.code === 'state_too_new');
    assert.equal(await versionIn(dir), String(STATE_VERSION));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the migration 27 → 28 (a workspace\'s own step in a frozen workflow) rewrites nothing: a job\'s snapshot stays byte for byte; a runner of format 27 refuses the state it leaves', async () => {
  const dir = await stateDir();
  try {
    const jobDir = join(dir, 'jobs', 'app', 'B-1');
    await mkdir(jobDir, { recursive: true });
    const snapshot = join(jobDir, 'workflow.snapshot.json');
    const text = '{ "digest": "0", "payload": { "schema_version": 1 } }\n';
    await writeFile(snapshot, text);
    await writeFile(join(dir, STATE_VERSION_FILE), '27\n');
    assert.deepEqual(await checkStateVersion(dir), { found: 27, version: STATE_VERSION, migrated: since(27) });
    assert.deepEqual([await readFile(snapshot, 'utf8'), await readdir(jobDir)], [text, ['workflow.snapshot.json']]);
    // An older runner (format 27) refuses the state: its snapshot check knows neither the field findings nor the step.
    await assert.rejects(checkStateVersion(dir, { current: 27 }), (error: unknown) => error instanceof FactoryError && error.code === 'state_too_new');
    assert.equal(await versionIn(dir), String(STATE_VERSION));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the migration 28 → 29 (a list at the steps simplify and last_review) rewrites nothing: a job\'s events stay byte for byte and its last review follows the key; a runner of format 28 refuses the state it leaves', async () => {
  const dir = await stateDir();
  try {
    const jobDir = join(dir, 'jobs', 'app', 'B-1');
    await mkdir(jobDir, { recursive: true });
    const events = join(jobDir, 'events.jsonl');
    const event = (more: Record<string, unknown> = {}): string => `${JSON.stringify({ ts: '2026-12-24T10:00:00.000Z', iteration: 0, type: 'skills', versions: { tdd: 'a1' }, steps: { fix: ['tdd'], ...more } })}\n`;
    await writeFile(events, event());
    await writeFile(join(dir, STATE_VERSION_FILE), '28\n');
    assert.deepEqual(await checkStateVersion(dir), { found: 28, version: STATE_VERSION, migrated: since(28) });
    assert.deepEqual([await readFile(events, 'utf8'), await readdir(jobDir)], [event(), ['events.jsonl']]);
    assert.deepEqual(await lastReviewSkills(dir, events, '/skills/last'), { key: '/skills/last' });
    // What this format adds: the step's own list goes before the key.
    await writeFile(events, event({ last_review: ['tdd'] }));
    assert.deepEqual(await lastReviewSkills(dir, events, '/skills/last'), { folder: join(dir, 'skills'), skills: ['tdd'] });
    // An older runner (format 28) refuses the state: its last review would follow the key, or not run.
    await assert.rejects(checkStateVersion(dir, { current: 28 }), (error: unknown) => error instanceof FactoryError && error.code === 'state_too_new'
      && error.message.includes(`the state was written by a newer factory (state format ${STATE_VERSION}, this factory reads 28); update the factory (sf update).`));
    assert.equal(await versionIn(dir), String(STATE_VERSION));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the migration 29 → 30 (the limits of the reviews in a snapshot\'s resolved_limits) rewrites nothing: a snapshot that names the turn limits alone stays byte for byte; a runner of format 29 refuses the state it leaves', async () => {
  const dir = await stateDir();
  try {
    const jobDir = join(dir, 'jobs', 'app', 'B-1');
    await mkdir(jobDir, { recursive: true });
    const snapshot = join(jobDir, 'workflow.snapshot.json');
    const text = `${JSON.stringify({ digest: 'a'.repeat(64), payload: { schema_version: 1, workflow: { limits: { stalled_review_rounds: 3, implementer_max_turns: 150 } }, resolved_limits: ['implementer_max_turns'] } })}\n`;
    await writeFile(snapshot, text);
    await writeFile(join(dir, STATE_VERSION_FILE), '29\n');
    assert.deepEqual(await checkStateVersion(dir), { found: 29, version: STATE_VERSION, migrated: since(29) });
    assert.deepEqual([await readFile(snapshot, 'utf8'), await readdir(jobDir)], [text, ['workflow.snapshot.json']]);
    // An older runner (format 29) refuses the state: its snapshot check knows none of the three names.
    await assert.rejects(checkStateVersion(dir, { current: 29 }), (error: unknown) => error instanceof FactoryError && error.code === 'state_too_new');
    assert.equal(await versionIn(dir), String(STATE_VERSION));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the migration 30 → 31 (the reviews section in a frozen workflow) rewrites nothing: a snapshot without it stays byte for byte and reads back as it was, its job with its own claude_review; a runner of format 30 refuses the state it leaves', async () => {
  const dir = await stateDir();
  try {
    const jobs = new JobStore(dir);
    const at = '2026-12-25T10:00:00.000Z';
    const job: Job = {
      workspace: 'app', ticket: 'B-1', branch: 'B-1-old', base: 'main', continues: null, builds_on: null, builds_on_commit: null,
      base_commit: null, state: 'working', worktree: null, prepared_commit: null, iteration: 1, fixes: 0, gate_fixes: 0, gate_tokens: 0,
      session_id: null, mr: null, target_commit: null, mr_attempts: 0, mr_conflict_turn: false, created_at: at, updated_at: at, engine: 'workflow', claude_review: true,
    };
    await jobs.write(job);
    const jobDir = jobs.dir('app', 'B-1');
    // A workflow claim's snapshot where no settings file says anything: as version 30 wrote it.
    const config = { review: true, gate: { on: true, codexPath: '/bin/codex' }, claudeReview: 'always', sources: {} } as unknown as Config;
    const bytes = await prepareWorkflowSnapshot({ name: 'app', readCheckout: '/repo', workCheckout: '/repo' }, config, '', undefined, join(dir, 'no-settings'), { members: async () => new Set() });
    await writeWorkflowSnapshot(jobDir, bytes);
    await writeFile(join(dir, STATE_VERSION_FILE), '30\n');
    assert.deepEqual(await checkStateVersion(dir), { found: 30, version: STATE_VERSION, migrated: since(30) });
    assert.deepEqual(await readFile(join(jobDir, SNAPSHOT_FILE)), bytes);
    const read = (await readVerifiedSnapshot(jobDir, 'workflow'))!;
    assert.deepEqual({ digest: read.digest, payload: read.payload }, JSON.parse(bytes.toString('utf8')));
    assert.equal('reviews' in read.payload.workflow, false);
    assert.deepEqual(await jobs.read('app', 'B-1'), job);
    // An older runner (format 30) refuses the state: its snapshot check does not know the section.
    await assert.rejects(checkStateVersion(dir, { current: 30 }), (error: unknown) => error instanceof FactoryError && error.code === 'state_too_new');
    assert.equal(await versionIn(dir), String(STATE_VERSION));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the migration 31 → 32 (the review rules in the reviews section of a frozen workflow) rewrites nothing: a snapshot that states none stays byte for byte and reads back as it was; a runner of format 31 refuses the state it leaves', async () => {
  const dir = await stateDir();
  try {
    const [settings, jobDir] = [join(dir, 'settings'), join(dir, 'jobs', 'app', 'B-1')];
    await mkdir(join(settings, 'workflows'), { recursive: true });
    await mkdir(jobDir, { recursive: true });
    // A workflow claim's snapshot whose settings file says which Tasks get the Claude review: as version 31 wrote it.
    await writeFile(join(settings, 'workflows', 'app.yaml'), 'schema_version: 1\nextends: classic\nreviews: {claude_review: always}\n');
    const config = { review: true, gate: { on: true, codexPath: '/bin/codex' }, claudeReview: 'ticket', sources: {} } as unknown as Config;
    const bytes = await prepareWorkflowSnapshot({ name: 'app', readCheckout: '/repo', workCheckout: '/repo' }, config, '', undefined, settings, { members: async () => new Set() });
    await writeWorkflowSnapshot(jobDir, bytes);
    await writeFile(join(dir, STATE_VERSION_FILE), '31\n');
    assert.deepEqual(await checkStateVersion(dir), { found: 31, version: STATE_VERSION, migrated: since(31) });
    assert.deepEqual([await readFile(join(jobDir, SNAPSHOT_FILE)), await readdir(jobDir)], [bytes, [SNAPSHOT_FILE]]);
    const read = (await readVerifiedSnapshot(jobDir, 'workflow'))!;
    assert.deepEqual({ digest: read.digest, payload: read.payload }, JSON.parse(bytes.toString('utf8')));
    assert.deepEqual(read.payload.workflow.reviews, { claude_review: 'always' });
    // An older runner (format 31) refuses the state: its snapshot check knows none of the three fields.
    await assert.rejects(checkStateVersion(dir, { current: 31 }), (error: unknown) => error instanceof FactoryError && error.code === 'state_too_new');
    assert.equal(await versionIn(dir), String(STATE_VERSION));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the migration 32 → 33 (a quick fix\'s size and the hung command\'s minutes in a snapshot\'s resolved_limits) rewrites nothing: a snapshot that names the six before them stays byte for byte and reads back as it was; a runner of format 32 refuses the state it leaves', async () => {
  const dir = await stateDir();
  try {
    const jobDir = join(dir, 'jobs', 'app', 'B-1');
    await mkdir(jobDir, { recursive: true });
    // A workflow claim's snapshot without the three: as version 32 wrote it.
    const config = { review: true, gate: { on: true, codexPath: '/bin/codex' }, claudeReview: 'ticket', sources: {} } as unknown as Config;
    const bytes = await prepareWorkflowSnapshot({ name: 'app', readCheckout: '/repo', workCheckout: '/repo' }, config, '', undefined, join(dir, 'no-settings'), { members: async () => new Set() });
    const { payload } = JSON.parse(bytes.toString('utf8')) as { payload: WorkflowSnapshotV1 };
    const { tool_stall_minutes: _minutes, ...limits } = payload.workflow.limits;
    payload.workflow.limits = limits;
    payload.resolved_limits = ['stalled_review_rounds', 'stalled_gate_rounds', 'implementer_max_turns', 'implementer_turn_limit_continues', 'review_max_turns', 'gate_token_budget'];
    const old = Buffer.from(`${JSON.stringify({ digest: workflowSnapshotDigest(payload), payload }, null, 2)}\n`);
    await writeWorkflowSnapshot(jobDir, old);
    await writeFile(join(dir, STATE_VERSION_FILE), '32\n');
    assert.deepEqual(await checkStateVersion(dir), { found: 32, version: STATE_VERSION, migrated: since(32) });
    assert.deepEqual([await readFile(join(jobDir, SNAPSHOT_FILE)), await readdir(jobDir)], [old, [SNAPSHOT_FILE]]);
    const read = (await readVerifiedSnapshot(jobDir, 'workflow'))!;
    assert.deepEqual({ digest: read.digest, payload: read.payload }, JSON.parse(old.toString('utf8')));
    // An older runner (format 32) refuses the state: its snapshot check knows none of the three names.
    await assert.rejects(checkStateVersion(dir, { current: 32 }), (error: unknown) => error instanceof FactoryError && error.code === 'state_too_new');
    assert.equal(await versionIn(dir), String(STATE_VERSION));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a snapshot that names a quick fix\'s two sizes, in its limits and in resolved_limits, passes its check in the state of this version and is handed back as it is saved, its bytes as they were; with one value changed under the old digest it is refused, and so is one with the two names in another order and a digest that fits', async () => {
  const dir = await stateDir();
  try {
    const jobDir = join(dir, 'jobs', 'app', 'B-1');
    await mkdir(jobDir, { recursive: true });
    const config = { review: true, gate: { on: true, codexPath: '/bin/codex' }, claudeReview: 'ticket', toolStallMin: 25, sources: {} } as unknown as Config;
    const bytes = await prepareWorkflowSnapshot({ name: 'app', readCheckout: '/repo', workCheckout: '/repo' }, config, '', undefined, join(dir, 'no-settings'), { members: async () => new Set() });
    const { payload } = JSON.parse(bytes.toString('utf8')) as { payload: WorkflowSnapshotV1 };
    assert.doesNotMatch(bytes.toString('utf8'), /quick_fix_max/);
    const six = ['stalled_review_rounds', 'stalled_gate_rounds', 'implementer_max_turns', 'implementer_turn_limit_continues', 'review_max_turns', 'gate_token_budget'] as const;
    Object.assign(payload.workflow.limits, { quick_fix_max_lines: 60, quick_fix_max_files: 4 });
    payload.resolved_limits = [...six, 'quick_fix_max_lines', 'quick_fix_max_files', 'tool_stall_minutes'];
    const bytesOf = (digest: string, saved: WorkflowSnapshotV1): Buffer => Buffer.from(`${JSON.stringify({ digest, payload: saved }, null, 2)}\n`);
    const old = bytesOf(workflowSnapshotDigest(payload), payload);
    await writeWorkflowSnapshot(jobDir, old);
    await writeFile(join(dir, STATE_VERSION_FILE), `${STATE_VERSION}\n`);
    await checkStateVersion(dir);
    const read = (await readVerifiedSnapshot(jobDir, 'workflow'))!;
    assert.deepEqual({ digest: read.digest, payload: read.payload }, JSON.parse(old.toString('utf8')));
    assert.deepEqual([await readFile(join(jobDir, SNAPSHOT_FILE)), await readdir(jobDir), await versionIn(dir)], [old, [SNAPSHOT_FILE], String(STATE_VERSION)]);

    const changed = structuredClone(payload);
    changed.workflow.limits.quick_fix_max_files = 5;
    await writeWorkflowSnapshot(jobDir, bytesOf(read.digest, changed));
    await assert.rejects(readVerifiedSnapshot(jobDir, 'workflow'), { code: 'snapshot_mismatch' });
    const turned: WorkflowSnapshotV1 = { ...payload, resolved_limits: [...six, 'quick_fix_max_files', 'quick_fix_max_lines', 'tool_stall_minutes'] };
    await writeWorkflowSnapshot(jobDir, bytesOf(workflowSnapshotDigest(turned), turned));
    await assert.rejects(readVerifiedSnapshot(jobDir, 'workflow'), { code: 'snapshot_malformed' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the migration 33 → 34 (the form of the merge request in a snapshot\'s step) rewrites nothing: a snapshot without title and template stays byte for byte and reads back as it was, one of the new format keeps both; a runner of format 33 refuses the state it leaves', async () => {
  const dir = await stateDir();
  try {
    const jobDir = join(dir, 'jobs', 'app', 'B-1');
    const settings = join(dir, 'settings');
    await mkdir(jobDir, { recursive: true });
    await mkdir(join(settings, 'workflows'), { recursive: true });
    const config = { review: true, gate: { on: true, codexPath: '/bin/codex' }, claudeReview: 'ticket', sources: {} } as unknown as Config;
    const claimed = (): Promise<Buffer> => prepareWorkflowSnapshot({ name: 'app', readCheckout: '/repo', workCheckout: '/repo' }, config, '', undefined, settings, { members: async () => new Set() });
    // A workflow claim's snapshot of a workspace that states no form: as version 33 wrote it.
    const old = await claimed();
    assert.doesNotMatch(old.toString('utf8'), /"(?:title|template)":/);
    await writeWorkflowSnapshot(jobDir, old);
    await writeFile(join(dir, STATE_VERSION_FILE), '33\n');
    assert.deepEqual(await checkStateVersion(dir), { found: 33, version: STATE_VERSION, migrated: since(33) });
    assert.deepEqual([await readFile(join(jobDir, SNAPSHOT_FILE)), await readdir(jobDir)], [old, [SNAPSHOT_FILE]]);
    const read = (await readVerifiedSnapshot(jobDir, 'workflow'))!;
    assert.deepEqual({ digest: read.digest, payload: read.payload }, JSON.parse(old.toString('utf8')));
    // A claim of this version with both fields, read back as it was written.
    await writeFile(join(settings, 'workflows', 'app.yaml'), 'schema_version: 1\nextends: classic\nsteps:\n  mr_text: {title: "{ticket} | {summary}", template: "## What changes\\n"}\n');
    const newer = join(dir, 'jobs', 'app', 'B-2');
    await mkdir(newer);
    await writeWorkflowSnapshot(newer, await claimed());
    assert.match(JSON.stringify((await readVerifiedSnapshot(newer, 'workflow'))!.payload.workflow), /"id":"mr_text",[^{}]*(?:\{[^{}]*\}[^{}]*)*"title":"\{ticket\} \| \{summary\}","template":"## What changes\\n"/);
    // An older runner (format 33) refuses the state: its snapshot check knows neither of the two fields.
    await assert.rejects(checkStateVersion(dir, { current: 33 }), (error: unknown) => error instanceof FactoryError && error.code === 'state_too_new');
    assert.equal(await versionIn(dir), String(STATE_VERSION));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the migration 34 → 35 keeps an unmarked own attempt and its binding', async () => {
  const dir = await stateDir();
  try {
    const jobDir = join(dir, 'jobs', 'app', 'B-1');
    await mkdir(jobDir, { recursive: true });
    const [visit, session, at] = ['20261224T100000000Z-0000abcd', '20261224T100100000Z-0000abcd', '2026-12-24T10:00:00.000Z'];
    const total = { total: 0, complete: true };
    const resultRef = { attempt: session, step: 'skill', iteration: 1, path: `iterations/001/skill.result-${session}.json`, sha256: 'b'.repeat(64) };
    // An own step's visit as version 34 wrote it: bound, without own_launch.
    const old = JSON.stringify({
      schema_version: 1, workspace: 'app', ticket: 'B-1', created_at: at, snapshot_digest: 'a'.repeat(64),
      position: { stepId: 'human_review', attempt: visit }, counters: { iterations: 1, edgeUses: {} },
      attempts: { [visit]: { stepId: 'human_review', startedAt: at, usageKeys: ['claude'], disposition: 'active', artifacts: [], adapterAttempt: session, resultRef } },
      context: { facts: {}, edgeCapSettings: {} }, usage: { claude_usd: total, codex_tokens: total },
      results: {}, effects: {}, sessions: {}, decisions: { pending: null, last: null, applied: [] },
    });
    const path = join(jobDir, 'workflow.checkpoint.json');
    await writeFile(path, old);
    await writeFile(join(dir, STATE_VERSION_FILE), '34\n');
    assert.deepEqual(await checkStateVersion(dir), { found: 34, version: STATE_VERSION, migrated: since(34) });
    const kept = await readFile(path, 'utf8');
    assert.equal(kept, old);
    const attempt = parseCheckpoint(JSON.parse(kept)).attempts[visit];
    assert.deepEqual([attempt?.resultRef, attempt?.own_launch], [resultRef, undefined]);
    // An older runner (format 34) refuses the state: its checkpoint check knows no own_launch.
    await assert.rejects(checkStateVersion(dir, { current: 34 }), (error: unknown) => error instanceof FactoryError && error.code === 'state_too_new');
    assert.equal(await versionIn(dir), String(STATE_VERSION));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the migrations 35 → 50 rewrite nothing: the saved answer of a workflow step\'s session has no exit code, no person\'s answer and no count of changes, and a pickup still follows it', async () => {
  const dir = await stateDir();
  try {
    const at = '2026-12-26T10:00:00.000Z';
    const [visit, session] = ['20261226T095900000Z-0000beef', '20261226T100000000Z-0000abcd'];
    const job = join(dir, 'jobs', 'app', 'T-1');
    const folder = join(job, 'iterations', '000');
    await mkdir(folder, { recursive: true });
    const old = JSON.stringify({
      schema_version: 1, step: 'skill', step_id: 'read', attempt: session, iteration: 0, status: 'pass', reason: null, classic_reason: null, reused_from: null, omissions: [], evidence: [], findings: [],
      metrics: { seconds: 0, cost_usd: 0.05, tokens: null, model: 'opus', model_version: null, effort: 'high', role: 'advisory' },
      own: { workflow_attempt: visit, started_at: at, ended_at: at, summary: 'Clear.', error: null, left_out: 0, routable: true },
    });
    const path = join(folder, `skill.result-${session}.json`);
    await writeFile(path, old);
    await writeFile(join(dir, STATE_VERSION_FILE), '35\n');
    assert.deepEqual(await checkStateVersion(dir), { found: 35, version: STATE_VERSION, migrated: since(35) });
    assert.equal(await readFile(path, 'utf8'), old);
    const answer = await markedAnswer(job, { stepId: 'read', own_launch: { session, iteration: 0 } }, visit);
    assert.deepEqual([answer?.result.status, answer?.own.summary, answer?.own.exit_code, answer?.own.answer, answer?.own.changes_requested], ['pass', 'Clear.', undefined, undefined, undefined]);
    // Older runners refuse the state: they cannot load a command (35), take an answer (36), load a
    // question (37), hand off a command's files (38), follow a judgement (39), hand off a skill's files
    // (40), read an answer at a used-up edge (41), hand a job from its readers to the Implementer (42),
    // load a command or a question before Implement (43), go through a row of readers after it (44),
    // run a command and ask a question there (45), hold a plan that waits for a decision (46), read a
    // note that allows a follow-up (47), return a marked rule's finding before the reviews (48) or
    // load a question that offers drafts (49).
    for (const current of [35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49]) {
      await assert.rejects(checkStateVersion(dir, { current }), (error: unknown) => error instanceof FactoryError && error.code === 'state_too_new', String(current));
    }
    assert.equal(await versionIn(dir), '50');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the migration 36 → 37 rewrites nothing: a job that stands at a command without a result keeps its stop and the mark of its launch, which is what an answer needs', async () => {
  const dir = await stateDir();
  try {
    const at = '2026-12-27T10:00:00.000Z';
    const [visit, session] = ['20261227T095900000Z-0000beef', '20261227T095901000Z-0000abcd'];
    const jobs = new JobStore(dir);
    const stopped: Job = {
      workspace: 'app', ticket: 'C-1', branch: 'C-1-launch', base: 'main', continues: null, builds_on: null, builds_on_commit: null,
      base_commit: 'a'.repeat(40), state: 'needs_human', worktree: '/wt/C-1', prepared_commit: null, iteration: 0, fixes: 0, gate_fixes: 0, gate_tokens: 0,
      session_id: null, mr: null, target_commit: null, mr_attempts: 0, mr_conflict_turn: false, engine: 'workflow', workflow_decision: 'entry:start', created_at: '2026-12-27T09:00:00.000Z', updated_at: at,
      error: { code: 'own_command_unknown', message: 'The step launch has no result. Its command was cut off while it ran. What its command did is not known. Check that first, because sf retry runs it again.' },
    };
    await jobs.write(stopped);
    const total = { total: 0, complete: true };
    const files = [join(dir, 'jobs', 'app', 'C-1', 'job.json'), join(dir, 'jobs', 'app', 'C-1', 'workflow.checkpoint.json')] as const;
    await writeFile(files[1], JSON.stringify({
      schema_version: 1, workspace: 'app', ticket: 'C-1', created_at: stopped.created_at, snapshot_digest: 'a'.repeat(64),
      position: { stepId: 'launch', attempt: visit }, counters: { iterations: 0, edgeUses: {} },
      attempts: { [visit]: { stepId: 'launch', startedAt: '2026-12-27T09:59:00.000Z', usageKeys: [], disposition: 'active', artifacts: [], own_launch: { session, iteration: 0 } } },
      context: { facts: {}, edgeCapSettings: {} }, usage: { claude_usd: total, codex_tokens: total },
      results: {}, effects: {}, sessions: {}, decisions: { pending: null, last: null, applied: [] },
    }));
    const read = (): Promise<string[]> => Promise.all(files.map((path) => readFile(path, 'utf8')));
    const old = await read();
    await writeFile(join(dir, STATE_VERSION_FILE), '36\n');
    assert.deepEqual(await checkStateVersion(dir), { found: 36, version: STATE_VERSION, migrated: since(36) });
    assert.deepEqual(await read(), old);
    assert.deepEqual(await jobs.read('app', 'C-1'), stopped);
    assert.deepEqual(parseCheckpoint(JSON.parse(old[1]!)).attempts[visit]?.own_launch, { session, iteration: 0 });
    // An older runner (format 36) refuses the state: it knows no request of the kind answer.
    await assert.rejects(checkStateVersion(dir, { current: 36 }), (error: unknown) => error instanceof FactoryError && error.code === 'state_too_new');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the migration 37 → 38 changes only the version, and a runner that cannot load questions refuses the new state', async () => {
  const dir = await stateDir();
  try {
    const path = join(dir, STATE_VERSION_FILE);
    await writeFile(path, '37\n');
    assert.deepEqual(await checkStateVersion(dir, { current: 38 }), { found: 37, version: 38, migrated: [37] });
    await assert.rejects(checkStateVersion(dir, { current: 37 }), { code: 'state_too_new' });
    assert.equal(await versionIn(dir), '38');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the migration 38 → 39 changes only the version, and a runner that cannot hand off command files refuses the new state', async () => {
  const dir = await stateDir();
  try {
    const snapshot = join(dir, 'workflow.snapshot.json');
    const old = '{"files":["route.txt"]}\n';
    await writeFile(snapshot, old);
    await writeFile(join(dir, STATE_VERSION_FILE), '38\n');
    assert.deepEqual(await checkStateVersion(dir, { current: 39 }), { found: 38, version: 39, migrated: [38] });
    assert.equal(await readFile(snapshot, 'utf8'), old);
    await assert.rejects(checkStateVersion(dir, { current: 38 }), { code: 'state_too_new' });
    assert.equal(await versionIn(dir), '39');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the migration 43 → 44 changes only the version, and a runner that cannot load a command or a question before Implement refuses the new state', async () => {
  const dir = await stateDir();
  try {
    const snapshot = join(dir, 'workflow.snapshot.json');
    const old = '{"flow":{"id":"root","kind":"sequential","children":[{"id":"look","action":"skill"},{"id":"implement"}]}}\n';
    await writeFile(snapshot, old);
    await writeFile(join(dir, STATE_VERSION_FILE), '43\n');
    assert.deepEqual(await checkStateVersion(dir, { current: 44 }), { found: 43, version: 44, migrated: [43] });
    assert.deepEqual([await readFile(snapshot, 'utf8'), (await readdir(dir)).toSorted()], [old, [STATE_VERSION_FILE, 'workflow.snapshot.json'].toSorted()]);
    await assert.rejects(checkStateVersion(dir, { current: 43 }), { code: 'state_too_new' });
    assert.equal(await versionIn(dir), '44');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the migration 42 → 43 changes only the version, and a runner that cannot hand a job to the Implementer refuses the new state', async () => {
  const dir = await stateDir();
  try {
    const snapshot = join(dir, 'workflow.snapshot.json');
    const old = '{"flow":{"id":"root","kind":"sequential","children":[{"id":"implement"}]}}\n';
    await writeFile(snapshot, old);
    await writeFile(join(dir, STATE_VERSION_FILE), '42\n');
    assert.deepEqual(await checkStateVersion(dir, { current: 43 }), { found: 42, version: 43, migrated: [42] });
    assert.equal(await readFile(snapshot, 'utf8'), old);
    await assert.rejects(checkStateVersion(dir, { current: 42 }), { code: 'state_too_new' });
    assert.equal(await versionIn(dir), '43');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the migration 45 → 46 changes only the version, and a runner that cannot load a command or a question after Implement refuses the new state', async () => {
  const dir = await stateDir();
  try {
    const snapshot = join(dir, 'workflow.snapshot.json');
    const old = '{"flow":{"id":"root","kind":"sequential","children":[{"id":"implement"},{"id":"read"},{"id":"again"},{"id":"fix"}]}}\n';
    await writeFile(snapshot, old);
    await writeFile(join(dir, STATE_VERSION_FILE), '45\n');
    assert.deepEqual(await checkStateVersion(dir, { current: 46 }), { found: 45, version: 46, migrated: [45] });
    assert.deepEqual([await readFile(snapshot, 'utf8'), (await readdir(dir)).toSorted()], [old, [STATE_VERSION_FILE, 'workflow.snapshot.json'].toSorted()]);
    await assert.rejects(checkStateVersion(dir, { current: 45 }), { code: 'state_too_new' });
    assert.equal(await versionIn(dir), '46');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the migration 46 → 47 rewrites nothing: a queue entry\'s revision, the note after a revision and its attempt read as before, without a wait; the new fields read back, malformed ones are none; a runner that knows no such wait refuses the new state', async () => {
  const dir = await stateDir();
  try {
    const at = '2026-12-28T10:00:00.000Z';
    const [ref, text, check] = [{ workspace: 'app', ticket: 'W-1' }, 'a'.repeat(64), 'b'.repeat(64)];
    const [queue, files] = [new QueueStore(dir, 3), new RevisionFiles(dir)];
    const revision: RevisionState = { text_sha256: text, rounds: 1, failures: 0, retry_at: null, recheck_after: [], question_id: null, forced: null, apply: null };
    const note: RecheckBoundary = { text_sha256: text, at, reason: 'after_revision' };
    const attempt = { at, round: 1, tokens: { input: 1, cached_input: 0, output: 1 }, check: { text_sha256: check, at }, input_sha256: check, saved_sha256: text, error: null } as unknown as RevisionAttempt;
    const name = RevisionFiles.attemptName(check, 1);
    await queue.write({ ...(await queue.read()), entries: [{ ...ref, queued_at: at, revision }] });
    await files.writeBoundary(ref, note);
    await files.writeAttempt(ref, name, attempt);
    const paths = [join(dir, 'queue.json'), join(files.dir('app', 'W-1'), 'boundary.json'), join(dir, 'checks', 'app', 'W-1', name)];
    const read = (): Promise<string[]> => Promise.all(paths.map((path) => readFile(path, 'utf8')));
    const old = await read();
    await writeFile(join(dir, STATE_VERSION_FILE), '46\n');
    assert.deepEqual(await checkStateVersion(dir, { current: 47 }), { found: 46, version: 47, migrated: [46] });
    assert.deepEqual(await read(), old);
    assert.deepEqual([(await queue.read()).entries[0]!.revision, await files.boundary(ref), await files.attempt(ref, name)], [revision, note, attempt]);
    // What version 47 adds.
    const waits = { blockers: 1, majors: 2, row: 'plan needs you: [blocker] ## Behaviour: a decision is missing: Which?', question: 'app/W-1: 3 findings' };
    const answers = [{ finding: 1, result: 'waits' as const, reason: 'Which?', line: null }];
    await queue.write({ ...(await queue.read()), entries: [{ ...ref, queued_at: at, revision: { ...revision, asked_text_sha256: text } }] });
    await files.writeBoundary(ref, { ...note, waits });
    await files.writeAttempt(ref, name, { ...attempt, answers, waits });
    assert.deepEqual([(await queue.read()).entries[0]!.revision, await files.boundary(ref), await files.attempt(ref, name)], [{ ...revision, asked_text_sha256: text }, { ...note, waits }, { ...attempt, answers, waits }]);
    await files.writeAttempt(ref, name, { ...attempt, waits: { ...waits, blockers: 'one' as unknown as number } });
    await writeFile(paths[1]!, JSON.stringify({ ...note, waits: { ...waits, more: 1 } }));
    assert.deepEqual([await files.boundary(ref), await files.attempt(ref, name)], [undefined, undefined]);
    await assert.rejects(checkStateVersion(dir, { current: 46 }), { code: 'state_too_new' });
    assert.equal(await versionIn(dir), '47');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the migration 48 → 49 rewrites nothing: a version\'s record without a mark reads as before, one with a mark reads back, and a runner at 48 refuses the new state', async () => {
  const dir = await stateDir();
  try {
    const path = join(dir, 'jobs', 'app', 'T-1', 'iterations', '001', 'meta.json');
    const finding = { rule: 'no-todo', message: 'No TODO.', path: 'a.ts', lines: [3], matches: 1 };
    const meta = (found: object): string => `${JSON.stringify({ n: 1, files: [], truncated: false, rule_checks: { findings: [found], more: 0, unchecked: 0, problems: [] } }, null, 2)}\n`;
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, meta(finding));
    await writeFile(join(dir, STATE_VERSION_FILE), '48\n');
    assert.deepEqual(await checkStateVersion(dir, { current: 49 }), { found: 48, version: 49, migrated: [48] });
    assert.equal(await readFile(path, 'utf8'), meta(finding));
    const jobs = new JobStore(dir);
    assert.deepEqual((await jobs.readMeta('app', 'T-1', 1)).rule_checks?.findings, [finding]);
    // What version 49 adds.
    await writeFile(path, meta({ ...finding, early: true }));
    assert.deepEqual((await jobs.readMeta('app', 'T-1', 1)).rule_checks?.findings, [{ ...finding, early: true }]);
    await assert.rejects(checkStateVersion(dir, { current: 48 }), { code: 'state_too_new' });
    assert.equal(await versionIn(dir), '49');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the migration 49 → 50 rewrites nothing: a workflow saved with a job reads as before, one whose question names the step of its drafts keeps the name, and a runner at 49 refuses the new state', async () => {
  const dir = await stateDir();
  try {
    const [settings, jobDir] = [join(dir, 'settings'), join(dir, 'jobs', 'app', 'T-1')];
    await mkdir(join(settings, 'workflows'), { recursive: true });
    await mkdir(jobDir, { recursive: true });
    const config = { review: true, gate: { on: true, codexPath: '/bin/codex' }, claudeReview: 'ticket', sources: {} } as unknown as Config;
    const claimed = async (choose: string): Promise<Buffer> => {
      await writeFile(join(settings, 'workflows', 'app.yaml'), `schema_version: 1
extends: classic
insert_before:
  - {before: implement, step: {id: drafts, action: skill, skills: [tdd]}}
  - {before: implement, step: {id: pick, action: ask, text: Which drafts?${choose}}}
`);
      return prepareWorkflowSnapshot({ name: 'app', readCheckout: '/repo', workCheckout: '/repo' }, config, '', undefined, settings, { members: async () => new Set(['tdd']) });
    };
    const read = async (): Promise<unknown> => {
      const { digest, payload } = (await readVerifiedSnapshot(jobDir, 'workflow'))!;
      return { digest, payload };
    };
    const chosen = async (): Promise<string | undefined> => {
      const { payload } = (await readVerifiedSnapshot(jobDir, 'workflow'))!;
      return place(payload.workflow.flow).map(({ node }) => node as Step).find(({ id }) => id === 'pick')?.choose;
    };
    const path = join(jobDir, SNAPSHOT_FILE);
    const old = await claimed('');
    await writeWorkflowSnapshot(jobDir, old);
    await writeFile(join(dir, STATE_VERSION_FILE), '49\n');
    assert.deepEqual(await checkStateVersion(dir, { current: 50 }), { found: 49, version: 50, migrated: [49] });
    assert.deepEqual(await readFile(path), old);
    assert.deepEqual([await read(), await chosen()], [JSON.parse(old.toString('utf8')), undefined]);
    // What version 50 adds.
    const choosing = await claimed(', choose: drafts');
    await writeFile(path, choosing);
    assert.deepEqual([await read(), await chosen()], [JSON.parse(choosing.toString('utf8')), 'drafts']);
    await assert.rejects(checkStateVersion(dir, { current: 49 }), { code: 'state_too_new' });
    assert.equal(await versionIn(dir), '50');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the migration 47 → 48 rewrites nothing: the notes after a revision and after a landing read as before, without a follow-up allowed; the new field reads back, any other value than true makes no note; a runner at 47 refuses the new state', async () => {
  const dir = await stateDir();
  try {
    const files = new RevisionFiles(dir);
    const waits = { blockers: 1, majors: 0, row: 'plan needs you: [blocker] ## Behaviour: a decision is missing: Which?', question: 'app/W-1: 1 finding' };
    const note: RecheckBoundary = { text_sha256: 'a'.repeat(64), at: '2026-12-28T10:00:00.000Z', reason: 'after_revision' };
    const notes: Array<[string, RecheckBoundary]> = [['W-1', note], ['W-2', { ...note, waits }], ['W-3', { ...note, reason: 'after_landing' }]];
    const path = (ticket: string): string => join(files.dir('app', ticket), 'boundary.json');
    const read = (): Promise<string[]> => Promise.all(notes.map(([ticket]) => readFile(path(ticket), 'utf8')));
    for (const [ticket, old] of notes) {
      await files.writeBoundary({ workspace: 'app', ticket }, old);
    }
    const old = await read();
    await writeFile(join(dir, STATE_VERSION_FILE), '47\n');
    assert.deepEqual(await checkStateVersion(dir, { current: 48 }), { found: 47, version: 48, migrated: [47] });
    assert.deepEqual(await read(), old);
    for (const [ticket, kept] of notes) {
      assert.deepEqual(await files.boundary({ workspace: 'app', ticket }), kept, ticket);
    }
    // What version 48 adds.
    const ref = { workspace: 'app', ticket: 'W-2' };
    await files.writeBoundary(ref, { ...note, waits, allow_follow_up: true });
    assert.deepEqual(await files.boundary(ref), { ...note, waits, allow_follow_up: true });
    for (const value of [false, 'true', null]) {
      await writeFile(path('W-2'), JSON.stringify({ ...note, allow_follow_up: value }));
      assert.equal(await files.boundary(ref), undefined, String(value));
    }
    await assert.rejects(checkStateVersion(dir, { current: 47 }), { code: 'state_too_new' });
    assert.equal(await versionIn(dir), '48');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a saved workflow of version 45 whose row of readers is longer than the settings allow, all of them off, loads after the migration; the same row in the settings is refused', async () => {
  const dir = await stateDir();
  try {
    const [settings, jobDir] = [join(dir, 'settings'), join(dir, 'jobs', 'app', 'B-1')];
    await mkdir(join(settings, 'workflows'), { recursive: true });
    await mkdir(jobDir, { recursive: true });
    const short = Array.from({ length: 40 }, (_each, n) => `r${n}_`);
    const long = short.map((id) => id.padEnd(1900, 'x'));
    const row = (ids: readonly string[]): Promise<void> => writeFile(join(settings, 'workflows', 'app.yaml'), `schema_version: 1\nextends: classic\ninsert_after:\n${ids.map((id) => `  - {after: implement, step: {id: ${id}, executor: claude, action: skill, skills: [tdd], findings: comments, optional: true, enabled: false}}\n`).join('')}`);
    const config = { review: true, gate: { on: true, codexPath: '/bin/codex' }, claudeReview: 'ticket', sources: {} } as unknown as Config;
    const claimed = (): Promise<Buffer> => prepareWorkflowSnapshot({ name: 'app', readCheckout: '/repo', workCheckout: '/repo' }, config, '', undefined, settings, { members: async () => new Set(['tdd']) });
    // Version 45 had no bound, so the long names go into a claim of the short ones.
    await row(short);
    const { payload } = JSON.parse((await claimed()).toString('utf8').replaceAll(/"(r\d+_)"/g, (_all, id: string) => JSON.stringify(long[short.indexOf(id)]))) as { payload: WorkflowSnapshotV1 };
    const old = Buffer.from(`${JSON.stringify({ digest: workflowSnapshotDigest(payload), payload }, null, 2)}\n`);
    await writeWorkflowSnapshot(jobDir, old);
    await writeFile(join(dir, STATE_VERSION_FILE), '45\n');
    assert.deepEqual(await checkStateVersion(dir), { found: 45, version: STATE_VERSION, migrated: since(45) });
    assert.deepEqual(await readFile(join(jobDir, SNAPSHOT_FILE)), old);
    const read = (await readVerifiedSnapshot(jobDir, 'workflow'))!;
    assert.deepEqual({ digest: read.digest, payload: read.payload }, JSON.parse(old.toString('utf8')));
    assert.deepEqual(readersAfter(read.payload.workflow).readers.map(({ step }) => [step.id, step.enabled]), long.map((id) => [id, false]));

    await row(long);
    await assert.rejects(claimed(), ({ message }: Error) => /^workflows\/app\.yaml:36:\d+: insert_after\.32\.step\.action: Too many steps stand after implement: one Fix has to name them all\. Take some out\.$/.test(message));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the migration 44 → 45 changes only the version, and a runner that knows no row of readers after Implement refuses the new state', async () => {
  const dir = await stateDir();
  try {
    const snapshot = join(dir, 'workflow.snapshot.json');
    const old = '{"flow":{"id":"root","kind":"sequential","children":[{"id":"implement"},{"id":"read"},{"id":"fix"}]}}\n';
    await writeFile(snapshot, old);
    await writeFile(join(dir, STATE_VERSION_FILE), '44\n');
    assert.deepEqual(await checkStateVersion(dir, { current: 45 }), { found: 44, version: 45, migrated: [44] });
    assert.equal(await readFile(snapshot, 'utf8'), old);
    await assert.rejects(checkStateVersion(dir, { current: 44 }), { code: 'state_too_new' });
    assert.equal(await versionIn(dir), '45');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the migration 41 → 42 changes only the version: a job at a used-up edge keeps its stop and its checkpoint, which has no answer, and a runner that knows no such question refuses the new state', async () => {
  const dir = await stateDir();
  try {
    const [created, visit] = ['2026-12-27T09:00:00.000Z', '20261227T095900000Z-0000beef'];
    const jobs = new JobStore(dir);
    const stopped: Job = {
      workspace: 'app', ticket: 'C-1', branch: 'C-1-launch', base: 'main', continues: null, builds_on: null, builds_on_commit: null,
      base_commit: 'a'.repeat(40), state: 'needs_human', worktree: '/wt/C-1', prepared_commit: null, iteration: 0, fixes: 0, gate_fixes: 0, gate_tokens: 0,
      session_id: null, mr: null, target_commit: null, mr_attempts: 0, mr_conflict_turn: false, engine: 'workflow', workflow_decision: `result:${visit}`, created_at: created, updated_at: '2026-12-27T10:00:00.000Z',
      error: { code: 'workflow_edge_cap', message: 'Workflow edge again reached limit 1.' },
    };
    await jobs.write(stopped);
    const total = { total: 0, complete: true };
    const attempt = { stepId: 'launch', startedAt: created, usageKeys: [], disposition: 'completed', artifacts: [] };
    const checkpoint = {
      schema_version: 1, workspace: 'app', ticket: 'C-1', created_at: created, snapshot_digest: 'a'.repeat(64),
      position: { stepId: 'launch', attempt: visit }, counters: { iterations: 1, edgeUses: { 0: 1 } }, attempts: { [visit]: attempt },
      context: { facts: {}, edgeCapSettings: {} }, usage: { claude_usd: total, codex_tokens: total },
      results: { launch: { stepId: 'launch', attempt: visit, status: 'fail', findings: [] } }, effects: {}, sessions: {}, decisions: { pending: null, last: null, applied: [] },
    };
    const path = join(dir, 'jobs', 'app', 'C-1', 'workflow.checkpoint.json');
    await writeFile(path, JSON.stringify(checkpoint));
    await writeFile(join(dir, STATE_VERSION_FILE), '41\n');
    assert.deepEqual(await checkStateVersion(dir, { current: 42 }), { found: 41, version: 42, migrated: [41] });
    assert.deepEqual([await jobs.read('app', 'C-1'), await readFile(path, 'utf8')], [stopped, JSON.stringify(checkpoint)]);
    assert.equal(parseCheckpoint(JSON.parse(await readFile(path, 'utf8'))).attempts[visit]?.cap_answer, undefined);
    await assert.rejects(checkStateVersion(dir, { current: 41 }), { code: 'state_too_new' });
    assert.equal(await versionIn(dir), '42');
    // The answer that the new version saves: a Yes or a No and at most 2,000 characters, on a visit that has ended.
    const answered = (answer: unknown, disposition = 'completed'): unknown => ({ ...checkpoint, attempts: { [visit]: { ...attempt, disposition, cap_answer: answer } }, ...(disposition === 'completed' ? {} : { results: {} }) });
    for (const answer of [{ answer: 'yes', text: '' }, { answer: 'no', text: 'x'.repeat(2000) }]) {
      assert.deepEqual(parseCheckpoint(answered(answer)).attempts[visit]?.cap_answer, answer);
    }
    for (const bad of [answered({ answer: 'maybe', text: '' }), answered({ answer: 'yes' }), answered({ answer: 'yes', text: 'x'.repeat(2001) }), answered({ answer: 'yes', text: '', at: created }), answered({ answer: 'yes', text: '' }, 'active')]) {
      assert.throws(() => parseCheckpoint(bad), { code: 'checkpoint_malformed' }, JSON.stringify(bad).slice(0, 80));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
