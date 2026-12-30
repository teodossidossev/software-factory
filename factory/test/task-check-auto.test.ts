// The automatic Task checks (SF-086): the settings; AutoChecks with a fake clock and a fake runner
// (the 60 s debounce, one check per ticket, the cancels, the skips, the parallel limit, a manual
// Check that counts toward it, a trigger during a manual check, a re-check that runs only on a
// record of its kind); TaskChecks' automatic start (a cancelled run stores nothing, the running
// count, a manual Check that cancels a pending automatic one and is refused during a running one);
// the watcher of the .software-factory folders and its history records of the writes the factory
// did not make (SF-419), beside the shared writer's saves; the notification; then sf serve end to end with the
// fake Claude: write_task, the watcher and the run queue trigger one check each, and the board shows
// the verdict.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readdir, readFile, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { addAttachment } from '../src/attachments.js';
import { answerLines, COMMANDS } from '../src/commands.js';
import { type Config, loadConfig } from '../src/config.js';
import { ticketsPayload } from '../src/dashboard-payloads.js';
import { FactoryError } from '../src/errors.js';
import type { ExclusiveScope, Execution } from '../src/execution.js';
import type { CodexTask, runCodex } from '../src/gate.js';
import { type Job, type JobState, JobStore, TERMINAL_STATES } from '../src/jobs.js';
import { type ChannelResult, type Notification, notifyTaskCheck, taskCheckNotification } from '../src/notify.js';
import { readOnlyPlanCheck } from '../src/plan-revision-admission.js';
import type { RevisionAnswer } from '../src/plan-revision-targeted.js';
import { MAX_REVISION_FAILURES, PlanRevisions, prepareRevision, REVISION_RETRY_MS, REVISION_WATCH_MS, type RevisionTarget } from '../src/plan-revision.js';
import { type QueueEntry, QueueStore, RunQueue } from '../src/queue.js';
import type { PlanCheckOf } from '../src/queue-plan.js';
import type { QueueReads } from '../src/queue-reads.js';
import { type RecheckBoundary, RevisionFiles, type RevisionState } from '../src/queue-store.js';
import { type NotifyMode, resolveWorkspace, saveRegistry, type Workspace } from '../src/registry.js';
import { Setup } from '../src/setup.js';
import { type CheckMode, type CheckRecord, checkSettings, CheckStore, currentCheckSha256, TaskChecks, type TaskChecksOptions, taskSha256 } from '../src/task-check.js';
import { type CheckGate, CHECKS_OFF_REASON, gateReader, manualCheckSettings, POLICY_INVALID, type TaskCheckPolicy } from '../src/task-check-settings.js';
import { AutoChecks, planCheck, type WatchFolder } from '../src/task-check-auto.js';
import { type CodexCheckSettings, type RevisionCheckout, type RevisionOutcome, runRevision } from '../src/task-check-codex.js';
import type { PlanRevisionPatch } from '../src/workflow-schema.js';
import { Rechecks, RETRY_AFTER_MS } from '../src/task-check-recheck.js';
import { appendFix, checkNeed, observedTaskVersion, readTask, taskWriteLockPath, writeTask } from '../src/task-file.js';
import { TicketHistory } from '../src/ticket-history.js';
import { queuePlanApproval } from '../src/workflow-principles.js';
import { FakeClock, FakeRunner } from './support/auto-checks.js';
import { act, fetchRaw } from './support/dashboard-client.js';
import { type Env, newEnv, newRepo, processEnv, reviewLog, reviewScript, runCli, serve, stop, task, temp } from './support/harness.js';

const MINUTE = 60_000;

const text = (ticket: string, body = 'Change the README.'): string => `---\nticket: ${ticket}\ntitle: Ticket ${ticket}\nbase: main\n---\n\n# ${ticket}\n\n${body}\n`;
const DRAFT = (ticket: string): string => `${text(ticket)}\n## Status: waiting for the Context owner\n`;

function checkRecord(workspace: string, ticket: string, content: string, verdict: 'ready' | 'not_ready' | 'failed'): CheckRecord {
  const at = new Date().toISOString();
  const findings = verdict === 'not_ready'
    ? [{ kind: 'decision' as const, severity: 'blocker' as const, where: 'w', problem: 'p', expected: 'e' }, { kind: 'missing' as const, severity: 'major' as const, where: 'w', problem: 'p', expected: 'e' }]
    : [];
  return {
    workspace, ticket, sha256: taskSha256(content), commit: null, status: verdict === 'failed' ? 'failed' : 'checked',
    output: verdict === 'failed' ? null : { paraphrase: 'p', findings, files: [], verdict },
    error: verdict === 'failed' ? 'The check ended with error_max_turns: limit\nsecond line' : null, model: null, cost_usd: null, started_at: at, ended_at: at,
  };
}

function jobOf(workspace: string, ticket: string, state: JobState): Job {
  const at = new Date().toISOString();
  return {
    workspace, ticket, branch: `${ticket}-x`, base: 'main', continues: null, builds_on: null, builds_on_commit: null,base_commit: null, target_commit: null, worktree: null, prepared_commit: null,
    mr_attempts: 0, mr_conflict_turn: false, fixes: 0, gate_fixes: 0, gate_tokens: 0, state, iteration: 0, session_id: null, mr: null, created_at: at, updated_at: at,
  };
}

interface Rig {
  dir: string;
  clock: FakeClock;
  runner: FakeRunner;
  jobs: Map<string, Job>;
  auto: AutoChecks;
  ended: CheckRecord[];
  // What onReady heard: "<ws>/<ticket> <sha256>".
  ready: string[];
  put(ticket: string, content?: string): Promise<string>;
}

// Workspace app: a folder with its Task files, a fake runner, jobs by key and a fake clock; gate:
// the kind of the workspace's plan check gate at each read (none: always on).
async function rig(name: string, parallel = 1, gate?: () => CheckGate['kind']): Promise<Rig> {
  const dir = join(temp, name);
  await mkdir(join(dir, '.software-factory'), { recursive: true });
  const clock = new FakeClock();
  const runner = new FakeRunner(join(dir, 'state'));
  const jobs = new Map<string, Job>();
  const ended: CheckRecord[] = [];
  const ready: string[] = [];
  const workspace: Workspace = { name: 'app', readCheckout: dir, workCheckout: dir };
  const auto = new AutoChecks({
    checks: runner, jobs: { read: async (ws, ticket) => jobs.get(`${ws}/${ticket}`) }, resolve: async () => workspace, workspaces: async () => [],
    parallel, timers: clock, onCheckEnded: (record) => ended.push(record), onReady: (ws, ticket, record) => ready.push(`${ws}/${ticket} ${record.sha256}`),
    ...(gate !== undefined ? { gate: async () => gateOf(gate()) } : {}),
  });
  const put = async (ticket: string, content = text(ticket)): Promise<string> => {
    await writeFile(join(dir, '.software-factory', `${ticket}.md`), content);
    return content;
  };
  return { dir, clock, runner, jobs, auto, ended, ready, put };
}

// Moves the clock, then lets the starts that follow settle.
async function advance(r: Rig, ms: number): Promise<void> {
  r.clock.advance(ms);
  await r.auto.idle();
}

test('the settings: SF_TASK_CHECK_AUTO on (default, also empty) or off, anything else invalid; SF_TASK_CHECK_PARALLEL 1-4, default 1', () => {
  const base = { HOME: temp, SF_GATE: 'off' };
  assert.deepEqual([loadConfig(base).taskCheckAuto, loadConfig(base).taskCheckParallel], [true, 1]);
  assert.equal(loadConfig({ ...base, SF_TASK_CHECK_AUTO: '' }).taskCheckAuto, true);
  assert.equal(loadConfig({ ...base, SF_TASK_CHECK_AUTO: 'on' }).taskCheckAuto, true);
  assert.equal(loadConfig({ ...base, SF_TASK_CHECK_AUTO: 'off' }).taskCheckAuto, false);
  assert.equal(loadConfig({ ...base, SF_TASK_CHECK_PARALLEL: '4' }).taskCheckParallel, 4);
  assert.equal(loadConfig({ ...base, SF_TASK_CHECK_PARALLEL: '' }).taskCheckParallel, 1);
  for (const env of [{ SF_TASK_CHECK_AUTO: 'maybe' }, { SF_TASK_CHECK_AUTO: 'OFF' }, { SF_TASK_CHECK_PARALLEL: '0' }, { SF_TASK_CHECK_PARALLEL: '5' }, { SF_TASK_CHECK_PARALLEL: 'two' }]) {
    assert.throws(() => loadConfig({ ...base, ...env }), (error: FactoryError) => error.code === 'invalid_config', JSON.stringify(env));
  }
});

test('the debounce: a check runs 60 s after the ticket\'s last trigger, once for a burst (write_task and its watcher event alike); pending until it starts', async () => {
  const r = await rig('auto-debounce');
  await r.put('T-1');
  r.auto.trigger('app', 'T-1');
  r.auto.trigger('app', 'T-1');
  assert.equal(r.auto.isPending('app', 'T-1'), true);
  await advance(r, 30_000);
  r.auto.trigger('app', 'T-1');
  await advance(r, 59_000);
  assert.deepEqual(r.runner.starts, []);
  assert.equal(r.auto.isPending('app', 'T-1'), true);
  await advance(r, 1_000);
  assert.deepEqual(r.runner.starts, ['auto app/T-1']);
  assert.deepEqual([r.auto.isPending('app', 'T-1'), r.runner.isRunning('app', 'T-1')], [false, true]);
  // Ready: stored, no notification; nothing more runs.
  await r.runner.end('app', 'T-1', checkRecord('app', 'T-1', text('T-1'), 'ready'));
  await advance(r, 10 * MINUTE);
  assert.deepEqual([r.runner.starts.length, r.ended], [1, []]);
  assert.equal(r.auto.isPending('app', 'T-1'), false);
});

test('a new trigger cancels a running automatic check (nothing stored) and schedules a new one; a job that starts (jobChanged) and cancel drop a pending and a running one', async () => {
  const r = await rig('auto-cancel');
  await r.put('T-1');
  r.auto.trigger('app', 'T-1');
  await advance(r, MINUTE);
  assert.deepEqual(r.runner.starts, ['auto app/T-1']);
  await r.put('T-1', text('T-1', 'Changed.'));
  r.auto.trigger('app', 'T-1');
  await r.auto.idle();
  // The run was aborted and ended storing nothing.
  assert.equal(r.runner.isRunning('app', 'T-1'), false);
  assert.equal(await r.runner.store.last('app', 'T-1'), undefined);
  assert.equal(r.auto.isPending('app', 'T-1'), true);
  await advance(r, MINUTE);
  assert.deepEqual(r.runner.starts, ['auto app/T-1', 'auto app/T-1']);
  // A job that waits for the user or is paused does not use the Task file now: nothing changes.
  for (const state of ['paused', 'aborted', 'failed', 'pushed'] as const) {
    r.auto.jobChanged(jobOf('app', 'T-1', state));
  }
  assert.equal(r.runner.isRunning('app', 'T-1'), true);
  // A job starts: the running automatic check is cancelled, nothing stored, nothing pending.
  r.auto.jobChanged(jobOf('app', 'T-1', 'starting'));
  await r.auto.idle();
  assert.deepEqual([r.runner.isRunning('app', 'T-1'), r.auto.isPending('app', 'T-1')], [false, false]);
  assert.equal(await r.runner.store.last('app', 'T-1'), undefined);
  // A pending one: dropped, it never fires (a job in any state it runs in, as with cancel).
  r.auto.trigger('app', 'T-1');
  r.auto.jobChanged(jobOf('app', 'T-1', 'needs_human'));
  assert.equal(r.auto.isPending('app', 'T-1'), false);
  r.auto.trigger('app', 'T-1');
  r.auto.cancel('app', 'T-1');
  assert.equal(r.auto.isPending('app', 'T-1'), false);
  await advance(r, 5 * MINUTE);
  assert.equal(r.runner.starts.length, 2);
  assert.deepEqual(r.ended, []);
});

test('when it fires, nothing runs for a missing file, a skeleton, a check record of any status for this version, or a running job; a paused job\'s file is checked', async () => {
  const r = await rig('auto-skip');
  await r.put('S-1', DRAFT('S-1'));
  const checked = await r.put('S-2');
  await r.runner.store.write(checkRecord('app', 'S-2', checked, 'ready'));
  const failed = await r.put('S-3');
  await r.runner.store.write(checkRecord('app', 'S-3', failed, 'failed'));
  await r.put('S-4');
  r.jobs.set('app/S-4', jobOf('app', 'S-4', 'working'));
  await r.put('S-5');
  r.jobs.set('app/S-5', jobOf('app', 'S-5', 'paused'));
  await r.put('S-6');
  r.jobs.set('app/S-6', jobOf('app', 'S-6', 'aborted'));
  for (const ticket of ['S-0', 'S-1', 'S-2', 'S-3', 'S-4', 'S-5', 'S-6']) {
    r.auto.trigger('app', ticket);
  }
  await advance(r, MINUTE);
  assert.deepEqual(r.runner.starts, ['auto app/S-5']);
  await r.runner.end('app', 'S-5');
  await r.auto.idle();
  assert.deepEqual(r.runner.starts, ['auto app/S-5', 'auto app/S-6']);
  // Dropped, not deferred: none of them is pending, nothing more runs.
  assert.deepEqual(['S-0', 'S-1', 'S-2', 'S-3', 'S-4'].map((ticket) => r.auto.isPending('app', ticket)), [false, false, false, false, false]);
  await r.runner.end('app', 'S-6');
  await advance(r, 5 * MINUTE);
  assert.equal(r.runner.starts.length, 2);
});

test('a re-check runs on a record only of its kind: retry on a failed one, moved on a not_ready one; a running job still drops it', async () => {
  const r = await rig('auto-recheck-kind');
  const verdicts = { 'K-1': 'failed', 'K-2': 'not_ready', 'K-3': 'ready', 'K-4': 'failed', 'K-5': 'not_ready', 'K-6': 'failed' } as const;
  for (const [ticket, verdict] of Object.entries(verdicts)) {
    await r.runner.store.write(checkRecord('app', ticket, await r.put(ticket), verdict));
  }
  r.jobs.set('app/K-6', jobOf('app', 'K-6', 'working'));
  r.auto.trigger('app', 'K-1', 'retry');
  r.auto.trigger('app', 'K-2', 'moved');
  r.auto.trigger('app', 'K-3', 'retry');
  r.auto.trigger('app', 'K-4', 'moved');
  r.auto.trigger('app', 'K-5', 'retry');
  r.auto.trigger('app', 'K-6', 'retry');
  await advance(r, MINUTE);
  await r.runner.end('app', 'K-1');
  await r.auto.idle();
  assert.deepEqual(r.runner.starts, ['auto app/K-1', 'auto app/K-2']);
  await r.runner.end('app', 'K-2');
  await advance(r, 5 * MINUTE);
  assert.equal(r.runner.starts.length, 2);
  // A plain trigger after a re-check one asks for none: the record holds it.
  r.auto.trigger('app', 'K-1', 'retry');
  r.auto.trigger('app', 'K-1');
  await advance(r, MINUTE);
  assert.equal(r.runner.starts.length, 2);
});

test('the parallel limit: at most N automatic checks at once, the others wait in trigger order; a manual Check counts toward it and never waits', async () => {
  const r = await rig('auto-parallel', 2);
  for (const ticket of ['P-1', 'P-2', 'P-3', 'P-4']) {
    await r.put(ticket);
  }
  r.auto.trigger('app', 'P-3');
  await advance(r, 1_000);
  r.auto.trigger('app', 'P-1');
  await advance(r, 1_000);
  r.auto.trigger('app', 'P-2');
  await advance(r, MINUTE);
  assert.deepEqual(r.runner.starts, ['auto app/P-3', 'auto app/P-1']);
  assert.equal(r.auto.isPending('app', 'P-2'), true);
  // A manual Check goes at once, over the limit; the slot P-3 frees goes to it, so P-2 still waits.
  r.runner.manual('app', 'P-4');
  assert.equal(r.runner.runningCount(), 3);
  await r.runner.end('app', 'P-3');
  await r.auto.idle();
  assert.deepEqual(r.runner.starts, ['auto app/P-3', 'auto app/P-1', 'manual app/P-4']);
  await r.runner.end('app', 'P-4');
  await r.auto.idle();
  assert.deepEqual(r.runner.starts, ['auto app/P-3', 'auto app/P-1', 'manual app/P-4', 'auto app/P-2']);
  assert.equal(r.auto.isPending('app', 'P-2'), false);
});

test('a manual Check cancels the ticket\'s pending automatic check; a trigger during a manual check fires after it, and the same-version rule applies then', async () => {
  const r = await rig('auto-manual');
  const first = await r.put('M-1');
  r.auto.trigger('app', 'M-1');
  r.runner.manual('app', 'M-1');
  assert.equal(r.auto.isPending('app', 'M-1'), false);
  await advance(r, MINUTE);
  assert.deepEqual(r.runner.starts, ['manual app/M-1']);
  // A trigger while it runs: due after 60 s, it waits for the manual check.
  r.auto.trigger('app', 'M-1');
  await advance(r, 2 * MINUTE);
  assert.deepEqual([r.runner.starts.length, r.auto.isPending('app', 'M-1')], [1, true]);
  // The manual check stored a record of this version: the trigger is dropped.
  await r.runner.end('app', 'M-1', checkRecord('app', 'M-1', first, 'ready'));
  await r.auto.idle();
  assert.deepEqual([r.runner.starts.length, r.auto.isPending('app', 'M-1')], [1, false]);
  // The file changed during a manual check: after it, the new version is checked automatically.
  r.runner.manual('app', 'M-1');
  await r.put('M-1', text('M-1', 'Changed while checked.'));
  r.auto.trigger('app', 'M-1');
  await advance(r, MINUTE);
  await r.runner.end('app', 'M-1', checkRecord('app', 'M-1', first, 'ready'));
  await r.auto.idle();
  assert.deepEqual(r.runner.starts, ['manual app/M-1', 'manual app/M-1', 'auto app/M-1']);
});

test('the queue\'s trigger only for a ticket without a check of its current Task file, rescheduling a pending one and leaving a running one; the end of an automatic check: notified when not ready or failed, never when ready or cancelled', async () => {
  const r = await rig('auto-ended');
  const ready = await r.put('E-1');
  await r.runner.store.write(checkRecord('app', 'E-1', ready, 'ready'));
  await r.auto.triggerIfUnchecked('app', 'E-1');
  await r.auto.triggerIfUnchecked('app', 'E-404');
  assert.deepEqual([r.auto.isPending('app', 'E-1'), r.auto.isPending('app', 'E-404')], [false, false]);
  const two = await r.put('E-2');
  const three = await r.put('E-3');
  await r.auto.triggerIfUnchecked('app', 'E-2');
  r.auto.trigger('app', 'E-3');
  assert.deepEqual([r.auto.isPending('app', 'E-2'), r.auto.isPending('app', 'E-3')], [true, true]);
  // Already pending (Fix 4, R3): the queue's trigger reschedules it like every trigger, 60 s after it.
  await advance(r, 30_000);
  await r.auto.triggerIfUnchecked('app', 'E-2');
  await advance(r, 30_000);
  assert.deepEqual(r.runner.starts, ['auto app/E-3']);
  assert.equal(r.auto.isPending('app', 'E-2'), true);
  await advance(r, 29_000);
  assert.deepEqual(r.runner.starts, ['auto app/E-3']);
  // E-3 holds the only slot: E-2 waits for it once due.
  await r.runner.end('app', 'E-3', checkRecord('app', 'E-3', three, 'failed'));
  await r.auto.idle();
  await advance(r, 1_000);
  assert.deepEqual(r.runner.starts, ['auto app/E-3', 'auto app/E-2']);
  // A check of the ticket runs: the queue's trigger neither cancels nor reschedules it.
  await r.auto.triggerIfUnchecked('app', 'E-2');
  assert.deepEqual([r.runner.isRunning('app', 'E-2'), r.runner.aborted('app', 'E-2'), r.auto.isPending('app', 'E-2')], [true, false, false]);
  await r.runner.end('app', 'E-2', checkRecord('app', 'E-2', two, 'not_ready'));
  await r.auto.idle();
  assert.deepEqual(r.ended.map((record) => record.ticket), ['E-3', 'E-2']);
  // Cancelled: no record, no notification.
  await r.put('E-4');
  r.auto.trigger('app', 'E-4');
  await advance(r, MINUTE);
  r.auto.trigger('app', 'E-4');
  await r.auto.idle();
  assert.deepEqual(r.ended.map((record) => record.ticket), ['E-3', 'E-2']);
  // Neither a failed, a not ready nor a cancelled check is ready.
  assert.deepEqual(r.ready, []);
});

test('SF-234: an automatic check that ends ready goes to onReady with its record (the run queue\'s addByItself), not to the notification; a not ready, a failed and a cancelled one do not', async () => {
  const r = await rig('auto-ready', 3);
  const content = await r.put('Q-1');
  for (const ticket of ['Q-1', 'Q-2', 'Q-3', 'Q-4']) {
    if (ticket !== 'Q-1') {
      await r.put(ticket);
    }
    r.auto.trigger('app', ticket);
  }
  await advance(r, MINUTE);
  assert.deepEqual(r.runner.starts, ['auto app/Q-1', 'auto app/Q-2', 'auto app/Q-3']);
  await r.runner.end('app', 'Q-1', checkRecord('app', 'Q-1', content, 'ready'));
  await r.runner.end('app', 'Q-2', checkRecord('app', 'Q-2', text('Q-2'), 'not_ready'));
  await r.runner.end('app', 'Q-3', checkRecord('app', 'Q-3', text('Q-3'), 'failed'));
  await r.auto.idle();
  // Q-4 runs, then a new trigger cancels it: nothing stored, nothing heard.
  await advance(r, MINUTE);
  r.auto.trigger('app', 'Q-4');
  await r.auto.idle();
  assert.deepEqual(r.ready, [`app/Q-1 ${taskSha256(content)}`]);
  assert.deepEqual(r.ended.map((record) => record.ticket).sort(), ['Q-2', 'Q-3']);
  r.auto.close();
});

test('the notification: "plan not ready" with the counts as the board writes them, "plan check failed" with the first line of the error; none when ready; a failed channel is logged', async () => {
  const notReady = checkRecord('app', 'SF-086', 'x', 'not_ready');
  assert.deepEqual(taskCheckNotification(notReady), { title: 'SF-086: plan not ready', body: '1 blocker, 1 major · app', priority: 'default', tags: 'warning' });
  assert.deepEqual(taskCheckNotification(checkRecord('app', 'SF-086', 'x', 'failed')), { title: 'SF-086: plan check failed', body: 'The check ended with error_max_turns: limit', priority: 'default', tags: 'warning' });
  assert.equal(taskCheckNotification(checkRecord('app', 'SF-086', 'x', 'ready')), undefined);
  const sent: Notification[] = [];
  const logged: string[] = [];
  const original = console.error;
  console.error = (line: unknown) => logged.push(String(line));
  try {
    await notifyTaskCheck(notReady, { desktop: true, iterations: false, ntfyUrl: undefined, ntfyToken: undefined }, async () => 'full', async (notification) => {
      sent.push(notification);
      return [{ channel: 'desktop', status: 'failed', message: 'notify-send exited with 1' }, { channel: 'ntfy', status: 'skipped', message: 'SF_NTFY_URL is not set' }];
    });
    await notifyTaskCheck(checkRecord('app', 'SF-086', 'x', 'ready'), { desktop: true, iterations: false, ntfyUrl: undefined, ntfyToken: undefined }, async () => 'full', async (notification) => {
      sent.push(notification);
      return [];
    });
  } finally {
    console.error = original;
  }
  assert.deepEqual(sent.map((notification) => notification.title), ['SF-086: plan not ready']);
  assert.deepEqual(logged, ['app/SF-086: plan-check notification via desktop failed: notify-send exited with 1']);
});

test('SF-215: a Task check\'s notification as the workspace\'s notify setting has it: off sends nothing; brief keeps "plan not ready" and names only the workspace for "plan check failed"', async () => {
  const config = { desktop: true, iterations: false, ntfyUrl: undefined, ntfyToken: undefined };
  const failed = { ...checkRecord('app', 'SF-086', 'x', 'failed'), error: 'git fetch failed for /home/me/app: https://example.org/acme/app.git\nmore' };
  const sent: Notification[] = [];
  const asked: string[] = [];
  const send = async (notification: Notification): Promise<ChannelResult[]> => {
    sent.push(notification);
    return [];
  };
  const mode = (setting: NotifyMode) => async (workspace: string): Promise<NotifyMode> => {
    asked.push(workspace);
    return setting;
  };
  await notifyTaskCheck(checkRecord('app', 'SF-086', 'x', 'not_ready'), config, mode('off'), send);
  await notifyTaskCheck(failed, config, mode('off'), send);
  assert.deepEqual([sent, asked], [[], ['app', 'app']]);
  await notifyTaskCheck(checkRecord('app', 'SF-086', 'x', 'not_ready'), config, mode('brief'), send);
  await notifyTaskCheck(failed, config, mode('brief'), send);
  assert.deepEqual(sent, [
    { title: 'SF-086: plan not ready', body: '1 blocker, 1 major · app', ntfyBody: '1 blocker, 1 major · app', priority: 'default', tags: 'warning' },
    { title: 'SF-086: plan check failed', body: 'git fetch failed for /home/me/app: https://example.org/acme/app.git', ntfyBody: 'app', priority: 'default', tags: 'warning' },
  ]);
});

test('Fix 1 R1: an automatic check\'s record is committed only when no cancel came first, a cancel during the write included; one after the commit leaves it', async () => {
  const dir = join(temp, 'auto-commit');
  const store = new CheckStore(dir);
  const record = checkRecord('app', 'K-1', text('K-1'), 'not_ready');
  const files = async (): Promise<string[]> => (await readdir(join(dir, 'checks', 'app', 'K-1')).catch(() => [])).sort();
  // Cancelled while the record is being written (the write has begun and awaits the disk).
  const during = new AbortController();
  const writing = store.writeUnless(record, during.signal);
  during.abort();
  assert.equal(await writing, undefined);
  assert.deepEqual(await files(), []);
  assert.equal(await store.read('app', 'K-1', record.sha256), undefined);
  // Cancelled before it began.
  const before = new AbortController();
  before.abort();
  assert.equal(await store.writeUnless(record, before.signal), undefined);
  assert.deepEqual(await files(), []);
  // Not cancelled: stored, no temp file left; a cancel after the commit changes nothing.
  const after = new AbortController();
  assert.equal(await store.writeUnless(record, after.signal), store.path('app', 'K-1', record.sha256));
  after.abort();
  assert.deepEqual(await files(), [`${record.sha256.slice(0, 16)}.json`]);
  assert.deepEqual(await store.read('app', 'K-1', record.sha256), record);
});

// A TaskChecks over workspace app whose resolve waits for release (block() holds it again); Task
// files in dir.
async function realChecks(name: string): Promise<{ checks: TaskChecks; dir: string; release: () => void; block: () => void; settled: string[] }> {
  const dir = join(temp, name);
  await mkdir(join(dir, '.software-factory'), { recursive: true });
  let open!: () => void;
  let gate!: Promise<void>;
  const block = (): void => {
    gate = new Promise<void>((resolve) => (open = resolve));
  };
  block();
  const settled: string[] = [];
  const checks = new TaskChecks({
    resolve: async () => {
      await gate;
      return { name: 'app', readCheckout: dir, workCheckout: dir };
    },
    claudePath: undefined, sandbox: undefined, model: undefined, maxTurns: 1, rulesMaxBytes: 49152, stateDir: join(dir, 'state'), configDir: join(dir, 'config'), worktreeRoot: join(dir, 'worktrees'),
    // SF-234: how it ended, for the dashboard's Check that queues by itself.
    onSettled: (workspace, ticket, how) => settled.push(`${workspace}/${ticket} ${how.auto ? 'auto' : 'manual'} ${how.record?.status ?? 'none'}`),
  });
  return { checks, dir, release: () => open(), block, settled };
}

test('TaskChecks.startAuto: counted while it runs, refuses a manual Check of the ticket, stores its record (a bad base fails at once) and nothing when cancelled', async () => {
  const { checks, dir, release, settled } = await realChecks('auto-real');
  // base: a name that is not a branch, so the check fails before any session.
  const bad = (ticket: string): string => text(ticket).replace('base: main', 'base: -nope');
  await writeFile(join(dir, '.software-factory', 'R-1.md'), bad('R-1'));
  await writeFile(join(dir, '.software-factory', 'R-2.md'), bad('R-2'));
  const heard: string[] = [];
  checks.observe({ manualStart: (ws, ticket) => heard.push(`manual ${ws}/${ticket}`), ended: (ws, ticket) => heard.push(`ended ${ws}/${ticket}`) });
  const controller = new AbortController();
  const one = checks.startAuto('app', 'R-1', controller.signal);
  const cancelled = new AbortController();
  const two = checks.startAuto('app', 'R-2', cancelled.signal);
  assert.deepEqual([checks.runningCount(), checks.isRunning('app', 'R-1')], [2, true]);
  await assert.rejects(checks.start('app', 'R-1'), (error: FactoryError) => error.code === 'check_running');
  cancelled.abort();
  release();
  const [first, second] = await Promise.all([one, two]);
  const [stored, none] = await Promise.all([first.ended, second.ended]);
  assert.equal(stored?.status, 'failed');
  assert.match(stored!.error!, /base/);
  assert.equal(none, undefined);
  assert.equal((await checks.store.read('app', 'R-1', taskSha256(bad('R-1'))))?.status, 'failed');
  assert.equal(await checks.store.last('app', 'R-2'), undefined);
  assert.deepEqual([checks.runningCount(), settled.sort()], [0, ['app/R-1 auto failed', 'app/R-2 auto none']]);
  assert.deepEqual(heard.sort(), ['ended app/R-1', 'ended app/R-2']);
  // A manual start is heard before it runs; onSettled hears it is not automatic, with its record.
  await checks.start('app', 'R-2').then((started) => assert.deepEqual(Object.keys(started), ['started', 'sha256']));
  assert.equal(heard.includes('manual app/R-2'), true);
  const deadline = Date.now() + 10_000;
  while (checks.isRunning('app', 'R-2')) {
    assert.ok(Date.now() < deadline, 'the manual check did not end');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(settled.at(-1), 'app/R-2 manual failed');
});

test('AutoChecks over TaskChecks: a manual Check cancels the pending automatic one; it is refused while the automatic one runs; the plan check of the queue', async () => {
  const { checks, dir, release, block } = await realChecks('auto-real-manual');
  const content = text('R-3').replace('base: main', 'base: -nope');
  await writeFile(join(dir, '.software-factory', 'R-3.md'), content);
  const clock = new FakeClock();
  const workspace: Workspace = { name: 'app', readCheckout: dir, workCheckout: dir };
  const auto = new AutoChecks({ checks, jobs: { read: async () => undefined }, resolve: async () => workspace, workspaces: async () => [], parallel: 1, timers: clock });
  release();
  assert.deepEqual(await planCheck(checks, auto, 'app', 'R-3'), { state: 'none', blockers: 0, majors: 0 });
  auto.trigger('app', 'R-3');
  assert.deepEqual((await planCheck(checks, auto, 'app', 'R-3')).state, 'checking');
  const manual = await checks.start('app', 'R-3');
  assert.equal(auto.isPending('app', 'R-3'), false);
  assert.equal(manual.started, true);
  const deadline = Date.now() + 10_000;
  while (checks.isRunning('app', 'R-3')) {
    assert.ok(Date.now() < deadline, 'the manual check did not end');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.deepEqual(await planCheck(checks, auto, 'app', 'R-3'), { state: 'failed', blockers: 0, majors: 0 });
  // A new version: the automatic check runs (held in its setup); a manual Check meanwhile is
  // check_running, and the plan is being checked.
  await writeFile(join(dir, '.software-factory', 'R-3.md'), `${content}More.\n`);
  block();
  auto.trigger('app', 'R-3');
  clock.advance(MINUTE);
  const until = Date.now() + 5_000;
  while (!checks.isRunning('app', 'R-3')) {
    assert.ok(Date.now() < until, 'the automatic check did not start');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(auto.isPending('app', 'R-3'), false);
  await assert.rejects(checks.start('app', 'R-3'), (error: FactoryError) => error.code === 'check_running');
  release();
  await auto.idle();
});

test('the watcher: a <ticket>.md directly in a workspace\'s .software-factory folder triggers; archive/, other names and deletions do not; new and removed workspaces at the re-read, a missing folder tried again', async () => {
  const clock = new FakeClock();
  const root = join(temp, 'auto-watch');
  const dirs = { a: join(root, 'a'), b: join(root, 'b'), c: join(root, 'c') };
  await mkdir(join(dirs.a, '.software-factory', 'archive'), { recursive: true });
  await mkdir(join(dirs.b, '.software-factory'), { recursive: true });
  const registered = [{ name: 'a', workCheckout: dirs.a }];
  const runner = new FakeRunner(join(root, 'state'));
  const auto = new AutoChecks({
    checks: runner, jobs: { read: async () => undefined }, resolve: async (name) => ({ name, readCheckout: join(root, name), workCheckout: join(root, name) }),
    workspaces: async () => [...registered], parallel: 1, timers: clock,
  });
  await auto.start();
  try {
    assert.deepEqual(auto.watched(), ['a']);
    const until = async (what: () => boolean, label: string): Promise<void> => {
      const deadline = Date.now() + 5_000;
      while (!what()) {
        assert.ok(Date.now() < deadline, label);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    };
    await writeFile(join(dirs.a, '.software-factory', 'archive', 'W-2.md'), text('W-2'));
    await writeFile(join(dirs.a, '.software-factory', 'notes.txt'), 'x');
    await writeFile(join(dirs.a, '.software-factory', 'not a ticket.md'), 'x');
    await writeFile(join(dirs.a, '.software-factory', 'W-1.mr.md'), 'x');
    await writeFile(join(dirs.a, '.software-factory', 'W-1.md'), text('W-1'));
    await until(() => auto.isPending('a', 'W-1'), 'W-1 was not triggered');
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.deepEqual([auto.isPending('a', 'W-2'), auto.isPending('a', 'not a ticket'), auto.isPending('a', 'W-1.mr'), auto.isPending('a', 'archive')], [false, false, true, false]);
    // W-1.mr.md matches the ticket name W-1.mr: a trigger, dropped when it fires (no such Task file).
    auto.cancel('a', 'W-1.mr');
    // A deletion triggers nothing.
    auto.cancel('a', 'W-1');
    await rm(join(dirs.a, '.software-factory', 'W-1.md'));
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(auto.isPending('a', 'W-1'), false);
    // b is added (the dashboard's hook re-reads at once), c's folder does not exist yet.
    registered.push({ name: 'b', workCheckout: dirs.b }, { name: 'c', workCheckout: dirs.c });
    await auto.rereadWorkspaces();
    assert.deepEqual(auto.watched(), ['a', 'b']);
    await writeFile(join(dirs.b, '.software-factory', 'B-1.md'), text('B-1'));
    await until(() => auto.isPending('b', 'B-1'), 'B-1 was not triggered');
    await mkdir(join(dirs.c, '.software-factory'), { recursive: true });
    // The 60 s re-read watches c now and stops watching a, removed.
    registered.splice(0, 1);
    clock.advance(MINUTE);
    await auto.rereadWorkspaces();
    assert.deepEqual(auto.watched(), ['b', 'c']);
    await writeFile(join(dirs.a, '.software-factory', 'W-3.md'), text('W-3'));
    await writeFile(join(dirs.c, '.software-factory', 'C-1.md'), text('C-1'));
    await until(() => auto.isPending('c', 'C-1'), 'C-1 was not triggered');
    assert.equal(auto.isPending('a', 'W-3'), false);
  } finally {
    auto.close();
  }
  assert.deepEqual(auto.watched(), []);
});

// Workspace app in a Git checkout, its history, and AutoChecks with a fake watch whose notifications
// the test sends (notify) and a fake runner on the same state directory; nothing fires the checks.
// Each resolve of the workspace waits for hold first (none by default).
async function observeRig(name: string, hold: () => Promise<void> = async () => {}): Promise<{ workspace: Workspace; jobs: JobStore; history: TicketHistory; auto: AutoChecks; state: string; notify(name: string): void; path(ticket: string): string }> {
  const env = await newEnv(name);
  const repo = await newRepo(env, `${name}-repo`, false);
  await saveRegistry({ workspaces: { app: { read_checkout: repo } } }, env.config);
  const workspace = await resolveWorkspace('app', env.config);
  await mkdir(join(workspace.workCheckout, '.software-factory'), { recursive: true });
  const jobs = new JobStore(env.state);
  let onName: (name: string | null) => void = () => {};
  const watch: WatchFolder = (_dir, listener) => {
    onName = listener;
    return { close: () => {} };
  };
  const auto = new AutoChecks({
    checks: new FakeRunner(env.state), jobs, resolve: async () => {
      await hold();
      return workspace;
    }, workspaces: async () => [{ name: 'app', workCheckout: workspace.workCheckout }],
    parallel: 1, timers: new FakeClock(), watch,
  });
  await auto.start();
  return {
    workspace, jobs, history: new TicketHistory(env.state), auto, state: env.state, notify: (file) => onName(file),
    path: (ticket) => join(workspace.workCheckout, '.software-factory', `${ticket}.md`),
  };
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const fileSha256 = async (path: string): Promise<string> => createHash('sha256').update(await readFile(path)).digest('hex');
const recorded = async (history: TicketHistory, ticket: string): Promise<Array<[string, string, string]>> => (await history.read('app', ticket)).map((event) => [event.kind, event.by, event.sha256]);

test('the watcher records a plain write: one written by file with the file\'s sha256 however often it is notified, then one edited per new version; a version any recorded write left (created, a Fix, a revision, a Save) is not recorded again; an invalid Task file never', async () => {
  const r = await observeRig('auto-observe-plain');
  try {
    await writeFile(r.path('H-1'), text('H-1'));
    const first = await fileSha256(r.path('H-1'));
    for (let i = 0; i < 3; i += 1) {
      r.notify('H-1.md');
    }
    await r.auto.idle();
    r.notify('H-1.md');
    await r.auto.idle();
    assert.deepEqual(await recorded(r.history, 'H-1'), [['written', 'file', first]]);
    // The trigger still schedules the ticket's check.
    assert.equal(r.auto.isPending('app', 'H-1'), true);
    await writeFile(r.path('H-1'), text('H-1', 'Edited by hand.'));
    const second = await fileSha256(r.path('H-1'));
    r.notify('H-1.md');
    r.notify('H-1.md');
    await r.auto.idle();
    // Back to the first version: recorded already.
    await writeFile(r.path('H-1'), text('H-1'));
    r.notify('H-1.md');
    await r.auto.idle();
    assert.deepEqual(await recorded(r.history, 'H-1'), [['written', 'file', first], ['edited', 'file', second]]);
    const labels = (await r.history.timeline('app', 'H-1')).map((entry) => entry.text);
    assert.deepEqual(labels.filter((label) => label.includes('outside the factory')).sort(), ['Edited outside the factory', 'Plan written outside the factory']);

    // H-2: created, a Fix and a revision of the factory left three versions: none is recorded again;
    // a fourth by hand is written (the history has no written line yet), by file.
    const versions = ['Created.', 'Fixed.', 'Revised.', 'By hand.'];
    const shas: string[] = [];
    for (const body of versions) {
      await writeFile(r.path('H-2'), text('H-2', body));
      shas.push(await fileSha256(r.path('H-2')));
    }
    await r.history.append('app', 'H-2', { kind: 'created', by: 'you', sha256: shas[0]! });
    await r.history.append('app', 'H-2', { kind: 'fix_added', by: 'factory', sha256: shas[1]!, fix: 1 });
    await r.history.append('app', 'H-2', { kind: 'revised', by: 'factory', sha256: shas[2]! });
    for (const body of versions) {
      await writeFile(r.path('H-2'), text('H-2', body));
      r.notify('H-2.md');
      await r.auto.idle();
    }
    assert.deepEqual(await recorded(r.history, 'H-2'), [['created', 'you', shas[0]!], ['fix_added', 'factory', shas[1]!], ['revised', 'factory', shas[2]!], ['written', 'file', shas[3]!]]);

    // H-3: not a Task file (no front matter, another ticket's, not UTF-8), a symbolic link, a deletion: nothing.
    for (const content of [Buffer.from('no front matter\n'), Buffer.from(text('H-9')), Buffer.concat([Buffer.from(text('H-3')), Buffer.from([0xff, 0xfe])])]) {
      await writeFile(r.path('H-3'), content);
      r.notify('H-3.md');
      await r.auto.idle();
    }
    await rm(r.path('H-3'));
    await writeFile(join(r.workspace.workCheckout, 'elsewhere.md'), text('H-3'));
    await symlink(join(r.workspace.workCheckout, 'elsewhere.md'), r.path('H-3'));
    r.notify('H-3.md');
    await rm(r.path('H-3'));
    r.notify('H-3.md');
    await r.auto.idle();
    assert.deepEqual(await recorded(r.history, 'H-3'), []);
  } finally {
    r.auto.close();
  }
});

test('observedTaskVersion: the sha256 of the file\'s bytes and their mtime; a symbolic link or a linked folder forbidden_path, a missing file task_not_found, bytes that are not UTF-8 or not a Task file invalid_content; a ticket name with dots', async () => {
  const r = await observeRig('auto-observe-read');
  r.auto.close();
  await writeFile(r.path('H.1.x'), text('H.1.x'));
  const mtime = new Date('2026-11-30T08:15:42.000Z');
  await utimes(r.path('H.1.x'), mtime, mtime);
  assert.deepEqual(await observedTaskVersion(r.workspace, 'H.1.x'), { sha256: await fileSha256(r.path('H.1.x')), mtime });
  assert.equal((await observedTaskVersion(r.workspace, 'H.1.x')).sha256, taskSha256(text('H.1.x')));
  const refused = (code: string) => (error: FactoryError): boolean => error instanceof FactoryError && error.code === code;
  await assert.rejects(observedTaskVersion(r.workspace, 'H-0'), refused('task_not_found'));
  await symlink(r.path('H.1.x'), r.path('H-1'));
  await assert.rejects(observedTaskVersion(r.workspace, 'H-1'), refused('forbidden_path'));
  await writeFile(r.path('H-2'), Buffer.concat([Buffer.from(text('H-2')), Buffer.from([0xc3])]));
  await assert.rejects(observedTaskVersion(r.workspace, 'H-2'), refused('invalid_content'));
  await writeFile(r.path('H-3'), text('H-4'));
  await assert.rejects(observedTaskVersion(r.workspace, 'H-3'), refused('invalid_content'));
  await assert.rejects(observedTaskVersion(r.workspace, '../H-3'), refused('invalid_ticket'));
  // The folder itself a symbolic link: refused before the file is opened.
  const folder = join(r.workspace.workCheckout, '.software-factory');
  await rename(folder, `${folder}-real`);
  await symlink(`${folder}-real`, folder);
  await assert.rejects(observedTaskVersion(r.workspace, 'H.1.x'), refused('forbidden_path'));
});

test('an observation is dated by the mtime of the version it read: a read delayed past a Start and a later edit records the edit at its own time, after the Start, so Goals does not take it for a write before the Start', async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const r = await observeRig('auto-observe-mtime', () => held);
  try {
    const written = new Date('2026-12-01T09:00:00.000Z');
    const start = new Date('2026-12-01T10:00:00.000Z');
    const edited = new Date('2026-12-01T11:00:00.000Z');
    await writeFile(r.path('M-1'), text('M-1'));
    await utimes(r.path('M-1'), written, written);
    // Seen at once; its read waits for the workspace past the Start and an edit.
    r.notify('M-1.md');
    await pause(100);
    await writeFile(r.path('M-1'), text('M-1', 'Edited after the Start.'));
    await utimes(r.path('M-1'), edited, edited);
    release();
    await r.auto.idle();
    const events = await r.history.read('app', 'M-1');
    assert.deepEqual(events.map((event) => [event.kind, event.by, event.sha256, event.ts]), [['written', 'file', await fileSha256(r.path('M-1')), edited.toISOString()]]);
    assert.ok(Date.parse(events[0]!.ts) > start.getTime());
  } finally {
    r.auto.close();
  }
});

test('a save through the shared writer is recorded once, even when the watcher sees it before its record is written, and while another process holds the ticket\'s Task write lock', async () => {
  const r = await observeRig('auto-observe-save');
  try {
    const content = text('S-1');
    // The watcher hears the save before the writer's history record: it waits for the record.
    const written = await writeTask(r.workspace, 'S-1', content, r.jobs, {
      record: async (sha256) => {
        r.notify('S-1.md');
        await new Promise((resolve) => setTimeout(resolve, 200));
        await r.history.append('app', 'S-1', { kind: 'written', by: 'context_owner', sha256 });
      },
    });
    await r.auto.idle();
    assert.deepEqual(await recorded(r.history, 'S-1'), [['written', 'context_owner', written.sha256]]);
    assert.equal(written.sha256, await fileSha256(r.path('S-1')));

    // Another live process (this one's parent) holds S-2's lock while it writes and records: the
    // watcher waits, then finds the record.
    const lock = taskWriteLockPath(r.state, 'app', 'S-2');
    await mkdir(dirname(lock), { recursive: true });
    await writeFile(lock, `${process.ppid}\n`);
    await writeFile(r.path('S-2'), text('S-2'));
    r.notify('S-2.md');
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.deepEqual(await recorded(r.history, 'S-2'), []);
    const sha = await fileSha256(r.path('S-2'));
    await r.history.append('app', 'S-2', { kind: 'edited', by: 'you', sha256: sha });
    await rm(lock);
    await r.auto.idle();
    assert.deepEqual(await recorded(r.history, 'S-2'), [['edited', 'you', sha]]);
    // The lock is released after each record: a later plain write is recorded.
    await writeFile(r.path('S-2'), text('S-2', 'By hand.'));
    r.notify('S-2.md');
    await r.auto.idle();
    assert.deepEqual((await recorded(r.history, 'S-2')).map(([kind, by]) => `${kind} ${by}`), ['edited you', 'written file']);
    assert.equal(existsSync(lock), false);
  } finally {
    r.auto.close();
  }
});

// Another live process (this one's parent) holds the ticket's Task write lock; answers its path.
async function holdLock(state: string, ticket: string): Promise<string> {
  const lock = taskWriteLockPath(state, 'app', ticket);
  await mkdir(dirname(lock), { recursive: true });
  await writeFile(lock, `${process.ppid}\n`);
  return lock;
}

test('the watcher records each ticket on its own: a held lock of one ticket holds no other ticket\'s record; each version is read when seen and dated then, so two quick edits under a held lock are both recorded before a later time', async () => {
  const r = await observeRig('auto-observe-tickets');
  try {
    const lockA = await holdLock(r.state, 'A-1');
    await writeFile(r.path('A-1'), text('A-1'));
    r.notify('A-1.md');
    await writeFile(r.path('B-1'), text('B-1'));
    const first = await fileSha256(r.path('B-1'));
    r.notify('B-1.md');
    await pause(300);
    assert.deepEqual(await recorded(r.history, 'B-1'), [['written', 'file', first]]);
    assert.deepEqual(await recorded(r.history, 'A-1'), []);

    // B-1's lock held too: two edits, each seen before the next.
    const lockB = await holdLock(r.state, 'B-1');
    const edits: string[] = [];
    for (const body of ['One.', 'Two.']) {
      await writeFile(r.path('B-1'), text('B-1', body));
      edits.push(await fileSha256(r.path('B-1')));
      r.notify('B-1.md');
      await pause(150);
    }
    const seen = Date.now();
    await pause(100);
    await rm(lockA);
    await rm(lockB);
    await r.auto.idle();
    const events = await r.history.read('app', 'B-1');
    assert.deepEqual(events.map((event) => [event.kind, event.by, event.sha256]), [['written', 'file', first], ['edited', 'file', edits[0]!], ['edited', 'file', edits[1]!]]);
    assert.ok(events.every((event) => Date.parse(event.ts) <= seen), 'dated by the version read, not when the lock was free');
    assert.deepEqual(await recorded(r.history, 'A-1'), [['written', 'file', await fileSha256(r.path('A-1'))]]);
  } finally {
    r.auto.close();
  }
});

test('a writer waiting for the ticket\'s Task write lock reads and checks the version saved while it waited: a stale expectedSha256 is task_changed, and appendFix renders over the saved Task', async () => {
  const r = await observeRig('auto-observe-wait');
  r.auto.close();
  const v1 = text('W-1');
  await writeTask(r.workspace, 'W-1', v1, r.jobs);
  let lock = await holdLock(r.state, 'W-1');
  const outcome = writeTask(r.workspace, 'W-1', text('W-1', 'Mine.'), r.jobs, { expectedSha256: taskSha256(v1) })
    .then(() => 'saved', (error: unknown) => (error instanceof FactoryError ? error.code : String(error)));
  await pause(150);
  // The other process saves its version while it holds the lock.
  await writeFile(r.path('W-1'), text('W-1', 'Theirs.'));
  await rm(lock);
  assert.equal(await outcome, 'task_changed');
  assert.equal(await readFile(r.path('W-1'), 'utf8'), text('W-1', 'Theirs.'));

  lock = await holdLock(r.state, 'W-1');
  const appended = appendFix(r.workspace, r.jobs, jobOf('app', 'W-1', 'awaiting_review'), { fix: 1, content: 'Do X.', stage: { ledger: null, action: 'fix', by: 'factory', counts: {} } });
  await pause(150);
  await writeFile(r.path('W-1'), text('W-1', 'Saved while it waited.'));
  await rm(lock);
  const written = (await appended).text;
  assert.match(written, /Saved while it waited\.\n[\s\S]*## Fix 1\n\nDo X\./);
  assert.equal(await readFile(r.path('W-1'), 'utf8'), written);
});

test('a watch that breaks is taken down and made again at the next re-read', async () => {
  const clock = new FakeClock();
  const made: Array<{ dir: string; onError: () => void; closed: boolean }> = [];
  const watch: WatchFolder = (dir, _onName, onError) => {
    const entry = { dir, onError, closed: false };
    made.push(entry);
    return { close: () => (entry.closed = true) };
  };
  const auto = new AutoChecks({
    checks: new FakeRunner(join(temp, 'auto-watch-broken')), jobs: { read: async () => undefined }, resolve: async () => { throw new Error('unused'); },
    workspaces: async () => [{ name: 'a', workCheckout: '/srv/a' }], parallel: 1, timers: clock, watch,
  });
  await auto.start();
  assert.deepEqual([made.length, auto.watched()], [1, ['a']]);
  made[0]!.onError();
  assert.deepEqual([made[0]!.closed, auto.watched()], [true, []]);
  clock.advance(MINUTE);
  await auto.rereadWorkspaces();
  assert.deepEqual([made.length, made[1]!.dir, auto.watched()], [2, '/srv/a/.software-factory', ['a']]);
  auto.close();
});

// The automatic checks across restarts of sf serve: one workspace folder and one state folder; each
// start a new fake runner, fake clock and AutoChecks at the time at (ms), recovered first, as sf
// serve's start recovers before the run queue's first pass. queued: the run queue's tickets.
interface Life {
  auto: AutoChecks;
  runner: SavingRunner;
  clock: FakeClock;
  advance(ms: number): Promise<void>;
  // sf serve stops: what AutoChecks.close settles on (the saved checks' writes and removals) is
  // awaited, and nothing else, as sf serve before it exits.
  stop(): Promise<void>;
}

// As TaskChecks: counted from the call on, it reads the Task text once set up (after hold), refuses
// another text than expect (task_changed) and hands the one it read to onRun before the check runs.
class SavingRunner extends FakeRunner {
  hold: Promise<void> = Promise.resolve();

  constructor(state: string, readonly dir: string) {
    super(state);
  }

  override async startAuto(workspace: string, ticket: string, signal: AbortSignal, options: Parameters<TaskChecks['startAuto']>[3] = {}): Promise<{ started: true; sha256: string; ended: Promise<CheckRecord | undefined> }> {
    const started = await super.startAuto(workspace, ticket, signal);
    await this.hold;
    const content = await readFile(join(this.dir, '.software-factory', `${ticket}.md`), 'utf8');
    if (options.expect !== undefined && taskSha256(content) !== options.expect) {
      await this.end(workspace, ticket);
      throw new FactoryError('task_changed', `The Task file of ${workspace}/${ticket} changed.`);
    }
    // A throw of onRun refuses the check: it ends before it ran.
    await options.onRun?.(taskSha256(content)).catch(async (error: unknown) => {
      await this.end(workspace, ticket);
      throw error;
    });
    return started;
  }
}

// Yields to the event loop until ready() holds, for 10 seconds at most: file reads take any number of
// its turns.
async function until(ready: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!ready()) {
    assert.ok(Date.now() < deadline, 'the awaited state did not come');
    await new Promise((resolve) => setImmediate(resolve));
  }
}

const T_START = Date.parse('2026-12-20T09:00:00.000Z');
const iso = (ms: number): string => new Date(ms).toISOString();

interface LifeOptions {
  queued?: string[];
  sweepMs?: number;
  parallel?: number;
  gate?: (workspace: string) => Promise<CheckGate>;
  jobs?: Map<string, Job>;
  update?: { updating(): boolean; skipped(workspace: string, ticket: string): Promise<void> };
  // Runs once AutoChecks is made, before the recovery is called (sf serve's requests and watchers come from then on).
  before?: (auto: AutoChecks) => void;
  // Runs while the recovery runs, before the start awaits it.
  during?: (auto: AutoChecks, runner: SavingRunner) => Promise<void>;
  // Awaited by each lookup of the workspace, before it answers.
  resolving?: () => Promise<void>;
  // The watch of the workspace's .software-factory folder (none: no workspace is watched).
  watch?: WatchFolder;
}

async function restartRig(name: string): Promise<{
  dir: string; state: string; put(ticket: string, content?: string): Promise<string>; saved(ticket: string): Promise<Record<string, unknown> | undefined>; savedNames(): Promise<string[]>;
  start(at: number, options?: LifeOptions): Promise<Life>;
}> {
  const dir = join(temp, name);
  const state = join(dir, 'state');
  await mkdir(join(dir, '.software-factory'), { recursive: true });
  const workspace: Workspace = { name: 'app', readCheckout: dir, workCheckout: dir };
  const records = join(state, 'auto-checks', 'app');
  return {
    dir, state,
    put: async (ticket, content = text(ticket)) => {
      await writeFile(join(dir, '.software-factory', `${ticket}.md`), content);
      return content;
    },
    saved: async (ticket) => {
      const path = join(records, `${ticket}.json`);
      return existsSync(path) ? JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown> : undefined;
    },
    savedNames: async () => (existsSync(records) ? (await readdir(records)).sort() : []),
    start: async (at, options = {}) => {
      const clock = new FakeClock();
      const runner = new SavingRunner(state, dir);
      const auto = new AutoChecks({
        checks: runner, jobs: { read: async (ws, ticket) => options.jobs?.get(`${ws}/${ticket}`) }, parallel: options.parallel ?? 2, timers: clock, now: () => at + clock.now,
        resolve: async () => {
          await options.resolving?.();
          return workspace;
        },
        workspaces: async () => (options.watch !== undefined ? [workspace] : []), ...(options.watch !== undefined ? { watch: options.watch } : {}),
        queued: async () => (options.queued ?? []).map((ticket) => ({ workspace: 'app', ticket, force: false })), ...(options.sweepMs !== undefined ? { sweepMs: options.sweepMs } : {}),
        ...(options.gate !== undefined ? { gate: options.gate } : {}), ...(options.update !== undefined ? { update: options.update } : {}),
      });
      options.before?.(auto);
      // sf serve logs a recovery that fails as a whole and goes on.
      const recovered = auto.recover().catch((error: unknown) => console.error(error));
      await options.during?.(auto, runner);
      await recovered;
      return {
        auto, runner, clock,
        advance: async (ms) => {
          clock.advance(ms);
          await auto.idle();
        },
        stop: () => auto.close(),
      };
    },
  };
}

// The service log (console.error) from now on, line by line.
function serviceLog(t: TestContext): () => string[] {
  const error = t.mock.method(console, 'error', () => undefined);
  return () => error.mock.calls.map((call) => call.arguments.map((part) => (part instanceof Error ? part.message : String(part))).join(' '));
}

test('a restart: a check a change scheduled runs once after it, at its saved time while that is ahead, at once when it has passed; its record goes with the verdict', async () => {
  const r = await restartRig('auto-restart-due');
  const a = await r.put('A-1');
  const b = await r.put('B-1');
  const first = await r.start(T_START);
  // Saved before changed settles: the Task text, its due time.
  assert.equal(await first.auto.changed('app', 'A-1'), true);
  assert.deepEqual(await r.saved('A-1'), { workspace: 'app', ticket: 'A-1', phase: 'scheduled', task_sha256: taskSha256(a), due_at: iso(T_START + MINUTE), interrupted: 0 });
  await first.advance(50_000);
  assert.equal(await first.auto.changed('app', 'B-1'), true);
  await first.stop();
  assert.deepEqual(first.runner.starts, []);
  assert.deepEqual(await r.savedNames(), ['A-1.json', 'B-1.json']);
  // 90 s after the first start: A-1 was due 30 s ago and runs at once, B-1 is due in 20 s.
  const second = await r.start(T_START + 90_000);
  assert.deepEqual([second.auto.isPending('app', 'A-1'), second.auto.isPending('app', 'B-1')], [true, true]);
  await second.advance(0);
  assert.deepEqual(second.runner.starts, ['auto app/A-1']);
  // Its schedule gave way to the record of the running attempt.
  assert.deepEqual(await r.saved('A-1'), { workspace: 'app', ticket: 'A-1', phase: 'running', task_sha256: taskSha256(a), due_at: iso(T_START + 90_000), interrupted: 0 });
  await second.advance(19_000);
  assert.deepEqual(second.runner.starts, ['auto app/A-1']);
  await second.advance(1_000);
  assert.deepEqual(second.runner.starts, ['auto app/A-1', 'auto app/B-1']);
  await second.runner.end('app', 'A-1', checkRecord('app', 'A-1', a, 'ready'));
  await second.runner.end('app', 'B-1', checkRecord('app', 'B-1', b, 'not_ready'));
  await second.auto.idle();
  assert.deepEqual(await r.savedNames(), []);
  await second.advance(10 * MINUTE);
  assert.equal(second.runner.starts.length, 2);
  await second.stop();
  // Nothing is left for a later start.
  const third = await r.start(T_START + 60 * MINUTE);
  await third.advance(10 * MINUTE);
  assert.deepEqual(third.runner.starts, []);
  await third.stop();
});

test('a restart: a Task edited or deleted while sf serve was stopped, or a skeleton, loses its saved check; a trigger of the new text schedules it, and only that text is checked', async () => {
  const r = await restartRig('auto-restart-edit');
  for (const ticket of ['E-1', 'D-1', 'S-1']) {
    await r.put(ticket);
  }
  await r.put('S-2', DRAFT('S-2'));
  const first = await r.start(T_START);
  for (const ticket of ['E-1', 'D-1', 'S-1', 'S-2']) {
    assert.equal(await first.auto.changed('app', ticket), true);
  }
  await first.stop();
  const edited = await r.put('E-1', text('E-1', 'Edited while sf serve was stopped.'));
  await rm(join(r.dir, '.software-factory', 'D-1.md'));
  await r.put('S-1', DRAFT('S-1'));
  const second = await r.start(T_START + 10_000);
  assert.deepEqual(['E-1', 'D-1', 'S-1', 'S-2'].map((ticket) => second.auto.isPending('app', ticket)), [false, false, false, false]);
  assert.deepEqual(await r.savedNames(), []);
  await second.advance(10 * MINUTE);
  assert.deepEqual(second.runner.starts, []);
  // The edit is not replayed; the next trigger of the new text schedules it, and it is that text that runs.
  assert.equal(await second.auto.changed('app', 'E-1'), true);
  assert.equal((await r.saved('E-1'))?.task_sha256, taskSha256(edited));
  await second.advance(MINUTE);
  assert.deepEqual(second.runner.starts, ['auto app/E-1']);
  assert.deepEqual([(await r.saved('E-1'))?.phase, (await r.saved('E-1'))?.task_sha256], ['running', taskSha256(edited)]);
  await second.stop();
});

test('a restart: a check a stop interrupted before its verdict runs again once, also after a further stop before it started; a second interruption leaves it to the coordinator with a log line, a queued one to the queue\'s pass', async (t) => {
  const log = serviceLog(t);
  const r = await restartRig('auto-restart-interrupted');
  const a = await r.put('A-1');
  await r.put('Q-1');
  const first = await r.start(T_START);
  await first.auto.changed('app', 'A-1');
  await first.auto.changed('app', 'Q-1');
  await first.advance(MINUTE);
  assert.deepEqual(first.runner.starts, ['auto app/A-1', 'auto app/Q-1']);
  const attempt = { workspace: 'app', ticket: 'A-1', phase: 'running', task_sha256: taskSha256(a), due_at: iso(T_START + MINUTE), interrupted: 0 };
  assert.deepEqual(await r.saved('A-1'), attempt);
  // The stop cancels the running checks (nothing stored) and keeps their records.
  await first.stop();
  assert.deepEqual([first.runner.isRunning('app', 'A-1'), await first.runner.store.last('app', 'A-1')], [false, undefined]);
  assert.deepEqual(await r.saved('A-1'), attempt);
  // A start that stops before the retry started: the retry stays available.
  const brief = await r.start(T_START + 2 * MINUTE);
  assert.equal(brief.auto.isPending('app', 'A-1'), true);
  await brief.stop();
  assert.deepEqual([brief.runner.starts, await r.saved('A-1')], [[], attempt]);
  // The retry is due at the start.
  const second = await r.start(T_START + 3 * MINUTE, { queued: ['Q-1'] });
  await second.advance(0);
  assert.deepEqual(second.runner.starts, ['auto app/A-1', 'auto app/Q-1']);
  assert.deepEqual(await r.saved('A-1'), { ...attempt, due_at: iso(T_START + 3 * MINUTE), interrupted: 1 });
  await second.stop();
  // The second interruption of the same text: left, one line for the ticket outside the queue.
  const third = await r.start(T_START + 4 * MINUTE, { queued: ['Q-1'] });
  assert.deepEqual([third.auto.isPending('app', 'A-1'), third.auto.isPending('app', 'Q-1')], [false, false]);
  assert.deepEqual(log().filter((line) => line.includes('interrupted twice')), ['app/A-1: its automatic Task check was interrupted twice and is left to a manual Check.']);
  assert.deepEqual(await r.savedNames(), []);
  await third.advance(10 * MINUTE);
  assert.deepEqual(third.runner.starts, []);
  // The queue's pass for its unchecked entry schedules the queued ticket's check again, as without a restart.
  await third.auto.triggerIfUnchecked('app', 'Q-1');
  await third.advance(MINUTE);
  assert.deepEqual(third.runner.starts, ['auto app/Q-1']);
  await third.stop();
});

test('a restart: a Task whose current text has a check record and a Task with no saved trigger stay idle', async () => {
  const r = await restartRig('auto-restart-verdict');
  const running = await r.put('V-1');
  const scheduled = await r.put('V-2');
  await r.put('N-1');
  const first = await r.start(T_START);
  await first.auto.changed('app', 'V-1');
  await first.advance(MINUTE);
  await first.auto.changed('app', 'V-2');
  await first.stop();
  assert.deepEqual([(await r.saved('V-1'))?.phase, (await r.saved('V-2'))?.phase], ['running', 'scheduled']);
  // V-1's verdict was stored as the stop came; V-2 got one from a manual Check (a failed one counts too).
  await first.runner.store.write(checkRecord('app', 'V-1', running, 'ready'));
  await first.runner.store.write(checkRecord('app', 'V-2', scheduled, 'failed'));
  const second = await r.start(T_START + 2 * MINUTE);
  assert.deepEqual(['V-1', 'V-2', 'N-1'].map((ticket) => second.auto.isPending('app', ticket)), [false, false, false]);
  assert.deepEqual(await r.savedNames(), []);
  await second.advance(10 * MINUTE);
  assert.deepEqual(second.runner.starts, []);
  await second.stop();
});

test('a restart: an unreadable or invalid saved check is logged and dropped; a valid one still runs', async (t) => {
  const log = serviceLog(t);
  const r = await restartRig('auto-restart-invalid');
  const a = await r.put('A-1');
  for (const ticket of ['X-1', 'Y-1', 'Z-1']) {
    await r.put(ticket);
  }
  const first = await r.start(T_START);
  await first.auto.changed('app', 'A-1');
  await first.stop();
  const records = join(r.state, 'auto-checks', 'app');
  const valid = { workspace: 'app', ticket: 'Z-1', phase: 'scheduled', task_sha256: taskSha256(a), due_at: iso(T_START), interrupted: 0 };
  await writeFile(join(records, 'X-1.json'), '{"workspace": "app", ');
  await writeFile(join(records, 'Y-1.json'), JSON.stringify({ ...valid, ticket: 'Y-1', phase: 'later', interrupted: 7 }));
  // A record in the file of another ticket.
  await writeFile(join(records, 'Z-1.json'), JSON.stringify({ ...valid, ticket: 'A-1' }));
  const second = await r.start(T_START + MINUTE);
  const dropped = log().filter((line) => line.includes('is unreadable or invalid and is dropped'));
  assert.deepEqual(dropped.map((line) => /automatic Task check of (\S+) is/.exec(line)?.[1]), ['app/X-1', 'app/Y-1', 'app/Z-1']);
  assert.deepEqual(await r.savedNames(), ['A-1.json']);
  await second.advance(0);
  assert.deepEqual(second.runner.starts, ['auto app/A-1']);
  await second.stop();
});

test('a restart: only checks a change of the Task scheduled are saved; a plain trigger, the plan revision\'s re-check and the sweep\'s retry are not, and the sweep finds its retry again after the start', async () => {
  const r = await restartRig('auto-restart-kinds');
  for (const ticket of ['P-1', 'R-1', 'S-1']) {
    await r.put(ticket);
  }
  const failed = checkRecord('app', 'F-1', await r.put('F-1'), 'failed');
  await new CheckStore(r.state).write(failed);
  // The failed check is old enough for the sweep's retry.
  const at = Date.parse(failed.ended_at) + RETRY_AFTER_MS;
  const first = await r.start(at, { queued: ['F-1'], sweepMs: MINUTE });
  await first.auto.start();
  await first.advance(MINUTE);
  assert.equal(first.auto.isPending('app', 'F-1'), true);
  first.auto.trigger('app', 'P-1');
  first.auto.trigger('app', 'R-1', 'after_revision');
  // The plan revision's re-check replaces the saved check of a change.
  assert.equal(await first.auto.changed('app', 'S-1'), true);
  first.auto.trigger('app', 'S-1', 'after_revision');
  await first.auto.idle();
  assert.deepEqual(['F-1', 'P-1', 'R-1', 'S-1'].map((ticket) => first.auto.isPending('app', ticket)), [true, true, true, true]);
  assert.deepEqual(await r.savedNames(), []);
  await first.stop();
  const second = await r.start(at + 2 * MINUTE, { queued: ['F-1'], sweepMs: MINUTE });
  assert.deepEqual(['F-1', 'P-1', 'R-1', 'S-1'].map((ticket) => second.auto.isPending('app', ticket)), [false, false, false, false]);
  await second.auto.start();
  await second.advance(MINUTE);
  assert.equal(second.auto.isPending('app', 'F-1'), true);
  await second.advance(MINUTE);
  assert.deepEqual(second.runner.starts, ['auto app/F-1']);
  await second.stop();
});

test('a restart: a save that fails keeps the check in this service alone, with a warning; changed still settles', async (t) => {
  const log = serviceLog(t);
  const r = await restartRig('auto-restart-save-fails');
  await r.put('A-1');
  // The records' folder cannot be made: a file is in its place.
  await mkdir(r.state, { recursive: true });
  await writeFile(join(r.state, 'auto-checks'), 'not a folder');
  const first = await r.start(T_START);
  assert.equal(await first.auto.changed('app', 'A-1'), false);
  assert.ok(log().some((line) => line.startsWith('warning: the automatic Task check of app/A-1 could not be saved; a restart of the service loses it: ')), log().join('\n'));
  assert.equal(first.auto.isPending('app', 'A-1'), true);
  await first.advance(MINUTE);
  assert.deepEqual(first.runner.starts, ['auto app/A-1']);
  await first.stop();
});

test('a restart: a recovered check whose Task text changed before its launch does not run, and the log says why, at the look before the start and in TaskChecks\' own read', async (t) => {
  const log = serviceLog(t);
  const r = await restartRig('auto-restart-changed');
  await r.put('A-1');
  const first = await r.start(T_START);
  await first.auto.changed('app', 'A-1');
  await first.stop();
  const second = await r.start(T_START + 10_000);
  assert.equal(second.auto.isPending('app', 'A-1'), true);
  // An edit the watcher has not reported yet.
  await r.put('A-1', text('A-1', 'Edited after the start.'));
  await second.advance(MINUTE);
  assert.deepEqual(second.runner.starts, []);
  assert.deepEqual(log().filter((line) => line.includes('does not run')), ['app/A-1: its saved automatic Task check does not run: the Task file changed since it was saved.']);
  assert.deepEqual(await r.savedNames(), []);
  await second.stop();
  // Over TaskChecks: the edit lands while the start sets the check up, after AutoChecks' look.
  const { checks, dir, release, block } = await realChecks('auto-restart-changed-real');
  const content = text('R-8').replace('base: main', 'base: -nope');
  await writeFile(join(dir, '.software-factory', 'R-8.md'), content);
  release();
  const workspace: Workspace = { name: 'app', readCheckout: dir, workCheckout: dir };
  const life = (clock: FakeClock): AutoChecks => new AutoChecks({ checks, jobs: { read: async () => undefined }, resolve: async () => workspace, workspaces: async () => [], parallel: 1, timers: clock, now: () => T_START + clock.now });
  const before = life(new FakeClock());
  assert.equal(await before.changed('app', 'R-8'), true);
  before.close();
  const clock = new FakeClock();
  const after = life(clock);
  await after.recover();
  block();
  clock.advance(MINUTE);
  const until = Date.now() + 5_000;
  while (!checks.isRunning('app', 'R-8')) {
    assert.ok(Date.now() < until, 'the recovered check did not start');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  await writeFile(join(dir, '.software-factory', 'R-8.md'), `${content}More.\n`);
  release();
  await after.idle();
  assert.deepEqual([checks.isRunning('app', 'R-8'), await checks.store.last('app', 'R-8')], [false, undefined]);
  assert.equal(log().filter((line) => line === 'app/R-8: its saved automatic Task check does not run: the Task file changed since it was saved.').length, 1);
  assert.equal(existsSync(join(dir, 'state', 'auto-checks', 'app', 'R-8.json')), false);
  after.close();
});

test('TaskChecks.startAuto with an expected text: another text is refused (task_changed) and nothing runs or is stored; the expected one runs', async () => {
  const { checks, dir, release } = await realChecks('auto-real-expect');
  const content = text('R-9').replace('base: main', 'base: -nope');
  await writeFile(join(dir, '.software-factory', 'R-9.md'), content);
  release();
  await assert.rejects(checks.startAuto('app', 'R-9', new AbortController().signal, { expect: taskSha256(text('R-9')) }), (error: FactoryError) => error.code === 'task_changed');
  assert.deepEqual([checks.runningCount(), await checks.store.last('app', 'R-9')], [0, undefined]);
  const started = await checks.startAuto('app', 'R-9', new AbortController().signal, { expect: taskSha256(content) });
  // The bad base fails the check at once: it ran on the expected text.
  assert.equal((await started.ended)?.sha256, taskSha256(content));
});

test('a restart: while the recovery runs, a save, a re-check and a cancel of a ticket keep their own, also for a ticket already recovered; a plain trigger runs the recovered text', async () => {
  const r = await restartRig('auto-restart-during');
  const b = await r.put('B-1');
  for (const ticket of ['A-1', 'C-1', 'D-1']) {
    await r.put(ticket);
  }
  const first = await r.start(T_START);
  for (const ticket of ['A-1', 'B-1', 'C-1', 'D-1']) {
    await first.auto.changed('app', ticket);
  }
  await first.stop();
  // The recovery looks at A-1 (recovered), then waits on B-1's gate while the others come.
  let reached!: () => void, open!: () => void;
  const atB = new Promise<void>((resolve) => (reached = resolve));
  const opened = new Promise<void>((resolve) => (open = resolve));
  let calls = 0;
  const gate = async (): Promise<CheckGate> => {
    calls += 1;
    if (calls === 2) {
      reached();
      await opened;
    }
    return gateOf('on');
  };
  let edited = '';
  const second = await r.start(T_START + 10_000, {
    gate, parallel: 4,
    during: async (auto) => {
      await atB;
      edited = await r.put('A-1', text('A-1', 'Edited while the recovery runs.'));
      // write_task's save of a ticket recovered already: it answers once saved, and the record stays.
      assert.equal(await auto.changed('app', 'A-1'), true);
      auto.cancel('app', 'C-1');
      auto.trigger('app', 'D-1', 'after_revision');
      // A plain trigger (the queue's) of the ticket being looked at.
      auto.trigger('app', 'B-1');
      open();
    },
  });
  await second.auto.idle();
  assert.deepEqual([(await r.saved('A-1'))?.phase, (await r.saved('A-1'))?.task_sha256], ['scheduled', taskSha256(edited)]);
  assert.deepEqual([(await r.saved('B-1'))?.phase, (await r.saved('B-1'))?.task_sha256], ['scheduled', taskSha256(b)]);
  assert.deepEqual(await r.savedNames(), ['A-1.json', 'B-1.json']);
  assert.deepEqual(['A-1', 'B-1', 'C-1', 'D-1'].map((ticket) => second.auto.isPending('app', ticket)), [true, true, false, true]);
  await second.advance(MINUTE);
  assert.deepEqual([...second.runner.starts].sort(), ['auto app/A-1', 'auto app/B-1', 'auto app/D-1']);
  assert.deepEqual([(await r.saved('A-1'))?.phase, (await r.saved('A-1'))?.task_sha256], ['running', taskSha256(edited)]);
  assert.deepEqual([(await r.saved('B-1'))?.phase, (await r.saved('B-1'))?.task_sha256], ['running', taskSha256(b)]);
  await second.stop();
});

test('a restart: the running record names the text the start read; a stop before it is written keeps the retry, so a text runs at most once after its first attempt', async (t) => {
  const log = serviceLog(t);
  const r = await restartRig('auto-restart-transition');
  await r.put('A-1');
  const first = await r.start(T_START);
  await first.auto.changed('app', 'A-1');
  // An edit between AutoChecks' look and the start's own read, before the watcher reports it.
  let open!: () => void;
  first.runner.hold = new Promise<void>((resolve) => (open = resolve));
  first.clock.advance(MINUTE);
  await until(() => first.runner.starts.length === 1);
  const edited = await r.put('A-1', text('A-1', 'Edited as the check starts.'));
  open();
  await first.auto.idle();
  const attempt = { workspace: 'app', ticket: 'A-1', phase: 'running', task_sha256: taskSha256(edited), due_at: iso(T_START + MINUTE), interrupted: 0 };
  assert.deepEqual(await r.saved('A-1'), attempt);
  await first.stop();
  // The retry is cut off while the start sets it up, before its running record: it stays available.
  const second = await r.start(T_START + 2 * MINUTE);
  second.runner.hold = new Promise<void>((resolve) => (open = resolve));
  second.clock.advance(0);
  await until(() => second.runner.starts.length === 1);
  await second.stop();
  open();
  await second.auto.idle();
  assert.deepEqual(await r.saved('A-1'), attempt);
  // The retry that got its running record, then a stop: the next start leaves it.
  const third = await r.start(T_START + 3 * MINUTE);
  await third.advance(0);
  assert.deepEqual(await r.saved('A-1'), { ...attempt, due_at: iso(T_START + 3 * MINUTE), interrupted: 1 });
  await third.stop();
  const fourth = await r.start(T_START + 4 * MINUTE);
  await fourth.advance(10 * MINUTE);
  assert.deepEqual([third.runner.starts, fourth.runner.starts, await r.savedNames()], [['auto app/A-1'], [], []]);
  assert.equal(log().filter((line) => line.includes('interrupted twice')).length, 1);
  await fourth.stop();
});

test('a restart: the stop waits for the saved checks\' writes and removals asked for before it, and none follows', async () => {
  const r = await restartRig('auto-restart-shutdown');
  await r.put('A-1');
  await r.put('B-1');
  const first = await r.start(T_START);
  await first.auto.changed('app', 'B-1');
  // Still being written, and still being removed, as the stop comes.
  const saving = first.auto.changed('app', 'A-1');
  first.auto.cancel('app', 'B-1');
  await first.stop();
  assert.deepEqual([(await r.saved('A-1'))?.phase, await r.savedNames()], ['scheduled', ['A-1.json']]);
  assert.equal(await saving, true);
  assert.equal(await first.auto.changed('app', 'B-1'), false);
  await first.auto.idle();
  assert.deepEqual(await r.savedNames(), ['A-1.json']);
});

test('a restart: an entry of the records folder that is no workspace folder, a linked one and a record that is a link are skipped or dropped without following the link; the valid records still run', async (t) => {
  const log = serviceLog(t);
  const r = await restartRig('auto-restart-entries');
  await r.put('A-1');
  const first = await r.start(T_START);
  await first.auto.changed('app', 'A-1');
  await first.stop();
  const root = join(r.state, 'auto-checks');
  const outside = join(r.dir, 'outside');
  await mkdir(outside);
  await writeFile(join(outside, 'X-1.json'), '{ not a record');
  await writeFile(join(outside, 'L-1.json'), JSON.stringify(await r.saved('A-1')));
  await writeFile(join(root, 'stray.txt'), 'no folder');
  await symlink(outside, join(root, 'linked'));
  await symlink(join(outside, 'L-1.json'), join(root, 'app', 'L-1.json'));
  const second = await r.start(T_START + MINUTE);
  assert.ok(log().some((line) => line.includes('auto-checks/linked is no folder of saved automatic Task checks')), log().join('\n'));
  assert.ok(log().some((line) => line.includes('auto-checks/stray.txt is no folder of saved automatic Task checks')), log().join('\n'));
  assert.ok(log().some((line) => line.startsWith('warning: the saved automatic Task check of app/L-1 is unreadable or invalid and is dropped: it is no regular file')), log().join('\n'));
  // The link went, what it points to stays.
  assert.deepEqual([existsSync(join(outside, 'X-1.json')), existsSync(join(outside, 'L-1.json')), await r.savedNames()], [true, true, ['A-1.json']]);
  await second.advance(0);
  assert.deepEqual(second.runner.starts, ['auto app/A-1']);
  await second.stop();
  // A records folder that cannot be read: logged, the start goes on.
  await rm(root, { recursive: true });
  await writeFile(root, 'not a folder');
  const third = await r.start(T_START + 2 * MINUTE);
  assert.ok(log().some((line) => line.startsWith('warning: the folder of the saved automatic Task checks cannot be read')), log().join('\n'));
  await third.stop();
});

test('a restart: a saved check of a workspace whose automatic checks are off, or of a ticket whose job uses its Task file, is not armed again', async () => {
  const r = await restartRig('auto-restart-ineligible');
  await r.put('G-1');
  await r.put('J-1');
  const first = await r.start(T_START);
  await first.auto.changed('app', 'G-1');
  await first.stop();
  let kind: CheckGate['kind'] = 'off';
  const second = await r.start(T_START + MINUTE, { gate: async () => gateOf(kind) });
  assert.deepEqual([second.auto.isPending('app', 'G-1'), await r.savedNames()], [false, []]);
  kind = 'on';
  await second.advance(10 * MINUTE);
  assert.deepEqual(second.runner.starts, []);
  await second.auto.changed('app', 'J-1');
  await second.stop();
  const jobs = new Map([['app/J-1', jobOf('app', 'J-1', 'working')]]);
  const third = await r.start(T_START + 20 * MINUTE, { jobs });
  assert.deepEqual([third.auto.isPending('app', 'J-1'), await r.savedNames()], [false, []]);
  jobs.clear();
  await third.advance(10 * MINUTE);
  assert.deepEqual(third.runner.starts, []);
  await third.stop();
});

test('a restart: a plain trigger of a recovered check keeps its record and its text; an edit before the launch then still stops it', async (t) => {
  const log = serviceLog(t);
  const r = await restartRig('auto-restart-catch-up');
  await r.put('A-1');
  const first = await r.start(T_START);
  await first.auto.changed('app', 'A-1');
  await first.stop();
  const record = await r.saved('A-1');
  const second = await r.start(T_START + 10 * MINUTE);
  // The queue's or the update's catch-up: the check is pending again from now, the record as it was.
  second.auto.trigger('app', 'A-1');
  await second.auto.triggerIfUnchecked('app', 'A-1');
  await second.auto.idle();
  assert.deepEqual([second.auto.isPending('app', 'A-1'), await r.saved('A-1')], [true, record]);
  await r.put('A-1', text('A-1', 'Edited before the launch.'));
  await second.advance(MINUTE);
  assert.deepEqual([second.runner.starts, await r.savedNames()], [[], []]);
  assert.deepEqual(log().filter((line) => line.includes('does not run')), ['app/A-1: its saved automatic Task check does not run: the Task file changed since it was saved.']);
  await second.stop();
});

test('a restart: during an update the saved record stays until the update\'s catch-up has the ticket; a stop or a failure meanwhile keeps it for the next start', async (t) => {
  const log = serviceLog(t);
  const r = await restartRig('auto-restart-update');
  await r.put('A-1');
  let updating = true;
  let open!: () => void;
  let fail = false;
  const skipped: string[] = [];
  const update = {
    updating: () => updating,
    skipped: async (workspace: string, ticket: string): Promise<void> => {
      skipped.push(`${workspace}/${ticket}`);
      await new Promise<void>((resolve) => (open = resolve));
      if (fail) throw new Error('the skipped checks cannot be written');
    },
  };
  const first = await r.start(T_START, { update });
  await first.auto.changed('app', 'A-1');
  first.clock.advance(MINUTE);
  await until(() => skipped.length === 1);
  // A stop while the catch-up's record is written.
  await first.stop();
  assert.deepEqual([(await r.saved('A-1'))?.phase, first.runner.starts], ['scheduled', []]);
  open();
  // A failed hand-over keeps the record too.
  fail = true;
  const second = await r.start(T_START + 2 * MINUTE, { update });
  second.clock.advance(0);
  await until(() => skipped.length === 2);
  open();
  await second.auto.idle();
  assert.ok(log().some((line) => line.includes('the skipped checks cannot be written')), log().join('\n'));
  assert.equal((await r.saved('A-1'))?.phase, 'scheduled');
  await second.stop();
  // One that succeeds lets it go.
  fail = false;
  const third = await r.start(T_START + 3 * MINUTE, { update });
  third.clock.advance(0);
  await until(() => skipped.length === 3);
  open();
  await third.auto.idle();
  assert.deepEqual([await r.savedNames(), third.runner.starts], [[], []]);
  updating = false;
  await third.stop();
});

test('a restart: a recovered check whose Task became a skeleton or needs no check before its launch does not run, and the log says why', async (t) => {
  const log = serviceLog(t);
  const r = await restartRig('auto-restart-changed-ineligible');
  await r.put('S-1');
  await r.put('N-1');
  const first = await r.start(T_START);
  await first.auto.changed('app', 'S-1');
  await first.auto.changed('app', 'N-1');
  await first.stop();
  const second = await r.start(T_START + 10_000);
  assert.deepEqual([second.auto.isPending('app', 'S-1'), second.auto.isPending('app', 'N-1')], [true, true]);
  await r.put('S-1', DRAFT('S-1'));
  await r.put('N-1', small('N-1'));
  await second.advance(MINUTE);
  assert.deepEqual([second.runner.starts, await r.savedNames()], [[], []]);
  assert.deepEqual(log().filter((line) => line.includes('does not run')).sort(), ['N-1', 'S-1'].map((ticket) => `app/${ticket}: its saved automatic Task check does not run: the Task file changed since it was saved.`));
  await second.stop();
});

// A gate whose call number `at` waits until open(); reached settles once that call came.
function heldGate(at: number): { gate: () => Promise<CheckGate>; reached: Promise<void>; open: () => void } {
  let reach!: () => void, open!: () => void;
  const reached = new Promise<void>((resolve) => (reach = resolve));
  const opened = new Promise<void>((resolve) => (open = resolve));
  let calls = 0;
  const gate = async (): Promise<CheckGate> => {
    calls += 1;
    if (calls === at) {
      reach();
      await opened;
    }
    return gateOf('on');
  };
  return { gate, reached, open };
}

test('a restart: a save already being written when the recovery begins keeps its record; the recovery leaves the ticket to it and only the new text runs', async () => {
  const r = await restartRig('auto-restart-early-save');
  await r.put('A-1');
  const first = await r.start(T_START);
  await first.auto.changed('app', 'A-1');
  await first.stop();
  const edited = await r.put('A-1', text('A-1', 'Edited as sf serve starts.'));
  // write_task's save comes before the recovery is called (the MCP endpoint answers from then on); its write waits on the
  // workspace's lookup while the recovery reads the old record.
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let lookups = 0, saving: Promise<boolean> | undefined;
  const second = await r.start(T_START + MINUTE, {
    resolving: async () => {
      lookups += 1;
      if (lookups === 1) await held;
    },
    before: (auto) => {
      saving = auto.changed('app', 'A-1');
    },
    during: async () => {
      for (let turn = 0; turn < 50; turn += 1) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      release();
    },
  });
  assert.equal(await saving, true);
  await second.auto.idle();
  const scheduled = { workspace: 'app', ticket: 'A-1', phase: 'scheduled', task_sha256: taskSha256(edited), due_at: iso(T_START + 2 * MINUTE), interrupted: 0 };
  assert.deepEqual(await r.saved('A-1'), scheduled);
  await second.advance(MINUTE);
  assert.deepEqual([second.runner.starts, await r.saved('A-1')], [['auto app/A-1'], { ...scheduled, phase: 'running' }]);
  await second.stop();
});

test('a restart: a save of the same text before the recovery reaches an interrupted check keeps its count, so a further interruption leaves it to the coordinator', async (t) => {
  const log = serviceLog(t);
  const r = await restartRig('auto-restart-same-text');
  await r.put('A-1');
  const b = await r.put('B-1');
  const first = await r.start(T_START);
  await first.auto.changed('app', 'B-1');
  await first.advance(MINUTE);
  await first.auto.changed('app', 'A-1');
  // B-1's attempt is cut off by the stop; A-1 is only scheduled.
  await first.stop();
  assert.deepEqual([first.runner.starts, (await r.saved('B-1'))?.phase], [['auto app/B-1'], 'running']);
  // The recovery waits on A-1's gate while write_task saves B-1 again with the same text.
  const { gate, reached, open } = heldGate(1);
  const second = await r.start(T_START + 2 * MINUTE, {
    gate, parallel: 4,
    during: async (auto) => {
      await reached;
      assert.equal(await auto.changed('app', 'B-1'), true);
      open();
    },
  });
  await second.auto.idle();
  assert.deepEqual(await r.saved('B-1'), { workspace: 'app', ticket: 'B-1', phase: 'scheduled', task_sha256: taskSha256(b), due_at: iso(T_START + 3 * MINUTE), interrupted: 1 });
  await second.advance(MINUTE);
  assert.deepEqual([...second.runner.starts].sort(), ['auto app/A-1', 'auto app/B-1']);
  assert.deepEqual([(await r.saved('B-1'))?.phase, (await r.saved('B-1'))?.interrupted], ['running', 1]);
  // Interrupted again: the next start leaves it.
  await second.stop();
  const third = await r.start(T_START + 4 * MINUTE);
  await third.advance(10 * MINUTE);
  assert.ok(!third.runner.starts.includes('auto app/B-1'), third.runner.starts.join(', '));
  assert.ok(log().includes('app/B-1: its automatic Task check was interrupted twice and is left to a manual Check.'), log().join('\n'));
  await third.stop();
});

test('a restart: a retry whose running record can be neither written nor removed does not start; the next start still has its one retry, and no more', async (t) => {
  const log = serviceLog(t);
  const r = await restartRig('auto-restart-stuck-record');
  await r.put('A-1');
  const first = await r.start(T_START);
  await first.auto.changed('app', 'A-1');
  await first.advance(MINUTE);
  await first.stop();
  const attempt = await r.saved('A-1');
  assert.equal(attempt?.phase, 'running');
  // The workspace's records folder turns read-only: the record can be neither replaced nor removed.
  const records = join(r.state, 'auto-checks', 'app');
  await chmod(records, 0o500);
  const second = await r.start(T_START + 2 * MINUTE);
  try {
    await second.advance(0);
  } finally {
    await chmod(records, 0o700);
  }
  assert.deepEqual([second.runner.isRunning('app', 'A-1'), second.auto.isPending('app', 'A-1'), await r.saved('A-1')], [false, false, attempt]);
  assert.ok(log().some((line) => line.startsWith('warning: the automatic Task check of app/A-1 does not start: its saved record can be neither updated nor removed')), log().join('\n'));
  await second.stop();
  // The folder writable again: the one retry runs; cut off as well, the start after leaves it.
  const third = await r.start(T_START + 3 * MINUTE);
  await third.advance(0);
  assert.deepEqual([third.runner.starts, (await r.saved('A-1'))?.interrupted], [['auto app/A-1'], 1]);
  await third.stop();
  const fourth = await r.start(T_START + 4 * MINUTE);
  await fourth.advance(10 * MINUTE);
  assert.deepEqual([fourth.runner.starts, await r.savedNames()], [[], []]);
  await fourth.stop();
});

test('a restart: a manual Check while the recovery runs drops the saved automatic check of its ticket the recovery has not reached; when it ends without a verdict nothing runs again, now or at the next start', async () => {
  const r = await restartRig('auto-restart-manual');
  const a = await r.put('A-1');
  await r.put('B-1');
  const first = await r.start(T_START);
  await first.auto.changed('app', 'A-1');
  await first.auto.changed('app', 'B-1');
  await first.stop();
  // The recovery waits on A-1's gate while a manual Check of B-1 starts.
  const { gate, reached, open } = heldGate(1);
  const second = await r.start(T_START + 2 * MINUTE, {
    gate, parallel: 4,
    during: async (_auto, runner) => {
      await reached;
      runner.manual('app', 'B-1');
      open();
    },
  });
  await second.auto.idle();
  assert.deepEqual([second.auto.isPending('app', 'B-1'), await r.savedNames()], [false, ['A-1.json']]);
  // The manual Check ends without a verdict.
  await second.runner.end('app', 'B-1');
  await second.advance(10 * MINUTE);
  assert.deepEqual(second.runner.starts, ['manual app/B-1', 'auto app/A-1']);
  await second.runner.end('app', 'A-1', checkRecord('app', 'A-1', a, 'ready'));
  await second.auto.idle();
  await second.stop();
  const third = await r.start(T_START + 20 * MINUTE);
  await third.advance(10 * MINUTE);
  assert.deepEqual([third.runner.starts, await r.savedNames()], [[], []]);
  await third.stop();
});

test('a restart: a records folder that is a link, or a workspace folder in it that is one, is never read, written or removed through; a save fails with a warning and a cancel touches nothing', async (t) => {
  const log = serviceLog(t);
  const r = await restartRig('auto-restart-linked-root');
  await r.put('A-1');
  await r.put('B-1');
  const outside = join(r.dir, 'outside');
  await mkdir(join(outside, 'app'), { recursive: true });
  await writeFile(join(outside, 'app', 'A-1.json'), '{ not a record');
  const untouched = async (): Promise<void> => {
    assert.deepEqual([await readdir(join(outside, 'app')), await readFile(join(outside, 'app', 'A-1.json'), 'utf8')], [['A-1.json'], '{ not a record']);
  };
  await mkdir(r.state, { recursive: true });
  await symlink(outside, join(r.state, 'auto-checks'));
  // A job's start cancels A-1 before the recovery, write_task saves B-1 after it.
  const first = await r.start(T_START, { before: (auto) => auto.cancel('app', 'A-1') });
  assert.equal(await first.auto.changed('app', 'B-1'), false);
  await first.auto.idle();
  assert.ok(log().some((line) => line.startsWith('warning: the folder of the saved automatic Task checks cannot be read; its checks are kept for the next start: it is no folder; a link is not followed')), log().join('\n'));
  assert.ok(log().some((line) => line.startsWith('warning: the saved automatic Task check of app/A-1 could not be removed: auto-checks is no folder; a link is not followed')), log().join('\n'));
  assert.ok(log().some((line) => line.startsWith('warning: the automatic Task check of app/B-1 could not be saved; a restart of the service loses it: auto-checks is no folder; a link is not followed')), log().join('\n'));
  await untouched();
  await first.stop();
  // A real records folder whose workspace folder is a link.
  await rm(join(r.state, 'auto-checks'));
  await mkdir(join(r.state, 'auto-checks'));
  await symlink(join(outside, 'app'), join(r.state, 'auto-checks', 'app'));
  const second = await r.start(T_START + MINUTE, { before: (auto) => auto.cancel('app', 'A-1') });
  assert.equal(await second.auto.changed('app', 'B-1'), false);
  await second.auto.idle();
  assert.ok(log().some((line) => line.startsWith('warning: the saved automatic Task check of app/A-1 could not be removed: auto-checks/app is no folder; a link is not followed')), log().join('\n'));
  assert.ok(log().some((line) => line.startsWith('warning: the automatic Task check of app/B-1 could not be saved; a restart of the service loses it: auto-checks/app is no folder; a link is not followed')), log().join('\n'));
  await untouched();
  await second.stop();
});

test('a restart: with the watchers on before the recovery (as sf serve starts them), a Task saved while the recovery runs drops its old saved check and schedules the new text, which alone runs', async () => {
  const r = await restartRig('auto-restart-watched-edit');
  await r.put('A-1');
  await r.put('B-1');
  const first = await r.start(T_START);
  await first.auto.changed('app', 'A-1');
  await first.auto.changed('app', 'B-1');
  await first.stop();
  let onName: (name: string | null) => void = () => {};
  const watch: WatchFolder = (_dir, listener) => {
    onName = listener;
    return { close: () => {} };
  };
  // The recovery waits on A-1's gate while the dashboard saves B-1 (no call of its own: the watcher reports it).
  const { gate, reached, open } = heldGate(1);
  let edited = '';
  const second = await r.start(T_START + 10_000, {
    gate, watch, parallel: 4,
    before: (auto) => void auto.start(),
    during: async (auto) => {
      await reached;
      await until(() => auto.watched().length === 1);
      edited = await r.put('B-1', text('B-1', 'Saved on the dashboard while the recovery runs.'));
      onName('B-1.md');
      await auto.idle();
      open();
    },
  });
  await second.auto.idle();
  assert.deepEqual([(await r.saved('B-1'))?.phase, (await r.saved('B-1'))?.task_sha256], ['scheduled', taskSha256(edited)]);
  await second.advance(MINUTE);
  assert.deepEqual([...second.runner.starts].sort(), ['auto app/A-1', 'auto app/B-1']);
  assert.deepEqual([(await r.saved('B-1'))?.phase, (await r.saved('B-1'))?.task_sha256], ['running', taskSha256(edited)]);
  await second.stop();
});

// sf serve with the automatic check on, delayMs (default 300 ms) after the last trigger.
async function autoEnv(name: string, delayMs = '300'): Promise<{ env: Env; repo: string }> {
  const env = await newEnv(name, { SF_TASK_CHECK_AUTO: 'on', SF_TEST_TASK_CHECK_DELAY_MS: delayMs, SF_REVIEW_MODEL: 'fake-checker' });
  const repo = await newRepo(env, `${name}-repo`, false);
  // The folder exists when sf serve starts, so it is watched from the start.
  await mkdir(join(repo, '.software-factory'));
  return { env, repo };
}

const OUTPUT = { paraphrase: 'Greets the reader.', findings: [], files: [{ path: 'README.md', action: 'modify' }], verdict: 'ready' };

test('sf serve: a Task file written through write_task is checked without a click, once for the write and its watcher event; the board and task_check show the verdict', { timeout: 60_000 }, async () => {
  const { env, repo } = await autoEnv('auto-serve');
  await reviewScript(env, [{ output: OUTPUT, delayMs: 300 }, { output: { ...OUTPUT, findings: [{ kind: 'decision', severity: 'major', where: 'w', problem: 'p', expected: 'e' }] } }]);
  const served = await serve(env);
  try {
    const content = task('A-1', 'Automatic');
    const written = (await served.client.callTool({ name: 'write_task', arguments: { workspace: 'app', ticket: 'A-1', content } })).structuredContent as Record<string, unknown>;
    assert.deepEqual([written.check, written.check_after_seconds], ['scheduled', 60]);
    const taskCheck = async (): Promise<Record<string, any>> => (await served.client.callTool({ name: 'task_check', arguments: { workspace: 'app', ticket: 'A-1' } })).structuredContent as Record<string, any>;
    const first = await taskCheck();
    assert.deepEqual([first.verdict, first.pending || first.running], ['none', true]);
    const deadline = Date.now() + 20_000;
    for (;;) {
      const read = await taskCheck();
      if (!read.pending && !read.running && read.verdict !== 'none') {
        assert.equal(read.verdict, 'ready');
        break;
      }
      assert.ok(Date.now() < deadline, 'the automatic check did not end');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const tickets = JSON.parse((await fetchRaw(new URL('api/tickets', served.dashboard!))).body).tickets as Array<Record<string, any>>;
    assert.deepEqual([tickets[0]!.check.state, tickets[0]!.check.stale], ['ready', false]);
    // Quiet for longer than the delay: still one session.
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    assert.equal((await reviewLog(env)).length, 1);
    // The same text again: already checked, nothing runs.
    const again = (await served.client.callTool({ name: 'write_task', arguments: { workspace: 'app', ticket: 'A-1', content } })).structuredContent as Record<string, unknown>;
    assert.equal(again.check, 'already_checked');
    // A file written without write_task (an editor): the watcher triggers its check.
    await writeFile(join(repo, '.software-factory', 'A-2.md'), task('A-2', 'By hand'));
    const until = Date.now() + 20_000;
    while ((await reviewLog(env).catch(() => [])).length < 2) {
      assert.ok(Date.now() < until, 'the watcher did not trigger a check');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    // The queue (held, so nothing starts) shows why a ticket whose plan is not ready waits, until
    // Start anyway.
    assert.equal((await runCli(env, ['queue', 'hold'])).code, 0);
    const queuedA2 = await runCli(env, ['queue', 'add', 'app', 'A-2']);
    assert.equal(queuedA2.code, 0, queuedA2.stderr);
    const later = Date.now() + 20_000;
    let row: Record<string, any> | undefined;
    for (;;) {
      row = (JSON.parse((await fetchRaw(new URL('api/tickets', served.dashboard!))).body).tickets as Array<Record<string, any>>).find((entry) => entry.ticket === 'A-2');
      if (row?.queue_reason === 'plan not ready: 0 blocker, 1 major') {
        break;
      }
      assert.ok(Date.now() < later, `the queue reason did not come: ${JSON.stringify(row)}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.match((await runCli(env, ['queue', 'list'])).stdout, /1\. app\/A-2 {2}plan not ready: 0 blocker, 1 major\n/);
    assert.equal((await runCli(env, ['queue', 'force', 'app', 'A-2'])).stdout, 'force: true\n');
    assert.equal((await runCli(env, ['queue', 'force', 'app', 'A-9'])).code, 1);
    assert.equal((await runCli(env, ['queue', 'force', 'app'])).code, 2);
    assert.match((await runCli(env, ['queue', 'list'])).stdout, /1\. app\/A-2 {2}forced \(Start anyway\)\n/);
  } finally {
    await stop(served);
  }
});

test('sf serve: a check write_task scheduled before a restart runs once after it; its record is saved before write_task answers and goes with the verdict', { timeout: 60_000 }, async () => {
  const { env } = await autoEnv('auto-serve-restart', '4000');
  await reviewScript(env, [{ output: OUTPUT }]);
  const content = task('A-1', 'Restarted');
  const saved = join(env.state, 'auto-checks', 'app', 'A-1.json');
  const before = await serve(env);
  try {
    const written = (await before.client.callTool({ name: 'write_task', arguments: { workspace: 'app', ticket: 'A-1', content } })).structuredContent as Record<string, unknown>;
    assert.equal(written.check, 'scheduled');
    const record = JSON.parse(await readFile(saved, 'utf8')) as Record<string, unknown>;
    assert.deepEqual([record.phase, record.task_sha256, record.interrupted], ['scheduled', taskSha256(content), 0]);
  } finally {
    await stop(before);
  }
  assert.deepEqual(await reviewLog(env).catch(() => []), []);
  assert.equal(existsSync(saved), true);
  const after = await serve(env);
  try {
    const taskCheck = async (): Promise<Record<string, any>> => (await after.client.callTool({ name: 'task_check', arguments: { workspace: 'app', ticket: 'A-1' } })).structuredContent as Record<string, any>;
    const deadline = Date.now() + 30_000;
    for (;;) {
      const read = await taskCheck();
      if (!read.pending && !read.running && read.verdict !== 'none') {
        assert.equal(read.verdict, 'ready');
        break;
      }
      assert.ok(Date.now() < deadline, 'the recovered check did not end');
      await pause(100);
    }
    await pause(500);
    assert.equal((await reviewLog(env)).length, 1);
    assert.equal(existsSync(saved), false);
  } finally {
    await stop(after);
  }
});

test('sf serve: when the check write_task scheduled cannot be saved, write_task still answers scheduled, the service log has a warning and the check runs in that service', { timeout: 60_000 }, async () => {
  const { env } = await autoEnv('auto-serve-save-fails');
  await reviewScript(env, [{ output: OUTPUT }]);
  // The records' folder cannot be made: a file is in its place.
  await mkdir(env.state, { recursive: true });
  await writeFile(join(env.state, 'auto-checks'), 'not a folder');
  const served = await serve(env);
  let log = '';
  served.child.stderr!.on('data', (chunk: Buffer) => (log += chunk.toString('utf8')));
  try {
    const written = (await served.client.callTool({ name: 'write_task', arguments: { workspace: 'app', ticket: 'A-1', content: task('A-1', 'Unsaved') } })).structuredContent as Record<string, unknown>;
    assert.equal(written.check, 'scheduled');
    // Written before the answer; the pipe may bring it a moment later.
    for (const warnedBy = Date.now() + 5_000; !log.includes('warning: the automatic Task check of app/A-1 could not be saved; a restart of the service loses it: ');) {
      assert.ok(Date.now() < warnedBy, `no warning in the service log:\n${log}`);
      await pause(50);
    }
    const deadline = Date.now() + 30_000;
    for (;;) {
      const read = (await served.client.callTool({ name: 'task_check', arguments: { workspace: 'app', ticket: 'A-1' } })).structuredContent as Record<string, any>;
      if (!read.pending && !read.running && read.verdict !== 'none') {
        assert.equal(read.verdict, 'ready');
        break;
      }
      assert.ok(Date.now() < deadline, 'the check did not run');
      await pause(100);
    }
    assert.equal((await reviewLog(env)).length, 1);
  } finally {
    await stop(served);
  }
});

// SF-130: a small, scoped Task needs no plan check.
const small = (ticket: string): string => text(ticket).replace('base: main\n', 'base: main\nscope: [README.md]\n');

test('SF-130: no automatic check of a small Task, from a trigger or the queue\'s trigger; a large one runs', async () => {
  const r = await rig('auto-small');
  await r.put('S-1', small('S-1'));
  await r.put('L-1');
  r.auto.trigger('app', 'S-1');
  r.auto.trigger('app', 'L-1');
  await advance(r, MINUTE);
  assert.deepEqual(r.runner.starts, ['auto app/L-1']);
  assert.equal(r.auto.isPending('app', 'S-1'), false);
  // The queue's trigger schedules nothing for it.
  await r.auto.triggerIfUnchecked('app', 'S-1');
  assert.equal(r.auto.isPending('app', 'S-1'), false);
  await advance(r, MINUTE);
  assert.deepEqual(r.runner.starts, ['auto app/L-1']);
});

test('SF-130: the plan check of a small Task with no record is not_needed, even while a trigger is pending; a manual Check of it runs, and its record counts', async () => {
  const { checks, dir, release } = await realChecks('auto-small-manual');
  const content = small('S-2').replace('base: main', 'base: -nope');
  await writeFile(join(dir, '.software-factory', 'S-2.md'), content);
  const clock = new FakeClock();
  const workspace: Workspace = { name: 'app', readCheckout: dir, workCheckout: dir };
  const auto = new AutoChecks({ checks, jobs: { read: async () => undefined }, resolve: async () => workspace, workspaces: async () => [], parallel: 1, timers: clock });
  release();
  assert.deepEqual(await planCheck(checks, auto, 'app', 'S-2'), { state: 'not_needed', blockers: 0, majors: 0 });
  auto.trigger('app', 'S-2');
  assert.equal((await planCheck(checks, auto, 'app', 'S-2')).state, 'not_needed');
  // A manual Check always runs.
  assert.equal((await checks.start('app', 'S-2')).started, true);
  const deadline = Date.now() + 10_000;
  while (checks.isRunning('app', 'S-2')) {
    assert.ok(Date.now() < deadline, 'the manual check did not end');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal((await checks.store.read('app', 'S-2', taskSha256(content)))?.status, 'failed');
  assert.deepEqual(await planCheck(checks, auto, 'app', 'S-2'), { state: 'failed', blockers: 0, majors: 0 });
  await auto.idle();
});

test('sf serve (SF-130): write_task of a small Task answers not_needed with its reason and no check runs, nor from the queue; with the automatic checks off the answer is off', { timeout: 60_000 }, async () => {
  const { env } = await autoEnv('auto-serve-small');
  await reviewScript(env, [{ output: OUTPUT }]);
  const served = await serve(env);
  try {
    const content = task('N-1', 'Small').replace('base: main\n', 'base: main\nscope: [README.md]\n');
    const written = (await served.client.callTool({ name: 'write_task', arguments: { workspace: 'app', ticket: 'N-1', content } })).structuredContent as Record<string, unknown>;
    const words = content.split(/\s+/).filter((word) => word !== '').length;
    assert.deepEqual([written.check, written.check_reason, written.check_after_seconds], ['not_needed', `small: 1 scope entries, ${words} words`, undefined]);
    assert.equal((await runCli(env, ['queue', 'hold'])).code, 0);
    assert.equal((await runCli(env, ['queue', 'add', 'app', 'N-1'])).code, 0);
    // Longer than the delay (300 ms) and the watcher's event: no session ran.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    await assert.rejects(reviewLog(env));
    const row = (JSON.parse((await fetchRaw(new URL('api/tickets', served.dashboard!))).body).tickets as Array<Record<string, any>>).find((entry) => entry.ticket === 'N-1');
    assert.deepEqual([row?.check?.state, row?.check?.check_reason, row?.check?.start_note, row?.queue_reason], ['not_needed', written.check_reason, null, null]);
    // A large Task is scheduled.
    const large = (await served.client.callTool({ name: 'write_task', arguments: { workspace: 'app', ticket: 'N-2', content: task('N-2', 'Large') } })).structuredContent as Record<string, unknown>;
    assert.deepEqual([large.check, large.check_reason], ['scheduled', undefined]);
  } finally {
    await stop(served);
  }
  const off = await newEnv('auto-serve-off');
  await newRepo(off, 'auto-serve-off-repo', false);
  const servedOff = await serve(off);
  try {
    const content = task('N-3', 'Small').replace('base: main\n', 'base: main\nscope: [README.md]\n');
    const written = (await servedOff.client.callTool({ name: 'write_task', arguments: { workspace: 'app', ticket: 'N-3', content } })).structuredContent as Record<string, unknown>;
    assert.equal(written.check, 'off');
  } finally {
    await stop(servedOff);
  }
});

test('sf serve (SF-234): with auto_queue, a Task whose automatic check ends ready and a small one write_task finds needs no check join the run queue by itself, in the history; one the user removed stays out', { timeout: 60_000 }, async () => {
  const { env, repo } = await autoEnv('auto-serve-queue');
  await saveRegistry({ workspaces: { app: { read_checkout: repo, auto_queue: true } } }, env.config);
  await reviewScript(env, [{ output: OUTPUT }]);
  const served = await serve(env);
  const store = new QueueStore(env.state, 3);
  const queued = async (): Promise<string[]> => (await store.read()).entries.map((entry) => entry.ticket);
  const waitQueued = async (want: string[]): Promise<void> => {
    const deadline = Date.now() + 20_000;
    while (JSON.stringify(await queued()) !== JSON.stringify(want)) {
      assert.ok(Date.now() < deadline, `the queue is ${JSON.stringify(await queued())}, not ${JSON.stringify(want)}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };
  try {
    // Held: nothing starts; the entries stay to be seen.
    assert.equal((await runCli(env, ['queue', 'hold'])).code, 0);
    const content = task('A-1', 'Ready by itself');
    const written = (await served.client.callTool({ name: 'write_task', arguments: { workspace: 'app', ticket: 'A-1', content } })).structuredContent as Record<string, unknown>;
    assert.equal(written.check, 'scheduled');
    await waitQueued(['A-1']);
    const history = new TicketHistory(env.state);
    assert.deepEqual((await history.read('app', 'A-1')).map((event) => [event.kind, event.sha256]), [['written', taskSha256(content)], ['queued_by_itself', taskSha256(content)]]);
    const small = task('N-1', 'Small').replace('base: main\n', 'base: main\nscope: [README.md]\n');
    const smallWritten = (await served.client.callTool({ name: 'write_task', arguments: { workspace: 'app', ticket: 'N-1', content: small } })).structuredContent as Record<string, unknown>;
    assert.equal(smallWritten.check, 'not_needed');
    await waitQueued(['A-1', 'N-1']);
    // The user takes N-1 out: the same text written again stays out.
    assert.equal((await runCli(env, ['queue', 'remove', 'app', 'N-1'])).code, 0);
    await served.client.callTool({ name: 'write_task', arguments: { workspace: 'app', ticket: 'N-1', content: small } });
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    assert.deepEqual(await queued(), ['A-1']);
  } finally {
    await stop(served);
  }
});

// ------------------------------------------------------------------ the plan revision (src/plan-revision.ts)

// A runner that keeps whether each automatic check was asked full.
class FullRunner extends FakeRunner {
  readonly fulls: boolean[] = [];

  override async startAuto(workspace: string, ticket: string, signal: AbortSignal, options: { full?: boolean } = {}): Promise<{ started: true; sha256: string; ended: Promise<CheckRecord | undefined> }> {
    this.fulls.push(options.full === true);
    return super.startAuto(workspace, ticket, signal);
  }
}

// A plan check gate of the kind given (SF-412), the default policy behind it.
function gateOf(kind: CheckGate['kind'], policy: Partial<TaskCheckPolicy> = {}): CheckGate {
  const full = { enabled: kind !== 'off', executor: undefined, claude: {}, codex: {}, ...policy };
  return kind === 'invalid' ? { kind, reason: 'The plan check settings of app cannot be read: workflows/app.yaml:3:1: planning: Expected object.' } : kind === 'off' ? { kind, policy: full, reason: CHECKS_OFF_REASON } : { kind, policy: full };
}

const T0 = Date.parse('2026-12-13T10:00:00.000Z');
const planText = (ticket: string, body = 'Change the README.', extra = ''): string => `---\nticket: ${ticket}\ntitle: Ticket ${ticket}\nbase: main\n${extra}---\n\n# ${ticket}\n\n${body}\n`;
const REVISION_TOKENS = { input: 10, cached_input: 0, output: 5 };
// The gate's Codex settings the rig's revisions start from (SF_CODEX_MODEL gate-model, SF_CODEX_EFFORT medium).
const REVISION_CODEX: CodexCheckSettings = { gate: { on: true, codexPath: '/bin/codex' }, model: 'gate-model', effort: 'medium', timeoutMs: 600_000, maxTokens: 200_000 };

interface RevisionRig {
  env: Env;
  repo: string;
  clock: FakeClock;
  runner: FullRunner;
  auto: AutoChecks;
  revisions: PlanRevisions;
  queue: RunQueue;
  store: QueueStore;
  jobs: JobStore;
  history: TicketHistory;
  setup: Setup;
  starts: string[];
  asked: Array<{ id: string; text: string; at: string; workspace: string; ticket: string }>;
  answered: string[];
  revises: Array<{ target: RevisionTarget; settings: CodexCheckSettings; signal: AbortSignal }>;
  ended: CheckRecord[];
  // What the next revision answers (default: the text with one more line).
  outcome: ((target: RevisionTarget) => Promise<RevisionOutcome>) | undefined;
  sandbox: string | undefined;
  refuseAsk: boolean;
  // The workspace's plan check gate (SF-412), read at every use: on (the default), off or invalid;
  // readGate reads it (what sf serve passes to the run queue's addByItself).
  gate: CheckGate['kind'];
  readGate: (workspace: string) => Promise<CheckGate>;
  // The overlay's planning.plan_revision patch the gate carries (TaskCheckPolicy.revisionPatch), read
  // at every use; undefined: none.
  patch: PlanRevisionPatch | undefined;
  // The revision's list of skills the gate carries (TaskCheckPolicy.revisionSkills), read at every use.
  skills: TaskCheckPolicy['revisionSkills'];
  // SF_TASK_CHECK_AUTO (options.enabled, default on), read when the service is made (restart).
  machine: boolean;
  // Rewrites the workspace's workspaces.json plan_revision (none when undefined).
  registry(planRevision: { rounds: number; force_majors?: boolean } | undefined): Promise<void>;
  now(): string;
  put(ticket: string, body?: string, extra?: string): Promise<string>;
  check(ticket: string, severities: Array<'blocker' | 'major' | 'nit'>, options?: { failed?: boolean; mode?: CheckMode }): Promise<CheckRecord>;
  entry(ticket: string): Promise<QueueEntry | undefined>;
  row(ticket: string): Promise<string | null | undefined>;
  settle(): Promise<void>;
  // A new service on the same state, as after a restart.
  restart(): PlanRevisions;
  // The automatic checks of that restart, their saved schedules recovered.
  restartAuto(): Promise<void>;
}

// Workspace app with plan_revision (none when undefined), a queue of one slot, fake checks and a fake
// revision on a fake clock (from T0), questions kept in memory; patch: the overlay's plan_revision.
async function revisionRig(name: string, planRevision: { rounds: number; force_majors?: boolean } | undefined, options: { enabled?: boolean; parallel?: number; patch?: PlanRevisionPatch; queue?: (rig: RevisionRig) => ConstructorParameters<typeof PlanRevisions>[0]['queue'] } = {}): Promise<RevisionRig> {
  const env = await newEnv(name);
  const repo = await newRepo(env, `${name}-repo`, false);
  const register = (settings: { rounds: number; force_majors?: boolean } | undefined): Promise<void> =>
    saveRegistry({ workspaces: { app: { read_checkout: repo, ...(settings !== undefined ? { plan_revision: settings } : {}) } } }, env.config);
  await register(planRevision);
  const resolve = (workspace: string): Promise<Workspace> => resolveWorkspace(workspace, env.config);
  const jobs = new JobStore(env.state);
  const store = new QueueStore(env.state, 1);
  const history = new TicketHistory(env.state);
  const setup = new Setup({ configDir: env.config, jobs, exclusive: (work) => work({} as ExclusiveScope) });
  const clock = new FakeClock();
  const runner = new FullRunner(env.state);
  const real = new TaskChecks({ stateDir: env.state, resolve } as unknown as TaskChecksOptions);
  const checks = {
    store: runner.store, isRunning: (workspace: string, ticket: string) => runner.isRunning(workspace, ticket),
    view: async (workspace: string, ticket: string) => ({ ...(await real.view(workspace, ticket)), running: runner.isRunning(workspace, ticket) }),
  };
  const starts: string[] = [];
  const execution = { start: async (workspace: string, ticket: string) => void starts.push(`${workspace}/${ticket}`), fetchBase: async () => undefined, limitReset: async () => 'resumed' } as unknown as Execution;
  const rig = { env, repo, clock, runner, jobs, store, history, setup, starts, asked: [], answered: [], revises: [], ended: [], outcome: undefined, sandbox: undefined, refuseAsk: false, gate: 'on', patch: options.patch, machine: options.enabled ?? true } as unknown as RevisionRig;
  rig.registry = register;
  const now = (): number => T0 + clock.now;
  rig.now = () => new Date(now()).toISOString();
  const gate = async (): Promise<CheckGate> => gateOf(rig.gate, { ...(rig.patch === undefined ? {} : { revisionPatch: rig.patch }), ...(rig.skills === undefined ? {} : { revisionSkills: rig.skills }) });
  rig.readGate = gate;
  rig.queue = new RunQueue(store, execution, setup, jobs, { resolve, planCheck: (workspace, ticket, entry) => rig.revisions.planCheck(workspace, ticket, entry), onQueueChanged: () => void rig.revisions.wake() });
  const makeAuto = (): AutoChecks => new AutoChecks({
    checks: runner, jobs, resolve, workspaces: async () => [], parallel: options.parallel ?? 2, timers: clock, delayMs: 1_000, gate,
    onCheckEnded: (record) => rig.ended.push(record), fullDue: (workspace, ticket) => rig.revisions.boundaryPending(workspace, ticket),
    followUpAllowed: (workspace, ticket) => rig.revisions.followUpAllowed(workspace, ticket), unanswered: (workspace, ticket, record) => rig.revisions.unanswered(workspace, ticket, record), managed: (workspace, ticket) => rig.revisions.managed(workspace, ticket),
    startGate: (workspace, ticket, start) => rig.revisions.startGate(workspace, ticket, start),
    onDropped: () => {
      void rig.queue.schedule();
      void rig.revisions.wake();
    },
    queued: async () => (await store.read()).entries.map((entry) => ({ ...entry, force: entry.force === true })), now,
  });
  rig.auto = makeAuto();
  rig.restartAuto = async () => {
    await rig.auto.close();
    rig.auto = makeAuto();
    await rig.auto.recover();
  };
  const make = (): PlanRevisions => new PlanRevisions({
    stateDir: env.state, enabled: rig.machine, gate, resolve, entries: async () => (await store.read()).entries, queue: options.queue?.(rig) ?? rig.queue, checks, auto: () => (rig.machine ? rig.auto : undefined), jobs, history,
    codex: REVISION_CODEX,
    revise: async (target, settings, signal) => {
      rig.revises.push({ target, settings, signal });
      return rig.outcome !== undefined ? rig.outcome(target) : { ok: true, task: target.task.replace(/\n$/, `\nRevised ${rig.revises.length}.\n`), tokens: REVISION_TOKENS };
    },
    sandboxMissing: () => rig.sandbox, onAnswered: () => void rig.queue.schedule(),
    questions: {
      ask: async (text, at, about) => {
        if (rig.refuseAsk) {
          throw new FactoryError('too_many_questions', '10 questions are open already.');
        }
        const id = `q${rig.asked.length + 1}`;
        rig.asked.push({ id, text, at: at.toISOString(), ...about });
        return id;
      },
      answer: async (id) => void rig.answered.push(id),
      recover: async (about, askedAt) => rig.asked.find((entry) => entry.workspace === about.workspace && entry.ticket === about.ticket && entry.at === askedAt)?.id,
    },
    clock: now, timers: clock,
  });
  rig.revisions = make();
  rig.restart = () => {
    rig.revisions.close();
    rig.revisions = make();
    return rig.revisions;
  };
  const workspace = await resolve('app');
  rig.put = async (ticket, body, extra) => {
    const text = planText(ticket, body, extra);
    await writeTask(workspace, ticket, text, jobs);
    return text;
  };
  rig.check = async (ticket, severities, flags = {}) => {
    const text = await readTask(workspace, ticket);
    const findings = severities.map((severity, index) => ({ kind: 'decision' as const, severity, where: `## Part ${index}`, problem: `Problem ${index}.`, expected: 'Say which.' }));
    const at = rig.now();
    const record: CheckRecord = {
      workspace: 'app', ticket, sha256: taskSha256(text), commit: 'c'.repeat(40), status: flags.failed === true ? 'failed' : 'checked',
      output: flags.failed === true ? null : { paraphrase: 'p', findings, files: [], verdict: findings.some((item) => item.severity !== 'nit') ? 'not_ready' : 'ready' },
      error: flags.failed === true ? 'The check ended with error_max_turns.' : null, model: null, cost_usd: null, started_at: at, ended_at: at, mode: flags.mode ?? 'full',
    };
    if (runner.isRunning('app', ticket)) {
      await runner.end('app', ticket, record);
    } else {
      await runner.store.write(record);
    }
    return record;
  };
  rig.entry = async (ticket) => (await store.read()).entries.find((entry) => entry.ticket === ticket);
  rig.row = async (ticket) => (await rig.queue.view()).entries.find((entry) => entry.ticket === ticket)?.plan_reason;
  rig.settle = async () => {
    for (let round = 0; round < 6; round += 1) {
      await rig.revisions.wake();
      await rig.revisions.idle();
      await rig.queue.schedule();
      await rig.queue.idle();
      await rig.auto.idle();
    }
  };
  return rig;
}

// Revisions that each wait until the test releases the latest one, with an outcome.
function heldRevision(rig: RevisionRig): { release: (outcome?: RevisionOutcome) => void } {
  let release: (outcome?: RevisionOutcome) => void = () => {};
  rig.outcome = (target) => new Promise((resolve) => {
    release = (outcome) => resolve(outcome ?? { ok: true, task: target.task.replace(/\n$/, '\nHeld revision.\n'), tokens: REVISION_TOKENS });
  });
  return { release: (outcome) => release(outcome) };
}

// Passes until there are count revisions (a held one never ends by itself: no idle while it runs).
async function revisionsStarted(rig: RevisionRig, count: number): Promise<void> {
  for (let round = 0; round < 50 && rig.revises.length < count; round += 1) {
    await rig.revisions.wake();
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(rig.revises.length, count);
}

// A slot taken by a job of another ticket: the queue starts nothing.
const takeSlot = (rig: RevisionRig): Promise<void> => rig.jobs.write(jobOf('app', 'BUSY-1', 'working'));

test('plan revision: only an unforced queued Task whose current text has a not_ready check (a manual one too) in a workspace with plan_revision, the automatic checks on; ready, failed, none, a pending check, a live job or a hand force revise nothing', async () => {
  const rig = await revisionRig('rev-eligible', { rounds: 2 });
  await takeSlot(rig);
  for (const ticket of ['E-1', 'E-2', 'E-3', 'E-4', 'E-5']) {
    await rig.put(ticket);
    await rig.queue.add('app', ticket);
  }
  await rig.settle();
  assert.equal(rig.revises.length, 0);
  await rig.check('E-1', []);
  await rig.check('E-2', ['major'], { failed: true });
  await rig.queue.force('app', 'E-3');
  await rig.check('E-3', ['blocker']);
  // A live job (a paused one too): no revision, and the queue lets the entry go.
  await rig.jobs.write(jobOf('app', 'E-4', 'paused'));
  await rig.check('E-4', ['blocker']);
  // A pending check holds it too.
  rig.auto.trigger('app', 'E-5');
  await rig.check('E-5', ['blocker']);
  await rig.settle();
  assert.equal(rig.revises.length, 0);
  assert.equal(await rig.entry('E-4'), undefined);
  rig.auto.cancel('app', 'E-5');
  await rig.settle();
  assert.deepEqual(rig.revises.map((call) => call.target.ticket), ['E-5']);
  // Without plan_revision, or with the automatic checks off: nothing.
  for (const [name, settings, enabled] of [['rev-none', undefined, true], ['rev-off', { rounds: 2 }, false]] as const) {
    const other = await revisionRig(name, settings, { enabled });
    await other.put('E-1');
    await other.queue.add('app', 'E-1');
    await other.check('E-1', ['blocker']);
    await other.settle();
    assert.equal(other.revises.length, 0, name);
    assert.equal(await other.row('E-1'), 'plan not ready: 1 blocker, 0 major');
  }
});

test('plan revision: a saved round keeps the front matter, records revised by the factory and its attempt, counts with its boundary; plan revised 1/2 holds until a full check that started after it; an unchanged text is a round too, its same-key check full; ready starts by the normal rules', async () => {
  const rig = await revisionRig('rev-rounds', { rounds: 2 });
  const original = await rig.put('S-1', 'Change the README.', 'scope: [README.md]\n');
  await rig.queue.add('app', 'S-1');
  await takeSlot(rig);
  const first = await rig.check('S-1', ['blocker', 'major']);
  await rig.settle();
  assert.equal(rig.revises.length, 1);
  assert.equal(rig.revises[0]!.target.findings.length, 2);
  const workspace = await resolveWorkspace('app', rig.env.config);
  const saved = await readTask(workspace, 'S-1');
  assert.equal(saved, original.replace(/\n$/, '\nRevised 1.\n'));
  assert.ok(saved.startsWith('---\nticket: S-1\ntitle: Ticket S-1\nbase: main\nscope: [README.md]\n---\n'));
  const events = await rig.history.read('app', 'S-1');
  assert.deepEqual(events.map((event) => [event.kind, event.by, event.sha256]), [['revised', 'factory', taskSha256(saved)]]);
  const attempts = await rig.revisions.files.attempts({ workspace: 'app', ticket: 'S-1' });
  assert.equal(attempts.length, 1);
  assert.deepEqual([attempts[0]!.round, attempts[0]!.input_sha256, attempts[0]!.saved_sha256, attempts[0]!.error, attempts[0]!.tokens], [1, taskSha256(original), taskSha256(saved), null, REVISION_TOKENS]);
  assert.deepEqual(attempts[0]!.findings.map((item) => [item.severity, item.checkers]), [['blocker', ['claude']], ['major', ['claude']]]);
  const names = await readdir(join(rig.env.state, 'checks', 'app', 'S-1'));
  assert.ok(names.some((name) => name.startsWith(`${first.sha256.slice(0, 16)}.revision-1-`)), names.join(' '));
  assert.deepEqual(await rig.entry('S-1').then((entry) => [entry?.revision?.rounds, entry?.revision?.text_sha256, entry?.revision?.apply]), [1, taskSha256(saved), null]);
  assert.equal((await rig.revisions.files.boundary({ workspace: 'app', ticket: 'S-1' }))?.text_sha256, taskSha256(saved));
  assert.equal(await rig.row('S-1'), 'plan revised 1/2');
  assert.equal(rig.auto.isPending('app', 'S-1'), true);
  // The re-check runs full; it ends not_ready (managed: no notice) and round 2 returns the text as it is.
  rig.clock.advance(1_000);
  await rig.auto.idle();
  assert.deepEqual(rig.runner.fulls, [true]);
  rig.outcome = async (target) => ({ ok: true, task: target.task, tokens: REVISION_TOKENS });
  rig.clock.advance(5);
  await rig.check('S-1', ['major']);
  await rig.settle();
  assert.deepEqual(rig.ended, []);
  assert.equal(rig.revises.length, 2);
  assert.equal(await readTask(workspace, 'S-1'), saved);
  assert.equal((await rig.history.read('app', 'S-1')).length, 1);
  assert.equal((await rig.entry('S-1'))?.revision?.rounds, 2);
  const unchanged = (await rig.revisions.files.attempts({ workspace: 'app', ticket: 'S-1' })).at(-1)!;
  assert.equal(unchanged.saved_sha256, taskSha256(saved));
  // Its record of the same key stays until a full check that started after the round: held, plan revised 2/2.
  assert.equal(await rig.row('S-1'), 'plan revised 2/2');
  assert.equal(rig.auto.isPending('app', 'S-1'), true);
  rig.clock.advance(1_000);
  await rig.auto.idle();
  assert.deepEqual(rig.runner.fulls, [true, true]);
  rig.clock.advance(5);
  await rig.check('S-1', []);
  await rig.settle();
  assert.equal(await rig.row('S-1'), null);
  const lines = answerLines(COMMANDS.queueList, (await rig.queue.view()) as unknown as Record<string, unknown>, {}).lines;
  assert.ok(lines.includes('  1. app/S-1'), lines.join('\n'));
  await rig.jobs.write(jobOf('app', 'BUSY-1', TERMINAL_STATES[0]!));
  await rig.settle();
  assert.deepEqual(rig.starts, ['app/S-1']);
});

test('plan revision: after the last round blockers, and majors with force_majors off, go to the user once (plan needs you); with force_majors on a plan held only by majors is forced, bound to its final check, and starts; an edit ends the bypass', async () => {
  for (const [name, settings, final, row, question] of [
    ['rev-blockers', { rounds: 1, force_majors: true }, ['blocker', 'major'], 'plan needs you: 1 blocker', 'app/F-1: the plan still has 1 blocker left after 1 revision.'],
    ['rev-majors-off', { rounds: 1 }, ['major', 'major'], 'plan needs you: 2 majors', 'app/F-1: the plan still has 2 majors left after 1 revision, and force_majors is off.'],
  ] as const) {
    const rig = await revisionRig(name, settings);
    await takeSlot(rig);
    await rig.put('F-1');
    await rig.queue.add('app', 'F-1');
    await rig.check('F-1', ['blocker']);
    await rig.settle();
    rig.clock.advance(1_000);
    await rig.auto.idle();
    rig.clock.advance(5);
    await rig.check('F-1', [...final]);
    await rig.settle();
    await rig.settle();
    assert.equal(rig.revises.length, 1, name);
    assert.equal(await rig.row('F-1'), row, name);
    assert.equal(rig.asked.length, 1, name);
    assert.ok(rig.asked[0]!.text.startsWith(question), rig.asked[0]!.text);
    assert.equal((await rig.entry('F-1'))?.revision?.question_id, 'q1');
    // An edit closes the question and resets the state.
    await rig.put('F-1', 'Edited by hand.');
    await rig.settle();
    assert.deepEqual(rig.answered, ['q1'], name);
    assert.equal((await rig.entry('F-1'))?.revision, null);
  }
  const rig = await revisionRig('rev-majors-on', { rounds: 1, force_majors: true });
  await takeSlot(rig);
  await rig.put('F-1');
  await rig.queue.add('app', 'F-1');
  await rig.check('F-1', ['blocker']);
  await rig.settle();
  rig.clock.advance(1_000);
  await rig.auto.idle();
  rig.clock.advance(5);
  const final = await rig.check('F-1', ['major', 'nit']);
  await rig.settle();
  assert.equal(rig.asked.length, 0);
  assert.deepEqual((await rig.entry('F-1'))?.revision?.forced, { text_sha256: final.sha256, majors: 1, at: final.started_at });
  const view = await rig.queue.view();
  const entry = view.entries.find((other) => other.ticket === 'F-1')!;
  assert.deepEqual([entry.plan_reason, entry.force], ['forced after 1 revision: 1 major', false]);
  assert.deepEqual(view.next, { workspace: 'app', ticket: 'F-1' });
  assert.ok(answerLines(COMMANDS.queueList, view as unknown as Record<string, unknown>, {}).lines.includes('  1. app/F-1  forced after 1 revision: 1 major'));
  const payload = await ticketsPayload(rig.setup, undefined, rig.queue);
  assert.equal(payload.tickets.find((ticket) => ticket.ticket === 'F-1')?.queue_reason, 'forced after 1 revision: 1 major');
  // A new final check (another start time) is not the one the bypass is bound to.
  rig.clock.advance(5);
  await rig.runner.store.write({ ...final, started_at: rig.now() });
  assert.equal(await rig.row('F-1'), 'plan revised 1/1');
  await rig.runner.store.write(final);
  assert.equal(await rig.row('F-1'), 'forced after 1 revision: 1 major');
  // An approval of this text ends the bypass too: the user decides.
  const approval = await rig.history.appendLine('app', 'F-1', { kind: 'plan_approved', by: 'you', sha256: final.sha256 });
  assert.equal(await rig.row('F-1'), 'plan needs you: 1 major');
  await writeFile(join(rig.env.state, 'tickets', 'app', 'F-1', 'history.jsonl'), (await readFile(join(rig.env.state, 'tickets', 'app', 'F-1', 'history.jsonl'), 'utf8')).replace(`${JSON.stringify(approval)}\n`, ''));
  // Free slot: it starts, though never forced by hand.
  await rig.jobs.write(jobOf('app', 'BUSY-1', TERMINAL_STATES[0]!));
  await rig.settle();
  assert.deepEqual(rig.starts, ['app/F-1']);
  // Edit expiry, on another ticket forced the same way: the edit resets the state and the plan holds.
  const again = await revisionRig('rev-majors-edit', { rounds: 1, force_majors: true });
  await takeSlot(again);
  await again.put('F-2');
  await again.queue.add('app', 'F-2');
  await again.check('F-2', ['major']);
  await again.settle();
  again.clock.advance(1_000);
  await again.auto.idle();
  again.clock.advance(5);
  await again.check('F-2', ['major']);
  await again.settle();
  assert.equal(await again.row('F-2'), 'forced after 1 revision: 1 major');
  await again.put('F-2', 'Edited by hand.');
  await again.settle();
  assert.equal((await again.entry('F-2'))?.revision, null);
  assert.notEqual(await again.row('F-2'), 'forced after 1 revision: 1 major');
});

test('plan revision: an approved plan with findings is neither revised nor forced (the user is asked); an approval during a revision cancels it, nothing counted', async () => {
  const rig = await revisionRig('rev-approved', { rounds: 2, force_majors: true });
  await takeSlot(rig);
  const text = await rig.put('A-1');
  await rig.queue.add('app', 'A-1');
  await rig.check('A-1', ['major']);
  const held = heldRevision(rig);
  await revisionsStarted(rig, 1);
  assert.equal(await rig.row('A-1'), 'plan revising');
  await rig.history.appendLine('app', 'A-1', { kind: 'plan_approved', by: 'you', sha256: taskSha256(text) });
  await rig.revisions.wake();
  assert.equal(rig.revises[0]!.signal.aborted, true);
  held.release();
  await rig.settle();
  const workspace = await resolveWorkspace('app', rig.env.config);
  assert.equal(await readTask(workspace, 'A-1'), text);
  assert.equal((await rig.entry('A-1'))?.revision?.rounds ?? 0, 0);
  assert.equal((await rig.revisions.files.attempts({ workspace: 'app', ticket: 'A-1' }))[0]?.error, 'The plan revision was cancelled.');
  assert.equal(rig.revises.length, 1);
  assert.equal(await rig.row('A-1'), 'plan needs you: 1 major');
  assert.equal(rig.asked.length, 1);
  assert.ok(rig.asked[0]!.text.startsWith('app/A-1: you approved this plan'));
});

test('plan revision: removal, a hand force, a live job, an edit and shutdown cancel a running revision, nothing counted; one revision runs at a time whatever the job slots', async () => {
  const rig = await revisionRig('rev-cancel', { rounds: 2 });
  await takeSlot(rig);
  const workspace = await resolveWorkspace('app', rig.env.config);
  const cases: Array<[string, () => Promise<unknown>]> = [
    ['C-1', () => rig.queue.remove('app', 'C-1')],
    ['C-2', () => rig.queue.force('app', 'C-2')],
    ['C-3', () => rig.jobs.write(jobOf('app', 'C-3', 'working'))],
    ['C-4', () => writeTask(workspace, 'C-4', planText('C-4', 'Edited.'), rig.jobs)],
  ];
  const held = heldRevision(rig);
  for (const [ticket] of cases) {
    await rig.put(ticket);
    await rig.check(ticket, ['blocker']);
    await rig.queue.add('app', ticket);
  }
  for (const [index, [ticket, act]] of cases.entries()) {
    // One at a time: only this ticket's revision runs, the others wait (the slot is taken all along).
    await revisionsStarted(rig, index + 1);
    assert.equal(rig.revises.at(-1)!.target.ticket, ticket);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(rig.revises.length, index + 1);
    await act();
    await rig.revisions.wake();
    assert.equal(rig.revises.at(-1)!.signal.aborted, true, ticket);
    held.release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal((await rig.entry(ticket))?.revision?.rounds ?? 0, 0, ticket);
    assert.equal((await rig.history.read('app', ticket)).length, 0, ticket);
  }
  // Shutdown cancels it too.
  await rig.put('C-5');
  await rig.queue.add('app', 'C-5');
  await rig.check('C-5', ['blocker']);
  await revisionsStarted(rig, cases.length + 1);
  assert.equal(rig.revises.at(-1)!.target.ticket, 'C-5');
  rig.revisions.close();
  assert.equal(rig.revises.at(-1)!.signal.aborted, true);
  held.release();
  await rig.revisions.idle();
  assert.equal((await rig.entry('C-5'))?.revision ?? null, null);
});

test('plan revision: a failure is tried again REVISION_RETRY_MS later (plan revision retry pending); the second goes to the user once (plan revision failed); neither is a round', async () => {
  const rig = await revisionRig('rev-retry', { rounds: 2 });
  await takeSlot(rig);
  await rig.put('R-1');
  await rig.queue.add('app', 'R-1');
  await rig.check('R-1', ['blocker']);
  rig.outcome = async () => ({ ok: false, kind: 'failed', error: 'Codex timed out after 900000 ms and was stopped.', tokens: REVISION_TOKENS });
  await rig.settle();
  assert.equal(rig.revises.length, 1);
  const state = (await rig.entry('R-1'))?.revision;
  assert.deepEqual([state?.rounds, state?.failures, state?.retry_at], [0, 1, new Date(Date.parse(rig.now()) + REVISION_RETRY_MS).toISOString()]);
  assert.equal(await rig.row('R-1'), 'plan revision retry pending');
  rig.clock.advance(REVISION_RETRY_MS - 1);
  await rig.settle();
  assert.equal(rig.revises.length, 1);
  rig.clock.advance(1);
  await rig.settle();
  assert.equal(rig.revises.length, MAX_REVISION_FAILURES);
  assert.deepEqual([(await rig.entry('R-1'))?.revision?.failures, (await rig.entry('R-1'))?.revision?.rounds], [2, 0]);
  assert.equal(await rig.row('R-1'), 'plan revision failed');
  assert.equal(rig.asked.length, 1);
  assert.equal(rig.asked[0]!.text, 'app/R-1: two plan revisions failed; the last: Codex timed out after 900000 ms and was stopped.. Revise the plan by hand, or fix the cause and edit it to try again.');
  rig.clock.advance(REVISION_RETRY_MS);
  await rig.settle();
  assert.deepEqual([rig.revises.length, rig.asked.length], [2, 1]);
  // No sandbox: never launched, nothing counted, the user asked.
  const closed = await revisionRig('rev-sandbox', { rounds: 2 });
  closed.sandbox = 'SF_SANDBOX is off.';
  await closed.put('R-1');
  await closed.queue.add('app', 'R-1');
  await closed.check('R-1', ['major']);
  await closed.settle();
  assert.equal(closed.revises.length, 0);
  assert.equal(await closed.row('R-1'), 'plan revision needs the sandbox');
  assert.ok(closed.asked[0]?.text.startsWith('app/R-1: plan revision needs the sandbox: SF_SANDBOX is off.'));
});

test('plan revision: a planned or missing lands_after ticket defers it, with blockers a running one too; the ticket is watched and its landing asks for a full check of the same key (plan being checked); only that check\'s result lets the revision go', async () => {
  let state: 'planned' | 'running' | 'merged' | 'missing' = 'running';
  const rig = await revisionRig('rev-landing', { rounds: 2 }, {
    queue: (self) => ({
      reviseEntry: (workspace, ticket, work) => self.queue.reviseEntry(workspace, ticket, work),
      withTicket: (workspace, ticket, work) => self.queue.withTicket(workspace, ticket, work),
      revisionWaits: async () => ({ landsAfter: [{ workspace: 'app', ticket: 'D-1', state }], buildsOn: null }),
      dependencyLookup: { setup: { dependencyStates: async (refs) => refs.map((ref) => ({ ...ref, state })), lastJobBase: async () => undefined }, fetchBase: async () => undefined },
    }),
  });
  await takeSlot(rig);
  await rig.put('L-1', 'Change the README.', 'lands_after: D-1\n');
  await rig.queue.add('app', 'L-1');
  const record = await rig.check('L-1', ['blocker']);
  await rig.settle();
  assert.equal(rig.revises.length, 0);
  assert.deepEqual((await rig.entry('L-1'))?.revision?.recheck_after, [{ workspace: 'app', ticket: 'D-1' }]);
  // A ready check meanwhile does not let it start before the watched landing's check.
  await rig.check('L-1', []);
  assert.equal(await rig.row('L-1'), 'plan being checked');
  await rig.runner.store.write(record);
  state = 'merged';
  await rig.settle();
  assert.deepEqual((await rig.entry('L-1'))?.revision?.recheck_after, []);
  assert.equal((await rig.revisions.files.boundary({ workspace: 'app', ticket: 'L-1' }))?.reason, 'after_landing');
  assert.equal(rig.revises.length, 0);
  assert.equal(await rig.row('L-1'), 'plan being checked');
  rig.clock.advance(1_000);
  await rig.auto.idle();
  assert.deepEqual(rig.runner.fulls, [true]);
  rig.clock.advance(5);
  const fresh = await rig.check('L-1', ['blocker']);
  assert.equal(fresh.sha256, record.sha256);
  await rig.settle();
  assert.equal(rig.revises.length, 1);
  // A planned (or missing) ticket defers a plan held by majors alone too; a running one does not.
  for (const [deps, expected] of [['planned', 0], ['missing', 0], ['running', 1]] as const) {
    const other = await revisionRig(`rev-landing-${deps}`, { rounds: 2 }, {
      queue: (self) => ({
        reviseEntry: (workspace, ticket, work) => self.queue.reviseEntry(workspace, ticket, work),
        withTicket: (workspace, ticket, work) => self.queue.withTicket(workspace, ticket, work),
        revisionWaits: async () => ({ landsAfter: [{ workspace: 'app', ticket: 'D-1', state: deps }], buildsOn: null }),
        dependencyLookup: self.queue.dependencyLookup,
      }),
    });
    await other.put('L-2', 'Change the README.', 'lands_after: D-1\n');
    await other.queue.add('app', 'L-2');
    await other.check('L-2', ['major']);
    await other.settle();
    assert.equal(other.revises.length, expected, deps);
  }
});

test('plan revision: a round\'s re-check that was cancelled is asked for again; a failed one holds as plan check failed and is left to its retries', async () => {
  const rig = await revisionRig('rev-stale', { rounds: 2 });
  await takeSlot(rig);
  await rig.put('P-1');
  await rig.queue.add('app', 'P-1');
  await rig.check('P-1', ['blocker']);
  await rig.settle();
  assert.equal(rig.auto.isPending('app', 'P-1'), true);
  rig.auto.cancel('app', 'P-1');
  await rig.settle();
  assert.equal(rig.auto.isPending('app', 'P-1'), true);
  // An ordinary trigger meanwhile keeps the re-check's kind: it still runs full.
  rig.auto.trigger('app', 'P-1');
  rig.clock.advance(1_000);
  await rig.auto.idle();
  assert.deepEqual(rig.runner.fulls, [true]);
  rig.clock.advance(5);
  await rig.check('P-1', [], { failed: true });
  await rig.settle();
  assert.equal(await rig.row('P-1'), 'plan check failed');
  assert.equal(rig.auto.isPending('app', 'P-1'), false);
  assert.equal(rig.revises.length, 1);
  // A check that started before the round's boundary is no answer either.
  const boundary = await rig.revisions.files.boundary({ workspace: 'app', ticket: 'P-1' });
  assert.ok(boundary !== undefined);
  const workspace = await resolveWorkspace('app', rig.env.config);
  const text = await readTask(workspace, 'P-1');
  await rig.runner.store.write({ ...(await rig.runner.store.read('app', 'P-1', taskSha256(text)))!, status: 'checked', error: null, started_at: new Date(Date.parse(boundary.at) - 1).toISOString(), output: { paraphrase: 'p', findings: [], files: [], verdict: 'ready' } });
  assert.equal(await rig.row('P-1'), 'plan revised 1/2');
});

test('plan revision: a refused ask is tried again at a later pass; after a restart an ask without its id is recovered by its time, never asked twice; the entry\'s departure closes the question and its sidecars go', async () => {
  const rig = await revisionRig('rev-questions', { rounds: 1 });
  await takeSlot(rig);
  await rig.put('Q-1');
  await rig.queue.add('app', 'Q-1');
  await rig.check('Q-1', ['blocker']);
  await rig.settle();
  rig.clock.advance(1_000);
  await rig.auto.idle();
  rig.clock.advance(5);
  await rig.check('Q-1', ['blocker']);
  rig.refuseAsk = true;
  await rig.settle();
  assert.equal(rig.asked.length, 0);
  const intent = await rig.revisions.files.question({ workspace: 'app', ticket: 'Q-1' });
  assert.deepEqual([intent?.id, intent?.reason], [null, 'blockers']);
  // No other event: the timer brings the pass back and the ask goes.
  rig.refuseAsk = false;
  rig.clock.advance(REVISION_WATCH_MS);
  await rig.revisions.idle();
  assert.equal(rig.asked.length, 1);
  assert.equal((await rig.entry('Q-1'))?.revision?.question_id, 'q1');
  // A restart between the ask and its id: the id is recovered, no second ask.
  const asked = rig.asked[0]!;
  await rig.revisions.files.writeQuestion({ workspace: 'app', ticket: 'Q-1' }, { ...intent!, asked_at: asked.at, id: null });
  rig.restart();
  await rig.settle();
  assert.equal(rig.asked.length, 1);
  assert.equal((await rig.revisions.files.question({ workspace: 'app', ticket: 'Q-1' }))?.id, 'q1');
  // A new text closes the old text's question, recovered first when its intent lost the id (a stop
  // between the ask and its id); a boundary of the new text stays awaited.
  await rig.revisions.files.writeQuestion({ workspace: 'app', ticket: 'Q-1' }, { ...intent!, asked_at: asked.at, id: null });
  const edited = await rig.put('Q-1', 'Edited by hand.');
  await rig.revisions.files.writeBoundary({ workspace: 'app', ticket: 'Q-1' }, { text_sha256: taskSha256(edited), at: rig.now(), reason: 'after_revision' });
  await rig.settle();
  assert.deepEqual(rig.answered, ['q1']);
  assert.equal((await rig.revisions.files.boundary({ workspace: 'app', ticket: 'Q-1' }))?.text_sha256, taskSha256(edited));
  // Departure: sidecars gone.
  await rig.queue.remove('app', 'Q-1');
  await rig.settle();
  assert.deepEqual(rig.answered, ['q1']);
  assert.equal(existsSync(rig.revisions.files.dir('app', 'Q-1')), false);
});

test('plan revision: a restart after the intent and before the write replays it once; after the write and before the count it is counted exactly once; on any other text it is dropped and the state resets', async () => {
  const rig = await revisionRig('rev-restart', { rounds: 2 });
  await takeSlot(rig);
  const workspace = await resolveWorkspace('app', rig.env.config);
  const ref = { workspace: 'app', ticket: 'W-1' };
  const input = await rig.put('W-1');
  const proposed = planText('W-1', 'Change the README, line 1.');
  // The replay looks at the input's not_ready check, as the write did: the one the revision came from.
  const source = await rig.check('W-1', ['blocker']);
  const at = rig.now();
  const intentState = (): RevisionState => ({ text_sha256: taskSha256(input), rounds: 0, failures: 0, retry_at: null, recheck_after: [], question_id: null, forced: null, apply: { intent_sha256: taskSha256(input), new_sha256: taskSha256(proposed), at } });
  const queueWith = async (revision: RevisionState | null): Promise<void> => {
    const queue = await rig.store.read();
    await rig.store.write({ ...queue, entries: [{ workspace: 'app', ticket: 'W-1', queued_at: at, revision }] });
  };
  const meta = { intent_sha256: taskSha256(input), new_sha256: taskSha256(proposed), attempt: 'x', check_sha256: source.sha256, check_started_at: source.started_at };
  // 0. Staged from another check of the same key (another start): no replay, the intent goes, nothing counted.
  await queueWith(intentState());
  await rig.revisions.files.stage(ref, proposed, { ...meta, check_started_at: '2026-12-13T09:00:00.000Z' });
  const blocked = heldRevision(rig);
  rig.restart();
  await rig.revisions.wake();
  assert.equal(await readTask(workspace, 'W-1'), input);
  assert.deepEqual(await rig.entry('W-1').then((entry) => [entry?.revision?.rounds, entry?.revision?.apply]), [0, null]);
  assert.equal(await rig.revisions.files.staged(ref), undefined);
  assert.equal((await rig.history.read('app', 'W-1')).length, 0);
  // (A fresh revision from the current check starts instead; it is cancelled here.)
  rig.revisions.close();
  blocked.release({ ok: false, kind: 'cancelled', error: 'The plan revision was cancelled.', tokens: REVISION_TOKENS });
  await rig.revisions.idle();
  rig.outcome = undefined;
  // 1. Intent written, the Task file still the input: replayed once from the staged text.
  await queueWith(intentState());
  await rig.revisions.files.stage(ref, proposed, meta);
  rig.restart();
  await rig.settle();
  assert.equal(await readTask(workspace, 'W-1'), proposed);
  assert.deepEqual((await rig.history.read('app', 'W-1')).map((event) => [event.kind, event.sha256]), [['revised', taskSha256(proposed)]]);
  assert.deepEqual(await rig.entry('W-1').then((entry) => [entry?.revision?.rounds, entry?.revision?.text_sha256, entry?.revision?.apply]), [1, taskSha256(proposed), null]);
  assert.equal(await rig.revisions.files.staged(ref), undefined);
  assert.equal((await rig.revisions.files.boundary(ref))?.text_sha256, taskSha256(proposed));
  // 2. Written, not counted: the History already has the event; counted once, the file not written again.
  await writeTask(workspace, 'W-1', input, rig.jobs);
  await rm(join(rig.env.state, 'tickets'), { recursive: true, force: true });
  await writeTask(workspace, 'W-1', proposed, rig.jobs, { record: (sha256) => rig.history.append('app', 'W-1', { kind: 'revised', by: 'factory', sha256 }) });
  await queueWith(intentState());
  rig.restart();
  await rig.settle();
  await rig.settle();
  assert.equal((await rig.entry('W-1'))?.revision?.rounds, 1);
  assert.equal((await rig.history.read('app', 'W-1')).length, 1);
  // 3. Any other text: dropped, the state reset, nothing written.
  const other = await rig.put('W-1', 'Edited by hand.');
  await queueWith(intentState());
  await rig.revisions.files.stage(ref, proposed, meta);
  rig.restart();
  await rig.settle();
  assert.equal(await readTask(workspace, 'W-1'), other);
  assert.equal((await rig.entry('W-1'))?.revision, null);
  assert.equal(await rig.revisions.files.staged(ref), undefined);
  // 4. An unchanged round's intent (input and new the same text) after a restart: counted once, no write, no History event.
  const unchanged = { intent_sha256: taskSha256(other), new_sha256: taskSha256(other), at };
  await queueWith({ ...intentState(), text_sha256: taskSha256(other), apply: unchanged });
  await rig.revisions.files.stage(ref, other, { ...meta, intent_sha256: taskSha256(other), new_sha256: taskSha256(other) });
  rig.restart();
  await rig.settle();
  await rig.settle();
  assert.equal(await readTask(workspace, 'W-1'), other);
  assert.deepEqual(await rig.entry('W-1').then((entry) => [entry?.revision?.rounds, entry?.revision?.text_sha256, entry?.revision?.apply]), [1, taskSha256(other), null]);
  assert.equal((await rig.history.read('app', 'W-1')).length, 1);
  assert.equal((await rig.revisions.files.boundary(ref))?.text_sha256, taskSha256(other));
});

test('plan revision: a write the Task writer keeps refusing (not a change meanwhile) is a failure on the attempt\'s record: no loop of runs, retried once later, then the user is asked; no round', async () => {
  const rig = await revisionRig('rev-write-error', { rounds: 2 });
  await takeSlot(rig);
  const text = await rig.put('X-1');
  await rig.queue.add('app', 'X-1');
  await rig.check('X-1', ['blocker']);
  // info/exclude a directory: every write is refused with forbidden_path.
  await rm(join(rig.repo, '.git', 'info', 'exclude'), { force: true });
  await mkdir(join(rig.repo, '.git', 'info', 'exclude'), { recursive: true });
  await rig.settle();
  await rig.settle();
  assert.equal(rig.revises.length, 1);
  const workspace = await resolveWorkspace('app', rig.env.config);
  assert.equal(await readTask(workspace, 'X-1'), text);
  assert.deepEqual(await rig.entry('X-1').then((entry) => [entry?.revision?.rounds, entry?.revision?.failures, entry?.revision?.apply]), [0, 1, null]);
  const [attempt] = await rig.revisions.files.attempts({ workspace: 'app', ticket: 'X-1' });
  assert.match(attempt?.error ?? '', /^The revised Task file could not be written: .*info\/exclude/);
  assert.equal(attempt?.saved_sha256, null);
  assert.equal(await rig.revisions.files.staged({ workspace: 'app', ticket: 'X-1' }), undefined);
  assert.equal(await rig.row('X-1'), 'plan revision retry pending');
  rig.clock.advance(REVISION_RETRY_MS);
  await rig.settle();
  await rig.settle();
  assert.equal(rig.revises.length, 2);
  assert.equal(await rig.row('X-1'), 'plan revision failed');
  assert.equal(rig.asked.length, 1);
  assert.match(rig.asked[0]!.text, /^app\/X-1: two plan revisions failed; the last: The revised Task file could not be written: /);
  assert.equal((await rig.history.read('app', 'X-1')).length, 0);
});

test('plan revision: a finding the Codex check calls a blocker and the Claude check a major is a blocker: no bypass with force_majors, the user is asked', async () => {
  const rig = await revisionRig('rev-codex-blocker', { rounds: 1, force_majors: true });
  await takeSlot(rig);
  await rig.put('B-1');
  await rig.queue.add('app', 'B-1');
  await rig.check('B-1', ['major']);
  await rig.settle();
  rig.clock.advance(1_000);
  await rig.auto.idle();
  rig.clock.advance(5);
  const final = await rig.check('B-1', ['major']);
  await rig.runner.store.write({
    ...final, codex: {
      reason: 'the factory revised the plan', status: 'checked', error: null, model: null, tokens: REVISION_TOKENS, started_at: final.started_at, ended_at: final.ended_at,
      output: { paraphrase: 'p', files: [], verdict: 'not_ready', findings: [{ ...final.output!.findings[0]!, severity: 'blocker' }] },
    },
  });
  await rig.settle();
  assert.equal((await rig.entry('B-1'))?.revision?.forced, null);
  assert.equal(await rig.row('B-1'), 'plan needs you: 1 blocker');
  assert.ok(rig.asked[0]?.text.startsWith('app/B-1: the plan still has 1 blocker left after 1 revision.'), rig.asked[0]?.text);
  await rig.jobs.write(jobOf('app', 'BUSY-1', TERMINAL_STATES[0]!));
  await rig.settle();
  assert.deepEqual(rig.starts, []);
});

test('plan revision: a failed check while a round\'s re-check is awaited is retried, by the trigger and by the sweep, though checkNeed says the Task needs none', async () => {
  const rig = await revisionRig('rev-retry-unneeded', { rounds: 2 });
  await takeSlot(rig);
  await rig.put('U-1', 'Change the README.', 'scope: [README.md]\n');
  await rig.queue.add('app', 'U-1');
  await rig.check('U-1', ['blocker']);
  await rig.settle();
  rig.clock.advance(1_000);
  await rig.auto.idle();
  rig.clock.advance(5);
  await rig.check('U-1', [], { failed: true });
  await rig.settle();
  assert.equal(await rig.revisions.boundaryPending('app', 'U-1'), true);
  // The sweep's retry, with the revision's fullDue; without it the Task is left alone (it needs no check).
  const resolve = (workspace: string): Promise<Workspace> => resolveWorkspace(workspace, rig.env.config);
  const sweep = async (fullDue?: (workspace: string, ticket: string) => Promise<boolean>): Promise<string[]> => {
    const triggered: string[] = [];
    await new Rechecks({
      queued: async () => [{ workspace: 'app', ticket: 'U-1', force: false }], resolve, store: rig.runner.store, busy: () => false,
      trigger: (workspace, ticket, recheck) => triggered.push(`${workspace}/${ticket} ${recheck}`), now: () => Date.parse(rig.now()) + RETRY_AFTER_MS,
      ...(fullDue !== undefined ? { fullDue } : {}),
    }).sweep();
    return triggered;
  };
  assert.deepEqual(await sweep(), []);
  assert.deepEqual(await sweep((workspace, ticket) => rig.revisions.boundaryPending(workspace, ticket)), ['app/U-1 retry']);
  // The trigger's retry runs, full.
  rig.auto.trigger('app', 'U-1', 'retry');
  rig.clock.advance(1_000);
  await rig.auto.idle();
  assert.deepEqual(rig.runner.fulls, [true, true]);
});

test('plan revision: an approval landing between the look and the start stops the start (both under the ticket\'s lock): no revision, the user is asked', async () => {
  let approveOnStart: string | undefined;
  const rig = await revisionRig('rev-approve-race', { rounds: 2 }, {
    queue: (self) => ({
      reviseEntry: (workspace, ticket, work) => self.queue.reviseEntry(workspace, ticket, work),
      withTicket: async (workspace, ticket, work) => {
        if (approveOnStart !== undefined) {
          await self.history.appendLine(workspace, ticket, { kind: 'plan_approved', by: 'you', sha256: approveOnStart });
          approveOnStart = undefined;
        }
        return self.queue.withTicket(workspace, ticket, work);
      },
      revisionWaits: (ref) => self.queue.revisionWaits(ref),
      dependencyLookup: self.queue.dependencyLookup,
    }),
  });
  await takeSlot(rig);
  const text = await rig.put('V-1');
  await rig.check('V-1', ['major']);
  approveOnStart = taskSha256(text);
  await rig.queue.add('app', 'V-1');
  await rig.settle();
  assert.equal(rig.revises.length, 0);
  assert.equal(await rig.row('V-1'), 'plan needs you: 1 major');
  assert.ok(rig.asked[0]?.text.startsWith('app/V-1: you approved this plan'));
});

test('plan revision: a shutdown while the intent is being saved clears it: nothing written, staged or counted', async () => {
  let closeOnSave = false;
  const rig = await revisionRig('rev-shutdown-save', { rounds: 2 }, {
    queue: (self) => ({
      // The intent's save, wrapped: sf serve stops while it is pending.
      reviseEntry: (workspace, ticket, work) => self.queue.reviseEntry(workspace, ticket, (entry, save) => work(entry, async () => {
        const saving = save();
        if (closeOnSave && entry?.revision?.apply != null) {
          self.revisions.close();
        }
        await saving;
      })),
      withTicket: (workspace, ticket, work) => self.queue.withTicket(workspace, ticket, work),
      revisionWaits: (ref) => self.queue.revisionWaits(ref),
      dependencyLookup: self.queue.dependencyLookup,
    }),
  });
  await takeSlot(rig);
  const text = await rig.put('Y-1');
  await rig.queue.add('app', 'Y-1');
  await rig.check('Y-1', ['blocker']);
  // At the staged text's removal: what queue.json holds then, and the state right after it.
  const files = rig.revisions.files;
  const unstage = files.unstage;
  let atUnstage: { apply: unknown; staged: boolean } | undefined;
  let afterUnstage: string | undefined;
  files.unstage = async (ref) => {
    atUnstage = { apply: (await rig.entry('Y-1'))?.revision?.apply ?? null, staged: (await files.staged(ref)) !== undefined };
    await unstage(ref);
    afterUnstage = await readFile(rig.store.path, 'utf8');
  };
  closeOnSave = true;
  await rig.revisions.wake();
  await rig.revisions.idle();
  await rig.queue.idle();
  assert.equal(rig.revises.length, 1);
  assert.equal(rig.revises[0]!.signal.aborted, true);
  // The cleared intent was saved before the staged text went.
  assert.deepEqual(atUnstage, { apply: null, staged: true });
  const workspace = await resolveWorkspace('app', rig.env.config);
  assert.equal(await readTask(workspace, 'Y-1'), text);
  assert.equal(await rig.revisions.files.staged({ workspace: 'app', ticket: 'Y-1' }), undefined);
  assert.equal((await rig.history.read('app', 'Y-1')).length, 0);
  const state = (await rig.entry('Y-1'))?.revision ?? null;
  assert.deepEqual([state?.rounds ?? 0, state?.apply ?? null, state?.failures ?? 0], [0, null, 0]);
  // A restart from the state right after the removal counts no round (no new revision runs: no sandbox).
  await writeFile(rig.store.path, afterUnstage!);
  rig.sandbox = 'SF_SANDBOX is off.';
  rig.restart();
  await rig.settle();
  await rig.settle();
  const restarted = (await rig.entry('Y-1'))?.revision ?? null;
  assert.deepEqual([restarted?.rounds ?? 0, restarted?.apply ?? null, restarted?.failures ?? 0], [0, null, 0]);
  assert.equal(rig.revises.length, 1);
  assert.equal(await readTask(workspace, 'Y-1'), text);
  assert.equal((await rig.history.read('app', 'Y-1')).length, 0);
  assert.equal(await rig.revisions.files.boundary({ workspace: 'app', ticket: 'Y-1' }), undefined);
});

test('plan revision: a shutdown while the revision\'s write waits for the ticket\'s lock saves, stages and counts nothing; so does a cancel', async () => {
  for (const [name, stop] of [['rev-shutdown-apply', 'close'], ['rev-cancel-apply', 'edit']] as const) {
    const rig = await revisionRig(name, { rounds: 2 });
    await takeSlot(rig);
    const text = await rig.put('Z-1');
    await rig.queue.add('app', 'Z-1');
    await rig.check('Z-1', ['blocker']);
    // The revision ends with a text while something else holds the ticket's lock: its write waits.
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let locked: Promise<void> = Promise.resolve();
    rig.outcome = async (target) => {
      locked = rig.queue.withTicket('app', 'Z-1', () => held);
      return { ok: true, task: target.task.replace(/\n$/, '\nRevised.\n'), tokens: REVISION_TOKENS };
    };
    await revisionsStarted(rig, 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const workspace = await resolveWorkspace('app', rig.env.config);
    let expected = text;
    if (stop === 'close') {
      rig.revisions.close();
    } else {
      // Edited meanwhile: the pass cancels the revision.
      expected = planText('Z-1', 'Edited by hand.');
      await writeTask(workspace, 'Z-1', expected, rig.jobs);
      await rig.revisions.wake();
      assert.equal(rig.revises[0]!.signal.aborted, true);
    }
    release();
    await locked;
    await rig.revisions.idle();
    await rig.queue.idle();
    assert.equal(await readTask(workspace, 'Z-1'), expected, name);
    assert.equal(await rig.revisions.files.staged({ workspace: 'app', ticket: 'Z-1' }), undefined, name);
    assert.equal((await rig.history.read('app', 'Z-1')).length, 0, name);
    assert.equal(((await rig.entry('Z-1'))?.revision ?? null)?.rounds ?? 0, 0, name);
    assert.equal(((await rig.entry('Z-1'))?.revision ?? null)?.apply ?? null, null, name);
  }
});

// ------------------------------------------------------------------ a workspace's plan check policy (SF-412)

const policyText = (lines: string[]): string => ['schema_version: 1', 'extends: classic', 'planning:', '  task_check:', ...lines.map((line) => `    ${line}`), ''].join('\n');

test('SF-412: the gate, read afresh from the workspace\'s workflow: on by default, off with its reason, invalid with a safe reason for invalid YAML, an unreadable overlay, an unrelated invalid patch, a missing template and a bad name', async () => {
  const env = await newEnv('gate-files');
  const folder = join(env.config, 'workflows');
  const overlay = join(folder, 'app.yaml');
  await mkdir(folder, { recursive: true });
  const read = gateReader(env.config);
  const defaults: TaskCheckPolicy = { enabled: true, executor: undefined, claude: {}, codex: {} };
  assert.deepEqual(await read('app'), { kind: 'on', policy: defaults });
  await writeFile(overlay, policyText(['enabled: false', 'executor: codex', 'codex: {effort: low}']));
  assert.deepEqual(await read('app'), { kind: 'off', policy: { enabled: false, executor: 'codex', claude: {}, codex: { effort: 'low' } }, reason: CHECKS_OFF_REASON });
  // Edited: the next read has it.
  await writeFile(overlay, policyText(['executor: both', 'claude: {model: claude-opus-4-1}']));
  assert.deepEqual(await read('app'), { kind: 'on', policy: { ...defaults, executor: 'both', claude: { model: 'claude-opus-4-1' } } });
  const secret = 'overlay-text-kept-out-of-reason';
  const head = 'The plan check settings of app cannot be read: workflows/app.yaml';
  const reasonOf = async (): Promise<string> => {
    const gate = await read('app');
    assert.equal(gate.kind, 'invalid');
    const reason = gate.kind === 'invalid' ? gate.reason : '';
    assert.ok(!reason.includes(secret) && !reason.includes(env.config), reason);
    return reason;
  };
  await writeFile(overlay, `schema_version: 1\nextends: classic\nplanning: [${secret}\n`);
  assert.match(await reasonOf(), new RegExp(`^${head}:\\d+:\\d+: \\(root\\): Invalid YAML`));
  await writeFile(overlay, `schema_version: 1\nextends: classic\nsteps:\n  nope: {model: ${secret}}\n`);
  assert.equal(await reasonOf(), `${head}:4:3: steps.nope: Unknown template step.`);
  await writeFile(overlay, `schema_version: 1\nextends: nope\nplanning:\n  task_check: {executor: codex}\n`);
  assert.equal(await reasonOf(), `${head}:2:1: extends: Unknown template.`);
  await writeFile(overlay, policyText(['executor: gemini', `colour: ${secret}`]));
  assert.equal(await reasonOf(), `${head}:5:5: planning.task_check.executor: Expected "claude" or "codex" or "both". (and 1 more)`);
  await rm(overlay);
  await mkdir(overlay);
  assert.equal(await reasonOf(), `${head}: (root): The workflow file is not a regular file.`);
  assert.deepEqual(await read('../app'), { kind: 'invalid', reason: 'The plan check settings of ../app cannot be read: The workspace name is not valid.' });
});

test('SF-412: with the workspace\'s checks off or its policy unreadable nothing automatic runs: no trigger fires, the queue\'s trigger does nothing, a trigger whose gate turned off before its start is dropped; on again, they run', async () => {
  let kind: CheckGate['kind'] = 'off';
  const r = await rig('gate-auto', 1, () => kind);
  await r.put('G-1');
  for (const each of ['off', 'invalid'] as const) {
    kind = each;
    r.auto.trigger('app', 'G-1');
    await advance(r, MINUTE);
    await r.auto.triggerIfUnchecked('app', 'G-1');
    await advance(r, MINUTE);
    assert.deepEqual([r.runner.starts, r.auto.isPending('app', 'G-1')], [[], false], each);
    assert.equal(await r.auto.automatic('app'), false);
  }
  // Pending while on, off by the time it fires: dropped.
  kind = 'on';
  r.auto.trigger('app', 'G-1');
  kind = 'off';
  await advance(r, MINUTE);
  assert.deepEqual(r.runner.starts, []);
  kind = 'on';
  await r.auto.triggerIfUnchecked('app', 'G-1');
  await advance(r, MINUTE);
  assert.deepEqual(r.runner.starts, ['auto app/G-1']);
  // The gate a reader cannot give is invalid.
  const broken = new AutoChecks({ checks: r.runner, jobs: { read: async () => undefined }, resolve: async () => ({ name: 'app', readCheckout: r.dir, workCheckout: r.dir }), workspaces: async () => [], parallel: 1, gate: async () => Promise.reject(new Error('boom')) });
  assert.equal((await broken.gate('app')).kind, 'invalid');
});

test('SF-412: the re-checks follow the gate: no retry of a failed check and no moved re-check while it is not on, and no retry follows a failed check (so it is notified); on, the retry runs', async () => {
  const dir = join(temp, 'gate-recheck');
  await mkdir(join(dir, '.software-factory'), { recursive: true });
  await writeFile(join(dir, '.software-factory', 'H-1.md'), text('H-1'));
  const store = new CheckStore(join(dir, 'state'));
  const failed = { ...checkRecord('app', 'H-1', text('H-1'), 'failed'), ended_at: new Date(Date.now() - 2 * RETRY_AFTER_MS).toISOString() };
  await store.write(failed);
  let allowed = false;
  const triggered: string[] = [];
  const rechecks = new Rechecks({
    queued: async () => [{ workspace: 'app', ticket: 'H-1', force: false }], resolve: async () => ({ name: 'app', readCheckout: dir, workCheckout: dir }), store,
    busy: () => false, trigger: (workspace, ticket, recheck) => triggered.push(`${workspace}/${ticket} ${recheck}`), now: Date.now, allowed: async () => allowed,
  });
  await rechecks.sweep();
  assert.deepEqual([triggered, await rechecks.retryFollows(failed)], [[], false]);
  allowed = true;
  await rechecks.sweep();
  assert.deepEqual([triggered, await rechecks.retryFollows(failed)], [['app/H-1 retry'], true]);
  // A reader that throws counts as not allowed.
  const throwing = new Rechecks({ queued: async () => [{ workspace: 'app', ticket: 'H-1', force: false }], resolve: async () => ({ name: 'app', readCheckout: dir, workCheckout: dir }), store, busy: () => false, trigger: () => triggered.push('x'), now: Date.now, allowed: async () => Promise.reject(new Error('boom')) });
  await throwing.sweep();
  assert.equal(await throwing.retryFollows(failed), false);
  assert.equal(triggered.length, 1);
});

test('SF-412: the queue\'s plan check by the gate: off, a written unchecked Task is not_needed and a stored verdict stays (its blockers hold it); invalid, an unchecked one is failed and a stored verdict stays; on, as before', async () => {
  const { checks, dir, release } = await realChecks('gate-plan');
  release();
  await writeFile(join(dir, '.software-factory', 'P-1.md'), text('P-1'));
  await writeFile(join(dir, '.software-factory', 'P-2.md'), text('P-2'));
  await writeFile(join(dir, '.software-factory', 'P-3.md'), text('P-3'));
  await checks.store.write(checkRecord('app', 'P-2', text('P-2'), 'not_ready'));
  await checks.store.write(checkRecord('app', 'P-3', text('P-3'), 'ready'));
  const plan = (ticket: string, kind: CheckGate['kind']) => planCheck(checks, undefined, 'app', ticket, async () => gateOf(kind));
  assert.deepEqual([await plan('P-1', 'on'), await plan('P-1', 'off'), await plan('P-1', 'invalid')], [
    { state: 'none', blockers: 0, majors: 0 }, { state: 'not_needed', blockers: 0, majors: 0 }, { state: 'failed', blockers: 0, majors: 0 },
  ]);
  for (const kind of ['on', 'off', 'invalid'] as const) {
    assert.deepEqual(await plan('P-2', kind), { state: 'not_ready', blockers: 1, majors: 1 }, kind);
    assert.deepEqual(await plan('P-3', kind), { state: 'ready', blockers: 0, majors: 0 }, kind);
  }
  // No Task file: none, whatever the gate says of a written one.
  assert.equal((await plan('P-9', 'off')).state, 'none');
});

test('SF-412: a ticket joins the queue by itself by the gate read again under its lock: off, a Task that needs a check joins without one and starts; invalid, none joins; on, it needs its check; a gate turned on while the caller waited for the lock keeps it out; auto_queue off stays out', async () => {
  const rig = await revisionRig('gate-admit', undefined);
  await saveRegistry({ workspaces: { app: { read_checkout: rig.repo, auto_queue: true } } }, rig.env.config);
  await takeSlot(rig);
  await rig.put('Q-1');
  const join = (ticket: string) => rig.queue.addByItself('app', ticket, undefined, rig.readGate);
  rig.gate = 'on';
  assert.deepEqual(await join('Q-1'), { queued: false, reason: 'task_changed' });
  rig.gate = 'invalid';
  assert.deepEqual(await join('Q-1'), { queued: false, reason: POLICY_INVALID });
  // Without a gate the look is as before: the Task needs its check.
  rig.gate = 'off';
  assert.deepEqual(await rig.queue.addByItself('app', 'Q-1'), { queued: false, reason: 'task_changed' });
  assert.deepEqual(await join('Q-1'), { queued: true, position: 1 });
  assert.equal(await rig.row('Q-1'), null);
  await rig.jobs.write(jobOf('app', 'BUSY-1', TERMINAL_STATES[0]!));
  await rig.settle();
  assert.deepEqual(rig.starts, ['app/Q-1']);
  // The caller saw the checks off; the gate is on by the time it holds the ticket's lock.
  await rig.put('Q-2');
  let joined: Promise<unknown> | undefined;
  await rig.queue.withTicket('app', 'Q-2', async () => {
    joined = join('Q-2');
    await new Promise((resolve) => setTimeout(resolve, 20));
    rig.gate = 'on';
  });
  assert.deepEqual(await joined, { queued: false, reason: 'task_changed' });
  rig.gate = 'off';
  await saveRegistry({ workspaces: { app: { read_checkout: rig.repo } } }, rig.env.config);
  assert.deepEqual(await join('Q-2'), { queued: false, reason: 'auto_queue_off' });
});

// ---------- An edit of the workspace's own workflow ----------

const ownWorkflow = (note = ''): string => `schema_version: 1\nid: quick-look\nflow:\n  id: readers\n  kind: sequential\n  children:\n    - {id: first, action: skill, skills: [code-review]}\n${note}`;
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('png-body')]);
async function putOwnWorkflow(env: Env, content: string, workspace = 'app', id = 'quick-look'): Promise<void> {
  await mkdir(join(env.config, 'workflows', workspace), { recursive: true });
  await writeFile(join(env.config, 'workflows', workspace, `${id}.yaml`), content);
}

test('an edit of the own workflow alone: the stored ready result does not start the Task at the next pass of the queue, which asks for one check with the usual delay, with no event of a watcher; a ready check of the files as they are starts it', async () => {
  const env = await newEnv('own-workflow-queue');
  const repo = await newRepo(env, 'own-workflow-queue-repo', false);
  await saveRegistry({ workspaces: { app: { read_checkout: repo, auto_queue: true } } }, env.config);
  await putOwnWorkflow(env, ownWorkflow());
  await writeFile(join(env.config, 'workflows', 'app.yaml'), 'schema_version: 1\nextends: quick-look\n');
  const resolve = (name: string): Promise<Workspace> => resolveWorkspace(name, env.config);
  const workspace = await resolve('app');
  const jobs = new JobStore(env.state);
  const clock = new FakeClock();
  const runner = new FakeRunner(env.state);
  const gate = gateReader(env.config);
  const checks = new TaskChecks({ stateDir: env.state, resolve } as unknown as TaskChecksOptions);
  const auto = new AutoChecks({ checks: runner, jobs, resolve, workspaces: async () => [], parallel: 1, timers: clock, gate });
  const starts: string[] = [];
  const execution = { start: async (name: string, ticket: string) => void starts.push(`${name}/${ticket}`), fetchBase: async () => undefined, limitReset: async () => 'resumed' } as unknown as Execution;
  const setup = new Setup({ configDir: env.config, jobs, exclusive: (work) => work({} as ExclusiveScope) });
  const queue = new RunQueue(new QueueStore(env.state, 1), execution, setup, jobs, {
    resolve, planCheck: (name, ticket) => planCheck(checks, auto, name, ticket, gate), onUnchecked: (name, ticket) => void auto.triggerIfUnchecked(name, ticket),
  });
  const pass = async (): Promise<void> => {
    await queue.schedule();
    await queue.idle();
    // The request for a check reads the Task on its own.
    await new Promise((settled) => setTimeout(settled, 100));
    await auto.idle();
  };
  const ready = async (content: string): Promise<CheckRecord> => ({ ...checkRecord('app', 'W-1', content, 'ready'), sha256: await currentCheckSha256(workspace, 'W-1', content) });
  const content = text('W-1');
  await writeTask(workspace, 'W-1', content, jobs);
  const first = await ready(content);
  await runner.store.write(first);
  await jobs.write(jobOf('app', 'BUSY-1', 'working'));
  await queue.add('app', 'W-1');
  await pass();
  assert.deepEqual([(await queue.view()).entries.map((row) => row.plan_reason), auto.isPending('app', 'W-1')], [[null], false]);

  await putOwnWorkflow(env, ownWorkflow('# a note\n'));
  await jobs.write(jobOf('app', 'BUSY-1', TERMINAL_STATES[0]!));
  await pass();
  assert.deepEqual([starts, auto.isPending('app', 'W-1'), runner.starts], [[], true, []]);
  // Nor can that result bring a Task into the queue by itself.
  await writeTask(workspace, 'W-2', text('W-2'), jobs);
  assert.deepEqual(await queue.addByItself('app', 'W-2', taskSha256(text('W-2'))), { queued: false, reason: 'task_changed' });
  // Another pass while the check waits does not put it off.
  clock.advance(MINUTE - 1_000);
  await pass();
  assert.deepEqual(runner.starts, []);
  clock.advance(1_000);
  await auto.idle();
  assert.deepEqual(runner.starts, ['auto app/W-1']);
  await runner.end('app', 'W-1', await ready(content));
  await pass();
  assert.deepEqual([starts, runner.starts], [['app/W-1'], ['auto app/W-1']]);
});

test('two workspaces on one checkout with different default workflows: in one build of the Board and the queue each has its own check key, also for the hold after a revision; an edit of the workflow of one ends the check of that one alone', async () => {
  const env = await newEnv('own-workflow-shared');
  const repo = await newRepo(env, 'own-workflow-shared-repo', false);
  await saveRegistry({ workspaces: { app: { read_checkout: repo }, plain: { read_checkout: repo }, web: { read_checkout: repo } } }, env.config);
  const webWorkflow = (note = ''): string => ownWorkflow(note).replace('id: quick-look', 'id: deep-look');
  await putOwnWorkflow(env, ownWorkflow());
  await putOwnWorkflow(env, webWorkflow(), 'web', 'deep-look');
  await writeFile(join(env.config, 'workflows', 'app.yaml'), 'schema_version: 1\nextends: quick-look\n');
  await writeFile(join(env.config, 'workflows', 'web.yaml'), 'schema_version: 1\nextends: deep-look\n');
  const resolve = (name: string): Promise<Workspace> => resolveWorkspace(name, env.config);
  const jobs = new JobStore(env.state);
  const setup = new Setup({ configDir: env.config, jobs, exclusive: (work) => work({} as ExclusiveScope) });
  const checks = new TaskChecks({ stateDir: env.state, resolve } as unknown as TaskChecksOptions);
  const gate = async (): Promise<CheckGate> => gateOf('on');
  const base = (name: string, ticket: string, reads?: QueueReads): ReturnType<typeof planCheck> => planCheck(checks, undefined, name, ticket, gate, reads);
  const store = new QueueStore(env.state, 1);
  const queueWith = (plan: PlanCheckOf): RunQueue => new RunQueue(store, {} as Execution, setup, jobs, { resolve, planCheck: plan });
  const queue = queueWith((name, ticket, _entry, reads) => base(name, ticket, reads));
  const held = queueWith(readOnlyPlanCheck(env.state, checks.store, resolve, gate, base, true));
  await jobs.write(jobOf('app', 'BUSY-1', 'working'));
  const content = text('W-1');
  await writeTask(await resolve('app'), 'W-1', content, jobs);
  const names = ['app', 'plain', 'web'];
  for (const name of names) {
    await queue.add(name, 'W-1');
    // The hold waits for a full check that started after this revision.
    await new RevisionFiles(env.state).writeBoundary({ workspace: name, ticket: 'W-1' }, { text_sha256: taskSha256(content), at: new Date(Date.now() - MINUTE).toISOString(), reason: 'after_revision' });
    await checks.store.write({ ...checkRecord(name, 'W-1', content, 'ready'), sha256: await currentCheckSha256(await resolve(name), 'W-1', content), mode: 'full' });
  }
  const expectStale = async (...ended: string[]): Promise<void> => {
    const board = (payload: Awaited<ReturnType<typeof ticketsPayload>>): unknown => payload.tickets.filter(({ ticket }) => ticket === 'W-1').map(({ workspace, check }) => [workspace, check?.stale]).sort();
    const stale = names.map((name) => [name, ended.includes(name)]);
    assert.deepEqual(board(await ticketsPayload(setup, checks, undefined)), stale);
    for (const [view, reason] of [[queue, 'plan not checked'], [held, 'plan being checked']] as const) {
      const payload = await ticketsPayload(setup, checks, view);
      const rows = payload.tickets.filter(({ ticket }) => ticket === 'W-1').map(({ workspace, queue_reason }) => [workspace, queue_reason]).sort();
      assert.deepEqual([board(payload), rows], [stale, names.map((name) => [name, ended.includes(name) ? reason : null])]);
      assert.deepEqual((await view.view()).entries.map((row) => [row.workspace, row.plan_reason]), rows);
    }
  };
  await expectStale();
  await putOwnWorkflow(env, ownWorkflow('# a note\n'));
  await expectStale('app');
  await putOwnWorkflow(env, webWorkflow('# a note\n'), 'web', 'deep-look');
  await expectStale('app', 'web');
  await putOwnWorkflow(env, ownWorkflow());
  await expectStale('web');
});

test('sf serve: after an edit of the own workflow alone task_check gives none and write_task of the same text asks for a check; nothing runs by itself for a ticket out of the queue; no answer names the settings folder', { timeout: 90_000 }, async () => {
  const { env, repo } = await autoEnv('own-workflow-serve');
  await putOwnWorkflow(env, ownWorkflow());
  await reviewScript(env, [{ output: { ...OUTPUT, files: [] } }, { output: { ...OUTPUT, files: [] } }, { output: OUTPUT }]);
  const served = await serve(env);
  try {
    const call = async (name: string, args: Record<string, unknown>): Promise<Record<string, any>> => (await served.client.callTool({ name, arguments: { workspace: 'app', ...args } })).structuredContent as Record<string, any>;
    const checked = async (ticket: string): Promise<void> => {
      const deadline = Date.now() + 20_000;
      for (;;) {
        const read = await call('task_check', { ticket });
        if (!read.pending && !read.running && read.verdict !== 'none') {
          assert.equal(read.verdict, 'ready');
          return;
        }
        assert.ok(Date.now() < deadline, `the check of ${ticket} did not end`);
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    };
    const content = planText('A-1', 'Look at the README.\n\n## Outcome\n\nThe step says what it reads.', 'workflow: quick-look\n');
    assert.equal((await call('write_task', { ticket: 'A-1', content })).check, 'scheduled');
    await checked('A-1');
    assert.equal((await call('write_task', { ticket: 'A-1', content })).check, 'already_checked');
    // The watcher's event of that write finds the check.
    await new Promise((resolve) => setTimeout(resolve, 1_000));

    await putOwnWorkflow(env, ownWorkflow('# a note\n'));
    const read = await call('task_check', { ticket: 'A-1' });
    assert.deepEqual([read.verdict, read.pending, read.running], ['none', false, false]);
    const get = async (path: string): Promise<string> => (await fetchRaw(new URL(path, served.dashboard!))).body;
    const [tickets, page, view] = [await get('api/tickets'), await get('api/tickets/app/A-1/page'), await get('api/tickets/app/A-1/check')];
    assert.deepEqual((JSON.parse(tickets).tickets as Array<Record<string, any>>).map(({ check }) => [check.state, check.stale]), [['ready', true]]);
    assert.equal(JSON.parse(view).stale, true);
    const queue = await served.client.callTool({ name: 'queue_list', arguments: {} });
    assert.notEqual(queue.isError, true);
    for (const answer of [tickets, page, view, await get('api/workspaces'), JSON.stringify(read), JSON.stringify(queue)]) {
      assert.ok(!answer.includes('configRoot') && !answer.includes(env.config), answer);
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    assert.equal((await reviewLog(env)).length, 1);

    assert.equal((await call('write_task', { ticket: 'A-1', content })).check, 'scheduled');
    await checked('A-1');
    assert.equal((await reviewLog(env)).length, 2);
    assert.equal((await call('write_task', { ticket: 'A-1', content })).check, 'already_checked');

    // The key of a Task with an image is not the digest of its text, which the answer still gives.
    const workspace = await resolveWorkspace('app', env.config);
    await writeTask(workspace, 'A-2', planText('A-2'), new JobStore(env.state));
    await addAttachment(workspace, 'A-2', PNG, new JobStore(env.state));
    const pictured = planText('A-2', 'As in ![the mockup](A-2/1.png).');
    assert.equal((await call('write_task', { ticket: 'A-2', content: pictured })).check, 'scheduled');
    await checked('A-2');
    const again = await call('write_task', { ticket: 'A-2', content: pictured });
    assert.deepEqual([again.check, again.sha256], ['already_checked', taskSha256(pictured)]);
    await writeFile(join(repo, '.software-factory', 'A-2', '1.png'), Buffer.concat([PNG, Buffer.from('-changed')]));
    assert.equal((await call('write_task', { ticket: 'A-2', content: pictured })).check, 'scheduled');
  } finally {
    await stop(served);
  }
});

test('SF-412: TaskChecks reads the policy afresh at each launch: a manual check runs with the checks off; an automatic one is refused then (task_check_off); a policy that cannot be read refuses both with a safe diagnostic', async () => {
  const { checks: _unused, dir } = await realChecks('gate-launch');
  let policy: TaskCheckPolicy | Error = { enabled: false, executor: undefined, claude: {}, codex: {} };
  const reads: string[] = [];
  const checks = new TaskChecks({
    resolve: async () => ({ name: 'app', readCheckout: dir, workCheckout: dir }), claudePath: undefined, sandbox: undefined, model: undefined, maxTurns: 1, rulesMaxBytes: 49152,
    stateDir: join(dir, 'state'), configDir: join(dir, 'config'), worktreeRoot: join(dir, 'worktrees'),
    policy: async (workspace) => {
      reads.push(workspace);
      if (policy instanceof Error) {
        throw policy;
      }
      return policy;
    },
  });
  // base -nope: the check fails before any session.
  await writeFile(join(dir, '.software-factory', 'L-1.md'), text('L-1').replace('base: main', 'base: -nope'));
  const waitEnd = async (): Promise<void> => {
    const deadline = Date.now() + 10_000;
    while (checks.isRunning('app', 'L-1')) {
      assert.ok(Date.now() < deadline, 'the check did not end');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  assert.equal((await checks.start('app', 'L-1')).started, true);
  await waitEnd();
  await assert.rejects(checks.startAuto('app', 'L-1', new AbortController().signal), (error: FactoryError) => error.code === 'task_check_off');
  policy = { enabled: true, executor: undefined, claude: {}, codex: {} };
  const auto = await checks.startAuto('app', 'L-1', new AbortController().signal);
  await auto.ended;
  const secret = 'SECRETVALUE-in-the-overlay';
  policy = new Error(`could not parse ${secret}`);
  for (const launch of [() => checks.start('app', 'L-1'), () => checks.startAuto('app', 'L-1', new AbortController().signal)]) {
    await assert.rejects(launch(), (error: FactoryError) => error.code === POLICY_INVALID && error.message === 'The plan check settings of app cannot be read; see sf workflow validate app.' && !error.message.includes(secret));
  }
  assert.equal(checks.isRunning('app', 'L-1'), false);
  assert.deepEqual(reads, ['app', 'app', 'app', 'app', 'app']);
});

test('sf serve (SF-412): write_task in a workspace with its plan checks off answers not_needed with the reason and joins the queue by itself (auto_queue); an unreadable policy answers off with its reason, the file written; a manual Check runs anyway; sf check-task refuses an unreadable policy', { timeout: 60_000 }, async () => {
  const { env, repo } = await autoEnv('gate-serve');
  await saveRegistry({ workspaces: { app: { read_checkout: repo, auto_queue: true } } }, env.config);
  await mkdir(join(env.config, 'workflows'), { recursive: true });
  await writeFile(join(env.config, 'workflows', 'app.yaml'), policyText(['enabled: false']));
  await reviewScript(env, [{ output: OUTPUT }]);
  const served = await serve(env);
  const store = new QueueStore(env.state, 3);
  try {
    assert.equal((await runCli(env, ['queue', 'hold'])).code, 0);
    const content = task('O-1', 'A large plan that would need a check');
    const written = (await served.client.callTool({ name: 'write_task', arguments: { workspace: 'app', ticket: 'O-1', content } })).structuredContent as Record<string, unknown>;
    assert.deepEqual([written.check, written.check_reason, written.sha256], ['not_needed', CHECKS_OFF_REASON, taskSha256(content)]);
    const deadline = Date.now() + 20_000;
    while (!(await store.read()).entries.some((entry) => entry.ticket === 'O-1')) {
      assert.ok(Date.now() < deadline, 'O-1 did not join the queue');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    // No automatic session ran, after the delay and the watcher's event.
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    await assert.rejects(reviewLog(env));
    const taskCheck = (await served.client.callTool({ name: 'task_check', arguments: { workspace: 'app', ticket: 'O-1' } })).structuredContent as Record<string, unknown>;
    assert.deepEqual([taskCheck.verdict, taskCheck.executor, taskCheck.pending], ['none', null, false]);
    // A manual Check runs with the checks off.
    const reply = await act(served.dashboard!, 'api/tickets/app/O-1/check', {});
    assert.equal(reply.status, 200, reply.body);
    // An unreadable policy: the write stands, the answer says why there is no check.
    await writeFile(join(env.config, 'workflows', 'app.yaml'), 'schema_version: 1\nextends: classic\nplanning: [\n');
    const second = task('O-2', 'Another');
    const refused = (await served.client.callTool({ name: 'write_task', arguments: { workspace: 'app', ticket: 'O-2', content: second } })).structuredContent as Record<string, unknown>;
    assert.equal(refused.check, 'off');
    assert.match(String(refused.check_reason), /^The plan check settings of app cannot be read: workflows\/app\.yaml:\d+:\d+: \(root\): Invalid YAML/);
    assert.equal(await readFile(join(repo, '.software-factory', 'O-2.md'), 'utf8'), second);
    const dashboardRefused = await act(served.dashboard!, 'api/tickets/app/O-2/check', {});
    assert.deepEqual([dashboardRefused.status >= 400, JSON.parse(dashboardRefused.body).error.code], [true, POLICY_INVALID]);
  } finally {
    await stop(served);
  }
  const cli = await runCli(env, ['check-task', 'app', 'O-2']);
  assert.notEqual(cli.code, 0);
  assert.match(cli.stderr, /The plan check settings of app cannot be read: workflows\/app\.yaml/);
});

test('plan revision (SF-412): with the checks off nothing is dispatched, forced or asked; the plan holds by its own verdict, and the force_majors bypass bound to the final check is not honoured until they are on again', async () => {
  const rig = await revisionRig('gate-rev-dispatch', { rounds: 1, force_majors: true });
  await takeSlot(rig);
  await rig.put('D-1');
  await rig.queue.add('app', 'D-1');
  rig.gate = 'off';
  await rig.check('D-1', ['blocker']);
  await rig.settle();
  assert.deepEqual([rig.revises.length, rig.asked.length, await rig.revisions.managed('app', 'D-1')], [0, 0, false]);
  assert.equal(await rig.row('D-1'), 'plan not ready: 1 blocker, 0 major');
  // On: one round; its re-check ends with majors only; forced, bound to that final check.
  rig.gate = 'on';
  await rig.settle();
  assert.equal(rig.revises.length, 1);
  rig.clock.advance(1_000);
  await rig.auto.idle();
  rig.clock.advance(5);
  await rig.check('D-1', ['major']);
  await rig.settle();
  assert.equal((await rig.entry('D-1'))?.revision?.forced?.majors, 1);
  assert.match(String(await rig.row('D-1')), /^forced after 1 revision/);
  // Off again: the bypass is not honoured, the plan holds as not ready, nothing starts.
  rig.gate = 'off';
  await rig.jobs.write(jobOf('app', 'BUSY-1', TERMINAL_STATES[0]!));
  await rig.settle();
  assert.equal(await rig.row('D-1'), 'plan not ready: 0 blocker, 1 major');
  assert.deepEqual(rig.starts, []);
  // A manual Force starts it (the user's own bypass).
  await rig.queue.force('app', 'D-1');
  await rig.settle();
  assert.deepEqual(rig.starts, ['app/D-1']);
});

test('plan revision (SF-412): checks turned off after the intent is saved drop the write before the Task file: the cleared intent saved before the staged text goes, nothing written or counted', async () => {
  let offOnSave = false;
  const rig = await revisionRig('gate-rev-staged', { rounds: 2 }, {
    queue: (self) => ({
      reviseEntry: (workspace, ticket, work) => self.queue.reviseEntry(workspace, ticket, (entry, save) => work(entry, async () => {
        await save();
        if (offOnSave && entry?.revision?.apply != null) {
          self.gate = 'off';
        }
      })),
      withTicket: (workspace, ticket, work) => self.queue.withTicket(workspace, ticket, work),
      revisionWaits: (ref) => self.queue.revisionWaits(ref),
      dependencyLookup: self.queue.dependencyLookup,
    }),
  });
  await takeSlot(rig);
  const text = await rig.put('K-1');
  await rig.queue.add('app', 'K-1');
  await rig.check('K-1', ['blocker']);
  const files = rig.revisions.files;
  const unstage = files.unstage;
  let atUnstage: { apply: unknown; staged: boolean } | undefined;
  files.unstage = async (ref) => {
    atUnstage ??= { apply: (await rig.entry('K-1'))?.revision?.apply ?? null, staged: (await files.staged(ref)) !== undefined };
    await unstage(ref);
  };
  offOnSave = true;
  await rig.revisions.wake();
  await rig.revisions.idle();
  await rig.queue.idle();
  assert.equal(rig.revises.length, 1);
  assert.deepEqual(atUnstage, { apply: null, staged: true });
  const workspace = await resolveWorkspace('app', rig.env.config);
  assert.equal(await readTask(workspace, 'K-1'), text);
  assert.equal((await rig.history.read('app', 'K-1')).length, 0);
  const state = (await rig.entry('K-1'))?.revision ?? null;
  assert.deepEqual([state?.rounds ?? 0, state?.apply ?? null], [0, null]);
  assert.equal(await files.boundary({ workspace: 'app', ticket: 'K-1' }), undefined);
});

test('plan revision (SF-412): a write\'s intent after a restart with the checks off or unreadable: finished once when the Task file holds the proposed text, an unchanged round too; on the input text cleared (saved first), never replayed or counted; the boundary holds the plan as checking until the checks are on again, then its re-check is asked for', async () => {
  for (const kind of ['off', 'invalid'] as const) {
    const rig = await revisionRig(`gate-rev-recover-${kind}`, { rounds: 2 });
    await takeSlot(rig);
    const workspace = await resolveWorkspace('app', rig.env.config);
    const ref = { workspace: 'app', ticket: 'V-1' };
    const input = await rig.put('V-1');
    const proposed = planText('V-1', 'Change the README, line 1.');
    const source = await rig.check('V-1', ['blocker']);
    const at = rig.now();
    const meta = { intent_sha256: taskSha256(input), new_sha256: taskSha256(proposed), attempt: 'x', check_sha256: source.sha256, check_started_at: source.started_at };
    const queueWith = async (revision: RevisionState | null): Promise<void> => {
      const queue = await rig.store.read();
      await rig.store.write({ ...queue, entries: [{ workspace: 'app', ticket: 'V-1', queued_at: at, revision }] });
    };
    const intent = (from: string, to: string, rounds = 0): RevisionState => ({
      text_sha256: taskSha256(from), rounds, failures: 0, retry_at: null, recheck_after: [], question_id: null, forced: null, apply: { intent_sha256: taskSha256(from), new_sha256: taskSha256(to), at },
    });
    rig.gate = kind;
    // 1. The input on disk: cleared, saved before the staged text goes; not replayed, not counted.
    await queueWith(intent(input, proposed));
    await rig.revisions.files.stage(ref, proposed, meta);
    rig.restart();
    // What queue.json holds when the staged text goes: the intent already cleared.
    const files = rig.revisions.files;
    const unstage = files.unstage.bind(files);
    const seen: unknown[] = [];
    files.unstage = async (at2) => {
      seen.push((await rig.entry('V-1'))?.revision?.apply ?? null);
      await unstage(at2);
    };
    await rig.settle();
    assert.equal(seen[0], null, kind);
    assert.equal(await readTask(workspace, 'V-1'), input, kind);
    assert.deepEqual(await rig.entry('V-1').then((entry) => [entry?.revision?.rounds, entry?.revision?.apply]), [0, null], kind);
    assert.equal(await rig.revisions.files.staged(ref), undefined);
    assert.deepEqual([rig.revises.length, (await rig.history.read('app', 'V-1')).length], [0, 0]);
    // 2. The proposed text on disk (written before the stop): finished once, the boundary written.
    await writeTask(workspace, 'V-1', proposed, rig.jobs, { record: (sha256) => rig.history.append('app', 'V-1', { kind: 'revised', by: 'factory', sha256 }) });
    await queueWith(intent(input, proposed));
    await rig.revisions.files.stage(ref, proposed, meta);
    rig.restart();
    await rig.settle();
    await rig.settle();
    assert.deepEqual(await rig.entry('V-1').then((entry) => [entry?.revision?.rounds, entry?.revision?.text_sha256, entry?.revision?.apply]), [1, taskSha256(proposed), null], kind);
    assert.equal((await rig.history.read('app', 'V-1')).length, 1);
    assert.equal((await rig.revisions.files.boundary(ref))?.text_sha256, taskSha256(proposed));
    // The awaited boundary holds it with the checks off (checking); with an unreadable policy the plan is unchecked: failed. No re-check runs.
    assert.equal(await rig.row('V-1'), kind === 'off' ? 'plan being checked' : 'plan check failed');
    rig.clock.advance(5_000);
    await rig.auto.idle();
    assert.deepEqual(rig.runner.fulls, []);
    // 3. An unchanged round's intent: finished once, no write, no History event.
    await queueWith(intent(proposed, proposed, 1));
    await rig.revisions.files.stage(ref, proposed, { ...meta, intent_sha256: taskSha256(proposed), new_sha256: taskSha256(proposed) });
    rig.restart();
    await rig.settle();
    await rig.settle();
    assert.deepEqual(await rig.entry('V-1').then((entry) => [entry?.revision?.rounds, entry?.revision?.apply]), [2, null], kind);
    assert.equal((await rig.history.read('app', 'V-1')).length, 1);
    // On again: the boundary's full re-check is asked for by a later pass.
    rig.gate = 'on';
    rig.clock.advance(REVISION_WATCH_MS);
    await rig.settle();
    rig.clock.advance(1_000);
    await rig.auto.idle();
    assert.deepEqual(rig.runner.fulls, [true], kind);
  }
});

test('plan revision (SF-412): with SF_TASK_CHECK_AUTO off and the workspace\'s policy on, the revision\'s holds still apply: a write being reconciled, watched landings and an awaited boundary keep a check-free Task from starting until a manual check answers the boundary', async () => {
  const rig = await revisionRig('gate-rev-machine-off', { rounds: 2 }, { enabled: false });
  const workspace = await resolveWorkspace('app', rig.env.config);
  const ref = { workspace: 'app', ticket: 'M-1' };
  const input = await rig.put('M-1');
  const source = await rig.check('M-1', ['blocker']);
  // The revised text needs no check (check: skip): without the holds it would start at once.
  const proposed = planText('M-1', 'Change the README, line 1.', 'check: skip\n');
  const at = rig.now();
  const intent: RevisionState = {
    text_sha256: taskSha256(input), rounds: 0, failures: 0, retry_at: null, recheck_after: [], question_id: null, forced: null, apply: { intent_sha256: taskSha256(input), new_sha256: taskSha256(proposed), at },
  };
  // A write's intent with the proposed text already on disk: held while it is reconciled.
  await writeTask(workspace, 'M-1', proposed, rig.jobs, { record: (sha256) => rig.history.append('app', 'M-1', { kind: 'revised', by: 'factory', sha256 }) });
  await rig.store.write({ ...(await rig.store.read()), entries: [{ workspace: 'app', ticket: 'M-1', queued_at: at, revision: intent }] });
  await rig.revisions.files.stage(ref, proposed, { intent_sha256: taskSha256(input), new_sha256: taskSha256(proposed), attempt: 'x', check_sha256: source.sha256, check_started_at: source.started_at });
  assert.equal(await rig.row('M-1'), 'plan being checked');
  // Reconciled once after a restart: the boundary it writes holds the plan as checking; nothing starts.
  rig.restart();
  await rig.settle();
  assert.deepEqual(await rig.entry('M-1').then((entry) => [entry?.revision?.rounds, entry?.revision?.apply]), [1, null]);
  assert.equal((await rig.revisions.files.boundary(ref))?.text_sha256, taskSha256(proposed));
  assert.equal(await rig.row('M-1'), 'plan being checked');
  assert.deepEqual([rig.starts, rig.revises.length, rig.runner.fulls], [[], 0, []]);
  // Watched landings of the current text hold it too, with no boundary.
  const other = { workspace: 'app', ticket: 'L-1' };
  await rig.put('L-1', 'Change the README.', 'check: skip\n');
  const watched: RevisionState = { ...intent, text_sha256: taskSha256(await readTask(workspace, 'L-1')), rounds: 1, recheck_after: [{ workspace: 'app', ticket: 'DEP-1' }], apply: null };
  const queue = await rig.store.read();
  await rig.store.write({ ...queue, entries: [...queue.entries, { workspace: 'app', ticket: 'L-1', queued_at: rig.now(), revision: watched }] });
  assert.equal(await rig.row(other.ticket), 'plan being checked');
  // A manual check after the boundary answers it: M-1 starts.
  rig.clock.advance(5);
  await rig.check('M-1', ['nit']);
  await rig.settle();
  assert.deepEqual(rig.starts, ['app/M-1']);
});

type Severities = Array<'blocker' | 'major' | 'nit'>;

// One counted round of the ticket from a check with the first severities, its full re-check run and
// ended with the final ones: the final record.
async function revisedOnce(rig: RevisionRig, ticket: string, first: Severities, final: Severities): Promise<CheckRecord> {
  await rig.check(ticket, first);
  await rig.settle();
  rig.clock.advance(1_000);
  await rig.auto.idle();
  rig.clock.advance(5);
  const record = await rig.check(ticket, final);
  await rig.settle();
  return record;
}

// The rig's run queue with hooks each run once, under the ticket's lock, before the next work of
// PlanRevisions' reviseEntry (revise; seen then gets the entry's bypass once that work ended) or
// withTicket (start).
type QueueHooks = { revise?: () => Promise<void>; start?: () => Promise<void>; seen: unknown[] };
const hookedQueue = (hooks: QueueHooks) => (self: RevisionRig): ConstructorParameters<typeof PlanRevisions>[0]['queue'] => ({
  reviseEntry: (workspace, ticket, work) => self.queue.reviseEntry(workspace, ticket, async (entry, save) => {
    const hook = hooks.revise;
    hooks.revise = undefined;
    await hook?.();
    const result = await work(entry, save);
    if (hook !== undefined) {
      hooks.seen.push(entry?.revision?.forced ?? null);
    }
    return result;
  }),
  withTicket: (workspace, ticket, work) => self.queue.withTicket(workspace, ticket, async () => {
    const hook = hooks.start;
    hooks.start = undefined;
    await hook?.();
    return work();
  }),
  revisionWaits: (ref) => self.queue.revisionWaits(ref),
  dependencyLookup: self.queue.dependencyLookup,
});

test('plan revision (SF-413): the policy read afresh at each start: workspaces.json alone revises with the gate\'s Codex settings; the overlay\'s model and effort each replace theirs, the gate, timeout and token cap kept; the overlay turns it on without workspaces.json, rounds alone do not; an unqueued Task is never revised', async () => {
  const rig = await revisionRig('rev413-settings', { rounds: 2 });
  await takeSlot(rig);
  await rig.put('P-1');
  await rig.queue.add('app', 'P-1');
  await rig.check('P-1', ['blocker']);
  await rig.settle();
  assert.deepEqual(rig.revises.map((call) => [call.target.ticket, call.settings]), [['P-1', REVISION_CODEX]]);
  // The overlay's model alone: the gate's effort stays.
  rig.patch = { model: 'gpt-5.1-codex' };
  rig.clock.advance(1_000);
  await rig.auto.idle();
  rig.clock.advance(5);
  await rig.check('P-1', ['blocker']);
  await rig.settle();
  assert.deepEqual(rig.revises.map((call) => call.settings), [REVISION_CODEX, { ...REVISION_CODEX, model: 'gpt-5.1-codex' }]);
  // The overlay's effort alone, on another ticket: the gate's model stays.
  rig.patch = { effort: 'high' };
  await rig.put('P-2');
  await rig.queue.add('app', 'P-2');
  await rig.check('P-2', ['blocker']);
  await rig.settle();
  assert.deepEqual(rig.revises.at(-1)!.target.ticket, 'P-2');
  assert.deepEqual(rig.revises.at(-1)!.settings, { ...REVISION_CODEX, effort: 'high' });
  // A Task not in the queue: its not_ready check is not the revision's, and it is notified.
  await rig.put('P-3');
  await rig.check('P-3', ['blocker']);
  await rig.settle();
  assert.ok(!rig.revises.some((call) => call.target.ticket === 'P-3'));
  assert.equal(await rig.revisions.managed('app', 'P-3'), false);
  // Without workspaces.json's plan_revision: the overlay's enabled with its rounds turns it on, with its settings.
  const overlay = await revisionRig('rev413-overlay-on', undefined, { patch: { enabled: true, rounds: 1, model: 'gpt-5.1-codex', effort: 'low' } });
  await takeSlot(overlay);
  await overlay.put('O-1');
  await overlay.queue.add('app', 'O-1');
  assert.equal(await overlay.revisions.managed('app', 'O-1'), true);
  await overlay.check('O-1', ['blocker']);
  await overlay.settle();
  assert.deepEqual(overlay.revises.map((call) => call.settings), [{ ...REVISION_CODEX, model: 'gpt-5.1-codex', effort: 'low' }]);
  assert.equal(await overlay.row('O-1'), 'plan revised 1/1');
  // Rounds alone inherit the enablement, here none: nothing revised, the plan holds by its verdict and is notified.
  const roundsOnly = await revisionRig('rev413-rounds-only', undefined, { patch: { rounds: 3 } });
  await roundsOnly.put('R-1');
  await roundsOnly.queue.add('app', 'R-1');
  await roundsOnly.check('R-1', ['blocker']);
  await roundsOnly.settle();
  assert.deepEqual([roundsOnly.revises.length, roundsOnly.asked.length, await roundsOnly.revisions.managed('app', 'R-1')], [0, 0, false]);
  assert.equal(await roundsOnly.row('R-1'), 'plan not ready: 1 blocker, 0 major');
});

test('plan revision (SF-413): at a cap of one, the overlay\'s over workspaces.json\'s or workspaces.json\'s own, one round, then its fresh full check, then one question about the blockers left; later passes ask no more', async () => {
  for (const [name, registry, patch] of [['rev413-cap-overlay', { rounds: 3 }, { rounds: 1 }], ['rev413-cap-registry', { rounds: 1 }, undefined]] as const) {
    const rig = await revisionRig(name, registry, { ...(patch !== undefined ? { patch } : {}) });
    await takeSlot(rig);
    await rig.put('C-1');
    await rig.queue.add('app', 'C-1');
    await rig.check('C-1', ['blocker']);
    await rig.settle();
    assert.equal(rig.revises.length, 1, name);
    assert.equal(await rig.row('C-1'), 'plan revised 1/1', name);
    assert.equal(rig.asked.length, 0, name);
    rig.clock.advance(1_000);
    await rig.auto.idle();
    assert.deepEqual(rig.runner.fulls, [true], name);
    rig.clock.advance(5);
    await rig.check('C-1', ['blocker', 'major']);
    await rig.settle();
    await rig.settle();
    assert.equal(rig.revises.length, 1, name);
    assert.equal(rig.asked.length, 1, name);
    assert.ok(rig.asked[0]!.text.startsWith('app/C-1: the plan still has 1 blocker left after 1 revision.'), rig.asked[0]!.text);
    assert.equal(await rig.row('C-1'), 'plan needs you: 1 blocker', name);
    rig.clock.advance(REVISION_WATCH_MS);
    await rig.settle();
    assert.deepEqual([rig.revises.length, rig.asked.length], [1, 1], name);
  }
});

test('plan revision (SF-413): the policy is read again right before a question: the revision turned off, the workspace\'s checks off or the cap raised while the intent is saved ask nothing and leave no intent; turned back on, it asks once; unchanged, it asks', async () => {
  const cases: Array<[string, (rig: RevisionRig) => void, number]> = [
    ['unchanged', () => {}, 1],
    ['revision off', (rig) => void (rig.patch = { enabled: false }), 0],
    ['checks off', (rig) => void (rig.gate = 'off'), 0],
    ['cap raised', (rig) => void (rig.patch = { rounds: 2 }), 0],
  ];
  for (const [name, change, asked] of cases) {
    const rig = await revisionRig(`rev413-ask-${cases.findIndex((item) => item[0] === name)}`, { rounds: 1 });
    await takeSlot(rig);
    await rig.put('Q-1');
    await rig.queue.add('app', 'Q-1');
    await rig.check('Q-1', ['blocker']);
    await rig.settle();
    rig.clock.advance(1_000);
    await rig.auto.idle();
    rig.clock.advance(5);
    // The policy changes between #look's decision and the ask: while the new intent is saved.
    const files = rig.revisions.files;
    const save = files.writeQuestion;
    let changed = false;
    files.writeQuestion = async (ref, intent) => {
      await save(ref, intent);
      if (!changed && intent.id === null) {
        changed = true;
        change(rig);
      }
    };
    await rig.check('Q-1', ['blocker']);
    await rig.revisions.wake();
    await rig.revisions.idle();
    files.writeQuestion = save;
    assert.equal(changed, true, name);
    assert.equal(rig.asked.length, asked, name);
    assert.equal((await files.question({ workspace: 'app', ticket: 'Q-1' }))?.id ?? null, asked === 1 ? 'q1' : null, name);
    if (asked === 0) {
      assert.equal(await files.question({ workspace: 'app', ticket: 'Q-1' }), undefined, name);
      assert.equal(rig.revises.length, 1, name);
      // Back on (and the cap of one again): the question is asked once.
      rig.patch = undefined;
      rig.gate = 'on';
      await rig.settle();
      await rig.settle();
      assert.equal(rig.asked.length, 1, name);
      assert.ok(rig.asked[0]!.text.startsWith('app/Q-1: the plan still has 1 blocker left after 1 revision.'), rig.asked[0]!.text);
    }
  }
});

test('plan revision (SF-413): the overlay turning the revision off, the workspace\'s checks off and SF_TASK_CHECK_AUTO off each suppress it: no revision, bypass or question, even after a manual check; the bypass bound to the final check is not honoured', async () => {
  for (const off of ['revision', 'workspace', 'machine'] as const) {
    const rig = await revisionRig(`rev413-off-${off}`, { rounds: 1, force_majors: true });
    await takeSlot(rig);
    await rig.put('F-1');
    await rig.queue.add('app', 'F-1');
    const final = await revisedOnce(rig, 'F-1', ['major'], ['major']);
    const bound = { text_sha256: final.sha256, majors: 1, at: final.started_at };
    assert.deepEqual((await rig.entry('F-1'))?.revision?.forced, bound, off);
    assert.equal(await rig.row('F-1'), 'forced after 1 revision: 1 major', off);
    if (off === 'revision') {
      rig.patch = { enabled: false };
    } else if (off === 'workspace') {
      rig.gate = 'off';
    } else {
      rig.machine = false;
      rig.restart();
    }
    assert.equal(await rig.row('F-1'), 'plan not ready: 0 blocker, 1 major', off);
    assert.equal(await rig.revisions.managed('app', 'F-1'), false, off);
    // A manual check with majors alone at the cap: no new bypass; one with a blocker: no question.
    rig.clock.advance(5);
    await rig.check('F-1', ['major']);
    await rig.settle();
    assert.deepEqual((await rig.entry('F-1'))?.revision?.forced, bound, off);
    assert.equal(await rig.row('F-1'), 'plan not ready: 0 blocker, 1 major', off);
    rig.clock.advance(5);
    await rig.check('F-1', ['blocker']);
    await rig.jobs.write(jobOf('app', 'BUSY-1', TERMINAL_STATES[0]!));
    await rig.settle();
    assert.deepEqual([rig.revises.length, rig.asked.length, rig.starts], [1, 0, []], off);
  }
});

test('plan revision (SF-413): the bypass looks again under the ticket\'s lock: a newer final check, other majors, another text, a cap no longer spent, force_majors gone or the revision off between the look and the lock write none; unchanged, it is written', async () => {
  const cases: Array<[string, (rig: RevisionRig, final: CheckRecord) => Promise<void>, boolean]> = [
    ['unchanged', async () => {}, true],
    ['newer check', async (rig, final) => {
      rig.clock.advance(1);
      await rig.runner.store.write({ ...final, started_at: rig.now() });
    }, false],
    ['other majors', async (rig, final) => void (await rig.runner.store.write({ ...final, output: { ...final.output!, findings: [...final.output!.findings, { ...final.output!.findings[0]!, where: '## Other' }] } })), false],
    ['another text', async (rig) => void (await rig.put('F-1', 'Edited by hand.')), false],
    ['cap raised', async (rig) => void (rig.patch = { rounds: 2 }), false],
    ['force_majors gone', async (rig) => rig.registry({ rounds: 1 }), false],
    ['revision off', async (rig) => void (rig.patch = { enabled: false }), false],
  ];
  for (const [name, change, written] of cases) {
    const hooks: QueueHooks = { seen: [] };
    const rig = await revisionRig(`rev413-lock-${cases.findIndex((item) => item[0] === name)}`, { rounds: 1, force_majors: true }, { queue: hookedQueue(hooks) });
    await takeSlot(rig);
    await rig.put('F-1');
    await rig.queue.add('app', 'F-1');
    await rig.check('F-1', ['major']);
    await rig.settle();
    rig.clock.advance(1_000);
    await rig.auto.idle();
    rig.clock.advance(5);
    const final = await rig.check('F-1', ['major']);
    hooks.revise = () => change(rig, final);
    await rig.revisions.wake();
    await rig.revisions.idle();
    assert.deepEqual(hooks.seen, [written ? { text_sha256: final.sha256, majors: 1, at: final.started_at } : null], name);
  }
});

test('plan revision (SF-413): the start looks again under the ticket\'s lock: the revision turned off or a cap lowered to the rounds spent launches nothing; a cap lowered while a revision runs drops its write; the user is asked about what is left', async () => {
  const hooks: QueueHooks = { seen: [] };
  const rig = await revisionRig('rev413-start-off', { rounds: 2 }, { queue: hookedQueue(hooks) });
  await takeSlot(rig);
  await rig.put('S-1');
  await rig.queue.add('app', 'S-1');
  hooks.start = async () => void (rig.patch = { enabled: false });
  await rig.check('S-1', ['blocker']);
  await rig.settle();
  assert.deepEqual([rig.revises.length, rig.asked.length], [0, 0]);
  // On again: round 1 starts; before round 2's start the cap drops to 1: no launch, the blockers go to the user.
  rig.patch = undefined;
  await rig.settle();
  assert.equal(rig.revises.length, 1);
  rig.clock.advance(1_000);
  await rig.auto.idle();
  rig.clock.advance(5);
  hooks.start = async () => void (rig.patch = { rounds: 1 });
  await rig.check('S-1', ['blocker']);
  await rig.settle();
  assert.equal(rig.revises.length, 1);
  assert.equal(rig.asked.length, 1);
  assert.ok(rig.asked[0]!.text.startsWith('app/S-1: the plan still has 1 blocker left after 1 revision.'), rig.asked[0]!.text);
  // A cap lowered while round 2 runs: its write is dropped, nothing written or counted.
  const other = await revisionRig('rev413-running-cap', { rounds: 2 });
  await takeSlot(other);
  await other.put('S-2');
  await other.queue.add('app', 'S-2');
  await other.check('S-2', ['blocker']);
  await other.settle();
  other.clock.advance(1_000);
  await other.auto.idle();
  other.clock.advance(5);
  const workspace = await resolveWorkspace('app', other.env.config);
  const afterRound = await readTask(workspace, 'S-2');
  const held = heldRevision(other);
  await other.check('S-2', ['blocker']);
  await revisionsStarted(other, 2);
  other.patch = { rounds: 1 };
  held.release();
  await other.settle();
  assert.equal(await readTask(workspace, 'S-2'), afterRound);
  assert.equal((await other.entry('S-2'))?.revision?.rounds, 1);
  assert.equal(other.revises.length, 2);
});

test('plan revision (SF-413): the revision turned off by the overlay after the intent is saved drops the write before the Task file: the cleared intent saved before the staged text goes, nothing written or counted', async () => {
  let offOnSave = false;
  const rig = await revisionRig('rev413-staged', { rounds: 2 }, {
    queue: (self) => ({
      reviseEntry: (workspace, ticket, work) => self.queue.reviseEntry(workspace, ticket, (entry, save) => work(entry, async () => {
        await save();
        if (offOnSave && entry?.revision?.apply != null) {
          self.patch = { enabled: false };
        }
      })),
      withTicket: (workspace, ticket, work) => self.queue.withTicket(workspace, ticket, work),
      revisionWaits: (ref) => self.queue.revisionWaits(ref),
      dependencyLookup: self.queue.dependencyLookup,
    }),
  });
  await takeSlot(rig);
  const text = await rig.put('K-1');
  await rig.queue.add('app', 'K-1');
  await rig.check('K-1', ['blocker']);
  const files = rig.revisions.files;
  const unstage = files.unstage;
  let atUnstage: { apply: unknown; staged: boolean } | undefined;
  files.unstage = async (ref) => {
    atUnstage ??= { apply: (await rig.entry('K-1'))?.revision?.apply ?? null, staged: (await files.staged(ref)) !== undefined };
    await unstage(ref);
  };
  offOnSave = true;
  await rig.revisions.wake();
  await rig.revisions.idle();
  await rig.queue.idle();
  assert.equal(rig.revises.length, 1);
  assert.deepEqual(atUnstage, { apply: null, staged: true });
  assert.equal(await readTask(await resolveWorkspace('app', rig.env.config), 'K-1'), text);
  assert.equal((await rig.history.read('app', 'K-1')).length, 0);
  assert.deepEqual(await rig.entry('K-1').then((entry) => [entry?.revision?.rounds ?? 0, entry?.revision?.apply ?? null]), [0, null]);
  assert.equal(await files.boundary({ workspace: 'app', ticket: 'K-1' }), undefined);
});

test('plan revision (SF-413): with the checks on and the revision off, a restart\'s intent is reconciled: the input text cleared and never replayed, the proposed text and an unchanged round finished once; the boundary\'s full re-check still runs, a failed one holds as failed, and only a full checked result answers it', async () => {
  const rig = await revisionRig('rev413-recover-off', { rounds: 2 }, { patch: { enabled: false } });
  await takeSlot(rig);
  const workspace = await resolveWorkspace('app', rig.env.config);
  const ref = { workspace: 'app', ticket: 'V-1' };
  const input = await rig.put('V-1');
  const proposed = planText('V-1', 'Change the README, line 1.');
  const source = await rig.check('V-1', ['blocker']);
  const at = rig.now();
  const meta = { intent_sha256: taskSha256(input), new_sha256: taskSha256(proposed), attempt: 'x', check_sha256: source.sha256, check_started_at: source.started_at };
  const queueWith = async (revision: RevisionState | null): Promise<void> => rig.store.write({ ...(await rig.store.read()), entries: [{ workspace: 'app', ticket: 'V-1', queued_at: at, revision }] });
  const intent = (from: string, to: string, rounds = 0): RevisionState => ({
    text_sha256: taskSha256(from), rounds, failures: 0, retry_at: null, recheck_after: [], question_id: null, forced: null, apply: { intent_sha256: taskSha256(from), new_sha256: taskSha256(to), at },
  });
  // The input on disk: cleared (saved before the staged text goes), not replayed though the check it came from holds.
  await queueWith(intent(input, proposed));
  await rig.revisions.files.stage(ref, proposed, meta);
  rig.restart();
  const files = rig.revisions.files;
  const unstage = files.unstage.bind(files);
  const seen: unknown[] = [];
  files.unstage = async (where) => {
    seen.push((await rig.entry('V-1'))?.revision?.apply ?? null);
    await unstage(where);
  };
  await rig.settle();
  assert.equal(seen[0], null);
  assert.equal(await readTask(workspace, 'V-1'), input);
  assert.deepEqual(await rig.entry('V-1').then((entry) => [entry?.revision?.rounds, entry?.revision?.apply]), [0, null]);
  assert.deepEqual([rig.revises.length, (await rig.history.read('app', 'V-1')).length], [0, 0]);
  // The proposed text on disk: finished once, its boundary written.
  await writeTask(workspace, 'V-1', proposed, rig.jobs, { record: (sha256) => rig.history.append('app', 'V-1', { kind: 'revised', by: 'factory', sha256 }) });
  await queueWith(intent(input, proposed));
  await rig.revisions.files.stage(ref, proposed, meta);
  rig.restart();
  await rig.settle();
  rig.restart();
  await rig.settle();
  assert.deepEqual(await rig.entry('V-1').then((entry) => [entry?.revision?.rounds, entry?.revision?.text_sha256, entry?.revision?.apply]), [1, taskSha256(proposed), null]);
  assert.equal((await rig.history.read('app', 'V-1')).length, 1);
  assert.equal((await rig.revisions.files.boundary(ref))?.text_sha256, taskSha256(proposed));
  // The checks are on: the boundary holds the plan as checking and its full re-check runs, though the revision is off.
  assert.equal(await rig.row('V-1'), 'plan being checked');
  rig.clock.advance(1_000);
  await rig.auto.idle();
  assert.deepEqual(rig.runner.fulls, [true]);
  // That re-check fails: plan check failed, the boundary kept for its retry.
  rig.clock.advance(5);
  await rig.check('V-1', ['blocker'], { failed: true });
  await rig.settle();
  assert.equal(await rig.row('V-1'), 'plan check failed');
  assert.notEqual(await rig.revisions.files.boundary(ref), undefined);
  // A full checked result that started after it answers it: the plan's own verdict, no revision or question.
  rig.clock.advance(5);
  await rig.check('V-1', ['blocker']);
  await rig.settle();
  assert.equal(await rig.revisions.files.boundary(ref), undefined);
  assert.equal(await rig.row('V-1'), 'plan not ready: 1 blocker, 0 major');
  assert.deepEqual([rig.revises.length, rig.asked.length], [0, 0]);
  // An unchanged round's intent: finished once, no write, no History event.
  await queueWith(intent(proposed, proposed, 1));
  await rig.revisions.files.stage(ref, proposed, { ...meta, intent_sha256: taskSha256(proposed), new_sha256: taskSha256(proposed) });
  rig.restart();
  await rig.settle();
  rig.restart();
  await rig.settle();
  assert.deepEqual(await rig.entry('V-1').then((entry) => [entry?.revision?.rounds, entry?.revision?.apply]), [2, null]);
  assert.equal((await rig.history.read('app', 'V-1')).length, 1);
  assert.equal(rig.revises.length, 0);
});

test('plan revision (SF-413): with the checks on and the revision off, a watched ticket\'s landing is still reconciled: it leaves the watch, its boundary holds the plan as checking and its full check runs; that result answers it and nothing is revised', async () => {
  let state: 'running' | 'merged' = 'running';
  const rig = await revisionRig('rev413-landing-off', { rounds: 2 }, {
    queue: (self) => ({
      reviseEntry: (workspace, ticket, work) => self.queue.reviseEntry(workspace, ticket, work),
      withTicket: (workspace, ticket, work) => self.queue.withTicket(workspace, ticket, work),
      revisionWaits: async () => ({ landsAfter: [{ workspace: 'app', ticket: 'D-1', state }], buildsOn: null }),
      dependencyLookup: { setup: { dependencyStates: async (refs) => refs.map((ref) => ({ ...ref, state })), lastJobBase: async () => undefined }, fetchBase: async () => undefined },
    }),
  });
  await takeSlot(rig);
  await rig.put('L-1', 'Change the README.', 'lands_after: D-1\n');
  await rig.queue.add('app', 'L-1');
  await rig.check('L-1', ['blocker']);
  await rig.settle();
  assert.deepEqual((await rig.entry('L-1'))?.revision?.recheck_after, [{ workspace: 'app', ticket: 'D-1' }]);
  rig.patch = { enabled: false };
  assert.equal(await rig.row('L-1'), 'plan being checked');
  state = 'merged';
  rig.clock.advance(REVISION_WATCH_MS);
  await rig.settle();
  assert.deepEqual((await rig.entry('L-1'))?.revision?.recheck_after, []);
  assert.equal((await rig.revisions.files.boundary({ workspace: 'app', ticket: 'L-1' }))?.reason, 'after_landing');
  assert.equal(await rig.row('L-1'), 'plan being checked');
  rig.clock.advance(1_000);
  await rig.auto.idle();
  assert.deepEqual(rig.runner.fulls, [true]);
  rig.clock.advance(5);
  await rig.check('L-1', ['blocker']);
  await rig.settle();
  assert.equal(await rig.row('L-1'), 'plan not ready: 1 blocker, 0 major');
  assert.deepEqual([rig.revises.length, rig.asked.length], [0, 0]);
});

test('plan revision: the list of skills of a settings file, through the real gate and the real run, is in the prompt of the next revision and its names on the attempt; an empty list writes the empty pair; without a list the attempt has no such key', async (t) => {
  const lists: Array<[ticket: string, base: string, skills: string | undefined, names: unknown[]]> = [
    ['L-1', 'shared', undefined, [['tdd'], []]],
    ['L-2', 'shared', '[]', [[], []]],
    ['L-3', 'shared', '[absent]', [undefined, undefined]],
    ['L-4', 'classic', undefined, [undefined, undefined]],
  ];
  const rig = await revisionRig('rev-skills', { rounds: 1 });
  // The real run's sandbox reads the Claude settings of the home: the test's own, not the user's,
  // which the sandbox of a test run hides.
  const { HOME } = process.env;
  t.after(() => {
    if (HOME === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = HOME;
    }
  });
  process.env.HOME = rig.env.home;
  const read = gateReader(rig.env.config);
  await mkdir(join(rig.env.config, 'workflows'), { recursive: true });
  await writeFile(join(rig.env.config, 'workflows', '_shared.yaml'), 'schema_version: 1\nextends: classic\nplanning:\n  plan_revision:\n    skills: [tdd]\n');
  await takeSlot(rig);
  const prompts: string[] = [];
  rig.outcome = (target) => runRevision({
    workspace: target.workspace, ticket: target.ticket, task: target.task, findings: target.findings, record: target.record, stateDir: rig.env.state, worktreeRoot: join(rig.env.state, 'worktrees'), configDir: rig.env.config, sandbox: true, signal: rig.revises.at(-1)!.signal,
    prepare: async () => {
      const root = join(rig.env.state, `check-${target.ticket}`, 'repo');
      await mkdir(root, { recursive: true });
      return { root, images: [], remove: () => rm(dirname(root), { recursive: true, force: true }) };
    },
  }, rig.revises.at(-1)!.settings, {
    findBwrap: () => '/usr/bin/bwrap',
    runCodex: (async (prompt: string) => {
      prompts.push(prompt);
      return { ok: true, output: { task: target.task }, tokens: REVISION_TOKENS, startedAt: 'a', endedAt: 'b' };
    }) as unknown as typeof runCodex,
  });
  for (const [ticket, base, skills, names] of lists) {
    await writeFile(join(rig.env.config, 'workflows', 'app.yaml'), `schema_version: 1\nextends: ${base}\nplanning:\n  plan_revision:\n    enabled: true\n${skills === undefined ? '' : `    skills: ${skills}\n`}`);
    const gate = await read('app');
    rig.skills = gate.kind === 'on' ? gate.policy.revisionSkills : undefined;
    await rig.put(ticket);
    await rig.queue.add('app', ticket);
    await rig.check(ticket, ['blocker']);
    await rig.settle();
    const [attempt] = await rig.revisions.files.attempts({ workspace: 'app', ticket });
    assert.deepEqual([attempt?.skills, attempt?.skills_omitted], names, ticket);
    assert.equal('skills' in attempt!, names[0] !== undefined, ticket);
    assert.equal(attempt!.error, ticket === 'L-3' ? 'workflows/app.yaml: planning.plan_revision.skills: Skill 1 ("absent") is not installed (sf skills lists the installed ones). Install it, or take it out of the list.' : null);
    assert.deepEqual(attempt!.tokens, ticket === 'L-3' ? { input: 0, cached_input: 0, output: 0 } : REVISION_TOKENS);
  }
  // Three sessions: the one with a missing skill had none.
  assert.deepEqual(prompts.map((prompt) => prompt.includes('<skill name="tdd">')), [true, false, false]);
  assert.deepEqual(rig.revises.map(({ settings }) => settings.skills?.file), ['workflows/_shared.yaml', 'workflows/app.yaml', 'workflows/app.yaml', undefined]);
});

// Targeted revisions: a finding that needs a decision holds the text.
const W1 = { workspace: 'app', ticket: 'W-1' };
const TARGETED: PlanRevisionPatch = { targeted: true };
const WAIT_ROW = 'plan needs you: [blocker] ## Part 0: a decision is missing: Which one?';
const WAIT_QUESTION = 'app/W-1: 1 finding of the plan check needs a decision of yours. Change the plan, or start it anyway; an answer alone does not move it.\n- [blocker] ## Part 0: Problem 0. A decision is missing. Why: Which one?';

// Every finding waits for a decision, or gets the result given by its place; edited adds a line to the
// text. A revision in the ordinary mode has no answers.
const answersWith = (edited: boolean, results: Array<RevisionAnswer['result']> = []) => async (target: RevisionTarget): Promise<RevisionOutcome> => ({
  ok: true, task: edited ? target.task.replace(/\n$/, '\nEdited.\n') : target.task, tokens: REVISION_TOKENS,
  ...(target.targeted === true ? { answers: target.findings.map((_finding, index) => ({ finding: index + 1, result: results[index] ?? 'waits' as const, reason: 'Which one?', line: null })) } : {}),
});

// The real run of a revision (runRevision) with a Codex that gives the output through the run's own
// parse. The run's sandbox reads the Claude settings of the home, so the home is the test's own:
// set and restored here, or by the test itself with setsHome: false.
function realRun(t: TestContext, rig: RevisionRig, output: (target: RevisionTarget) => unknown, prepare?: (target: RevisionTarget) => Promise<RevisionCheckout>, { setsHome = true }: { setsHome?: boolean } = {}): (target: RevisionTarget) => Promise<RevisionOutcome> {
  if (setsHome) {
    const { HOME } = process.env;
    t.after(() => {
      if (HOME === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = HOME;
      }
    });
    process.env.HOME = rig.env.home;
  }
  return (target) => {
    const { settings, signal } = rig.revises.at(-1)!;
    return runRevision({
      ...target, stateDir: rig.env.state, worktreeRoot: join(rig.env.state, 'worktrees'), configDir: rig.env.config, sandbox: true, signal,
      prepare: async () => {
        if (prepare !== undefined) {
          return prepare(target);
        }
        const root = join(rig.env.state, `check-${target.ticket}`, 'repo');
        await mkdir(root, { recursive: true });
        return { root, images: [], remove: () => rm(dirname(root), { recursive: true, force: true }) };
      },
    }, settings, {
      findBwrap: () => '/usr/bin/bwrap',
      runCodex: (async <T>(_prompt: string, _options: unknown, asked: CodexTask<T>) => {
        const parsed = asked.parse(await output(target));
        return { ...parsed, tokens: REVISION_TOKENS, startedAt: 'a', endedAt: 'b' };
      }) as unknown as typeof runCodex,
    });
  };
}

// The text of W-1 saved with its line in the history, by the planner (write_task) or by you (the page).
async function writes(rig: RevisionRig, by: 'context_owner' | 'you', text: string): Promise<string> {
  await writeTask(await resolveWorkspace('app', rig.env.config), 'W-1', text, rig.jobs, { record: (sha256) => rig.history.append('app', 'W-1', { kind: by === 'you' ? 'edited' : 'written', by, sha256 }) });
  return text;
}
const planned = (rig: RevisionRig, body?: string, extra?: string): Promise<string> => writes(rig, 'context_owner', planText('W-1', body, extra));

const taskOf = async (rig: RevisionRig, ticket = 'W-1'): Promise<string> => readTask(await resolveWorkspace('app', rig.env.config), ticket);
const savedChecks = async (rig: RevisionRig): Promise<string[]> => readdir(join(rig.env.state, 'auto-checks', 'app')).catch(() => []);
const noteOf = (rig: RevisionRig): Promise<RecheckBoundary | undefined> => rig.revisions.files.boundary(W1);
const roundsOf = async (rig: RevisionRig): Promise<unknown[]> => rig.entry('W-1').then((entry) => [entry?.revision?.rounds ?? 0, entry?.revision?.apply ?? null]);
// The delay of a scheduled automatic check passes, and what it starts begins.
async function delayPasses(rig: RevisionRig): Promise<void> {
  rig.clock.advance(1_000);
  await rig.auto.idle();
}

// W-1 queued with a blocker, whose first targeted revision ended with that blocker waiting.
async function waitingRig(name: string, { edited = true, rounds = 3, ...options }: { edited?: boolean; rounds?: number } & NonNullable<Parameters<typeof revisionRig>[2]> = {}): Promise<RevisionRig> {
  const rig = await revisionRig(name, { rounds }, { patch: TARGETED, ...options });
  rig.outcome = answersWith(edited);
  await takeSlot(rig);
  await planned(rig);
  await rig.queue.add('app', 'W-1');
  await rig.check('W-1', ['blocker']);
  await rig.settle();
  assert.deepEqual([rig.revises.length, await rig.row('W-1'), rig.asked.map((item) => item.text), await roundsOf(rig)], [1, WAIT_ROW, [WAIT_QUESTION], [1, null]]);
  assert.deepEqual([rig.runner.starts, rig.auto.isPending('app', 'W-1')], [[], false]);
  rig.clock.advance(5);
  return rig;
}

test('targeted revision, through the real run: the edits of the same answer are saved beside the blockers and the major that wait, among twelve findings and with a long reason; the row and the question are built before the attempt\'s cuts, redacted, asked once, and stay after a restart', async (t) => {
  const rig = await revisionRig('targeted-real', { rounds: 3 }, { patch: TARGETED });
  const token = 'ab12'.repeat(16);
  await takeSlot(rig);
  await writeFile(join(rig.env.state, 'mcp-token'), `${token}\n`, { mode: 0o600 });
  const line = `Show “${'the revised plan '.repeat(8)}”.`;
  await planned(rig, `Change the README.\n\n## Decisions\n\n${line}`);
  await rig.queue.add('app', 'W-1');
  await rig.check('W-1', ['nit', 'major', 'blocker', 'major', 'major', 'major', 'major', 'blocker', 'nit', 'major', 'major', 'major']);
  const long = `${'a'.repeat(70)} ${token} ${'b'.repeat(900)}`;
  const waiting = new Map<number, [line: string | null, reason: string]>([[1, [null, 'A nit can wait.']], [2, [null, 'Which file?']], [3, [line, long]], [8, [null, 'Who says it?']]]);
  rig.outcome = realRun(t, rig, (target) => ({
    edits: [{ findings: [4], old: 'Change the README.', new: 'Change README.md.' }], scope_add: [], scope_remove: [],
    answers: target.findings.map((_finding, index) => {
      const [at, reason] = waiting.get(index + 1) ?? [null, 'It stands in the Task already.'];
      return { finding: index + 1, result: waiting.has(index + 1) ? 'waits' : index === 3 ? 'fixed' : 'dropped', reason, line: at };
    }),
  }));
  await rig.settle();
  const saved = await taskOf(rig);
  assert.equal(saved, planText('W-1', `Change README.md.\n\n## Decisions\n\n${line}`));
  const piece = (text: string, limit: number): string => `${[...text].slice(0, limit - 1).join('')}…`;
  const reason = long.replace(token, '[redacted]');
  const row = `plan needs you: [blocker] ## Part 2: the line "${piece(line, 80)}" would have to change: ${piece(reason, 80)} (and 2 more)`;
  const [attempt] = await rig.revisions.files.attempts(W1);
  assert.deepEqual([attempt!.saved_sha256, attempt!.answers!.length, attempt!.answers![3]!.result, attempt!.answers![2]], [taskSha256(saved), 12, 'fixed', { finding: 3, result: 'waits', reason: piece(reason, 300), line }]);
  const note = (await noteOf(rig))!;
  assert.deepEqual([note.reason, note.text_sha256, note.waits], ['after_revision', taskSha256(saved), attempt!.waits]);
  assert.deepEqual([note.waits!.blockers, note.waits!.majors, note.waits!.row], [2, 1, row]);
  const { question } = note.waits!;
  assert.ok(question.startsWith(`app/W-1: 3 findings of the plan check need a decision of yours. Change the plan, or start it anyway; an answer alone does not move it.\n- [blocker] ## Part 2: Problem 2. The line "${line}" would have to change. Why: ${reason.slice(0, 400)}`), question);
  assert.deepEqual([[...question].length, question.endsWith('…')], [1000, true]);
  const kept = async (): Promise<void> => {
    await rig.settle();
    assert.deepEqual([await rig.row('W-1'), rig.asked.map((item) => item.text), await noteOf(rig), rig.revises.length, rig.runner.starts, rig.auto.isPending('app', 'W-1')], [row, [question], note, 1, [], false]);
  };
  await kept();
  rig.restart();
  await rig.restartAuto();
  await kept();
  for (const path of [join(rig.revisions.files.dir('app', 'W-1'), 'boundary.json'), rig.store.path, ...(await readdir(join(rig.env.state, 'checks', 'app', 'W-1'))).map((name) => join(rig.env.state, 'checks', 'app', 'W-1', name))]) {
    assert.equal((await readFile(path, 'utf8')).includes(token.slice(0, 8)), false, path);
  }
});

test('targeted revision: the mode of the launch parses the answer and shapes the attempt, whatever the settings say when it comes; the current settings decide whether the published wait counts', async (t) => {
  for (const launched of [true, false]) {
    const rig = await revisionRig(`targeted-switch-${launched}`, { rounds: 3 }, { patch: { targeted: launched } });
    await takeSlot(rig);
    await planned(rig);
    await rig.queue.add('app', 'W-1');
    await rig.check('W-1', ['blocker']);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    rig.outcome = realRun(t, rig, async (target) => {
      await held;
      return launched ? { edits: [], scope_add: [], scope_remove: [], answers: [{ finding: 1, result: 'waits', reason: 'Which one?', line: null }] } : { task: `${target.task}Revised.\n` };
    });
    await revisionsStarted(rig, 1);
    rig.patch = { targeted: !launched };
    release();
    await rig.settle();
    const [attempt] = await rig.revisions.files.attempts(W1);
    assert.deepEqual([attempt!.error, attempt!.answers?.length, attempt!.waits?.row, (await noteOf(rig))!.waits?.row], launched ? [null, 1, WAIT_ROW, WAIT_ROW] : [null, undefined, undefined, undefined]);
    // Neither holds now: the one because the mode is off, the other because nothing waits.
    assert.deepEqual([await rig.row('W-1'), rig.asked, rig.auto.isPending('app', 'W-1')], ['plan revised 1/3', [], true]);
    rig.patch = { targeted: launched };
    await rig.settle();
    assert.deepEqual([await rig.row('W-1'), rig.asked.length], launched ? [WAIT_ROW, 1] : ['plan revised 1/3', 0]);
    await delayPasses(rig);
    assert.deepEqual(rig.runner.fulls, launched ? [] : [true]);
  }
});

const CHOICES = 'Change the README.\n\n## Decisions taken without asking\n\n- One module.\n- One test.';
// An answer for the one finding of a check: an edit of the plan's choices.
const choice = (old: string, next: string) => () => ({ edits: [{ findings: [1], old, new: next }], scope_add: [], scope_remove: [], answers: [{ finding: 1, result: 'fixed', reason: 'The code has it.', line: null }] });
const wordsOf = async (rig: RevisionRig): Promise<string[]> => (await rig.history.read('app', 'W-1')).map((event) => `${event.kind} by ${event.by}${'planner' in event ? `, planner ${event.planner}` : ''}`);
// The check that is due runs and ends with a blocker, which brings the next revision.
async function nextRound(rig: RevisionRig): Promise<void> {
  await delayPasses(rig);
  rig.clock.advance(5);
  await rig.check('W-1', ['blocker']);
  await rig.settle();
}

test('the planner\'s own choices, from the recorded writes to the save: a revision of the planner\'s text, in both modes, hands the last word on, so that the next round edits a free item again; after the page\'s write every item is refused and the revision hands on nothing, until the planner writes again', async (t) => {
  for (const first of ['targeted', 'ordinary'] as const) {
    const rig = await revisionRig(`targeted-choices-${first}`, { rounds: 3 }, { patch: { targeted: first === 'targeted' } });
    await takeSlot(rig);
    const text = await planned(rig, CHOICES);
    await rig.queue.add('app', 'W-1');
    rig.outcome = realRun(t, rig, first === 'targeted' ? choice('- One module.', '- Two modules.') : (target) => ({ task: `${target.task}\nSee README.md.\n` }));
    await nextRound(rig);
    const one = first === 'targeted' ? text.replace('One module', 'Two modules') : `${text}\nSee README.md.\n`;
    assert.deepEqual([await taskOf(rig), await wordsOf(rig)], [one, ['written by context_owner', 'revised by factory, planner true']], first);
    assert.deepEqual(rig.revises.map(({ target }) => [target.targeted, target.lastWord]), [first === 'targeted' ? [true, 'planner'] : [undefined, undefined]]);
    rig.patch = TARGETED;
    rig.outcome = realRun(t, rig, choice('- One test.', '- Two tests.'));
    await nextRound(rig);
    const two = one.replace('One test', 'Two tests');
    assert.deepEqual([await taskOf(rig), await roundsOf(rig), (await wordsOf(rig)).slice(1)], [two, [2, null], ['revised by factory, planner true', 'revised by factory, planner true']], first);

    // The page's text: the same edit is refused, an added line saves, and its event hands on nothing.
    const page = await writes(rig, 'you', planText('W-1', `${CHOICES}\n\n## Notes\n\nBy hand.`));
    await rig.settle();
    await nextRound(rig);
    assert.equal(rig.revises.at(-1)!.target.lastWord, 'other');
    assert.deepEqual([await taskOf(rig), (await rig.revisions.files.attempts(W1)).at(-1)!.error], [page, 'The revision\'s answer cannot be used: edit 1 drops, changes or moves a protected line of the Task (a decision, a quotation, an approval, a waiver or a grant).']);
    rig.outcome = realRun(t, rig, choice('By hand.', 'By hand.\nSee README.md.'));
    rig.clock.advance(REVISION_RETRY_MS);
    await rig.settle();
    assert.deepEqual([await taskOf(rig), (await wordsOf(rig)).slice(3)], [page.replace('By hand.', 'By hand.\nSee README.md.'), ['edited by you', 'revised by factory']]);
    rig.patch = { targeted: first === 'targeted' };
    rig.outcome = realRun(t, rig, first === 'targeted' ? choice('By hand.', 'By your hand.') : (target) => ({ task: `${target.task}More.\n` }));
    await nextRound(rig);
    assert.deepEqual([await roundsOf(rig), (await wordsOf(rig)).slice(4)], [[2, null], ['revised by factory', 'revised by factory']], first);

    rig.patch = TARGETED;
    const again = await planned(rig, `${CHOICES}\n\nAgain.`);
    await rig.settle();
    rig.outcome = realRun(t, rig, choice('- One test.', '- Two tests.'));
    await nextRound(rig);
    assert.deepEqual([await taskOf(rig), (await wordsOf(rig)).slice(6)], [again.replace('One test', 'Two tests'), ['written by context_owner', 'revised by factory, planner true']], first);
  }
});

test('targeted revision: a planner\'s text that the page changes and brings back while Codex runs drops the revision, and no round counts; where the last word was not the planner\'s such an edit changes nothing', async () => {
  for (const word of ['planner', 'other', 'unknown'] as const) {
    const rig = await revisionRig(`targeted-back-${word}`, { rounds: 3 }, { patch: TARGETED });
    await takeSlot(rig);
    const text = word === 'unknown' ? await rig.put('W-1', CHOICES) : await planned(rig, CHOICES);
    if (word === 'other') {
      await writes(rig, 'you', text);
    }
    await rig.queue.add('app', 'W-1');
    await rig.check('W-1', ['blocker']);
    const { release } = heldRevision(rig);
    await revisionsStarted(rig, 1);
    assert.equal(rig.revises[0]!.target.lastWord, word);
    await writes(rig, 'you', planText('W-1', 'Edited by hand.'));
    await writes(rig, 'you', text);
    release();
    if (word === 'planner') {
      // The next look begins anew, with the text that is now another's.
      await revisionsStarted(rig, 2);
      assert.equal(rig.revises[1]!.target.lastWord, 'other');
      assert.deepEqual([await taskOf(rig), await roundsOf(rig), (await rig.entry('W-1'))?.revision?.failures ?? 0, await wordsOf(rig)], [text, [0, null], 0, ['written by context_owner', 'edited by you', 'edited by you']]);
      assert.deepEqual([(await rig.revisions.files.attempts(W1)).map((attempt) => attempt.saved_sha256), await noteOf(rig), await rig.revisions.files.staged(W1)], [[null], undefined, undefined]);
      rig.revisions.close();
      release();
      await rig.revisions.idle();
    } else {
      await rig.settle();
      assert.deepEqual([await taskOf(rig), await roundsOf(rig), (await wordsOf(rig)).at(-1)], [text.replace(/\n$/, '\nHeld revision.\n'), [1, null], 'revised by factory'], word);
    }
  }
});

test('a stop between the write of the revised Task and its event, in both modes: recovery ends the round once and adds the event, with the planner\'s last word after its write and without it when the page wrote before the revision or after the stop', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  for (const targeted of [true, false]) {
    for (const page of ['never', 'before', 'after'] as const) {
      const what = `${targeted ? 'targeted' : 'ordinary'}, page ${page}`;
      const rig = await revisionRig(`targeted-event-${targeted}-${page}`, { rounds: 3 }, { patch: { targeted } });
      rig.outcome = answersWith(true, ['fixed']);
      await takeSlot(rig);
      const text = await planned(rig, CHOICES);
      if (page === 'before') {
        await writes(rig, 'you', text);
      }
      await rig.queue.add('app', 'W-1');
      await rig.check('W-1', ['blocker']);
      const { append } = rig.history;
      rig.history.append = async () => {
        rig.revisions.close();
        throw new Error('stopped');
      };
      await rig.revisions.wake();
      await rig.revisions.idle();
      const saved = text.replace(/\n$/, '\nEdited.\n');
      const before = page === 'before' ? ['written by context_owner', 'edited by you'] : ['written by context_owner'];
      assert.deepEqual([await taskOf(rig), (await roundsOf(rig))[0], (await rig.entry('W-1'))?.revision?.apply?.new_sha256, await wordsOf(rig)], [saved, 0, taskSha256(saved), before], what);
      rig.history.append = append;
      if (page === 'after') {
        await writes(rig, 'you', planText('W-1', 'Edited by hand.'));
        await writes(rig, 'you', saved);
        before.push('edited by you', 'edited by you');
      }
      for (let start = 0; start < 2; start += 1) {
        rig.restart();
        await rig.settle();
        assert.deepEqual([await taskOf(rig), await roundsOf(rig), rig.revises.length, await wordsOf(rig)], [saved, [1, null], 1, [...before, page === 'never' ? 'revised by factory, planner true' : 'revised by factory']], what);
      }
    }
  }
});

test('targeted revision: a nit that waits and a finding that is dropped hold nothing: the round counts, also with an unchanged text, and its check can be a follow-up', async () => {
  for (const [name, severities, results, edited] of [['nit', ['major', 'nit'], ['fixed', 'waits'], true], ['dropped', ['blocker', 'major'], ['dropped', 'dropped'], false]] as const) {
    const rig = await revisionRig(`targeted-${name}`, { rounds: 3 }, { patch: TARGETED });
    rig.outcome = answersWith(edited, [...results]);
    await takeSlot(rig);
    const text = await planned(rig);
    await rig.queue.add('app', 'W-1');
    await rig.check('W-1', [...severities]);
    await rig.settle();
    assert.equal((await taskOf(rig)) === text, !edited, name);
    const [attempt] = await rig.revisions.files.attempts(W1);
    assert.deepEqual([attempt!.answers!.map((item) => item.result), 'waits' in attempt!, 'waits' in (await noteOf(rig))!, (await noteOf(rig))!.allow_follow_up], [results, false, false, true], name);
    assert.deepEqual([await roundsOf(rig), await rig.row('W-1'), rig.asked], [[1, null], 'plan revised 1/3', []], name);
    await delayPasses(rig);
    assert.deepEqual(rig.runner.fulls, [false], name);
  }
});

test('targeted revision: the wait stands before the round cap, the bypass of force_majors and the advice on an approved plan, and behind a required approval', async () => {
  const rig = await revisionRig('targeted-order', { rounds: 1, force_majors: true }, { patch: TARGETED });
  rig.outcome = answersWith(true);
  await planned(rig);
  await rig.check('W-1', ['major', 'major']);
  await rig.queue.add('app', 'W-1');
  await rig.settle();
  const row = 'plan needs you: [major] ## Part 0: a decision is missing: Which one? (and 1 more)';
  const question = [
    'app/W-1: 2 findings of the plan check need a decision of yours. Change the plan, or start it anyway; an answer alone does not move it.',
    ...[0, 1].map((n) => `- [major] ## Part ${n}: Problem ${n}. A decision is missing. Why: Which one?`),
  ].join('\n');
  const stands = async (): Promise<void> => {
    await rig.settle();
    assert.deepEqual([await rig.row('W-1'), rig.asked.map((item) => item.text), rig.revises.length, (await rig.entry('W-1'))?.revision?.forced, rig.starts], [row, [question], 1, null, []]);
  };
  await stands();
  rig.clock.advance(5);
  await rig.check('W-1', ['major']);
  await stands();
  const sha256 = taskSha256(await taskOf(rig));
  await mkdir(join(rig.env.config, 'workflows'), { recursive: true });
  await writeFile(join(rig.env.config, 'workflows', 'app.yaml'), 'schema_version: 1\nextends: classic\nplanning:\n  approval: {mode: required}\n');
  const resolve = (name: string): Promise<Workspace> => resolveWorkspace(name, rig.env.config);
  const required = new RunQueue(rig.store, {} as Execution, rig.setup, rig.jobs, {
    resolve, planCheck: (workspace, ticket, entry) => rig.revisions.planCheck(workspace, ticket, entry), planApproval: queuePlanApproval(rig.history, resolve, () => rig.env.config),
  });
  const reason = async (): Promise<string | null | undefined> => (await required.view()).entries.find((entry) => entry.ticket === 'W-1')?.plan_reason;
  assert.equal(await reason(), 'plan approval required');
  await rig.history.appendLine('app', 'W-1', { kind: 'plan_approved', by: 'you', sha256 });
  assert.equal(await reason(), row);
  await stands();
});

test('targeted revision: no automatic start gets past a wait: a pending save delay, one due as the note is published, the sweep\'s retry, a watched landing and a recovered schedule are dropped, nothing of them stays, the row says the wait; a manual Check runs', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  const dropped = async (rig: RevisionRig, what: string): Promise<void> => {
    assert.deepEqual([rig.auto.isPending('app', 'W-1'), await rig.row('W-1')], [true, WAIT_ROW], what);
    await delayPasses(rig);
    assert.deepEqual([rig.runner.starts, rig.auto.isPending('app', 'W-1'), await savedChecks(rig), await rig.row('W-1')], [[], false, [], WAIT_ROW], what);
    await rig.settle();
    assert.deepEqual([rig.runner.starts, rig.auto.isPending('app', 'W-1'), rig.asked.length, rig.revises.length], [[], false, 1, 1], what);
  };
  // The watcher's own trigger for the saved text, as after a write.
  const rig = await waitingRig('targeted-due');
  await rig.auto.changed('app', 'W-1');
  assert.deepEqual(await savedChecks(rig), ['W-1.json']);
  await dropped(rig, 'save delay');
  // The same schedule after a restart.
  await rig.auto.changed('app', 'W-1');
  rig.restart();
  await rig.restartAuto();
  await dropped(rig, 'recovered');
  // The retry of a check that failed while the plan waits.
  const asked: unknown[] = [];
  const trigger = rig.auto.trigger.bind(rig.auto);
  rig.auto.trigger = (workspace, ticket, recheck, of) => {
    asked.push(recheck);
    trigger(workspace, ticket, recheck, of);
  };
  await rig.check('W-1', [], { failed: true });
  void rig.auto.start();
  for (let sweep = 0; sweep < 3 && asked.length === 0; sweep += 1) {
    rig.clock.advance(RETRY_AFTER_MS);
    await rig.auto.idle();
  }
  assert.deepEqual(asked, ['retry']);
  await dropped(rig, 'retry');
  // A manual Check is not held, and takes a pending automatic one with it.
  await rig.auto.changed('app', 'W-1');
  rig.runner.manual('app', 'W-1');
  assert.deepEqual([rig.runner.starts, rig.auto.isPending('app', 'W-1'), await rig.row('W-1')], [['manual app/W-1'], false, WAIT_ROW]);
  await rig.auto.close();

  // A schedule that was pending before the revision ended.
  const held = await revisionRig('targeted-due-held', { rounds: 3 }, { patch: TARGETED });
  const { release } = heldRevision(held);
  await takeSlot(held);
  await planned(held);
  await held.queue.add('app', 'W-1');
  await held.check('W-1', ['blocker']);
  await revisionsStarted(held, 1);
  held.auto.trigger('app', 'W-1');
  release(await answersWith(true)(held.revises[0]!.target));
  await held.revisions.idle();
  await dropped(held, 'pending at the publication');

  // A ticket that the plan watches lands while the plan waits.
  let state = 'running';
  const landing = await waitingRig('targeted-landing', { queue: (self) => ({
    reviseEntry: (workspace, ticket, work) => self.queue.reviseEntry(workspace, ticket, work), withTicket: (workspace, ticket, work) => self.queue.withTicket(workspace, ticket, work),
    revisionWaits: async () => ({ landsAfter: [], buildsOn: null }),
    dependencyLookup: { setup: { dependencyStates: async (refs) => refs.map((ref) => ({ ...ref, state: state as 'running' })), lastJobBase: async () => undefined }, fetchBase: async () => undefined },
  }) });
  const queue = await landing.store.read();
  await landing.store.write({ ...queue, entries: queue.entries.map((entry) => ({ ...entry, revision: { ...entry.revision!, recheck_after: [{ workspace: 'app', ticket: 'D-1' }] } })) });
  const before = (await noteOf(landing))!;
  assert.equal(await landing.row('W-1'), WAIT_ROW);
  state = 'merged';
  await landing.settle();
  await delayPasses(landing);
  assert.deepEqual([await noteOf(landing), landing.runner.starts, landing.auto.isPending('app', 'W-1'), await landing.row('W-1'), landing.asked.length], [before, [], false, WAIT_ROW, 1]);
  // Any ready full check after the note ends the wait. The landing then gets its own, as it does without a wait.
  await landing.check('W-1', []);
  await landing.settle();
  assert.deepEqual([landing.answered, (await noteOf(landing))?.reason, (await landing.entry('W-1'))?.revision?.recheck_after, await landing.row('W-1')], [['q1'], 'after_landing', [], 'plan being checked']);
  await delayPasses(landing);
  assert.deepEqual(landing.runner.fulls, [true]);
});

test('targeted revision: a queue file that cannot be read holds a due check only where a revision has left files', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  const rig = await waitingRig('targeted-queue-unreadable');
  await rig.put('U-1');
  const queue = await readFile(rig.store.path, 'utf8');
  await writeFile(rig.store.path, '{"version":');
  await rig.auto.changed('app', 'U-1');
  await rig.auto.changed('app', 'W-1');
  await delayPasses(rig);
  assert.deepEqual([rig.runner.starts, rig.auto.isPending('app', 'W-1')], [['auto app/U-1'], true]);
  await writeFile(rig.store.path, queue);
  await delayPasses(rig);
  assert.deepEqual([rig.runner.starts, rig.auto.isPending('app', 'W-1')], [['auto app/U-1'], false]);
});

test('targeted revision: a due start is for the text that the gate judged: a file that changes before its eligibility is read, or before the launch reads it, goes back to the gate, which drops the waiting text and starts any other', async () => {
  const other = planText('W-1', 'Edited by hand.');
  const third = planText('W-1', 'Edited by hand twice.');
  for (const place of ['eligibility', 'launch'] as const) {
    for (const [name, before, waits] of [['back', other, true], ['restored', undefined, true], ['on', other, false]] as const) {
      const what = `${name}, before ${place}`;
      if (before === undefined && place === 'launch') {
        continue; // Without a file no check gets as far as its launch.
      }
      const rig = await waitingRig(`targeted-changes-${place}-${name}`);
      const path = join(rig.repo, '.software-factory', 'W-1.md');
      const after = waits ? await taskOf(rig) : third;
      await (before === undefined ? rm(path) : writeFile(path, before));
      // No lock and no event: an editor writes the file, once.
      let changes = 0;
      const change = async (at: typeof place): Promise<void> => {
        if (at === place && (changes += 1) === 1) {
          await writeFile(path, after);
        }
      };
      const gate = rig.revisions.startGate.bind(rig.revisions);
      rig.revisions.startGate = (workspace, ticket, start) => gate(workspace, ticket, async (judged) => {
        await change('eligibility');
        await start(judged);
      });
      // TaskChecks' own launch, up to the point where it has taken its text.
      const launched: string[] = [];
      const checks = new TaskChecks({ stateDir: rig.env.state, resolve: (workspace: string) => resolveWorkspace(workspace, rig.env.config) } as unknown as TaskChecksOptions);
      const start = rig.runner.startAuto.bind(rig.runner);
      rig.runner.startAuto = async (workspace, ticket, signal, options) => {
        await change('launch');
        await assert.rejects(checks.startAuto(workspace, ticket, signal, { ...options, onRun: async (sha256) => {
          launched.push(sha256);
          throw new Error('The text is taken.');
        } }), (error: Error) => {
          if (error instanceof FactoryError) {
            throw error;
          }
          return error.message === 'The text is taken.';
        });
        return start(workspace, ticket, signal, options);
      };
      rig.auto.trigger('app', 'W-1');
      await delayPasses(rig);
      assert.deepEqual([launched, rig.runner.starts, rig.auto.isPending('app', 'W-1')], waits ? [[], [], false] : [[taskSha256(third)], ['auto app/W-1'], false], what);
      if (waits) {
        assert.equal(await rig.row('W-1'), WAIT_ROW, what);
      }
    }
  }
});

test('targeted revision: a look that began before a revision was published takes nothing of it: neither the stage and the intent of a write whose note failed, nor the published note', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  // The look stops at its first read of the question, before it reads the Task, or at its second, after it.
  for (const stopsAt of [1, 2]) {
    for (const noteFails of [true, false]) {
      const what = `stops at ${stopsAt}, ${noteFails ? 'the note fails' : 'the note is written'}`;
      const rig = await revisionRig(`targeted-stale-${stopsAt}-${noteFails}`, { rounds: 3 }, { patch: TARGETED });
      await takeSlot(rig);
      await planned(rig);
      await rig.queue.add('app', 'W-1');
      // A first round without a wait, so that the entry has a state of its own.
      rig.outcome = answersWith(true, ['fixed']);
      await rig.check('W-1', ['blocker']);
      await rig.settle();
      await delayPasses(rig);
      rig.clock.advance(5);
      const { release } = heldRevision(rig);
      await rig.check('W-1', ['blocker']);
      await revisionsStarted(rig, 2);
      const files = rig.revisions.files;
      const { question, writeBoundary } = files;
      let reads = 0;
      let reached = false;
      let goOn: () => void = () => {};
      const held = new Promise<void>((resolve) => (goOn = resolve));
      files.question = async (ref) => {
        if ((reads += 1) === stopsAt) {
          reached = true;
          await held;
        }
        return question(ref);
      };
      const look = rig.revisions.wake();
      await until(() => reached);
      if (noteFails) {
        files.writeBoundary = () => Promise.reject(new Error('The note cannot be written.'));
      }
      release(await answersWith(true)(rig.revises[1]!.target));
      await until(() => !rig.revisions.running);
      const saved = taskSha256(await taskOf(rig));
      goOn();
      await look;
      assert.notEqual(saved, rig.revises[1]!.target.textSha, what);
      assert.deepEqual([(await noteOf(rig))?.waits?.row, (await files.staged(W1))?.meta.new_sha256, (await rig.entry('W-1'))?.revision?.apply?.new_sha256], noteFails ? [undefined, saved, saved] : [WAIT_ROW, undefined, undefined], what);
      files.writeBoundary = writeBoundary;
      await rig.settle();
      await delayPasses(rig);
      assert.deepEqual([await rig.row('W-1'), await roundsOf(rig), rig.asked.length, rig.revises.length, rig.runner.fulls, rig.auto.isPending('app', 'W-1')], [WAIT_ROW, [2, null], 1, 2, [false], false], what);
    }
  }
});

test('targeted revision: an edit that the service saw ends the wait for good, also while the automatic checks are off, their settings cannot be read, the Task is a draft or a job is live: the old text written again does not wait, and a later wait asks again', async () => {
  const draft = planText('W-1', '## Status: waiting for the Context owner');
  const edited = planText('W-1', 'Edited by hand.');
  for (const how of ['off', 'invalid', 'draft', 'job'] as const) {
    const rig = await waitingRig(`targeted-edit-seen-${how}`);
    const path = join(rig.repo, '.software-factory', 'W-1.md');
    const text = await taskOf(rig);
    if (how === 'off' || how === 'invalid') {
      rig.gate = how;
      await rig.revisions.wake();
    } else if (how === 'job') {
      await rig.jobs.write(jobOf('app', 'W-1', 'paused'));
    }
    await writeFile(path, how === 'draft' ? draft : edited);
    await rig.revisions.wake();
    await rig.revisions.idle();
    assert.deepEqual([(await rig.entry('W-1'))?.revision, await noteOf(rig), await rig.revisions.files.question(W1), rig.answered], [null, undefined, undefined, ['q1']], how);
    await writeFile(path, text);
    rig.gate = 'on';
    await rm(join(rig.env.state, 'jobs', 'app', 'W-1'), { recursive: true, force: true });
    await rig.settle();
    assert.deepEqual([await noteOf(rig), await rig.row('W-1'), rig.asked.length, rig.revises.length], [undefined, 'plan not checked', 1, 1], how);
    await rig.check('W-1', ['blocker']);
    await rig.settle();
    assert.deepEqual([await roundsOf(rig), await rig.row('W-1'), rig.asked.length, rig.revises.length], [[1, null], WAIT_ROW, 2, 2], how);
  }
});

test('targeted revision: an ordinary check that is pending when a note stands runs in its turn although the text has a record, because that record does not answer the note: in full with the mode off, without the timer, and as a follow-up can be where the note allows one', async () => {
  // A start of the sweep, whose record is another one by now, too.
  for (const kind of [undefined, 'moved', 'retry'] as const) {
    const off = await waitingRig(`targeted-off-pending-${kind}`, { edited: false });
    if (kind === undefined) {
      await off.auto.changed('app', 'W-1');
    } else {
      off.auto.trigger('app', 'W-1', kind, { sha256: 'a'.repeat(64), started_at: off.now(), ended_at: off.now() });
    }
    off.patch = { targeted: false };
    await off.settle();
    await delayPasses(off);
    assert.deepEqual([off.runner.starts, off.runner.fulls, off.auto.isPending('app', 'W-1')], [['auto app/W-1'], [true], false], String(kind));
  }

  // The ticket left the queue and came back, so its wait does not count: its note asks for a check.
  const on = await waitingRig('targeted-on-pending', { edited: false });
  await on.auto.changed('app', 'W-1');
  await on.store.write({ ...(await on.store.read()), entries: [{ ...W1, queued_at: on.now() }] });
  await delayPasses(on);
  assert.deepEqual([on.runner.starts, on.runner.fulls, on.auto.isPending('app', 'W-1')], [['auto app/W-1'], [false], false]);
  // The follow-up answers the note, so an ordinary check of the same text has nothing to do.
  await on.check('W-1', [], { mode: 'follow_up' });
  await on.auto.idle();
  assert.notEqual(await noteOf(on), undefined);
  await on.auto.changed('app', 'W-1');
  await delayPasses(on);
  assert.deepEqual([on.runner.starts.length, on.auto.isPending('app', 'W-1')], [1, false]);
  // A failed one leaves the retry to the sweep.
  on.clock.advance(5);
  await on.check('W-1', [], { failed: true, mode: 'follow_up' });
  await on.auto.changed('app', 'W-1');
  await delayPasses(on);
  assert.deepEqual([on.runner.starts.length, on.auto.isPending('app', 'W-1')], [1, false]);
});

test('targeted revision: an ordinary check that was pending before the note is published gives its place to the awaited one: the text with its record gets one start, as a follow-up can be with the mode on and in full with it off', async () => {
  for (const on of [true, false]) {
    const rig = await revisionRig(`targeted-pending-first-${on}`, { rounds: 3 }, { patch: TARGETED });
    const { release } = heldRevision(rig);
    await takeSlot(rig);
    await planned(rig);
    await rig.queue.add('app', 'W-1');
    await rig.check('W-1', ['blocker']);
    await revisionsStarted(rig, 1);
    await rig.auto.changed('app', 'W-1');
    release(await answersWith(false, ['dropped'])(rig.revises[0]!.target));
    await rig.revisions.idle();
    assert.deepEqual([(await noteOf(rig))?.allow_follow_up, rig.runner.starts, rig.auto.isPending('app', 'W-1')], [true, [], true]);
    rig.patch = { targeted: on };
    await delayPasses(rig);
    await rig.settle();
    await delayPasses(rig);
    assert.deepEqual([rig.runner.starts, rig.runner.fulls, rig.auto.isPending('app', 'W-1')], [['auto app/W-1'], [!on], false], String(on));
  }
});

// W-1 queued with a blocker, whose first targeted revision fixed it in the text.
async function fixedRig(name: string, { extra = '', ...options }: { extra?: string } & NonNullable<Parameters<typeof revisionRig>[2]> = {}): Promise<RevisionRig> {
  const rig = await revisionRig(name, { rounds: 3 }, { patch: TARGETED, ...options });
  rig.outcome = answersWith(true, ['fixed']);
  await takeSlot(rig);
  await planned(rig, undefined, extra);
  await rig.queue.add('app', 'W-1');
  await rig.check('W-1', ['blocker']);
  await rig.settle();
  assert.deepEqual([await noteOf(rig), await rig.row('W-1'), rig.auto.isPending('app', 'W-1')], [{ text_sha256: taskSha256(await taskOf(rig)), at: rig.now(), reason: 'after_revision', allow_follow_up: true }, 'plan revised 1/3', true]);
  return rig;
}

test('targeted revision: the settings at the launch decide whether the awaited check can be a follow-up, and those at its end whether a follow-up answers the note', async () => {
  for (const back of [true, false]) {
    const rig = await fixedRig(`targeted-launch-${back}`);
    const note = await noteOf(rig);
    rig.patch = { targeted: false };
    await rig.settle();
    rig.patch = { targeted: back };
    await rig.settle();
    assert.deepEqual([await noteOf(rig), rig.auto.isPending('app', 'W-1')], [note, true]);
    await delayPasses(rig);
    assert.deepEqual(rig.runner.fulls, [!back], String(back));
  }

  // Off while the follow-up runs: its result leaves the note, which gets one full check.
  const rig = await fixedRig('targeted-off-running');
  const note = await noteOf(rig);
  await delayPasses(rig);
  rig.patch = { targeted: false };
  rig.clock.advance(5);
  await rig.check('W-1', [], { mode: 'follow_up' });
  await rig.settle();
  assert.deepEqual([await noteOf(rig), await rig.row('W-1'), rig.auto.isPending('app', 'W-1')], [note, 'plan revised 1/3', true]);
  await delayPasses(rig);
  assert.deepEqual(rig.runner.fulls, [false, true]);
  await rig.check('W-1', []);
  await rig.settle();
  await delayPasses(rig);
  assert.deepEqual([await noteOf(rig), await rig.row('W-1'), rig.runner.fulls.length], [undefined, null, 2]);
});

test('targeted revision: the result of the follow-up goes on as that of a full check: ready lets the plan start, not ready gets the next revision', async () => {
  const ready = await fixedRig('targeted-follow-up-ready');
  await delayPasses(ready);
  ready.clock.advance(5);
  await ready.check('W-1', [], { mode: 'follow_up' });
  await ready.jobs.write(jobOf('app', 'BUSY-1', TERMINAL_STATES[0]!));
  await ready.settle();
  assert.deepEqual([await noteOf(ready), ready.starts, ready.revises.length], [undefined, ['app/W-1'], 1]);

  const again = await fixedRig('targeted-follow-up-not-ready');
  await delayPasses(again);
  again.clock.advance(5);
  await again.check('W-1', ['blocker'], { mode: 'follow_up' });
  await again.settle();
  assert.deepEqual([again.revises.length, await roundsOf(again), await again.row('W-1'), again.auto.isPending('app', 'W-1')], [2, [2, null], 'plan revised 2/3', true]);
});

test('targeted revision: with one slot the awaited check starts before an ordinary one that was due earlier, as a follow-up can be, also for a Task that needs no ordinary check', async () => {
  const rig = await revisionRig('targeted-priority', { rounds: 3 }, { patch: TARGETED, parallel: 1 });
  rig.outcome = answersWith(true, ['fixed']);
  await takeSlot(rig);
  const text = await planned(rig, undefined, 'scope: [README.md]\n');
  assert.equal(checkNeed(text, 'app').needed, false);
  await rig.queue.add('app', 'W-1');
  await rig.check('W-1', ['blocker']);
  await rig.put('O-1');
  rig.runner.manual('app', 'M-1');
  rig.auto.trigger('app', 'O-1');
  await delayPasses(rig);
  await rig.settle();
  await delayPasses(rig);
  assert.deepEqual([rig.runner.starts, rig.auto.isPending('app', 'O-1'), rig.auto.isPending('app', 'W-1')], [['manual app/M-1'], true, true]);
  await rig.runner.end('app', 'M-1');
  await rig.auto.idle();
  assert.deepEqual([rig.runner.starts, rig.runner.fulls], [['manual app/M-1', 'auto app/W-1'], [false]]);
  await rig.check('W-1', [], { mode: 'follow_up' });
  await rig.auto.idle();
  assert.deepEqual(rig.runner.starts, ['manual app/M-1', 'auto app/W-1', 'auto app/O-1']);
});

test('targeted revision: with one slot an ordinary start that was pending already comes before an ordinary one that was due earlier once a note awaits its check: after a wait that ended with the mode, in full, and where the note allows a follow-up', async () => {
  for (const mode of ['off', 'on'] as const) {
    const rig = await waitingRig(`targeted-promoted-${mode}`, { edited: false, parallel: 1 });
    await rig.put('O-1');
    rig.runner.manual('app', 'M-1');
    rig.auto.trigger('app', 'O-1');
    await delayPasses(rig);
    // The start of W-1 is due behind O-1 while the wait holds its text.
    await rig.auto.changed('app', 'W-1');
    await delayPasses(rig);
    assert.deepEqual([rig.runner.starts, rig.auto.isPending('app', 'O-1'), rig.auto.isPending('app', 'W-1')], [['manual app/M-1'], true, true], mode);
    if (mode === 'off') {
      rig.patch = { targeted: false };
    } else {
      // The ticket left the queue and came back, so its wait does not count.
      await rig.store.write({ ...(await rig.store.read()), entries: [{ ...W1, queued_at: rig.now() }] });
    }
    await rig.runner.end('app', 'M-1');
    await rig.auto.idle();
    assert.deepEqual([rig.runner.starts, rig.runner.fulls, rig.auto.isPending('app', 'O-1')], [['manual app/M-1', 'auto app/W-1'], [mode === 'off'], true], mode);
    rig.clock.advance(5);
    await rig.check('W-1', [], { mode: mode === 'off' ? 'full' : 'follow_up' });
    await rig.auto.idle();
    assert.deepEqual(rig.runner.starts, ['manual app/M-1', 'auto app/W-1', 'auto app/O-1'], mode);
  }
});

test('targeted revision: off while a follow-up runs and on again before its replacement starts: the replacement is dropped, whether or not a look has removed the answered note by then, and the plan goes on with the follow-up', async () => {
  for (const looked of [false, true]) {
    for (const verdict of ['ready', 'not ready'] as const) {
      const what = `${verdict}, ${looked ? 'the note is gone' : 'the note stands'}`;
      const rig = await fixedRig(`targeted-back-on-${verdict.replace(' ', '-')}-${looked}`);
      const note = await noteOf(rig);
      await delayPasses(rig);
      rig.patch = { targeted: false };
      rig.clock.advance(5);
      const followUp = await rig.check('W-1', verdict === 'ready' ? [] : ['blocker'], { mode: 'follow_up' });
      await rig.settle();
      assert.deepEqual([await noteOf(rig), rig.auto.isPending('app', 'W-1')], [note, true], what);
      await rig.jobs.write(jobOf('app', 'BUSY-1', TERMINAL_STATES[0]!));
      rig.patch = TARGETED;
      if (looked) {
        await rig.settle();
      }
      assert.deepEqual([await noteOf(rig), rig.auto.isPending('app', 'W-1'), rig.starts, rig.revises.length], [looked ? undefined : note, true, [], 1], what);
      // Nothing but the drop itself brings the next look of the queue and of the revisions.
      await delayPasses(rig);
      await rig.queue.idle();
      await rig.revisions.idle();
      assert.deepEqual([rig.runner.fulls, rig.starts, rig.revises.length], [[false], verdict === 'ready' ? ['app/W-1'] : [], verdict === 'ready' ? 1 : 2], what);
      assert.deepEqual(await rig.runner.store.read('app', 'W-1', followUp.sha256), followUp, what);
      if (verdict === 'ready') {
        assert.deepEqual([rig.auto.isPending('app', 'W-1'), await noteOf(rig)], [false, undefined], what);
      } else {
        assert.deepEqual([await roundsOf(rig), await rig.row('W-1')], [[2, null], 'plan revised 2/3'], what);
      }
    }
  }
});

test('targeted revision: a pending replacement that is dropped because the checks are off or their settings invalid, after a look has removed the note that the ready follow-up answered, lets the plan start', async () => {
  for (const kind of ['off', 'invalid'] as const) {
    const rig = await fixedRig(`targeted-gone-${kind}`);
    await delayPasses(rig);
    rig.patch = { targeted: false };
    rig.clock.advance(5);
    await rig.check('W-1', [], { mode: 'follow_up' });
    await rig.settle();
    await rig.jobs.write(jobOf('app', 'BUSY-1', TERMINAL_STATES[0]!));
    rig.patch = TARGETED;
    await rig.settle();
    assert.deepEqual([await noteOf(rig), rig.auto.isPending('app', 'W-1'), rig.starts], [undefined, true, []], kind);
    rig.gate = kind;
    // Nothing but the drop itself brings the next look of the queue.
    await delayPasses(rig);
    await rig.queue.idle();
    assert.deepEqual([rig.starts, rig.runner.fulls, rig.auto.isPending('app', 'W-1')], [['app/W-1'], [false], false], kind);
  }
});

test('targeted revision: on again while the full replacement of a follow-up runs: the note stays until that check ends, so its failure is retried also for a Task that needs no ordinary check', async () => {
  const rig = await fixedRig('targeted-back-on-running', { extra: 'scope: [README.md]\n' });
  assert.equal(checkNeed(await taskOf(rig), 'app').needed, false);
  const note = await noteOf(rig);
  await delayPasses(rig);
  rig.patch = { targeted: false };
  rig.clock.advance(5);
  await rig.check('W-1', [], { mode: 'follow_up' });
  await rig.settle();
  await delayPasses(rig);
  rig.patch = TARGETED;
  await rig.settle();
  assert.deepEqual([rig.runner.fulls, await noteOf(rig)], [[false, true], note]);
  rig.clock.advance(5);
  await rig.check('W-1', [], { failed: true });
  await rig.settle();
  assert.deepEqual([await noteOf(rig), rig.auto.isPending('app', 'W-1')], [note, false]);
  void rig.auto.start();
  for (let sweep = 0; sweep < 5 && rig.runner.fulls.length < 3; sweep += 1) {
    rig.clock.advance(RETRY_AFTER_MS);
    await rig.auto.idle();
    await delayPasses(rig);
  }
  assert.equal(rig.runner.fulls.length, 3);
  rig.clock.advance(5);
  await rig.check('W-1', []);
  await rig.settle();
  assert.deepEqual([await noteOf(rig), await rig.row('W-1')], [undefined, null]);
  await rig.auto.close();
});

test('targeted revision: a due check that is cancelled while the scheduler reads the notes does not start, and the other due check does', async () => {
  const rig = await waitingRig('targeted-cancel-choosing', { edited: false, parallel: 1 });
  await rig.put('O-1');
  rig.runner.manual('app', 'M-1');
  rig.auto.trigger('app', 'W-1');
  rig.auto.trigger('app', 'O-1');
  await delayPasses(rig);
  rig.patch = { targeted: false };
  const { unanswered } = rig.revisions;
  rig.revisions.unanswered = async (...args) => {
    const awaited = await unanswered(...args);
    if (args[1] === 'W-1') {
      queueMicrotask(() => rig.auto.cancel('app', 'W-1'));
    }
    return awaited;
  };
  await rig.runner.end('app', 'M-1');
  await rig.auto.idle();
  assert.deepEqual([rig.runner.starts, rig.auto.isPending('app', 'W-1'), rig.auto.isPending('app', 'O-1')], [['manual app/M-1', 'auto app/O-1'], false, false]);
});

test('targeted revision: a restart between the write of the Task and its note: a readable attempt with answers allows a follow-up, without one or with answers that are no list the check is full; a note that is there keeps its time', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  for (const [what, lose, full] of [
    ['kept', undefined, false], ['no answers in it', { answers: [] }, false], ['answers that are no list', { answers: { 0: 'fixed' } }, true], ['without answers', { answers: undefined }, true], ['unreadable', { at: 7 }, true], ['gone', 'gone', true],
  ] as const) {
    const rig = await revisionRig(`targeted-note-lost-${what.replaceAll(' ', '-')}`, { rounds: 3 }, { patch: TARGETED });
    rig.outcome = answersWith(true, ['fixed']);
    await takeSlot(rig);
    await planned(rig);
    await rig.queue.add('app', 'W-1');
    await rig.check('W-1', ['blocker']);
    rig.revisions.files.writeBoundary =() => Promise.reject(new Error('The note cannot be written.'));
    await rig.settle();
    const path = join(rig.env.state, 'checks', 'app', 'W-1', (await rig.revisions.files.staged(W1))!.meta.attempt);
    assert.equal(await noteOf(rig), undefined, what);
    if (lose === 'gone') {
      await rm(path);
    } else if (lose !== undefined) {
      await writeFile(path, JSON.stringify({ ...(JSON.parse(await readFile(path, 'utf8')) as object), ...lose }));
    }
    rig.clock.advance(100);
    const at = rig.now();
    rig.restart();
    await rig.restartAuto();
    await rig.settle();
    const note = { text_sha256: taskSha256(await taskOf(rig)), at, reason: 'after_revision', ...(full ? {} : { allow_follow_up: true }) };
    assert.deepEqual([await noteOf(rig), await roundsOf(rig), rig.revises.length], [note, [1, null], 1], what);
    // The next restart comes after the note.
    rig.clock.advance(100);
    rig.restart();
    await rig.restartAuto();
    await rig.settle();
    assert.deepEqual([await noteOf(rig), await roundsOf(rig)], [note, [1, null]], what);
    await delayPasses(rig);
    assert.deepEqual(rig.runner.fulls, [full], what);
  }
  // The note is there and the round is not saved: recovery keeps the note as it stands.
  let failing = true;
  const rig = await revisionRig('targeted-note-kept', { rounds: 3 }, { patch: TARGETED, queue: failingSaves((revision) => failing && revision?.apply === null && revision.rounds === 1) });
  rig.outcome = answersWith(true, ['fixed']);
  await takeSlot(rig);
  await planned(rig);
  await rig.queue.add('app', 'W-1');
  await rig.check('W-1', ['blocker']);
  await rig.settle();
  const note = await noteOf(rig);
  assert.deepEqual([note?.allow_follow_up,(await roundsOf(rig))[0]], [true, 0]);
  failing = false;
  rig.clock.advance(5_000);
  rig.restart();
  await rig.restartAuto();
  await rig.settle();
  assert.deepEqual([await noteOf(rig), await roundsOf(rig)], [note, [1, null]]);
  await delayPasses(rig);
  assert.deepEqual(rig.runner.fulls, [false]);
});

// The rig's clock stands an hour behind the real one, which dates the checks that really run.
interface RealChecks {
  rig: RevisionRig;
  checks: TaskChecks;
  // The delay of the scheduled check passes; the fake Claude gives it the output. Returns its record.
  next(output: unknown): Promise<CheckRecord | undefined>;
}

const OWN_ENV = (['HOME', 'PATH', 'TMPDIR'] as const).map((key) => [key, process.env[key]] as const);
const LINES = Array.from({ length: 92 }, (_item, index) => `line ${index + 1}`);
const FULL_OUTPUT = { paraphrase: 'p', findings: [], files: [], verdict: 'ready' };
const followUpOutput = (status: 'resolved' | 'open'): Record<string, unknown> => ({ ...FULL_OUTPUT, previous: [{ id: 'F1', status, note: 'Looked at again.' }] });

// W-1 of a hundred lines with the not ready check of the same reader at the base, revised once: a
// targeted revision through its real run, or an ordinary one, changes the first lines. The automatic
// checks are those of TaskChecks, with the fake Claude as their reader.
async function realFollowUps(t: TestContext, name: string, options: { changes?: number; targeted?: boolean; extra?: Record<string, string>; previous?: Partial<CheckRecord>; before?: Partial<CheckRecord> } = {}): Promise<RealChecks> {
  const { changes = 5, targeted = true, extra = {}, previous = {}, before } = options;
  const rig = await revisionRig(name, { rounds: 3 }, { patch: { targeted } });
  rig.clock.now = Date.now() - 60 * MINUTE - T0;
  const given: NodeJS.ProcessEnv = { ...processEnv(rig.env), SF_REVIEW_MODEL: 'fake-checker', ...extra };
  const edited = LINES.slice(0, changes);
  rig.outcome = realRun(t, rig, (target) => (target.targeted !== true ? { task: edited.reduce((task, line) => task.replace(`\n${line}\n`, `\nchanged ${line}\n`), target.task) } : {
    edits: edited.map((line) => ({ findings: [1], old: line, new: `changed ${line}` })), scope_add: [], scope_remove: [],
    answers: [{ finding: 1, result: changes === 0 ? 'dropped' : 'fixed', reason: 'It says which.', line: null }],
  }));
  // The sessions of this process are those of the rig.
  t.after(() => {
    for (const [key, value] of OWN_ENV) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });
  for (const [key] of OWN_ENV) {
    process.env[key] = given[key];
  }
  const checks = new TaskChecks({ ...checkSettings(loadConfig(given), rig.env.config), resolve: (workspace) => resolveWorkspace(workspace, rig.env.config) });
  let ended: Promise<CheckRecord | undefined> | undefined;
  // The rig's automatic checks observe its own runner.
  checks.observe({ manualStart: (workspace, ticket) => rig.auto.cancel(workspace, ticket) });
  rig.runner.isRunning = (workspace, ticket) => checks.isRunning(workspace, ticket);
  rig.runner.runningCount = () => checks.runningCount();
  rig.runner.startAuto = async (...args) => {
    rig.runner.fulls.push(args[3]?.full === true);
    const started = await checks.startAuto(...args);
    ended = started.ended;
    return started;
  };
  await takeSlot(rig);
  const text = await planned(rig, LINES.join('\n'));
  const record = { ...(await rig.check('W-1', ['major'])), commit: execFileSync('git', ['rev-parse', 'main'], { cwd: rig.repo, encoding: 'utf8' }).trim(), ...previous };
  await rig.runner.store.write(record, text);
  if (before !== undefined) {
    const older = `${text}older\n`;
    const at = new Date(Date.parse(record.ended_at) - MINUTE).toISOString();
    await rig.runner.store.write({ ...record, sha256: taskSha256(older), started_at: at, ended_at: at, ...before }, older);
  }
  await rig.queue.add('app', 'W-1');
  await rig.settle();
  assert.deepEqual([rig.revises.length, (await rig.revisions.files.attempts(W1))[0]?.error, (await taskOf(rig)) === text, await rig.row('W-1')], [1, null, changes === 0, 'plan revised 1/3'], name);
  return {
    rig, checks,
    next: async (output) => {
      await reviewScript(rig.env, [output]);
      ended = undefined;
      await delayPasses(rig);
      const done = await ended;
      await rig.auto.idle();
      return done;
    },
  };
}

test('targeted revision, with real checks: a tenth of the lines changed after the same reader\'s own not ready finding gives a follow-up; ready releases the hold, not ready brings the next revision', async (t) => {
  const ready = await realFollowUps(t, 'follow-up-real-ready');
  const first = await ready.next({ output: followUpOutput('resolved') });
  assert.deepEqual([first?.status, first?.mode, first?.output?.verdict, ready.rig.runner.fulls], ['checked', 'follow_up', 'ready', [false]], first?.error ?? undefined);
  await ready.rig.settle();
  assert.deepEqual([await noteOf(ready.rig), await ready.rig.row('W-1'), ready.rig.revises.length], [undefined, null, 1]);

  const again = await realFollowUps(t, 'follow-up-real-not-ready');
  const open = await again.next({ output: followUpOutput('open') });
  assert.deepEqual([open?.mode, open?.output?.verdict, open?.output?.findings.length], ['follow_up', 'not_ready', 1], open?.error ?? undefined);
  again.rig.outcome = answersWith(true, ['fixed']);
  await again.rig.settle();
  assert.deepEqual([again.rig.revises.length, await roundsOf(again.rig), await again.rig.row('W-1')], [2, [2, null], 'plan revised 2/3']);
});

test('the check after a revision, with real checks, is full after more than 40% of changes, after two follow-ups in a row, with SF_TASK_CHECK_FOLLOW_UP off, after another reader\'s check, with an unchanged text, after an ordinary revision and with the targeted mode off; it answers the note', async (t) => {
  const cases: Array<[name: string, options: Parameters<typeof realFollowUps>[2], forced: boolean, prepare?: (rig: RevisionRig) => void]> = [
    ['many-changes', { changes: 21 }, false],
    ['two-follow-ups', { previous: { mode: 'follow_up' }, before: { mode: 'follow_up' } }, false],
    ['follow-up-switch-off', { extra: { SF_TASK_CHECK_FOLLOW_UP: 'off' } }, false],
    ['other-reader', { previous: { executor: 'codex' } }, false],
    ['unchanged', { changes: 0 }, false],
    ['ordinary', { targeted: false }, true],
    ['ordinary-mode-on', { targeted: false }, true, (rig) => (rig.patch = TARGETED)],
    ['mode-off', {}, true, (rig) => (rig.patch = { targeted: false })],
  ];
  for (const [name, options, forced, prepare] of cases) {
    const { rig, next } = await realFollowUps(t, `follow-up-real-${name}`, options);
    prepare?.(rig);
    const record = await next({ output: FULL_OUTPUT });
    assert.deepEqual([record?.status, record?.mode, record?.output?.verdict, rig.runner.fulls], ['checked', 'full', 'ready', [forced]], `${name}: ${record?.error}`);
    await rig.settle();
    assert.deepEqual([await noteOf(rig), await rig.row('W-1')], [undefined, null], name);
  }
});

test('targeted revision, with real checks: a follow-up that fails is retried by the sweep in full, and the user\'s own Check is full', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  const { rig, checks, next } = await realFollowUps(t, 'follow-up-real-retry');
  const note = await noteOf(rig);
  const failed = await next({ subtype: 'error_max_turns', errors: ['turn limit reached'] });
  assert.deepEqual([failed?.status, failed?.mode], ['failed', 'follow_up']);
  await rig.settle();
  assert.deepEqual([await noteOf(rig), rig.auto.isPending('app', 'W-1'), rig.revises.length], [note, false, 1]);
  // The clock of the rig passes the real end of the check, and with it the time of a retry.
  void rig.auto.start();
  for (let sweep = 0; sweep < 5 && !rig.auto.isPending('app', 'W-1'); sweep += 1) {
    rig.clock.advance(30 * MINUTE);
    await rig.auto.idle();
  }
  assert.equal(rig.auto.isPending('app', 'W-1'), true);
  const retried = await next({ output: FULL_OUTPUT });
  assert.deepEqual([retried?.status, retried?.mode, retried?.output?.verdict], ['checked', 'full', 'ready'], retried?.error ?? undefined);
  await rig.settle();
  assert.deepEqual([await noteOf(rig), await rig.row('W-1')], [undefined, null]);
  await rig.auto.close();

  const own = await realFollowUps(t, 'follow-up-real-own');
  await reviewScript(own.rig.env, [{ output: FULL_OUTPUT }]);
  await own.checks.start('app', 'W-1');
  await until(() => !own.checks.isRunning('app', 'W-1'));
  const manual = await own.checks.store.read('app', 'W-1', taskSha256(await taskOf(own.rig)));
  assert.deepEqual([manual?.status, manual?.mode, manual?.output?.verdict], ['checked', 'full', 'ready'], manual?.error ?? undefined);
  await own.rig.settle();
  assert.deepEqual([await noteOf(own.rig), await own.rig.row('W-1')], [undefined, null]);
  assert.equal(checks.runningCount(), 0);
});

test('targeted revision: an earlier ready check, one that started with the note, a failed and a not ready one leave the wait; a ready full check after it, an edit, Start anyway and leaving the queue end it and close its question', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  const rig = await waitingRig('targeted-ends');
  const note = (await noteOf(rig))!;
  const waits = async (what: string): Promise<void> => {
    await rig.settle();
    assert.deepEqual([await rig.row('W-1'), await noteOf(rig), rig.asked.length, rig.answered, rig.revises.length, rig.runner.starts, rig.auto.isPending('app', 'W-1')], [WAIT_ROW, note, 1, [], 1, [], false], what);
  };
  const ready = await rig.check('W-1', []);
  for (const [what, record] of [
    ['earlier', { ...ready, started_at: new Date(Date.parse(note.at) - 1).toISOString() }], ['with the note', { ...ready, started_at: note.at }], ['a follow-up', { ...ready, mode: 'follow_up' as const }],
  ] as const) {
    await rig.runner.store.write(record);
    await waits(what);
  }
  await rig.check('W-1', [], { failed: true });
  await waits('failed');
  await rig.check('W-1', ['major']);
  await waits('not ready');
  // The manual Check runs in full, and its ready result lets the plan go on. No automatic one follows.
  await rig.auto.changed('app', 'W-1');
  rig.runner.manual('app', 'W-1');
  await rig.settle();
  assert.equal(await rig.row('W-1'), WAIT_ROW);
  await rig.check('W-1', []);
  await rig.settle();
  assert.deepEqual([await rig.row('W-1'), await noteOf(rig), await rig.revisions.files.question(W1), rig.answered], [null, undefined, undefined, ['q1']]);
  await delayPasses(rig);
  assert.deepEqual([rig.runner.starts, rig.auto.isPending('app', 'W-1')], [['manual app/W-1'], false]);
  await rig.jobs.write(jobOf('app', 'BUSY-1', TERMINAL_STATES[0]!));
  await rig.settle();
  assert.deepEqual(rig.starts, ['app/W-1']);

  const edit = await waitingRig('targeted-ends-edit');
  await edit.put('W-1', 'Edited by hand.');
  await edit.auto.changed('app', 'W-1');
  await edit.settle();
  assert.deepEqual([edit.answered, (await edit.entry('W-1'))?.revision, await noteOf(edit), await edit.row('W-1')], [['q1'], null, undefined, 'plan being checked']);
  await delayPasses(edit);
  assert.deepEqual(edit.runner.starts, ['auto app/W-1']);

  for (const end of ['force', 'remove'] as const) {
    const left = await waitingRig(`targeted-ends-${end}`);
    await left.queue[end]('app', 'W-1');
    await left.settle();
    assert.deepEqual([left.answered, existsSync(left.revisions.files.dir('app', 'W-1')), left.runner.starts], [['q1'], false, []], end);
    await left.jobs.write(jobOf('app', 'BUSY-1', TERMINAL_STATES[0]!));
    await left.settle();
    assert.deepEqual(left.starts, end === 'force' ? ['app/W-1'] : [], end);
  }
});

test('targeted revision: with the mode, the revisions or the automatic checks off the note counts as one without a wait: one full check by itself where the checks are on, else the user\'s own, and its answer removes the note; on again before that, the plan waits again and asks nothing twice', async () => {
  const switches: Array<[name: string, off: (rig: RevisionRig) => void, on: (rig: RevisionRig) => void, checks: boolean]> = [
    ['mode', (rig) => (rig.patch = { targeted: false }), (rig) => (rig.patch = TARGETED), true],
    ['omitted', (rig) => (rig.patch = undefined), (rig) => (rig.patch = TARGETED), true],
    ['revisions', (rig) => (rig.patch = { ...TARGETED, enabled: false }), (rig) => (rig.patch = TARGETED), true],
    ['workspace', (rig) => (rig.gate = 'off'), (rig) => (rig.gate = 'on'), false],
    // As sf serve, which looks once at its start.
    ['factory', (rig) => { rig.machine = false; void rig.restart().wake(); }, (rig) => { rig.machine = true; void rig.restart().wake(); }, false],
  ];
  const looksAgain = async (rig: RevisionRig): Promise<void> => {
    // The settings change without an event: only the timer brings the next look.
    rig.clock.advance(REVISION_WATCH_MS);
    await rig.revisions.idle();
    await rig.queue.idle();
    await rig.auto.idle();
  };
  for (const [name, off, on, checks] of switches) {
    const rig = await waitingRig(`targeted-off-${name}`);
    off(rig);
    await looksAgain(rig);
    assert.deepEqual([rig.answered, rig.auto.isPending('app', 'W-1')], [['q1'], checks], name);
    assert.ok(['plan being checked', 'plan revised 1/3'].includes((await rig.row('W-1'))!), name);
    // On again before the check is due: the wait is back, without a second question.
    on(rig);
    await looksAgain(rig);
    assert.deepEqual([await rig.row('W-1'), rig.asked.length, rig.runner.starts, rig.auto.isPending('app', 'W-1')], [WAIT_ROW, 1, [], false], name);
    off(rig);
    await looksAgain(rig);
    await delayPasses(rig);
    await looksAgain(rig);
    await delayPasses(rig);
    assert.deepEqual(rig.runner.starts, checks ? ['auto app/W-1'] : [], name);
    assert.deepEqual(rig.runner.fulls, checks ? [true] : [], name);
    if (!checks) {
      rig.runner.manual('app', 'W-1');
    }
    await rig.check('W-1', ['blocker']);
    await rig.settle();
    // Where the revisions act at once, the note there is of the next, ordinary one.
    assert.equal((await noteOf(rig))?.waits, undefined, name);
    assert.equal(rig.revises.length, name === 'mode' || name === 'omitted' ? 2 : 1, name);
    // The answered note is gone, so switching on again revises and does not wait for the old decision.
    if (rig.revises.length === 1) {
      assert.equal(await rig.row('W-1'), 'plan not ready: 1 blocker, 0 major', name);
      on(rig);
      await rig.settle();
      assert.equal(rig.revises.length, 2, name);
    }
  }
});

test('targeted revision: one question for a text: a restart between the ask and its saved number or mark, a refused ask, a question of another kind before and after, a switch and the coordinator\'s answer ask nothing twice', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  const marks = async (rig: RevisionRig): Promise<unknown[]> => [(await rig.revisions.files.question(W1))?.id, await rig.entry('W-1').then((entry) => [entry?.revision?.question_id, entry?.revision?.asked_text_sha256])];
  const unmark = async (rig: RevisionRig, id: string | null): Promise<void> => {
    const intent = (await rig.revisions.files.question(W1))!;
    await rig.revisions.files.writeQuestion(W1, { ...intent, id });
    const queue = await rig.store.read();
    await rig.store.write({ ...queue, entries: queue.entries.map((entry) => {
      const { asked_text_sha256: _asked, ...revision } = entry.revision!;
      return { ...entry, revision: { ...revision, question_id: null } };
    }) });
  };
  for (const id of [null, 'q1']) {
    const rig = await waitingRig(`targeted-ask-${id}`);
    const sha256 = taskSha256(await taskOf(rig));
    assert.deepEqual(await marks(rig), ['q1', ['q1', sha256]]);
    await unmark(rig, id);
    rig.restart();
    await rig.settle();
    assert.deepEqual([await marks(rig), rig.asked.length, rig.answered], [['q1', ['q1', sha256]], 1, []]);
    // The same cut, with the mode off at the next look: the question is closed, and stays asked.
    await unmark(rig, id);
    rig.patch = { targeted: false };
    rig.restart();
    await rig.settle();
    assert.deepEqual([await marks(rig), rig.asked.length, rig.answered], [[undefined, ['q1', sha256]], 1, ['q1']]);
    rig.patch = TARGETED;
    rig.restart();
    await rig.settle();
    assert.deepEqual([await rig.row('W-1'), rig.asked.length, rig.answered], [WAIT_ROW, 1, ['q1']]);
  }

  // The sandbox's question about the same text has the slot: it is closed before this one is asked.
  const rig = await revisionRig('targeted-ask-kinds', { rounds: 1 }, { patch: TARGETED });
  rig.outcome = answersWith(false);
  rig.sandbox = 'SF_SANDBOX is off.';
  await takeSlot(rig);
  await planned(rig);
  await rig.queue.add('app', 'W-1');
  await rig.check('W-1', ['blocker']);
  await rig.settle();
  assert.match(rig.asked[0]!.text, /needs the sandbox/);
  rig.sandbox = undefined;
  rig.refuseAsk = true;
  rig.clock.advance(5); // Questions are recovered by their time.
  await rig.settle();
  assert.deepEqual([rig.answered, rig.asked.length, await rig.row('W-1')], [['q1'], 1, WAIT_ROW]);
  rig.refuseAsk = false;
  rig.clock.advance(REVISION_WATCH_MS);
  await rig.settle();
  assert.deepEqual(rig.asked.map((item) => item.text).slice(1), [WAIT_QUESTION]);
  // With the mode off its check is not ready at the cap: the question about the blockers takes the slot.
  rig.patch = { targeted: false };
  rig.clock.advance(5);
  await rig.check('W-1', ['blocker']);
  await rig.settle();
  assert.deepEqual([rig.answered, rig.asked.length, (await rig.revisions.files.question(W1))?.reason], [['q1', 'q2'], 3, 'blockers']);
  // More rounds and the mode on: the second unchanged revision waits again, and the text was asked about.
  rig.patch = { ...TARGETED, rounds: 3 };
  await rig.settle();
  assert.deepEqual([rig.revises.length, await rig.row('W-1'), rig.asked.length], [2, WAIT_ROW, 3]);
  rig.restart();
  await rig.settle();
  assert.deepEqual([await rig.row('W-1'), rig.asked.length, rig.auto.isPending('app', 'W-1')], [WAIT_ROW, 3, false]);
});

test('targeted revision: a ticket that left the queue and came back with the same text, before the next look or over a restart, is not held by the old wait: its question is closed, its check runs, a follow-up where that is allowed, and a later wait asks again', async () => {
  for (const restarted of [false, true]) {
    const rig = await waitingRig(`targeted-again-${restarted}`, { edited: false });
    const queue = await rig.store.read();
    const back = { ...W1, queued_at: rig.now() };
    await rig.store.write({ ...queue, entries: [back] });
    if (restarted) {
      rig.restart();
      await rig.restartAuto();
    }
    assert.notEqual(await rig.row('W-1'), WAIT_ROW);
    await rig.settle();
    assert.deepEqual([rig.answered, await rig.revisions.files.question(W1), (await rig.entry('W-1'))?.revision ?? null, rig.auto.isPending('app', 'W-1')], [['q1'], undefined, null, true]);
    await delayPasses(rig);
    assert.deepEqual(rig.runner.fulls, [false]);
    rig.clock.advance(5);
    await rig.check('W-1', ['blocker'], { mode: 'follow_up' });
    await rig.settle();
    assert.deepEqual([rig.revises.length, await rig.row('W-1'), rig.asked.map((item) => item.text), rig.answered], [2, WAIT_ROW, [WAIT_QUESTION, WAIT_QUESTION], ['q1']]);
  }
});

// The rig's own queue with a save that fails while fails says so.
const failingSaves = (fails: (revision: RevisionState | null) => boolean) => (self: RevisionRig): ConstructorParameters<typeof PlanRevisions>[0]['queue'] => ({
  reviseEntry: (workspace, ticket, work) => self.queue.reviseEntry(workspace, ticket, (entry, save) => work(entry, () => {
    if (fails(entry?.revision ?? null)) {
      throw new Error('queue.json cannot be written.');
    }
    return save();
  })),
  withTicket: (workspace, ticket, work) => self.queue.withTicket(workspace, ticket, work), revisionWaits: (ref) => self.queue.revisionWaits(ref), dependencyLookup: self.queue.dependencyLookup,
});

test('targeted revision: a failed save of the attempt or of the intent leaves the Task and the round untouched; a failed last save of the queue leaves the intent, and a restart ends the one round with the published note as it stands', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  const queued = async (rig: RevisionRig): Promise<string> => {
    rig.outcome = answersWith(true);
    await takeSlot(rig);
    const text = await planned(rig);
    await rig.queue.add('app', 'W-1');
    await rig.check('W-1', ['blocker']);
    return text;
  };
  const untouched = async (rig: RevisionRig, text: string): Promise<void> => {
    assert.deepEqual([await taskOf(rig), await roundsOf(rig), await noteOf(rig), rig.asked, (await rig.history.read('app', 'W-1')).length], [text, [0, null], undefined, [], 1]);
  };
  const attempt = await revisionRig('targeted-fail-attempt', { rounds: 3 }, { patch: TARGETED });
  const text = await queued(attempt);
  attempt.revisions.files.writeAttempt = async () => {
    attempt.revisions.close();
    throw new Error('The attempt cannot be written.');
  };
  await attempt.revisions.wake();
  await attempt.revisions.idle();
  await untouched(attempt, text);
  assert.equal(await attempt.revisions.files.staged(W1), undefined);

  let failing: 'intent' | 'last' | undefined = 'intent';
  const rig = await revisionRig('targeted-fail-saves', { rounds: 3 }, { patch: TARGETED, queue: failingSaves((revision) => (failing === 'intent' ? revision?.apply != null : failing === 'last' && revision?.apply === null && revision.rounds === 1)) });
  const input = await queued(rig);
  await rig.revisions.wake();
  await revisionsStarted(rig, 1);
  rig.revisions.close();
  await rig.revisions.idle();
  await untouched(rig, input);
  // The Task and the note are written; the round's save fails, also at the next look.
  failing = 'last';
  rig.restart();
  await rig.settle();
  assert.equal(rig.revises.length, 2);
  const [saved, note, stage] = [await taskOf(rig), await noteOf(rig), await rig.revisions.files.staged(W1)];
  assert.notEqual(saved, input);
  assert.deepEqual([note?.text_sha256, note?.waits?.row, stage?.meta.new_sha256, rig.asked], [taskSha256(saved), WAIT_ROW, taskSha256(saved), []]);
  assert.deepEqual([(await roundsOf(rig))[0], (await rig.entry('W-1'))?.revision?.apply?.new_sha256, await rig.row('W-1')], [0, taskSha256(saved), 'plan revising']);
  failing = undefined;
  rig.clock.advance(5_000);
  rig.restart();
  await rig.restartAuto();
  await rig.settle();
  await rig.settle();
  assert.deepEqual([await roundsOf(rig), await noteOf(rig), await rig.row('W-1'), rig.asked.map((item) => item.text), rig.revises.length, rig.runner.starts], [[1, null], note, WAIT_ROW, [WAIT_QUESTION], 2, []]);
  assert.deepEqual([await rig.revisions.files.staged(W1), (await rig.history.read('app', 'W-1')).length], [undefined, 2]);
});

// The rig's own queue whose service stops right behind the first saved intent.
const stopsBehindIntent = (self: RevisionRig): ConstructorParameters<typeof PlanRevisions>[0]['queue'] => {
  let stopped = false;
  return {
    ...failingSaves(() => false)(self),
    reviseEntry: (workspace, ticket, work) => self.queue.reviseEntry(workspace, ticket, (entry, save) => work(entry, async () => {
      await save();
      if (!stopped && entry?.revision?.apply != null) {
        stopped = true;
        self.revisions.close();
        throw new Error('The service stopped.');
      }
    })),
  };
};

test('a changed scope is saved with the front matter as it is: beside a finding about a sensitive file that waits, whose row and question quote the new line, also after a restart; after a stop behind the saved intent the staged text is written and the round counts once; an ordinary revision keeps the front matter of the checked text', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  const extra = '# Jira estimate W-1: 3\npoints: 3\nscope: [README.md]\nsize: small\n';
  // prepareRevision makes its checkouts below the temporary folder, where the machine's running factory
  // has its own. One cleanup for all rigs: a later rig would save the values of the one before it.
  const before = (['HOME', 'TMPDIR'] as const).map((key) => [key, process.env[key]] as const);
  t.after(() => {
    for (const [key, value] of before) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });
  for (const targeted of [true, false]) {
    for (const cut of [false, true]) {
      const what = `${targeted ? 'targeted' : 'ordinary'}${cut ? ', cut' : ''}`;
      const rig = await revisionRig(`scope-saved-${targeted}-${cut}`, { rounds: 3 }, { patch: { targeted }, ...(cut ? { queue: stopsBehindIntent } : {}) });
      await takeSlot(rig);
      const text = await planned(rig, undefined, extra);
      const base = await rig.check('W-1', ['major']);
      const about = (path: string) => ({ kind: 'missing' as const, severity: 'major' as const, where: 'scope:', problem: `${path} is a file the change needs, and scope: does not name it.`, expected: `Add ${path} to scope:.` });
      await rig.runner.store.write({
        ...base, commit: execFileSync('git', ['-C', rig.repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
        output: { ...base.output!, findings: [about('src/new.ts'), about('package.json')], files: [{ path: 'src/new.ts', action: 'create' }, { path: 'package.json', action: 'modify' }] },
      });
      const body = 'Change the README.\nSee README.md.';
      process.env.HOME = rig.env.home;
      process.env.TMPDIR = processEnv(rig.env).TMPDIR;
      rig.outcome = realRun(t, rig, () => (targeted ? {
        edits: [{ findings: [1], old: 'Change the README.', new: body }], scope_add: [{ findings: [1], path: 'src/new.ts' }], scope_remove: [],
        answers: [{ finding: 1, result: 'fixed', reason: 'It is needed.', line: null }, { finding: 2, result: 'waits', reason: 'The file is sensitive.', line: 'scope: [README.md]' }],
      } : { task: planText('W-1', body, 'scope: [README.md, src/new.ts]\n') }), prepareRevision, { setsHome: false });
      // Queued once the record is the last one: a look can start the revision at any time from here.
      await rig.queue.add('app', 'W-1');
      await rig.settle();
      assert.deepEqual((await rig.revisions.files.attempts(W1)).map((attempt) => attempt.error), [null], what);
      const line = 'scope: [README.md, src/new.ts]';
      const saved = planText('W-1', body, targeted ? extra.replace('scope: [README.md]', line) : extra);
      if (cut) {
        assert.deepEqual([await taskOf(rig), (await rig.entry('W-1'))?.revision?.apply?.new_sha256, (await rig.revisions.files.staged(W1))?.text, rig.asked], [text, taskSha256(saved), saved, []], what);
        rig.restart();
        await rig.settle();
      }
      const kept = async (): Promise<void> => {
        assert.deepEqual([await taskOf(rig), await roundsOf(rig), rig.revises.length, await wordsOf(rig)], [saved, [1, null], 1, ['written by context_owner', 'revised by factory, planner true']], what);
        if (targeted) {
          assert.equal(await rig.row('W-1'), `plan needs you: [major] scope:: the line "${line}" would have to change: The file is sensitive.`, what);
          assert.equal(rig.asked.length, 1, what);
          assert.ok(rig.asked[0]!.text.endsWith(`package.json is a file the change needs, and scope: does not name it. The line "${line}" would have to change. Why: The file is sensitive.`), rig.asked[0]!.text);
        }
      };
      await kept();
      rig.restart();
      await rig.restartAuto();
      await rig.settle();
      await kept();
    }
  }
});

test('targeted revision: a replay after a restart whose note cannot be written leaves the intent, and the next restart ends the round once; the source text alone on disk, without the stage, counts none', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  const rig = await revisionRig('targeted-replay', { rounds: 3 }, { patch: TARGETED });
  await takeSlot(rig);
  const input = await planned(rig);
  const source = await rig.check('W-1', ['blocker']);
  const proposed = planText('W-1', 'Change README.md.');
  const files = rig.revisions.files;
  const name = RevisionFiles.attemptName(source.sha256, 1);
  const waits = { blockers: 1, majors: 0, row: WAIT_ROW, question: WAIT_QUESTION };
  await files.writeAttempt(W1, name, { at: rig.now(), round: 1, findings: [], tokens: REVISION_TOKENS, input_sha256: taskSha256(input), saved_sha256: null, error: null, answers: [], waits });
  const revision: RevisionState = { text_sha256: taskSha256(input), rounds: 0, failures: 0, retry_at: null, recheck_after: [], question_id: null, forced: null, apply: { intent_sha256: taskSha256(input), new_sha256: taskSha256(proposed), at: rig.now() } };
  await rig.store.write({ ...(await rig.store.read()), entries: [{ ...W1, queued_at: rig.now(), revision }] });
  await files.stage(W1, proposed, { intent_sha256: taskSha256(input), new_sha256: taskSha256(proposed), attempt: name, check_sha256: source.sha256, check_started_at: source.started_at });
  rig.restart().files.writeBoundary = () => Promise.reject(new Error('The note cannot be written.'));
  await rig.settle();
  assert.deepEqual([await taskOf(rig), await roundsOf(rig), await noteOf(rig), rig.revises.length], [proposed, [0, revision.apply], undefined, 0]);
  rig.restart();
  await rig.settle();
  await rig.settle();
  assert.deepEqual([await roundsOf(rig), (await noteOf(rig))?.waits, await rig.row('W-1'), rig.asked.length, (await rig.history.read('app', 'W-1')).length], [[1, null], waits, WAIT_ROW, 1, 2]);
  assert.equal((await rig.history.read('app', 'W-1'))[1]!.planner, true);
  // Only the source text is there and the stage is gone.
  const old = await revisionRig('targeted-replay-old', { rounds: 3 }, { patch: TARGETED });
  await takeSlot(old);
  await planned(old);
  await old.check('W-1', ['blocker']);
  old.sandbox = 'SF_SANDBOX is off.';
  await old.store.write({ ...(await old.store.read()), entries: [{ ...W1, queued_at: old.now(), revision }] });
  await old.settle();
  assert.deepEqual([await taskOf(old), await roundsOf(old), await noteOf(old), old.revises.length], [input, [0, null], undefined, 0]);
});

test('targeted revision: with the new text on disk, a changed and an unchanged one, recovery keeps a note published since the intent whatever became of the stage and the attempt; without one it takes the attempt\'s wait, or an ordinary note with its full check when either cannot be read; one round each', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  const waits = { blockers: 1, majors: 0, row: WAIT_ROW, question: WAIT_QUESTION };
  let made = 0;
  for (const changed of [true, false]) {
    for (const lost of ['nothing', 'stage gone', 'stage unreadable', 'attempt gone', 'attempt unreadable'] as const) {
      for (const published of ['none', 'since', 'before'] as const) {
        const what = `${changed ? 'changed' : 'unchanged'}, ${lost}, note ${published}`;
        const rig = await revisionRig(`targeted-recover-${made += 1}`, { rounds: 3 }, { patch: TARGETED });
        await takeSlot(rig);
        const input = await planned(rig);
        const source = await rig.check('W-1', ['blocker']);
        rig.clock.advance(100);
        const text = changed ? await rig.put('W-1', 'Change README.md.') : input;
        const files = rig.revisions.files;
        const name = RevisionFiles.attemptName(source.sha256, 1);
        await files.writeAttempt(W1, name, { at: rig.now(), round: 1, findings: [], tokens: REVISION_TOKENS, input_sha256: taskSha256(input), saved_sha256: null, error: null, answers: [], waits });
        await files.stage(W1, text, { intent_sha256: taskSha256(input), new_sha256: taskSha256(text), attempt: name, check_sha256: source.sha256, check_started_at: source.started_at });
        const apply = { intent_sha256: taskSha256(input), new_sha256: taskSha256(text), at: rig.now() };
        await rig.store.write({ ...(await rig.store.read()), entries: [{ ...W1, queued_at: rig.now(), revision: { text_sha256: taskSha256(input), rounds: 0, failures: 0, retry_at: null, recheck_after: [], question_id: null, forced: null, apply } }] });
        const note: RecheckBoundary = { text_sha256: taskSha256(text), at: new Date(Date.parse(apply.at) + (published === 'before' ? -1 : 0)).toISOString(), reason: 'after_revision', waits: { ...waits, blockers: 7, row: 'plan needs you: as published', question: 'app/W-1: as published' } };
        if (published !== 'none') {
          await files.writeBoundary(W1, note);
        }
        const [stagePath, attemptPath] = [join(files.dir('app', 'W-1'), 'staged.json'), join(rig.env.state, 'checks', 'app', 'W-1', name)];
        if (lost === 'stage gone') await files.unstage(W1);
        if (lost === 'stage unreadable') await writeFile(stagePath, '{"attempt":');
        if (lost === 'attempt gone') await rm(attemptPath);
        if (lost === 'attempt unreadable') await writeFile(attemptPath, '{"at":');
        rig.clock.advance(100);
        rig.restart();
        await rig.settle();
        await rig.settle();
        const kept = published === 'since' ? note : { text_sha256: taskSha256(text), at: rig.now(), reason: 'after_revision', ...(lost === 'nothing' ? { waits, allow_follow_up: true } : {}) };
        assert.deepEqual([await roundsOf(rig), await noteOf(rig), rig.revises.length, await files.staged(W1), await taskOf(rig)], [[1, null], kept, 0, undefined, text], what);
        const held = published === 'since' || lost === 'nothing';
        assert.deepEqual([await rig.row('W-1'), rig.asked.map((item) => item.text)], held ? [kept.waits!.row, [kept.waits!.question]] : ['plan revised 1/3', []], what);
        await delayPasses(rig);
        assert.deepEqual(rig.runner.fulls, held ? [] : [true], what);
      }
    }
  }
});

test('targeted revision: a check that is due after the revised Task was written and before its note is there waits for the recovery, in both modes, with and without a restart: then the ordinary note gets its one full check and a wait gets none', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  for (const targeted of [true, false]) {
    for (const restarted of [true, false]) {
      const what = `${targeted ? 'targeted' : 'ordinary'}${restarted ? ', restarted' : ''}`;
      const rig = await revisionRig(`targeted-note-${targeted}-${restarted}`, { rounds: 3 }, { patch: { targeted } });
      rig.outcome = targeted ? answersWith(true) : undefined;
      await takeSlot(rig);
      const input = await planned(rig);
      await rig.queue.add('app', 'W-1');
      await rig.check('W-1', ['blocker']);
      const write = rig.revisions.files.writeBoundary;
      const refuse = (): void => void (rig.revisions.files.writeBoundary = () => Promise.reject(new Error('The note cannot be written.')));
      refuse();
      await rig.settle();
      assert.notEqual(await taskOf(rig), input, what);
      // The watcher saw the write.
      await rig.auto.changed('app', 'W-1');
      if (restarted) {
        rig.restart();
        refuse();
        await rig.restartAuto();
      }
      for (let due = 0; due < 3; due += 1) {
        await delayPasses(rig);
        await rig.revisions.idle();
        assert.deepEqual([rig.runner.starts, rig.auto.isPending('app', 'W-1'), await noteOf(rig), await roundsOf(rig).then(([rounds]) => rounds), await rig.row('W-1')], [[], true, undefined, 0, 'plan revising'], what);
      }
      if (restarted) {
        rig.restart();
      } else {
        rig.revisions.files.writeBoundary = write;
      }
      // No other event: the due check itself brings the look that ends the write.
      for (let due = 0; due < 3; due += 1) {
        await delayPasses(rig);
        await rig.revisions.idle();
        await rig.auto.idle();
      }
      await rig.settle();
      assert.deepEqual([await roundsOf(rig), rig.revises.length, rig.runner.fulls], [[1, null], 1, targeted ? [] : [true]], what);
      assert.deepEqual([await rig.row('W-1'), rig.auto.isPending('app', 'W-1'), rig.asked.length], targeted ? [WAIT_ROW, false, 1] : ['plan revised 1/3', false, 0], what);
    }
  }
});

test('targeted revision: the read-only queue (sf health) says the same wait without a runner, behind a required approval; a workspace without plan revision and a factory with the automatic checks off have none', async () => {
  const rig = await waitingRig('targeted-read-only');
  const resolve = (name: string): Promise<Workspace> => resolveWorkspace(name, rig.env.config);
  const checks = new TaskChecks({ stateDir: rig.env.state, resolve } as unknown as TaskChecksOptions);
  const row = async (enabled = true): Promise<string | null | undefined> => {
    const queue = new RunQueue(rig.store, {} as Execution, rig.setup, rig.jobs, {
      resolve, planApproval: queuePlanApproval(rig.history, resolve, () => rig.env.config),
      planCheck: readOnlyPlanCheck(rig.env.state, checks.store, resolve, rig.readGate, (name, ticket, reads) => planCheck(checks, undefined, name, ticket, rig.readGate, reads), enabled),
    });
    return (await queue.view()).entries.find((entry) => entry.ticket === 'W-1')?.plan_reason;
  };
  const before = await readFile(rig.store.path, 'utf8');
  assert.deepEqual([await row(), await row(false)], [WAIT_ROW, 'plan being checked']);
  rig.patch = undefined;
  assert.equal(await row(), 'plan being checked');
  rig.patch = TARGETED;
  rig.gate = 'off';
  assert.equal(await row(), 'plan being checked');
  rig.gate = 'on';
  await rig.registry(undefined);
  assert.equal(await row(), 'plan being checked');
  await rig.registry({ rounds: 3 });
  await mkdir(join(rig.env.config, 'workflows'), { recursive: true });
  await writeFile(join(rig.env.config, 'workflows', 'app.yaml'), 'schema_version: 1\nextends: classic\nplanning:\n  approval: {mode: required}\n');
  assert.equal(await row(), 'plan approval required');
  await rig.history.appendLine('app', 'W-1', { kind: 'plan_approved', by: 'you', sha256: taskSha256(await taskOf(rig)) });
  assert.equal(await row(), WAIT_ROW);
  await rig.check('W-1', ['blocker']);
  assert.equal(await row(), WAIT_ROW);
  await rig.check('W-1', []);
  assert.equal(await row(), null);
  assert.equal(await readFile(rig.store.path, 'utf8'), before);
});

test('targeted revision: a completed follow-up that started after the note is accepted by the runner and the read-only queue while the workspace\'s settings say targeted, and both hold for a full check once they do not; one that started with the note holds in both', async () => {
  const rig = await fixedRig('targeted-both-queues');
  const resolve = (name: string): Promise<Workspace> => resolveWorkspace(name, rig.env.config);
  const read = gateReader(rig.env.config);
  await mkdir(join(rig.env.config, 'workflows'), { recursive: true });
  const digest = async (): Promise<string> => currentCheckSha256(await resolve('app'), 'W-1', await taskOf(rig));
  const checks = new TaskChecks({ stateDir: rig.env.state, resolve } as unknown as TaskChecksOptions);
  // The settings of the file, for the runner's gate too. The Task runs on a template, so its check stays current.
  const set = async (planRevision: string): Promise<void> => {
    await writeFile(join(rig.env.config, 'workflows', 'app.yaml'), `schema_version: 1\nextends: classic\nplanning:\n  plan_revision: ${planRevision}\n`);
    const gate = await read('app');
    rig.patch = gate.kind === 'on' ? gate.policy.revisionPatch : assert.fail(gate.kind);
  };
  const rows = async (): Promise<Array<string | null | undefined>> => {
    const queue = new RunQueue(rig.store, {} as Execution, rig.setup, rig.jobs, {
      resolve, planCheck: readOnlyPlanCheck(rig.env.state, checks.store, resolve, read, (name, ticket, reads) => planCheck(checks, undefined, name, ticket, read, reads), true),
    });
    return [await rig.row('W-1'), (await queue.view()).entries.find((entry) => entry.ticket === 'W-1')?.plan_reason];
  };
  await set('{targeted: true}');
  const before = await digest();
  await delayPasses(rig);
  const followUp = await rig.check('W-1', [], { mode: 'follow_up' });
  await rig.auto.idle();
  await rig.runner.store.write({ ...followUp, started_at: (await noteOf(rig))!.at });
  assert.deepEqual(await rows(), ['plan revised 1/3', 'plan being checked']);
  await rig.runner.store.write(followUp);
  assert.deepEqual(await rows(), [null, null]);
  for (const [settings, runner] of [['{targeted: false}', 'plan revised 1/3'], ['{targeted: true, enabled: false}', 'plan being checked']] as const) {
    await set(settings);
    assert.deepEqual([await digest(), await rows()], [before, [runner, 'plan being checked']], settings);
    await set('{targeted: true}');
    assert.deepEqual(await rows(), [null, null], settings);
  }
  // A full one is accepted either way.
  await set('{targeted: false}');
  await rig.check('W-1', []);
  assert.deepEqual(await rows(), [null, null]);
});

test('targeted revision: while the workspace\'s settings are invalid, the runner and the read-only queue hold a ready follow-up that started after the note, until the settings say targeted again or a full check is there; a plan without a record and one that is not ready keep their own reason', async () => {
  const rig = await fixedRig('targeted-invalid');
  const resolve = (name: string): Promise<Workspace> => resolveWorkspace(name, rig.env.config);
  const read = gateReader(rig.env.config);
  await mkdir(join(rig.env.config, 'workflows'), { recursive: true });
  const checks = new TaskChecks({ stateDir: rig.env.state, resolve } as unknown as TaskChecksOptions);
  const digest = async (): Promise<string> => currentCheckSha256(await resolve('app'), 'W-1', await taskOf(rig));
  const set = async (kind: 'on' | 'invalid'): Promise<void> => {
    await writeFile(join(rig.env.config, 'workflows', 'app.yaml'), `schema_version: 1\nextends: classic\nplanning: ${kind === 'on' ? '{plan_revision: {targeted: true}}' : 'nothing'}\n`);
    assert.equal((await read('app')).kind, kind);
    rig.gate = kind;
  };
  const rows = async (): Promise<Array<string | null | undefined>> => {
    const queue = new RunQueue(rig.store, {} as Execution, rig.setup, rig.jobs, {
      resolve, planCheck: readOnlyPlanCheck(rig.env.state, checks.store, resolve, read, (name, ticket, reads) => planCheck(checks, undefined, name, ticket, read, reads), true),
    });
    return [await rig.row('W-1'), (await queue.view()).entries.find((entry) => entry.ticket === 'W-1')?.plan_reason];
  };
  await set('on');
  const note = await noteOf(rig);
  const before = await digest();
  await delayPasses(rig);
  const followUp = await rig.check('W-1', [], { mode: 'follow_up' });
  await rig.auto.idle();
  assert.deepEqual(await rows(), [null, null]);
  await set('invalid');
  assert.deepEqual([await digest(), await rows()], [before, ['plan being checked', 'plan being checked']]);
  await rig.settle();
  assert.deepEqual([await noteOf(rig), await rows()], [note, ['plan being checked', 'plan being checked']]);
  await set('on');
  assert.deepEqual(await rows(), [null, null]);
  await set('invalid');
  await rig.check('W-1', ['blocker'], { mode: 'follow_up' });
  assert.deepEqual(await rows(), ['plan not ready: 1 blocker, 0 major', 'plan not ready: 1 blocker, 0 major']);
  await rig.runner.store.write({ ...followUp, mode: 'full' });
  assert.deepEqual(await rows(), [null, null]);
  await rm(join(rig.env.state, 'checks', 'app', 'W-1'), { recursive: true });
  assert.deepEqual([await noteOf(rig), await rows()], [note, ['plan check failed', 'plan check failed']]);
});

test('targeted revision: a ready follow-up that ended while the settings were invalid or the checks off starts its plan by itself once they count again', async () => {
  for (const kind of ['invalid', 'off'] as const) {
    const rig = await fixedRig(`targeted-usable-again-${kind}`);
    await delayPasses(rig);
    rig.gate = kind;
    await rig.check('W-1', [], { mode: 'follow_up' });
    await rig.jobs.write(jobOf('app', 'BUSY-1', 'completed'));
    await rig.settle();
    assert.deepEqual([rig.starts, await rig.row('W-1'), (await noteOf(rig)) !== undefined], [[], 'plan being checked', true], kind);
    rig.gate = 'on';
    // No other event: the revisions' own later look finds the answer.
    rig.clock.advance(REVISION_WATCH_MS);
    await rig.revisions.idle();
    await rig.queue.idle();
    assert.deepEqual([rig.starts, await noteOf(rig), rig.runner.fulls], [['app/W-1'], undefined, [false]], kind);
  }
});

test('targeted revision: a scheduled full check that is dropped because the checks are off, their settings invalid or the workspace not registered at its launch starts by itself once they count again, also for a ticket that was queued anew', async () => {
  for (const kind of ['off', 'invalid', 'unregistered'] as const) {
    for (const queuedAnew of [false, true]) {
      const what = `${kind}${queuedAnew ? ', queued anew' : ''}`;
      const rig = await fixedRig(`targeted-dropped-${kind}-${queuedAnew}`);
      await delayPasses(rig);
      if (queuedAnew) {
        // Only the note says that a revision was there: no round on the entry, no revisions in the settings.
        await rig.store.write({ ...(await rig.store.read()), entries: [{ ...W1, queued_at: rig.now() }] });
        await rig.registry(undefined);
      }
      rig.patch = { targeted: false };
      rig.clock.advance(5);
      await rig.check('W-1', [], { mode: 'follow_up' });
      await rig.settle();
      const note = await noteOf(rig);
      assert.deepEqual([note !== undefined, rig.auto.isPending('app', 'W-1'), rig.runner.fulls], [true, true, [false]], what);
      await (kind === 'unregistered' ? saveRegistry({ workspaces: {} }, rig.env.config) : (rig.gate = kind));
      await delayPasses(rig);
      assert.deepEqual([await noteOf(rig), rig.auto.isPending('app', 'W-1'), rig.runner.fulls], [note, false, [false]], what);
      // No event from here on: only the revisions' own timer looks again, first while the checks do not count.
      for (const back of [false, true]) {
        if (back) {
          rig.gate = 'on';
          await rig.registry(queuedAnew ? undefined : { rounds: 3 });
        }
        rig.clock.advance(REVISION_WATCH_MS);
        await rig.revisions.idle();
        assert.equal(rig.auto.isPending('app', 'W-1'), back, `${what}: ${back}`);
      }
      await delayPasses(rig);
      assert.deepEqual(rig.runner.fulls, [false, true], what);
      await rig.check('W-1', []);
      await rig.settle();
      assert.deepEqual([await noteOf(rig), await rig.row('W-1')], [undefined, null], what);
    }
  }
});

test('sf serve and sf health: the check that the note of a targeted revision awaits runs as a follow-up after a start of the service and releases the plan; sf health takes it while the settings say targeted', { timeout: 120_000 }, async () => {
  const { env, repo } = await autoEnv('targeted-serve-follow-up');
  await reviewScript(env, [{ output: followUpOutput('resolved') }]);
  await saveRegistry({ workspaces: { app: { read_checkout: repo, plan_revision: { rounds: 2 } } } }, env.config);
  await mkdir(join(env.config, 'workflows'), { recursive: true });
  const set = (targeted: boolean): Promise<void> => writeFile(join(env.config, 'workflows', 'app.yaml'), `schema_version: 1\nextends: classic\nplanning:\n  plan_revision: {targeted: ${targeted}}\n`);
  await set(true);
  const [old, content] = [planText('W-1', LINES.join('\n')), planText('W-1', LINES.join('\n').replace('line 1\n', 'changed 1\n'))];
  await writeFile(join(repo, '.software-factory', 'W-1.md'), content);
  const at = new Date(Date.now() - MINUTE).toISOString();
  const checks = new CheckStore(env.state);
  const source = checkRecord('app', 'W-1', old, 'not_ready');
  await checks.write({ ...source, output: { ...source.output!, findings: source.output!.findings.slice(0, 1) }, commit: execFileSync('git', ['rev-parse', 'main'], { cwd: repo, encoding: 'utf8' }).trim(), started_at: at, ended_at: at }, old);
  const store = new QueueStore(env.state, 1);
  await store.write({ ...(await store.read()), held: true, entries: [{ ...W1, queued_at: at, revision: { text_sha256: taskSha256(content), rounds: 1, failures: 0, retry_at: null, recheck_after: [], question_id: null, forced: null, apply: null } }] });
  const files = new RevisionFiles(env.state);
  const note: RecheckBoundary = { text_sha256: taskSha256(content), at, reason: 'after_revision', allow_follow_up: true };
  await files.writeBoundary(W1, note);
  const served = await serve(env);
  let record: CheckRecord | undefined;
  try {
    const deadline = Date.now() + 30_000;
    while (record === undefined || (await files.boundary(W1)) !== undefined) {
      assert.ok(Date.now() < deadline, `the follow-up did not answer the note: ${JSON.stringify(record)}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
      record = await checks.read('app', 'W-1', taskSha256(content));
    }
    assert.deepEqual([record.status, record.mode, record.follow_up_of, record.output?.verdict, (await reviewLog(env)).length], ['checked', 'follow_up', taskSha256(old), 'ready', 1], record.error ?? undefined);
    assert.ok((await runCli(env, ['queue', 'list'])).stdout.includes('1. app/W-1\n'));
  } finally {
    await stop(served);
  }
  // The note again, as before the service took it: sf health reads the settings of now.
  await files.writeBoundary(W1, note);
  await store.write({ ...(await store.read()), held: false });
  const health = async (): Promise<string | undefined> => (JSON.parse((await runCli(env, ['health', '--json'])).stdout) as Array<{ id: string; detail: string }>).find((check) => check.id === 'queue')?.detail;
  const accepted = await health();
  await set(false);
  const held = await health();
  assert.ok(accepted !== undefined && !accepted.includes('plan'), accepted);
  assert.equal(held, '1 queued; the head app/W-1: plan being checked');
});

test('sf serve and sf health: a queued Task whose saved revision waits for a decision gets no automatic check when its file is written, asks once, and the queue and sf health say the wait; with SF_TASK_CHECK_AUTO off sf health has none', { timeout: 120_000 }, async () => {
  const { env, repo } = await autoEnv('targeted-serve');
  await reviewScript(env, [{ output: OUTPUT }, { output: OUTPUT }]);
  await saveRegistry({ workspaces: { app: { read_checkout: repo, plan_revision: { rounds: 2 } } } }, env.config);
  await mkdir(join(env.config, 'workflows'), { recursive: true });
  await writeFile(join(env.config, 'workflows', 'app.yaml'), 'schema_version: 1\nextends: classic\nplanning:\n  plan_revision: {targeted: true}\n');
  const path = join(repo, '.software-factory', 'W-1.md');
  const content = task('W-1', 'Waits');
  await writeFile(path, content);
  const at = new Date().toISOString();
  const store = new QueueStore(env.state, 1);
  await store.write({ ...(await store.read()), entries: [{ ...W1, queued_at: at, revision: { text_sha256: taskSha256(content), rounds: 1, failures: 0, retry_at: null, recheck_after: [], question_id: null, forced: null, apply: null } }] });
  const files = new RevisionFiles(env.state);
  await files.writeBoundary(W1, { text_sha256: taskSha256(content), at, reason: 'after_revision', waits: { blockers: 1, majors: 0, row: WAIT_ROW, question: WAIT_QUESTION } });
  const served = await serve(env);
  try {
    await writeFile(path, content);
    await writeFile(join(repo, '.software-factory', 'A-2.md'), task('A-2', 'By hand'));
    // A-2's check comes after the one of W-1 would have.
    const checked = (ticket: string): Promise<string[]> => readdir(join(env.state, 'checks', 'app', ticket)).catch(() => []);
    const deadline = Date.now() + 20_000;
    while ((await checked('A-2')).length === 0 || (await files.question(W1))?.id == null) {
      assert.ok(Date.now() < deadline, 'the check of A-2 or the question of W-1 did not come');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    assert.deepEqual([(await reviewLog(env)).length, await checked('W-1')], [1, []]);
    assert.ok((await runCli(env, ['queue', 'list'])).stdout.includes(`1. app/W-1  ${WAIT_ROW}\n`));
  } finally {
    await stop(served);
  }
  const health = async (auto: string): Promise<string | undefined> => {
    const answer = await runCli({ ...env, extra: { ...env.extra, SF_TASK_CHECK_AUTO: auto } }, ['health', '--json']);
    return (JSON.parse(answer.stdout) as Array<{ id: string; detail: string }>).find((check) => check.id === 'queue')?.detail;
  };
  assert.deepEqual([await health('on'), await health('off')], [`1 queued; the head app/W-1: ${WAIT_ROW}`, '1 queued; the head app/W-1: plan being checked']);
});

test('plan revision (SF-413): an overlay that turns the revision on without rounds needs workspaces.json\'s cap: with it the gate is on and carries the patch; with it removed, or the registry unreadable, the gate is invalid with the cap\'s diagnostic and automatic and manual checks are refused', async () => {
  const env = await newEnv('rev413-fallback');
  const repo = await newRepo(env, 'rev413-fallback-repo', false);
  await saveRegistry({ workspaces: { app: { read_checkout: repo, plan_revision: { rounds: 2 } } } }, env.config);
  await mkdir(join(env.config, 'workflows'), { recursive: true });
  await writeFile(join(env.config, 'workflows', 'app.yaml'), 'schema_version: 1\nextends: classic\nplanning:\n  plan_revision:\n    enabled: true\n');
  const read = gateReader(env.config);
  const on = await read('app');
  assert.deepEqual(on.kind === 'on' ? on.policy.revisionPatch : on, { enabled: true });
  await mkdir(join(repo, '.software-factory'), { recursive: true });
  await writeFile(join(repo, '.software-factory', 'R-1.md'), text('R-1'));
  const checks = new TaskChecks({
    resolve: (name) => resolveWorkspace(name, env.config), claudePath: undefined, sandbox: undefined, model: undefined, maxTurns: 1, rulesMaxBytes: 49152,
    stateDir: env.state, configDir: env.config, worktreeRoot: join(env.state, 'worktrees'),
  });
  const head = 'The plan check settings of app cannot be read: workflows/app.yaml:4:3: planning.plan_revision.rounds: ';
  for (const [registry, message] of [
    [JSON.stringify({ workspaces: { app: { read_checkout: repo } } }), 'Set planning.plan_revision.rounds here or plan_revision.rounds in workspaces.json.'],
    ['not json', 'Workspace registry is unreadable or invalid.'],
  ] as const) {
    await writeFile(join(env.config, 'workspaces.json'), registry);
    assert.deepEqual(await read('app'), { kind: 'invalid', reason: `${head}${message}` });
    await assert.rejects(manualCheckSettings({} as Config, env.config, 'app'), (error: FactoryError) => error.code === POLICY_INVALID && error.message === `${head}${message}`);
    if (registry !== 'not json') {
      for (const launch of [() => checks.start('app', 'R-1'), () => checks.startAuto('app', 'R-1', new AbortController().signal)]) {
        await assert.rejects(launch(), (error: FactoryError) => error.code === POLICY_INVALID && error.message === `${head}${message}`);
      }
    }
  }
  assert.equal(checks.isRunning('app', 'R-1'), false);
});
