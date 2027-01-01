// Unit tests of the transition decision records (src/decision-records.ts) and their
// settings snapshots (src/decision-settings.ts): snapshot reuse, rollover and immutability, the
// allowlist, a legacy job folder, recovery after an interruption before the classic write, after it,
// during the append and after a complete append (each settled twice), the commit order, a live
// writer's pending record, result references, and shadow write failures as coverage gaps.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../src/config.js';
import { ACTION_DECIDERS, DECISIONS_FILE, DecisionRecorder, type DecisionRow, GAPS, gapLine, PENDING_DIR } from '../src/decision-records.js';
import { configPart, currentSnapshot, gateRunPart, jobPart, type Observed, observeSettings, SETTINGS_DIR, settingsId, workspacePart } from '../src/decision-settings.js';
import { FactoryError } from '../src/errors.js';
import { type Job, type JobAction, type JobState, JobStore } from '../src/jobs.js';

const at = (second: number): string => `2026-12-11T10:00:${String(second).padStart(2, '0')}.000Z`;
// A pid no process has: the writer of a pending record that ended.
const DEAD_PID = 2 ** 22 + 17;

function baseJob(state: JobState, updated: string): Job {
  return {
    workspace: 'app', ticket: 'T-1', branch: 'T-1-x', base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, target_commit: null,
    worktree: null, prepared_commit: null, mr_attempts: 0, mr_conflict_turn: false, fixes: 0, gate_fixes: 0, gate_tokens: 0, state, iteration: 1, session_id: null,
    mr: null, created_at: at(0), updated_at: updated, claude_review: true, fix_session: 'resume',
  };
}

interface World {
  root: string;
  jobs: JobStore;
  dir: string;
  logs: string[];
  // The pids of the other processes that still run.
  live: Set<number>;
  settings: { config: Observed['config'] };
  recorder: DecisionRecorder;
}

async function world(name: string): Promise<World> {
  const root = await mkdtemp(join(tmpdir(), `sf-decisions-${name}-`));
  const jobs = new JobStore(root);
  const logs: string[] = [];
  const live = new Set<number>();
  const settings = { config: { max_turns: 150 } as Observed['config'] };
  const recorder = new DecisionRecorder({
    jobs, lockDir: join(root, 'locks', 'decisions'), log: (line) => logs.push(line), alive: (owner) => live.has(owner.pid),
    observe: async (job) => ({ config: settings.config, workspace: undefined, ticket: undefined, job: jobPart(job), gate_run: undefined }),
  });
  await mkdir(jobs.dir('app', 'T-1'), { recursive: true });
  return { root, jobs, dir: jobs.dir('app', 'T-1'), logs, live, settings, recorder };
}

// A classic transition as Core.transition writes it, recorded around its write.
async function transition(w: World, job: Job, to: JobState, action: JobAction, ts: string, write?: () => Promise<void>): Promise<Job> {
  const next: Job = { ...job, state: to, updated_at: ts };
  await w.recorder.record(next, job.state, job.iteration, action, undefined, write ?? (async () => {
    await w.jobs.write(next);
    await w.jobs.appendEvent('app', 'T-1', { ts, iteration: job.iteration, state: { from: job.state, to } });
  }));
  return next;
}

async function rows(w: World): Promise<DecisionRow[]> {
  const text = await readFile(join(w.dir, DECISIONS_FILE), 'utf8').catch(() => '');
  assert.ok(text === '' || text.endsWith('\n'), JSON.stringify(text));
  return text.split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as DecisionRow);
}

const pendingNames = async (w: World): Promise<string[]> => readdir(join(w.dir, PENDING_DIR)).catch(() => []);

function rowOf(from: JobState | null, to: JobState, ts: string, action: JobAction = 'verdict'): DecisionRow {
  return { v: 1, id: randomUUID(), ts, iteration: 1, from, to, action, decided_by: 'rule', settings: 's1' };
}

// What the job's files hold now, as a pending record keeps it before its classic write.
async function beforeNow(w: World): Promise<{ events_bytes: number; job_ino: string | null }> {
  const events = await stat(w.jobs.eventsPath('app', 'T-1')).catch(() => undefined);
  const job = await stat(join(w.dir, 'job.json'), { bigint: true }).catch(() => undefined);
  return { events_bytes: events?.size ?? 0, job_ino: job === undefined ? null : String(job.ino) };
}

// The pending record a process left when it ended (pid: DEAD_PID unless given; before: nothing
// written before it unless given).
async function leftPending(w: World, row: DecisionRow, pid = DEAD_PID, before: { events_bytes: number; job_ino: string | null } = { events_bytes: 0, job_ino: null }): Promise<void> {
  await mkdir(join(w.dir, PENDING_DIR), { recursive: true });
  await writeFile(join(w.dir, PENDING_DIR, `${row.id}.json`), `${JSON.stringify({ v: 1, owner: { pid }, before, row })}\n`);
}

test('settings snapshots: the current one is reused while the values match; a change, also back to older values, gets the next id; a snapshot never changes', async () => {
  const w = await world('snapshots');
  const observed = (maxTurns: number, workspace?: Observed['workspace']): Observed => ({
    config: { max_turns: maxTurns }, workspace, ticket: undefined, job: { claude_review: true, fix_session: 'resume', important: false }, gate_run: undefined,
  });
  const ws = { handoff: null, guard: false, product: false, test_command: true, test_merged: false, e2e_command: false, last_review: false, auto_queue: false, auto_planner: false };
  assert.equal(await settingsId(w.dir, observed(150, ws), at(1)), 's1');
  const first = await readFile(join(w.dir, SETTINGS_DIR, 's1.json'), 'utf8');
  assert.equal(await settingsId(w.dir, observed(150, ws), at(2)), 's1');
  // The workspace not observed this time: the current snapshot's is kept, so nothing changed.
  assert.equal(await settingsId(w.dir, observed(150), at(3)), 's1');
  assert.equal(await settingsId(w.dir, observed(200), at(4)), 's2');
  assert.equal(await settingsId(w.dir, observed(150), at(5)), 's3');
  assert.deepEqual((await readdir(join(w.dir, SETTINGS_DIR))).sort(), ['s1.json', 's2.json', 's3.json']);
  assert.equal(await readFile(join(w.dir, SETTINGS_DIR, 's1.json'), 'utf8'), first);
  assert.equal((await stat(join(w.dir, SETTINGS_DIR, 's1.json'))).mode & 0o777, 0o400);
  const s2 = (await currentSnapshot(w.dir))!;
  assert.deepEqual([s2.v, s2.id, s2.at, s2.settings.config, s2.settings.workspace], [1, 's3', at(5), { max_turns: 150 }, ws]);
  assert.deepEqual(JSON.parse(await readFile(join(w.dir, SETTINGS_DIR, 's2.json'), 'utf8')).settings.config, { max_turns: 200 });

  // Two writers of new values at once: each gets its own id, neither overwrites the other.
  const ids = await Promise.all([settingsId(w.dir, observed(300), at(6)), settingsId(w.dir, observed(400), at(6))]);
  assert.deepEqual([...ids].sort(), ['s4', 's5']);
  for (const [index, id] of ids.entries()) {
    assert.deepEqual(JSON.parse(await readFile(join(w.dir, SETTINGS_DIR, `${id}.json`), 'utf8')).settings.config, { max_turns: [300, 400][index] });
  }
});

test('the settings allowlist: caps, timeouts, toggles, models and efforts by name; no token, path or command; null is a provider default', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sf-decisions-allowlist-'));
  const config = loadConfig({
    SF_STATE_DIR: root, SF_GATE: 'off', SF_GITHUB_TOKEN: 'ghp-very-secret', SF_CLAUDE: '/opt/hidden-claude/bin/claude', SF_WORKTREE_ROOT: '/srv/hidden-worktrees',
    SF_MAX_TURNS: '77', SF_REVIEW_MODEL: 'review-model-x', SF_SENSITIVE_PATHS: 'hidden/**', SF_GATE_FULL_PATHS: 'hidden-gate/**,db/migrations/**',
  });
  const part = configPart(config);
  assert.deepEqual(Object.keys(part).sort(), [
    'check_after_fix_min', 'check_after_start_min', 'claude_review', 'codex_effort', 'codex_model', 'e2e_timeout_ms', 'fix_session', 'gate', 'gate_full_paths_sha256',
    'gate_level', 'gate_max_rounds', 'gate_max_tokens', 'gate_timeout_ms', 'handoff', 'max_iterations', 'max_jobs', 'max_turns', 'model', 'review', 'review_effort', 'review_max_turns', 'review_model', 'rules_max_bytes', 'sandbox', 'simplify', 'test_lane', 'test_timeout_ms',
    'tool_stall_min', 'turn_limit_continues',
  ]);
  assert.deepEqual([part.max_turns, part.review_model, part.model, part.codex_model, part.gate], [77, 'review-model-x', null, null, false]);
  const text = JSON.stringify(part);
  for (const hidden of ['ghp-very-secret', 'hidden-claude', 'hidden-worktrees', 'hidden/**', 'hidden-gate', 'migrations', root]) {
    assert.ok(!text.includes(hidden), hidden);
  }
  // The gate's full-path globs only as their sha256: a change of them still rolls the snapshot.
  assert.match(String(part.gate_full_paths_sha256), /^[0-9a-f]{64}$/);
  const other = configPart(loadConfig({ SF_STATE_DIR: root, SF_GATE: 'off', SF_GATE_FULL_PATHS: 'db/migrations/**' }));
  assert.notEqual(other.gate_full_paths_sha256, part.gate_full_paths_sha256);
  const ws = workspacePart({
    name: 'app', readCheckout: '/srv/hidden', workCheckout: '/srv/hidden', testCommand: 'npm test -- --token=abc', e2eCommand: 'run e2e', guard: true,
    lastReviewSkill: '/srv/hidden-skill/SKILL.md', autoQueue: true, product: true,
  });
  assert.deepEqual(ws, {
    handoff: null, guard: true, product: true, test_command: true, test_merged: false, e2e_command: true, last_review: true, auto_queue: true, auto_planner: false,
  });
  assert.ok(!JSON.stringify(ws).includes('hidden'));
  assert.deepEqual(workspacePart({ name: 'app', readCheckout: '/x', workCheckout: '/x' }), {
    handoff: null, guard: false, product: false, test_command: false, test_merged: false, e2e_command: false, last_review: false, auto_queue: false, auto_planner: false,
  });
  assert.deepEqual(jobPart({ ...baseJob('working', at(1)), claude_review: undefined, fix_session: undefined, important: true }), { claude_review: true, fix_session: 'resume', important: true });
});

test('observed settings: the workspace as it resolves, the Task copy\'s overrides, the frozen job choices and the gate run\'s resolved model and effort; a part that cannot be read is not observed', async () => {
  const w = await world('observe');
  const config = loadConfig({ SF_STATE_DIR: w.root, SF_GATE: 'off' });
  const job = { ...baseJob('awaiting_review', at(1)), important: true as const, fix_session: 'fresh' as const };
  await w.jobs.writeTaskCopy('app', 'T-1', Buffer.from('---\nticket: T-1\nreview: codex\nimportant: true\n---\n\n# T-1\n'));
  await mkdir(w.jobs.iterationDir('app', 'T-1', 1), { recursive: true });
  await w.jobs.writeGate('app', 'T-1', 1, {
    reviewer: 'codex', error: 'x', model: 'gpt-x', model_source: 'env', reasoning_effort: null, reasoning_effort_source: 'unknown',
    tokens: { input: 0, output: 0, cached_input: 0, reasoning_output: 0 }, started_at: at(1), ended_at: at(1),
  } as never);
  const resolve = async (): Promise<never> => {
    throw new FactoryError('workspace_not_found', 'gone');
  };
  const observed = await observeSettings(config, resolve, w.jobs, job);
  assert.deepEqual([observed.workspace, observed.ticket, observed.job], [undefined, { review: 'codex', fix_session: null, important: true }, { claude_review: true, fix_session: 'fresh', important: true }]);
  assert.deepEqual(observed.gate_run, { model: 'gpt-x', model_source: 'env', reasoning_effort: null, reasoning_effort_source: 'unknown' });
  // The start's own overrides win over the copy; no gate run before the first iteration.
  const started = await observeSettings(config, async () => ({ name: 'app', readCheckout: '/x', workCheckout: '/x', handoff: 'off' }), w.jobs, { ...job, iteration: 0 }, { review: null, fix_session: 'resume', important: false });
  assert.deepEqual([started.workspace?.handoff, started.ticket, started.gate_run], ['off', { review: null, fix_session: 'resume', important: false }, undefined]);
  assert.equal(gateRunPart({ model: 1 }), undefined);
  // Who decides by the action alone: the usage-reset timer, and a shared Resume whose origin is lost.
  assert.deepEqual([ACTION_DECIDERS.limit_reset, ACTION_DECIDERS.resume, ACTION_DECIDERS.say], ['timer', 'unknown', { command: 'say', actor: 'user' }]);
  // Reached by more than one command: push (approve, retry, mr create), ask_for_changes (say, quickfix).
  assert.deepEqual([ACTION_DECIDERS.push, ACTION_DECIDERS.ask_for_changes], ['unknown', 'unknown']);
});

test('symbolic links in place of the record folders are refused: the transition goes on, the gap is logged, nothing is written through them', async () => {
  for (const folder of [SETTINGS_DIR, PENDING_DIR]) {
    const w = await world(`link-${folder}`);
    await mkdir(join(w.root, 'elsewhere'));
    await symlink(join(w.root, 'elsewhere'), join(w.dir, folder));
    const job = baseJob('awaiting_review', at(1));
    await w.jobs.write(job);
    await transition(w, job, 'needs_human', 'verdict', at(2));
    assert.equal((await w.jobs.read('app', 'T-1'))!.state, 'needs_human');
    assert.deepEqual(await readdir(join(w.root, 'elsewhere')), [], folder);
    assert.deepEqual(w.logs, [gapLine('app', 'T-1', 'prepare')], folder);
    assert.deepEqual(await rows(w), []);
  }
});

test('a legacy job folder: settling it changes nothing; its next covered transition starts the records with s1', async () => {
  const w = await world('legacy');
  const job = baseJob('awaiting_review', at(1));
  await w.jobs.write(job);
  await w.jobs.appendEvent('app', 'T-1', { ts: at(1), iteration: 1, state: { from: 'working', to: 'awaiting_review' } });
  await w.recorder.reconcile('app', 'T-1');
  assert.deepEqual((await readdir(w.dir)).sort(), ['events.jsonl', 'job.json']);
  assert.equal((await w.jobs.read('app', 'T-1'))!.state, 'awaiting_review');
  await transition(w, job, 'needs_human', 'verdict', at(2));
  const [row] = await rows(w);
  assert.deepEqual([row!.from, row!.to, row!.action, row!.decided_by, row!.settings, row!.ts, row!.iteration], ['awaiting_review', 'needs_human', 'verdict', 'rule', 's1', at(2), 1]);
  assert.deepEqual(await pendingNames(w), []);
  assert.deepEqual(w.logs, []);
});

test('recorded transitions: one row each, a same-state one too, in order; a settings change rolls the snapshot; a refused classic write leaves no row and its error unchanged', async () => {
  const w = await world('order');
  let job = await transition(w, baseJob('awaiting_review', at(1)), 'needs_human', 'verdict', at(2));
  job = await transition(w, job, 'needs_human', 'mr_retry', at(3));
  w.settings.config = { max_turns: 200 };
  job = await transition(w, job, 'working', 'say', at(4));
  const refusal = new FactoryError('job_invalid', 'the write failed');
  await assert.rejects(transition(w, job, 'needs_human', 'publish', at(5), async () => {
    throw refusal;
  }), (error) => error === refusal);
  const recorded = await rows(w);
  assert.deepEqual(recorded.map((row) => [row.from, row.to, row.action, row.settings]), [
    ['awaiting_review', 'needs_human', 'verdict', 's1'], ['needs_human', 'needs_human', 'mr_retry', 's1'], ['needs_human', 'working', 'say', 's2'],
  ]);
  assert.deepEqual([recorded[1]!.decided_by, recorded[1]!.command, recorded[1]!.actor], ['command', 'retry', 'unknown']);
  assert.deepEqual([recorded[2]!.decided_by, recorded[2]!.command, recorded[2]!.actor], ['command', 'say', 'user']);
  assert.equal(new Set(recorded.map((row) => row.id)).size, 3);
  assert.deepEqual(await pendingNames(w), []);
  assert.deepEqual(w.logs, []);
});

test('an older record whose settings hold a quick fix\'s two sizes stays as it is and is read; the next decision gets settings without them', async () => {
  const w = await world('older-sizes');
  const config = configPart(loadConfig({ SF_STATE_DIR: w.root, SF_GATE: 'off', SF_QUICK_FIX_MAX_LINES: 'many', SF_QUICK_FIX_MAX_FILES: '9' }));
  w.settings.config = { ...config, quick_fix_max_lines: 30, quick_fix_max_files: 2 };
  let job = await transition(w, baseJob('awaiting_review', at(1)), 'needs_human', 'verdict', at(2));
  const first = join(w.dir, SETTINGS_DIR, 's1.json');
  const older = await readFile(first);
  const read = (await currentSnapshot(w.dir))!;
  assert.deepEqual([read.id, read.settings.config.quick_fix_max_lines, read.settings.config.quick_fix_max_files], ['s1', 30, 2]);

  w.settings.config = config;
  for (const second of [3, 4]) {
    job = await transition(w, job, 'needs_human', 'mr_retry', at(second));
  }
  assert.deepEqual((await rows(w)).map(({ settings }) => settings), ['s1', 's2', 's2']);
  assert.deepEqual(await readFile(first), older);
  assert.deepEqual((await currentSnapshot(w.dir))!.settings.config, config);
  assert.doesNotMatch(await readFile(join(w.dir, SETTINGS_DIR, 's2.json'), 'utf8'), /quick_fix/);
  assert.deepEqual(w.logs, []);
});

test('interrupted before the classic write: the pending record is dropped without a row, twice', async () => {
  const w = await world('before');
  await w.jobs.write(baseJob('awaiting_review', at(1)));
  await leftPending(w, rowOf('awaiting_review', 'needs_human', at(2)), DEAD_PID, await beforeNow(w));
  for (let pass = 0; pass < 2; pass += 1) {
    await w.recorder.reconcile('app', 'T-1');
    assert.deepEqual(await rows(w), []);
    assert.deepEqual(await pendingNames(w), []);
  }
  assert.deepEqual(w.logs, []);
});

test('interrupted after the classic write (job.json written, its event not yet): the row is appended once, twice settled', async () => {
  const w = await world('after-write');
  await w.jobs.write(baseJob('needs_human', at(2)));
  const row = rowOf('awaiting_review', 'needs_human', at(2));
  await leftPending(w, row);
  for (let pass = 0; pass < 2; pass += 1) {
    await w.recorder.reconcile('app', 'T-1');
    assert.deepEqual(await rows(w), [row]);
    assert.deepEqual(await pendingNames(w), []);
  }
});

test('interrupted after the state event, with job.json moved on meanwhile: the event commits the row, once', async () => {
  const w = await world('after-event');
  const row = rowOf('awaiting_review', 'needs_human', at(2));
  await w.jobs.appendEvent('app', 'T-1', { ts: at(2), iteration: 1, state: { from: 'awaiting_review', to: 'needs_human' } });
  await w.jobs.write(baseJob('working', at(3)));
  await leftPending(w, row);
  await w.recorder.reconcile('app', 'T-1');
  await w.recorder.reconcile('app', 'T-1');
  assert.deepEqual(await rows(w), [row]);
});

test('interrupted during the append: the torn last line is cut off and the row appended once; a whole row missing only its newline is completed', async () => {
  const w = await world('torn');
  await w.jobs.write(baseJob('needs_human', at(3)));
  const earlier = rowOf('working', 'awaiting_review', at(1), 'publish');
  const torn = rowOf('awaiting_review', 'needs_human', at(3));
  await writeFile(join(w.dir, DECISIONS_FILE), `${JSON.stringify(earlier)}\n${JSON.stringify(torn).slice(0, 40)}`);
  await leftPending(w, torn);
  for (let pass = 0; pass < 2; pass += 1) {
    await w.recorder.reconcile('app', 'T-1');
    assert.deepEqual(await rows(w), [earlier, torn]);
  }

  const v = await world('unterminated');
  await v.jobs.write(baseJob('needs_human', at(3)));
  const whole = rowOf('awaiting_review', 'needs_human', at(3));
  await writeFile(join(v.dir, DECISIONS_FILE), JSON.stringify(whole));
  await leftPending(v, whole);
  for (let pass = 0; pass < 2; pass += 1) {
    await v.recorder.reconcile('app', 'T-1');
    assert.deepEqual(await rows(v), [whole]);
    assert.deepEqual(await pendingNames(v), []);
  }
  assert.deepEqual([...w.logs, ...v.logs], []);
});

test('interrupted after a complete append: the pending record is cleared without a second row', async () => {
  const w = await world('appended');
  await w.jobs.write(baseJob('needs_human', at(2)));
  const row = rowOf('awaiting_review', 'needs_human', at(2));
  await writeFile(join(w.dir, DECISIONS_FILE), `${JSON.stringify(row)}\n`);
  await leftPending(w, row);
  for (let pass = 0; pass < 2; pass += 1) {
    await w.recorder.reconcile('app', 'T-1');
    assert.deepEqual(await rows(w), [row]);
    assert.deepEqual(await pendingNames(w), []);
  }
});

test('an interrupted change that cannot be matched is a coverage gap with the job and a fixed diagnostic; a live writer\'s pending record is left to it', async () => {
  const w = await world('ambiguous');
  // job.json moved on past the change and there is no state event of it: it may or may not have been written.
  await w.jobs.write(baseJob('working', at(3)));
  await leftPending(w, rowOf('awaiting_review', 'needs_human', at(2)));
  // Another process still runs and writes this one (its classic write not done yet).
  const live = rowOf('working', 'awaiting_review', at(4), 'publish');
  await leftPending(w, live, DEAD_PID + 1);
  w.live.add(DEAD_PID + 1);
  await w.recorder.reconcile('app', 'T-1');
  assert.deepEqual(await rows(w), []);
  assert.deepEqual(await pendingNames(w), [`${live.id}.json`]);
  assert.deepEqual(w.logs, [`decision records: app/T-1: coverage gap: ${GAPS.ambiguous}`]);
  // Once that process ended without the write, its record goes without a row and without a gap.
  w.live.clear();
  await w.recorder.reconcile('app', 'T-1');
  assert.deepEqual(await pendingNames(w), []);
  assert.deepEqual(await rows(w), []);
  assert.deepEqual(w.logs, [gapLine('app', 'T-1', 'ambiguous')]);
});

test('rows keep the commit order: pending records of ended processes are appended by their time before a later change\'s row', async () => {
  const w = await world('commit-order');
  const first = rowOf('working', 'awaiting_review', at(2), 'publish');
  const second = rowOf('awaiting_review', 'needs_human', at(3));
  for (const row of [first, second]) {
    await w.jobs.appendEvent('app', 'T-1', { ts: row.ts, iteration: 1, state: { from: row.from, to: row.to } });
    await leftPending(w, row);
  }
  const job = baseJob('needs_human', at(3));
  await w.jobs.write(job);
  await transition(w, job, 'working', 'say', at(4));
  assert.deepEqual((await rows(w)).map((row) => row.ts), [at(2), at(3), at(4)]);
  assert.deepEqual([(await rows(w))[0]!.id, (await rows(w))[1]!.id], [first.id, second.id]);
});

test('commit order is the state events\' order, not the time or the id: equal timestamps and a clock set back', async () => {
  const w = await world('event-order');
  // Committed in this order; the first has the later clock time and both of the last two share one.
  const first = rowOf('working', 'awaiting_review', at(9), 'publish');
  const second = rowOf('awaiting_review', 'needs_human', at(4));
  const third = rowOf('needs_human', 'working', at(4), 'say');
  // Their ids sort the other way round.
  const ids = [first, second, third].map((row) => row.id).sort().reverse();
  first.id = ids[0]!;
  second.id = ids[1]!;
  third.id = ids[2]!;
  for (const row of [first, second, third]) {
    await w.jobs.appendEvent('app', 'T-1', { ts: row.ts, iteration: 1, state: { from: row.from, to: row.to } });
  }
  for (const row of [third, first, second]) {
    await leftPending(w, row);
  }
  await w.jobs.write(baseJob('working', at(4)));
  await w.recorder.reconcile('app', 'T-1');
  assert.deepEqual((await rows(w)).map((row) => row.id), [first.id, second.id, third.id]);
  assert.deepEqual(await pendingNames(w), []);
  assert.deepEqual(w.logs, []);
});

test('a state change another record claims too (same ts, from and to) is never taken as committed: a gap, no row', async () => {
  // An earlier same-state Retry has its row; a later one in the same millisecond was cut off before its write.
  const w = await world('shared-row');
  const earlier = rowOf('needs_human', 'needs_human', at(2), 'mr_retry');
  await w.jobs.appendEvent('app', 'T-1', { ts: at(2), iteration: 1, state: { from: 'needs_human', to: 'needs_human' } });
  await w.jobs.write(baseJob('needs_human', at(2)));
  await writeFile(join(w.dir, DECISIONS_FILE), `${JSON.stringify(earlier)}\n`);
  await leftPending(w, rowOf('needs_human', 'needs_human', at(2), 'mr_retry'));
  await w.recorder.reconcile('app', 'T-1');
  assert.deepEqual(await rows(w), [earlier]);
  assert.deepEqual(await pendingNames(w), []);
  assert.deepEqual(w.logs, [gapLine('app', 'T-1', 'ambiguous')]);

  // Two pending records of the same change: neither is taken.
  const v = await world('shared-pending');
  await v.jobs.appendEvent('app', 'T-1', { ts: at(2), iteration: 1, state: { from: 'needs_human', to: 'needs_human' } });
  await v.jobs.write(baseJob('needs_human', at(2)));
  await leftPending(v, rowOf('needs_human', 'needs_human', at(2), 'mr_retry'));
  await leftPending(v, rowOf('needs_human', 'needs_human', at(2), 'mr_retry'));
  await v.recorder.reconcile('app', 'T-1');
  assert.deepEqual(await rows(v), []);
  assert.deepEqual(v.logs, [gapLine('app', 'T-1', 'ambiguous'), gapLine('app', 'T-1', 'ambiguous')]);

  // A state event of the same change twice: not told apart either.
  const u = await world('shared-event');
  for (let n = 0; n < 2; n += 1) {
    await u.jobs.appendEvent('app', 'T-1', { ts: at(2), iteration: 1, state: { from: 'needs_human', to: 'needs_human' } });
  }
  await u.jobs.write(baseJob('needs_human', at(3)));
  await leftPending(u, rowOf('needs_human', 'needs_human', at(2), 'mr_retry'));
  await u.recorder.reconcile('app', 'T-1');
  assert.deepEqual(await rows(u), []);
  assert.deepEqual(u.logs, [gapLine('app', 'T-1', 'ambiguous')]);
});

test('an earlier state event of the same change without a row never commits a later write cut off before it; the later one written after its record is committed', async () => {
  // The earlier Retry committed (job.json and its event) but had no record: its preparation failed.
  const w = await world('earlier-event');
  const job = baseJob('needs_human', at(2));
  await w.jobs.write(job);
  await w.jobs.appendEvent('app', 'T-1', { ts: at(2), iteration: 1, state: { from: 'needs_human', to: 'needs_human' } });
  // A later Retry in the same millisecond stored its record, then its process ended before the classic write.
  await leftPending(w, rowOf('needs_human', 'needs_human', at(2), 'mr_retry'), DEAD_PID, await beforeNow(w));
  for (let pass = 0; pass < 2; pass += 1) {
    await w.recorder.reconcile('app', 'T-1');
    assert.deepEqual(await rows(w), []);
    assert.deepEqual(await pendingNames(w), []);
  }
  assert.deepEqual(w.logs, []);
  // In this process: the classic write fails after the record; the earlier event does not commit it.
  await assert.rejects(w.recorder.record(job, 'needs_human', 1, 'mr_retry', undefined, async () => {
    throw new Error('the write failed');
  }), /the write failed/);
  assert.deepEqual(await rows(w), []);
  assert.deepEqual(await pendingNames(w), []);

  // The same, but the later write happened: job.json rewritten and its event appended after the record.
  const v = await world('later-event');
  await v.jobs.write(job);
  await v.jobs.appendEvent('app', 'T-1', { ts: at(2), iteration: 1, state: { from: 'needs_human', to: 'needs_human' } });
  const later = rowOf('needs_human', 'needs_human', at(2), 'mr_retry');
  await leftPending(v, later, DEAD_PID, await beforeNow(v));
  await v.jobs.write(job);
  await v.jobs.appendEvent('app', 'T-1', { ts: at(2), iteration: 1, state: { from: 'needs_human', to: 'needs_human' } });
  await v.recorder.reconcile('app', 'T-1');
  assert.deepEqual(await rows(v), [later]);
  assert.deepEqual(v.logs, []);

  // Cut off between job.json and its event: job.json rewritten since the record and holding it commits it.
  const u = await world('later-job-json');
  await u.jobs.write(job);
  await u.jobs.appendEvent('app', 'T-1', { ts: at(2), iteration: 1, state: { from: 'needs_human', to: 'needs_human' } });
  const cut = rowOf('needs_human', 'needs_human', at(2), 'mr_retry');
  await leftPending(u, cut, DEAD_PID, await beforeNow(u));
  await u.jobs.write(job);
  await u.recorder.reconcile('app', 'T-1');
  assert.deepEqual(await rows(u), [cut]);
});

test('a change that only job.json shows (its writer ended before the event) is settled before the next classic write overwrites it: its row first, no gap', async () => {
  const w = await world('job-json-only');
  const cut = rowOf('awaiting_review', 'needs_human', at(2));
  const job = baseJob('needs_human', at(2));
  await w.jobs.write(job);
  await leftPending(w, cut);
  await transition(w, job, 'working', 'say', at(3));
  assert.deepEqual((await rows(w)).map((row) => [row.id === cut.id, row.from, row.to]), [[true, 'awaiting_review', 'needs_human'], [false, 'needs_human', 'working']]);
  assert.deepEqual(await pendingNames(w), []);
  assert.deepEqual(w.logs, []);
});

test('a change in flight in this process is not settled by a concurrent append: its row is written once, after the classic write', async () => {
  const w = await world('in-flight');
  const job = baseJob('awaiting_review', at(1));
  await w.jobs.write(job);
  const next: Job = { ...job, state: 'needs_human', updated_at: at(2) };
  let seen: string[] = [];
  await w.recorder.record(next, 'awaiting_review', 1, 'verdict', undefined, async () => {
    // Another recorder settles the job between the pending record and the classic write.
    const other = new DecisionRecorder({ jobs: w.jobs, lockDir: join(w.root, 'locks', 'decisions'), log: (line) => w.logs.push(line), observe: async () => assert.fail('not observed') });
    await other.reconcile('app', 'T-1');
    seen = await pendingNames(w);
    await w.jobs.write(next);
    await w.jobs.appendEvent('app', 'T-1', { ts: at(2), iteration: 1, state: { from: 'awaiting_review', to: 'needs_human' } });
  });
  assert.equal(seen.length, 1);
  assert.deepEqual((await rows(w)).map((row) => [row.from, row.to]), [['awaiting_review', 'needs_human']]);
  assert.deepEqual(await pendingNames(w), []);
  assert.deepEqual(w.logs, []);
});

test('result references: the sha256 of a job file the site holds; a link, a path outside or a missing file is a gap and no reference', async () => {
  const w = await world('results');
  const job = baseJob('preparing_mr', at(1));
  await w.jobs.write(job);
  await writeFile(join(w.dir, 'tests-1.json'), '{"outcome":"failed"}\n');
  await mkdir(join(w.dir, 'iterations', '001'), { recursive: true });
  await writeFile(join(w.dir, 'iterations', '001', 'review.json'), '{"verdict":"clean"}\n');
  await writeFile(join(w.root, 'outside.json'), 'x');
  await symlink(join(w.root, 'outside.json'), join(w.dir, 'linked.json'));
  await symlink(join(w.dir, 'iterations'), join(w.dir, 'linked-dir'));
  const next: Job = { ...job, state: 'needs_human', updated_at: at(2) };
  await w.recorder.record(next, 'preparing_mr', 1, 'tests', { results: ['tests-1.json', 'linked.json', '../outside.json', 'linked-dir/001/review.json', 'nope.json'], iterationResults: ['review.json'] }, async () => {
    await w.jobs.write(next);
  });
  const [row] = await rows(w);
  const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
  assert.deepEqual(row!.results, [
    { path: 'tests-1.json', sha256: sha('{"outcome":"failed"}\n') }, { path: 'iterations/001/review.json', sha256: sha('{"verdict":"clean"}\n') },
  ]);
  assert.deepEqual(w.logs, Array(4).fill(gapLine('app', 'T-1', 'result')));
});

test('a shadow write failure: the classic write, its event and its result stand; the gap is logged; a row that could not be appended is written by the next append', async () => {
  // No pending record can be stored: the transition goes on without a row.
  const w = await world('prepare-fails');
  await writeFile(join(w.dir, PENDING_DIR), 'not a directory');
  const job = baseJob('awaiting_review', at(1));
  await w.jobs.write(job);
  await transition(w, job, 'needs_human', 'verdict', at(2));
  assert.equal((await w.jobs.read('app', 'T-1'))!.state, 'needs_human');
  assert.match(await readFile(w.jobs.eventsPath('app', 'T-1'), 'utf8'), /"to":"needs_human"/);
  assert.deepEqual(w.logs, [`decision records: app/T-1: coverage gap: ${GAPS.prepare}`]);
  assert.deepEqual(await rows(w), []);

  // decisions.jsonl is a symbolic link: never written through; the pending record stays.
  const v = await world('append-fails');
  await writeFile(join(v.root, 'elsewhere.jsonl'), '');
  await symlink(join(v.root, 'elsewhere.jsonl'), join(v.dir, DECISIONS_FILE));
  let current = await transition(v, baseJob('awaiting_review', at(1)), 'needs_human', 'verdict', at(2));
  assert.equal((await v.jobs.read('app', 'T-1'))!.state, 'needs_human');
  assert.deepEqual(v.logs, [gapLine('app', 'T-1', 'append')]);
  assert.equal((await pendingNames(v)).length, 1);
  assert.equal(await readFile(join(v.root, 'elsewhere.jsonl'), 'utf8'), '');
  await rm(join(v.dir, DECISIONS_FILE));
  current = await transition(v, current, 'working', 'say', at(3));
  assert.deepEqual((await rows(v)).map((row) => [row.from, row.to]), [['awaiting_review', 'needs_human'], ['needs_human', 'working']]);
  assert.deepEqual(await pendingNames(v), []);
  assert.equal(current.state, 'working');
  assert.equal((await lstat(join(v.dir, DECISIONS_FILE))).isFile(), true);
});
