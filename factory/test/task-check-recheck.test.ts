// The re-checks of the automatic Task checks: AutoChecks with the run queue's entries, a fake clock,
// a fake runner, a job store on disk for the lands_after tickets and a temporary Git repository as
// the work checkout. A queued ticket's failed check is tried again 15 minutes after it ended, at
// most 3 times (a dropped retry does not count), and notified once, after the last; a queued
// not-ready one is checked again once after a lands_after ticket landed later than its check
// started, never after a commit on its base or continued branch alone, never a ready one; a fetch
// error skips the workspace for one sweep.
import assert from 'node:assert/strict';
import { mkdir, symlink, truncate, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { type EventRecord, type Job, JobStore, now } from '../src/jobs.js';
import type { Workspace } from '../src/registry.js';
import { STATS_MAX_EVENTS_BYTES } from '../src/stats.js';
import { type CheckRecord, taskSha256 } from '../src/task-check.js';
import { AutoChecks } from '../src/task-check-auto.js';
import { MAX_RETRIES, movedIntoScope, type QueuedTicket, RETRY_AFTER_MS, scopeGlobs, SWEEP_MS, touchesScope } from '../src/task-check-recheck.js';
import { FakeClock, FakeRunner } from './support/auto-checks.js';
import { git, temp } from './support/harness.js';

const MINUTE = 60_000;
// The fake clock's zero as a wall time: the records' ended_at and the sweep's now.
const START = Date.parse('2026-11-10T08:00:00.000Z');

const text = (ticket: string, scope = 'scope: [src/**]'): string =>
  `---\nticket: ${ticket}\ntitle: Ticket ${ticket}\nbase: main\n${scope === '' ? '' : `${scope}\n`}---\n\n# ${ticket}\n\nChange the code.\n`;

interface Rig {
  dir: string;
  clock: FakeClock;
  runner: FakeRunner;
  auto: AutoChecks;
  queue: QueuedTicket[];
  // The queued tickets' own jobs (the guard of a job that runs); the lands_after tickets' jobs are in store.
  jobs: Map<string, Job>;
  store: JobStore;
  // An action run once, before the job of workspace/ticket is read (the sweep reading a lands_after
  // ticket's landing), by that key: what happens while the sweep awaits it.
  whileReading: Map<string, () => Promise<void>>;
  ended: CheckRecord[];
  // Writes the ticket's Task file (front: its front matter after base) and stores a check of it
  // that started startedAgo before now and ended now.
  put(ticket: string, verdict: 'ready' | 'not_ready' | 'failed', commit: string | null, front?: string, startedAgo?: number): Promise<string>;
  // A record of the ticket's Task file ending now.
  record(ticket: string, verdict: 'ready' | 'not_ready' | 'failed', commit: string | null): CheckRecord;
  // A commit on branch (main by default) of the work checkout that changes path; its hash.
  commit(path: string, branch?: string): Promise<string>;
  // The wall time offset ms from now on the fake clock.
  at(offset?: number): string;
  // A pushed job of ticket (in workspace app unless named) in the job store, its merge request
  // merged at mrMergedAt (no merge time when null, open when mr is 'open'), with events.
  land(ticket: string, options: { workspace?: string; mrMergedAt: string | null; mr?: 'merged' | 'open'; events?: EventRecord[] }): Promise<void>;
}

// A pushed job of the ticket whose merge request is merged at mergedAt (none when null).
function pushedJob(workspace: string, ticket: string, mergedAt: string | null, mr: 'merged' | 'open' = 'merged'): Job {
  const at = now();
  return {
    workspace, ticket, branch: `sf/${ticket}`, base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, state: 'pushed', worktree: null,
    prepared_commit: null, iteration: 1, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null,
    mr: { host: 'github', number: 7, url: 'https://github.com/acme/app/pull/7', state: mr, ...(mergedAt === null ? {} : { merged_at: mergedAt }) },
    target_commit: null, mr_attempts: 1, mr_conflict_turn: false, created_at: at, updated_at: at,
  };
}

// A work checkout on main with src/a.ts and README.md (a clone of a bare origin when withOrigin),
// the checks' state outside it, and AutoChecks over the fake runner, started.
async function rig(name: string, withOrigin = false): Promise<Rig> {
  const root = join(temp, name);
  const seed = join(root, withOrigin ? 'seed' : 'repo');
  await mkdir(join(seed, 'src'), { recursive: true });
  git(seed, 'init', '-q', '-b', 'main');
  await writeFile(join(seed, 'src', 'a.ts'), 'export const a = 1;\n');
  await writeFile(join(seed, 'README.md'), 'hello\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '-q', '-m', 'initial');
  let dir = seed;
  if (withOrigin) {
    git(root, 'clone', '-q', '--bare', seed, join(root, 'origin.git'));
    git(root, 'clone', '-q', join(root, 'origin.git'), join(root, 'repo'));
    dir = join(root, 'repo');
  }
  await mkdir(join(dir, '.software-factory'));
  const clock = new FakeClock();
  const runner = new FakeRunner(join(root, 'state'));
  const queue: QueuedTicket[] = [];
  const jobs = new Map<string, Job>();
  const store = new JobStore(join(root, 'state'));
  const ended: CheckRecord[] = [];
  const whileReading = new Map<string, () => Promise<void>>();
  const readJob = async (ws: string, ticket: string): Promise<Job | undefined> => {
    const action = whileReading.get(`${ws}/${ticket}`);
    whileReading.delete(`${ws}/${ticket}`);
    await action?.();
    return jobs.get(`${ws}/${ticket}`) ?? (await store.read(ws, ticket));
  };
  const workspace: Workspace = { name: 'app', readCheckout: dir, workCheckout: dir };
  const auto = new AutoChecks({
    checks: runner, jobs: { read: readJob, root: store.root, eventsPath: (ws, ticket) => store.eventsPath(ws, ticket) },
    resolve: async () => workspace, workspaces: async () => [],
    parallel: 1, timers: clock, onCheckEnded: (record) => ended.push(record), queued: async () => queue, now: () => START + clock.now,
  });
  await auto.start();
  const contents = new Map<string, string>();
  const at = (offset = 0): string => new Date(START + clock.now + offset).toISOString();
  const checkRecord = (ticket: string, verdict: 'ready' | 'not_ready' | 'failed', commit: string | null, startedAgo = 0): CheckRecord => {
    const findings = verdict === 'not_ready' ? [{ kind: 'missing' as const, severity: 'blocker' as const, where: 'w', problem: 'p', expected: 'e' }] : [];
    return {
      workspace: 'app', ticket, sha256: taskSha256(contents.get(ticket) ?? text(ticket)), commit, status: verdict === 'failed' ? 'failed' : 'checked',
      output: verdict === 'failed' ? null : { paraphrase: 'p', findings, files: [], verdict }, error: verdict === 'failed' ? 'The check timed out.' : null,
      model: null, cost_usd: null, started_at: at(-startedAgo), ended_at: at(),
    };
  };
  const put = async (ticket: string, verdict: 'ready' | 'not_ready' | 'failed', commit: string | null, front?: string, startedAgo = 0): Promise<string> => {
    const content = text(ticket, front);
    contents.set(ticket, content);
    await writeFile(join(dir, '.software-factory', `${ticket}.md`), content);
    await runner.store.write(checkRecord(ticket, verdict, commit, startedAgo));
    return content;
  };
  const commit = async (path: string, branch = 'main'): Promise<string> => {
    git(dir, 'checkout', '-q', branch);
    await writeFile(join(dir, path), `${path} ${Math.random()}\n`);
    git(dir, 'add', path);
    git(dir, 'commit', '-q', '-m', `change ${path}`);
    if (withOrigin) {
      git(dir, 'push', '-q', 'origin', branch);
    }
    const sha = git(dir, 'rev-parse', 'HEAD').trim();
    git(dir, 'checkout', '-q', 'main');
    return sha;
  };
  const land: Rig['land'] = async (ticket, options) => {
    const ws = options.workspace ?? 'app';
    await store.write(pushedJob(ws, ticket, options.mrMergedAt, options.mr));
    for (const event of options.events ?? []) {
      await store.appendEvent(ws, ticket, event);
    }
  };
  return { dir, clock, runner, auto, queue, jobs, store, whileReading, ended, put, record: (ticket, verdict, sha) => checkRecord(ticket, verdict, sha), commit, at, land };
}

// Moves the clock a minute at a time, letting the sweeps, starts and notifications that follow
// settle after each: a sweep reads the clock after it fired.
async function advance(r: Rig, ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= MINUTE) {
    r.clock.advance(Math.min(left, MINUTE));
    await r.auto.idle();
  }
}

// The next sweep (SWEEP_MS on), then the trigger's delay: a re-check it asked for has started.
async function sweepAndDelay(r: Rig): Promise<void> {
  await advance(r, SWEEP_MS);
  await advance(r, MINUTE);
}

const head = (r: Rig): string => git(r.dir, 'rev-parse', 'HEAD').trim();

test('the constants: a sweep every 10 minutes, a retry 15 minutes after the failure, at most 3', () => {
  assert.deepEqual([SWEEP_MS, RETRY_AFTER_MS, MAX_RETRIES], [10 * MINUTE, 15 * MINUTE, 3]);
});

test('a queued ticket whose check failed is checked again 15 minutes after it ended, at most 3 times; the notification comes once, after the last failure', async (t) => {
  const r = await rig('recheck-retry');
  t.after(() => r.auto.close());
  await writeFile(join(r.dir, '.software-factory', 'R-1.md'), text('R-1'));
  r.queue.push({ workspace: 'app', ticket: 'R-1', force: false });
  // The first automatic check fails: a retry follows, so no notification.
  r.auto.trigger('app', 'R-1');
  await advance(r, MINUTE);
  await r.runner.end('app', 'R-1', r.record('R-1', 'failed', null));
  await r.auto.idle();
  r.runner.starts.length = 0;
  assert.equal(r.ended.length, 0);
  // 10 minutes after the failure: too early.
  await advance(r, SWEEP_MS);
  await advance(r, MINUTE);
  assert.deepEqual(r.runner.starts, []);
  for (let retry = 1; retry <= MAX_RETRIES; retry += 1) {
    // The next sweep at least 15 minutes after the last failure, then the trigger's delay.
    for (let minute = 0; minute < 40 && r.runner.starts.length < retry; minute += 1) {
      await advance(r, MINUTE);
    }
    assert.deepEqual(r.runner.starts, Array.from({ length: retry }, () => 'auto app/R-1'));
    await r.runner.end('app', 'R-1', r.record('R-1', 'failed', head(r)));
    await r.auto.idle();
    assert.equal(r.ended.length, retry === MAX_RETRIES ? 1 : 0);
    if (retry < MAX_RETRIES) {
      // Not before the 15 minutes.
      await advance(r, RETRY_AFTER_MS - MINUTE);
      assert.equal(r.runner.starts.length, retry);
    }
  }
  assert.equal(r.ended[0]!.status, 'failed');
  // The cap: no more retries, no more notifications.
  for (let sweep = 0; sweep < 6; sweep += 1) {
    await sweepAndDelay(r);
  }
  assert.equal(r.runner.starts.length, MAX_RETRIES);
  assert.equal(r.ended.length, 1);
});

test('a failed check of a ticket that is not queued, or forced, is not retried, and its failure is notified at once; nor one whose job runs, until it no longer does', async (t) => {
  const r = await rig('recheck-not-queued');
  t.after(() => r.auto.close());
  await r.put('N-1', 'failed', null);
  await r.put('N-2', 'failed', null);
  await r.put('N-3', 'failed', null);
  r.queue.push({ workspace: 'app', ticket: 'N-2', force: true }, { workspace: 'app', ticket: 'N-3', force: false });
  r.jobs.set('app/N-3', { workspace: 'app', ticket: 'N-3', state: 'working' } as Job);
  for (let sweep = 0; sweep < 5; sweep += 1) {
    await sweepAndDelay(r);
  }
  assert.deepEqual(r.runner.starts, []);
  // The retries dropped for N-3's job did not count: once the job is gone, it is retried.
  r.jobs.delete('app/N-3');
  await sweepAndDelay(r);
  assert.deepEqual(r.runner.starts, ['auto app/N-3']);
  await r.runner.end('app', 'N-3', r.record('N-3', 'failed', null));
  await r.auto.idle();
  assert.equal(r.ended.length, 0);
  r.runner.starts.length = 0;
  // An automatic check of a ticket outside the queue that fails: no retry follows, so it is notified.
  r.auto.trigger('app', 'N-4');
  await writeFile(join(r.dir, '.software-factory', 'N-4.md'), text('N-4'));
  await advance(r, MINUTE);
  assert.deepEqual(r.runner.starts, ['auto app/N-4']);
  await r.runner.end('app', 'N-4', r.record('N-4', 'failed', null));
  await r.auto.idle();
  assert.deepEqual(r.ended.map((record) => record.ticket), ['N-4']);
});

test('a queued not-ready ticket is checked again once after a dependency lands; a re-check that ends not_ready again is not notified and starts none at the next sweep; a ready one is never re-checked', async (t) => {
  const r = await rig('recheck-landed');
  t.after(() => r.auto.close());
  const first = head(r);
  const deps = 'scope: [src/**]\nlands_after: [D-1, D-2]';
  // Both checks started 5 minutes ago and end now.
  await r.put('M-1', 'not_ready', first, deps, 5 * MINUTE);
  await r.put('M-2', 'ready', first, deps, 5 * MINUTE);
  r.queue.push({ workspace: 'app', ticket: 'M-1', force: false }, { workspace: 'app', ticket: 'M-2', force: false });
  const checkStart = r.at(-5 * MINUTE);
  // No dependency landed: nothing starts; D-1's merge request is still open.
  await r.land('D-1', { mrMergedAt: null, mr: 'open' });
  await sweepAndDelay(r);
  assert.deepEqual(r.runner.starts, []);
  // D-1 lands between the check's start and its end (merged 2 minutes after the start): M-1 is
  // checked again, M-2 (ready) not.
  await r.land('D-1', { mrMergedAt: new Date(Date.parse(checkStart) + 2 * MINUTE).toISOString() });
  await sweepAndDelay(r);
  assert.deepEqual(r.runner.starts, ['auto app/M-1']);
  await r.runner.end('app', 'M-1', r.record('M-1', 'not_ready', head(r)));
  await r.auto.idle();
  // The re-check (moved) ended not_ready again: no notification.
  assert.deepEqual(r.ended, []);
  // The replacement record started after D-1's landing: the next sweeps start nothing.
  assert.ok(Date.parse((await r.runner.store.read('app', 'M-1', taskSha256(text('M-1', deps))))!.started_at) > Date.parse(checkStart) + 2 * MINUTE);
  await sweepAndDelay(r);
  await sweepAndDelay(r);
  assert.deepEqual(r.runner.starts, ['auto app/M-1']);
  // Another dependency lands after the replacement record started: once more.
  await r.land('D-2', { mrMergedAt: r.at() });
  await sweepAndDelay(r);
  assert.deepEqual(r.runner.starts, ['auto app/M-1', 'auto app/M-1']);
  await r.runner.end('app', 'M-1', r.record('M-1', 'ready', head(r)));
  await r.auto.idle();
  // A ready record: never again, whatever lands.
  await r.land('D-1', { mrMergedAt: r.at() });
  await sweepAndDelay(r);
  assert.deepEqual(r.runner.starts, ['auto app/M-1', 'auto app/M-1']);
  assert.deepEqual(r.ended, []);
});

test('only a newer dated landing of a listed dependency triggers a re-check: not a commit on the base or continued branch, in scope or not, nor a landing of a Task without dependencies, nor an older, equal or undated merge time', async (t) => {
  const r = await rig('recheck-only-landings');
  t.after(() => r.auto.close());
  const first = head(r);
  git(r.dir, 'branch', 'feature');
  const started = 5 * MINUTE;
  const checkStart = Date.parse(r.at(-started));
  const iso = (offset: number): string => new Date(checkStart + offset).toISOString();
  // B-1 on the base and C-1 on a continued branch, both waiting for X-1, which does not land.
  await r.put('B-1', 'not_ready', first, 'scope: [src/**]\nlands_after: [X-1]', started);
  await r.put('C-1', 'not_ready', first, 'continues: feature\nscope: [src/**]\nlands_after: [X-1]', started);
  // N-1 has no lands_after (and no scope: any path would have counted before).
  await r.put('N-1', 'not_ready', first, '', started);
  // E-1..E-5: a dependency merged before the check started, at its very start, with no merge
  // time, merged long ago and found only now (the mark's ts is now, its merged_at old), and one
  // whose first mark has an old merge time though its merge request says later.
  await r.put('E-1', 'not_ready', first, 'scope: [src/**]\nlands_after: [D-1]', started);
  await r.put('E-2', 'not_ready', first, 'scope: [src/**]\nlands_after: [D-2]', started);
  await r.put('E-3', 'not_ready', first, 'scope: [src/**]\nlands_after: [D-3]', started);
  await r.put('E-4', 'not_ready', first, 'scope: [src/**]\nlands_after: [D-4]', started);
  await r.put('E-5', 'not_ready', first, 'scope: [src/**]\nlands_after: [D-5]', started);
  for (const ticket of ['B-1', 'C-1', 'N-1', 'E-1', 'E-2', 'E-3', 'E-4', 'E-5']) {
    r.queue.push({ workspace: 'app', ticket, force: false });
  }
  await r.land('D-1', { mrMergedAt: iso(-MINUTE) });
  await r.land('D-2', { mrMergedAt: iso(0) });
  await r.land('D-3', { mrMergedAt: null, events: [{ ts: r.at(), iteration: 1, type: 'merged_on_target', commit: null, target: 'main' } as EventRecord] });
  await r.land('D-4', { mrMergedAt: null, events: [{ ts: r.at(), iteration: 1, type: 'merged_on_target', commit: 'c'.repeat(40), target: 'main', how: 'hand', subject: 'D-4', merged_at: iso(-60 * MINUTE) } as EventRecord] });
  await r.land('D-5', { mrMergedAt: iso(MINUTE), events: [{ ts: r.at(), iteration: 1, type: 'merged_on_target', commit: null, target: 'main', merged_at: iso(-MINUTE) } as EventRecord] });
  // A job of another ticket, landed now, that no Task lists.
  await r.land('Z-1', { mrMergedAt: r.at() });
  // Commits on the base and the continued branch, inside and outside scope.
  await r.commit('README.md');
  await r.commit('src/a.ts');
  await r.commit('README.md', 'feature');
  await r.commit('src/a.ts', 'feature');
  await sweepAndDelay(r);
  await sweepAndDelay(r);
  assert.deepEqual(r.runner.starts, []);
  // The control: X-1, archived in workspace other, landed after the checks started: B-1 and C-1
  // (on its continued branch) are checked again.
  await r.put('B-1', 'not_ready', first, 'scope: [src/**]\nlands_after: [other/X-1]', started);
  await r.put('C-1', 'not_ready', first, 'continues: feature\nscope: [src/**]\nlands_after: [other/X-1]', started);
  await r.land('X-1', { workspace: 'other', mrMergedAt: r.at() });
  await r.store.archive('other', 'X-1');
  // The pending triggers wait for a slot one after the other.
  await sweepAndDelay(r);
  assert.deepEqual(r.runner.starts, ['auto app/B-1']);
  await r.runner.end('app', 'B-1', r.record('B-1', 'not_ready', head(r)));
  await r.auto.idle();
  assert.deepEqual(r.runner.starts, ['auto app/B-1', 'auto app/C-1']);
  assert.deepEqual([touchesScope([], []), touchesScope([], ['x']), touchesScope(['src/**'], ['README.md']), touchesScope(['src/**'], undefined)], [false, true, false, true]);
});

test('a landing counts at the merge time\'s full fractional precision: later by a microsecond or in another offset counts; equal with trailing zeros, or earlier below a millisecond, does not', async (t) => {
  const r = await rig('recheck-fraction');
  t.after(() => r.auto.close());
  const first = head(r);
  // The checks started at 07:55:00.123Z (a millisecond time, as a record holds it).
  const startedAgo = 5 * MINUTE - 123;
  const checkStart = r.at(-startedAgo);
  assert.match(checkStart, /:00\.123Z$/);
  for (const [ticket, dep] of [['P-1', 'D-1'], ['P-2', 'D-2'], ['P-3', 'D-3'], ['P-4', 'D-4']] as const) {
    await r.put(ticket, 'not_ready', first, `scope: [src/**]\nlands_after: [${dep}]`, startedAgo);
    r.queue.push({ workspace: 'app', ticket, force: false });
  }
  // D-1: later by 456 microseconds (the same millisecond); D-2: the same instant with trailing
  // zeros; D-3: just before it; D-4: later by 100 microseconds, written at +02:00.
  await r.land('D-1', { mrMergedAt: checkStart.replace(/Z$/, '456Z') });
  await r.land('D-2', { mrMergedAt: checkStart.replace(/Z$/, '000000Z') });
  await r.land('D-3', { mrMergedAt: checkStart.replace(/\.123Z$/, '.1229999Z') });
  await r.land('D-4', { mrMergedAt: checkStart.replace('T07:', 'T09:').replace(/Z$/, '1+02:00') });
  await sweepAndDelay(r);
  assert.deepEqual(r.runner.starts, ['auto app/P-1']);
  await r.runner.end('app', 'P-1', r.record('P-1', 'not_ready', head(r)));
  await r.auto.idle();
  assert.deepEqual(r.runner.starts, ['auto app/P-1', 'auto app/P-4']);
});

test('a dependency whose event log is too large to read, or cannot be read, lands at its merged request\'s time: a newer one triggers a re-check; an older, undated or open one does not', async (t) => {
  const r = await rig('recheck-log-unavailable');
  t.after(() => r.auto.close());
  const first = head(r);
  const started = 5 * MINUTE;
  const checkStart = Date.parse(r.at(-started));
  const iso = (offset: number): string => new Date(checkStart + offset).toISOString();
  for (const [ticket, dep] of [['S-1', 'D-1'], ['S-2', 'D-2'], ['S-3', 'D-3'], ['S-4', 'D-4'], ['U-1', 'D-5']] as const) {
    await r.put(ticket, 'not_ready', first, `scope: [src/**]\nlands_after: [${dep}]`, started);
    r.queue.push({ workspace: 'app', ticket, force: false });
  }
  // D-1..D-4: a log over the size limit (sparse; skipped, never read), its merge request merged
  // after the check started, before it, with no merge time, or still open with a later time.
  // D-1's log starts with a mark whose old merge time would have kept it from counting.
  const mark = { ts: r.at(), iteration: 1, type: 'merged_on_target', commit: null, target: 'main', merged_at: iso(-60 * MINUTE) } as EventRecord;
  await r.land('D-1', { mrMergedAt: iso(MINUTE), events: [mark] });
  await r.land('D-2', { mrMergedAt: iso(-MINUTE), events: [mark] });
  await r.land('D-3', { mrMergedAt: null, events: [mark] });
  await r.land('D-4', { mrMergedAt: iso(MINUTE), mr: 'open', events: [mark] });
  for (const ticket of ['D-1', 'D-2', 'D-3', 'D-4']) {
    await truncate(r.store.eventsPath('app', ticket), STATS_MAX_EVENTS_BYTES + 1);
  }
  // D-5: a log that is a symbolic link (unreadable), its merge request merged after the check started.
  await r.land('D-5', { mrMergedAt: iso(MINUTE) });
  await writeFile(join(temp, 'recheck-log-unavailable', 'elsewhere.jsonl'), '');
  await symlink(join(temp, 'recheck-log-unavailable', 'elsewhere.jsonl'), r.store.eventsPath('app', 'D-5'));
  await sweepAndDelay(r);
  assert.deepEqual(r.runner.starts, ['auto app/S-1']);
  await r.runner.end('app', 'S-1', r.record('S-1', 'not_ready', head(r)));
  await r.auto.idle();
  assert.deepEqual(r.runner.starts, ['auto app/S-1', 'auto app/U-1']);
  await r.runner.end('app', 'U-1', r.record('U-1', 'not_ready', head(r)));
  await r.auto.idle();
  // The replacements started after the landings: the next sweep starts nothing.
  await sweepAndDelay(r);
  assert.deepEqual(r.runner.starts, ['auto app/S-1', 'auto app/U-1']);
});

test('movedIntoScope (SF-317), the follow-up check\'s scope comparison: the same commit has not moved; another moved into scope only when a path between them matches', async (t) => {
  const r = await rig('recheck-moved-into-scope');
  t.after(() => r.auto.close());
  const first = head(r);
  const readme = await r.commit('README.md');
  const source = await r.commit('src/a.ts');
  assert.equal(await movedIntoScope(r.dir, first, first, ['src/**']), false);
  assert.equal(await movedIntoScope(r.dir, first, readme, ['src/**']), false);
  assert.equal(await movedIntoScope(r.dir, first, source, ['src/**']), true);
  assert.equal(await movedIntoScope(r.dir, readme, source, ['README.md']), false);
  // Without globs any changed path counts; a commit Git does not know, or none, counts as moved.
  assert.equal(await movedIntoScope(r.dir, first, readme, []), true);
  assert.equal(await movedIntoScope(r.dir, 'f'.repeat(40), first, ['src/**']), true);
  assert.equal(await movedIntoScope(r.dir, null, first, ['src/**']), true);
  assert.deepEqual(scopeGlobs(new Map([['scope', '[src/**]'], ['may_touch', '[docs/x.md]']])), ['src/**', 'docs/x.md']);
});

test('a fetch error skips the workspace for the sweep, logged once; the next sweep tries again', async (t) => {
  const r = await rig('recheck-fetch', true);
  t.after(() => r.auto.close());
  const errors: string[] = [];
  t.mock.method(console, 'error', (message: unknown) => void errors.push(String(message)));
  const first = head(r);
  await r.put('F-1', 'not_ready', first, 'scope: [src/**]\nlands_after: [D-1]', 5 * MINUTE);
  await r.put('F-2', 'not_ready', first, 'scope: [src/**]\nlands_after: [D-1]', 5 * MINUTE);
  r.queue.push({ workspace: 'app', ticket: 'F-1', force: false }, { workspace: 'app', ticket: 'F-2', force: false });
  // A qualifying landing of D-1; the fetch of the Tasks' base fails.
  await r.land('D-1', { mrMergedAt: r.at(-MINUTE) });
  const origin = git(r.dir, 'remote', 'get-url', 'origin').trim();
  git(r.dir, 'remote', 'set-url', 'origin', join(temp, 'recheck-fetch', 'gone.git'));
  await sweepAndDelay(r);
  assert.deepEqual(r.runner.starts, []);
  assert.equal(errors.length, 1);
  assert.match(errors[0]!, /re-check of the not-ready Task checks of app skipped this sweep: git fetch origin failed/);
  git(r.dir, 'remote', 'set-url', 'origin', origin);
  await sweepAndDelay(r);
  assert.deepEqual(r.runner.starts, ['auto app/F-1']);
  assert.equal(errors.length, 1);
});

test('a target that fails after another of the same workspace resolved skips every not-ready re-check of the workspace for the sweep; a failed check\'s retry still runs', async (t) => {
  const r = await rig('recheck-target-order');
  t.after(() => r.auto.close());
  const errors: string[] = [];
  t.mock.method(console, 'error', (message: unknown) => void errors.push(String(message)));
  const first = head(r);
  // S-1 on main (resolves) comes first in the queue, S-2 on a continued branch that does not exist
  // yet after it; S-3's check failed.
  await r.put('S-1', 'not_ready', first, 'scope: [src/**]\nlands_after: [D-1]', 5 * MINUTE);
  await r.put('S-2', 'not_ready', first, 'continues: later\nscope: [src/**]\nlands_after: [D-1]', 5 * MINUTE);
  await r.put('S-3', 'failed', null);
  for (const ticket of ['S-1', 'S-2', 'S-3']) {
    r.queue.push({ workspace: 'app', ticket, force: false });
  }
  await r.land('D-1', { mrMergedAt: r.at(-MINUTE) });
  // Two sweeps: no re-check of S-1 or S-2, one warning each; S-3's retry once its 15 minutes passed.
  await sweepAndDelay(r);
  assert.deepEqual(r.runner.starts, []);
  await sweepAndDelay(r);
  assert.deepEqual(r.runner.starts, ['auto app/S-3']);
  assert.equal(errors.length, 2);
  assert.ok(errors.every((error) => /re-check of the not-ready Task checks of app skipped this sweep: The base "later" was not found/.test(error)), errors.join('\n'));
  await r.runner.end('app', 'S-3', r.record('S-3', 'ready', head(r)));
  await r.auto.idle();
  // Once the branch exists, the next sweep re-checks both.
  git(r.dir, 'branch', 'later');
  await sweepAndDelay(r);
  assert.deepEqual(r.runner.starts, ['auto app/S-3', 'auto app/S-1']);
  await r.runner.end('app', 'S-1', r.record('S-1', 'not_ready', head(r)));
  await r.auto.idle();
  assert.deepEqual(r.runner.starts, ['auto app/S-3', 'auto app/S-1', 'auto app/S-2']);
  assert.equal(errors.length, 2);
});

test('a check a Task edit scheduled while the sweep read a later ticket is left alone: the sweep\'s moved re-check does not replace it, and it runs and is notified as an ordinary check', async (t) => {
  const r = await rig('recheck-busy-meanwhile');
  t.after(() => r.auto.close());
  const first = head(r);
  await r.put('E-1', 'not_ready', first, 'scope: [src/**]\nlands_after: [D-1]', 5 * MINUTE);
  await r.put('E-2', 'not_ready', first, 'scope: [src/**]\nlands_after: [D-2]', 5 * MINUTE);
  r.queue.push({ workspace: 'app', ticket: 'E-1', force: false }, { workspace: 'app', ticket: 'E-2', force: false });
  await r.land('D-1', { mrMergedAt: r.at(-MINUTE) });
  await r.land('D-2', { mrMergedAt: r.at(-MINUTE) });
  // E-1's landing qualified; while the sweep reads D-2's (E-2's dependency), E-1's Task is edited
  // and the edit triggers an ordinary check of the new text, which has no record.
  const edited = text('E-1', 'scope: [src/**, docs/**]\nlands_after: [D-1]');
  r.whileReading.set('app/D-2', async () => {
    await writeFile(join(r.dir, '.software-factory', 'E-1.md'), edited);
    r.auto.trigger('app', 'E-1');
  });
  await sweepAndDelay(r);
  assert.equal(r.whileReading.size, 0);
  assert.deepEqual(r.runner.starts, ['auto app/E-1']);
  // The edit's check ends not_ready: notified, being no moved re-check. Then E-2's re-check runs.
  await r.runner.end('app', 'E-1', { ...r.record('E-1', 'not_ready', head(r)), sha256: taskSha256(edited) });
  await r.auto.idle();
  assert.deepEqual(r.ended.map((record) => record.ticket), ['E-1']);
  assert.deepEqual(r.runner.starts, ['auto app/E-1', 'auto app/E-2']);
});

test('a moved re-check whose record another check replaced before it fired is dropped: a manual Check that started after the landing leaves no landing to act on', async (t) => {
  const r = await rig('recheck-replaced');
  t.after(() => r.auto.close());
  const first = head(r);
  await r.put('M-1', 'not_ready', first, 'scope: [src/**]\nlands_after: [D-1]', 5 * MINUTE);
  await r.put('M-2', 'not_ready', first, 'scope: [src/**]\nlands_after: [D-2]', 5 * MINUTE);
  r.queue.push({ workspace: 'app', ticket: 'M-1', force: false }, { workspace: 'app', ticket: 'M-2', force: false });
  await r.land('D-1', { mrMergedAt: r.at(-MINUTE) });
  await r.land('D-2', { mrMergedAt: r.at(-MINUTE) });
  // M-1's landing qualified; while the sweep reads D-2's, a manual Check of M-1's same text starts
  // and ends not_ready, its record started after D-1 landed.
  r.whileReading.set('app/D-2', async () => {
    r.runner.manual('app', 'M-1');
    await r.runner.end('app', 'M-1', r.record('M-1', 'not_ready', first));
  });
  await sweepAndDelay(r);
  assert.equal(r.whileReading.size, 0);
  // The moved trigger fired on the replacement record: dropped. M-2's own re-check runs.
  assert.deepEqual(r.runner.starts, ['manual app/M-1', 'auto app/M-2']);
  await r.runner.end('app', 'M-2', r.record('M-2', 'not_ready', head(r)));
  await r.auto.idle();
  // No landing came after either record started: the next sweep starts nothing.
  await sweepAndDelay(r);
  assert.deepEqual(r.runner.starts, ['manual app/M-1', 'auto app/M-2']);
  assert.deepEqual(r.ended, []);
});
