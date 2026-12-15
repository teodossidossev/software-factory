// SF-397: the user's confirmation of a job's paired screenshots (src/execution/visual-confirm.ts):
// the current visual result (the latest published one of the current iteration, by the SHA-256 of its
// bytes), each refusal with its code and words, the one visual_confirmed event, a repeated and a
// concurrent confirmation, and what the job's detail shows.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { FactoryError } from '../src/errors.js';
import { type Job, JobStore } from '../src/jobs.js';
import { commandClassic, resultPath, writeResultAt } from '../src/review-result-store.js';
import { type ResultEvidence, visualResult } from '../src/review-results.js';
import { CASE_ROLES, VISUAL_REASONS, type VisualCase, type VisualCaseStatus, visualEvidence, visualFolder } from '../src/visual-result.js';
import { CONFIRM_REFUSALS, confirmScreenshots, currentVisualResult, screenshotsUnconfirmed, visualConfirmation } from '../src/execution/visual-confirm.js';

const root = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), 'sf-visual-confirm-'));
after(() => rm(root, { recursive: true, force: true }));
let counter = 0;

const WS = 'app';
const T0 = '2026-12-15T10:00:00.000Z';
const A1 = '20261215T100000000Z-0000000a';
const A2 = '20261215T110000000Z-0000000b';

function jobOf(extra: Partial<Job> = {}): Job {
  return {
    workspace: WS, ticket: 'T-1', branch: 'T-1-x', base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, target_commit: null,
    worktree: null, prepared_commit: null, mr_attempts: 1, mr_conflict_turn: false, fixes: 0, gate_fixes: 0, gate_tokens: 0, state: 'preparing_mr',
    iteration: 2, session_id: null, mr: null, created_at: T0, updated_at: T0, engine: 'workflow', ...extra,
  };
}

// A store with the job written.
async function storeWith(job: Job = jobOf()): Promise<JobStore> {
  counter += 1;
  const jobs = new JobStore(join(root, `state-${counter}`));
  await jobs.write(job);
  return jobs;
}

// A visual result of the job's iteration (or another) at attempt, its cases of the statuses given;
// the SHA-256 of its bytes.
async function putVisual(jobs: JobStore, job: Job, attempt: string, statuses: readonly VisualCaseStatus[], iteration = job.iteration): Promise<string> {
  const cases: VisualCase[] = statuses.map((status, position) => {
    const index = position + 1;
    const roles = status === 'failed' ? [] : CASE_ROLES[status];
    return {
      index, id: `case-${index}`, label: `Case ${index}`, status, side: status === 'failed' ? 'both' : null, reason: status === 'failed' ? 'capture_failed' : null,
      files: Object.fromEntries(roles.map((role) => [role, `${visualFolder(attempt)}${visualEvidence(role, index)}`])),
    };
  });
  const evidence: ResultEvidence[] = cases.flatMap((entry) => Object.entries(entry.files).map(([role, path]) => ({ kind: 'screenshot' as const, path, note: role, producer: 'visual', created_at: T0 })));
  const status = statuses.includes('failed') ? 'needs_human' : 'pass';
  const result = visualResult(iteration, status, status === 'pass' ? null : VISUAL_REASONS.incomplete, { target_commit: null, change_tree: null, profile_sha256: null, cases },
    { evidence, omissions: [] }, { startedAt: T0, endedAt: T0 }, attempt);
  const path = await writeResultAt(commandClassic(jobs.dir(job.workspace, job.ticket), 'visual', iteration), result);
  return createHash('sha256').update(await readFile(path)).digest('hex');
}

// The operation lock as Core holds it: one work at a time, in order.
function serialLock(): { locked<T>(work: () => Promise<T>): Promise<T> } {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    locked<T>(work: () => Promise<T>): Promise<T> {
      const run = tail.then(work, work);
      tail = run.catch(() => undefined);
      return run;
    },
  };
}

const portsOf = (jobs: JobStore) => ({ store: { jobs }, locks: serialLock() });

async function confirmedEvents(jobs: JobStore, job: Job): Promise<Array<Record<string, unknown>>> {
  const text = await readFile(jobs.eventsPath(job.workspace, job.ticket), 'utf8').catch(() => '');
  return text.split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as Record<string, unknown>).filter((event) => event.type === 'visual_confirmed');
}

const refusal = (message: string) => (error: unknown): boolean => error instanceof FactoryError && error.code === 'screenshots_unconfirmable' && error.message === message;

test('the current visual result is the newest of the current iteration, named by the SHA-256 of its bytes; an older iteration\'s is none; a newest one that does not read back is unreadable', async () => {
  const job = jobOf();
  const jobs = await storeWith(job);
  assert.equal(await currentVisualResult(jobs, job), undefined);
  await putVisual(jobs, job, A2, ['different'], 1);
  assert.equal(await currentVisualResult(jobs, job), undefined);
  await putVisual(jobs, job, A1, ['equal']);
  const newest = await putVisual(jobs, job, A2, ['different', 'failed']);
  const current = await currentVisualResult(jobs, job);
  assert.ok(current !== undefined && current !== 'unreadable');
  assert.deepEqual([current.sha256, current.result.attempt, current.result.visual?.cases?.map((entry) => entry.status)], [newest, A2, ['different', 'failed']]);
  // A newest file that does not parse is unreadable: the older one never stands in for it.
  const later = '20261215T120000000Z-0000000c';
  await writeFile(resultPath(commandClassic(jobs.dir(WS, 'T-1'), 'visual', 2), later), '{"not": "a result"}\n');
  assert.equal(await currentVisualResult(jobs, job), 'unreadable');
  assert.equal(await screenshotsUnconfirmed(jobs, job), 'unreadable');
  assert.equal(await visualConfirmation(jobs, job), null);
  // A link in its place is unreadable too.
  await rm(resultPath(commandClassic(jobs.dir(WS, 'T-1'), 'visual', 2), later));
  await symlink(resultPath(commandClassic(jobs.dir(WS, 'T-1'), 'visual', 2), A2), resultPath(commandClassic(jobs.dir(WS, 'T-1'), 'visual', 2), later));
  assert.equal(await currentVisualResult(jobs, job), 'unreadable');
});

test('each refusal is screenshots_unconfirmable with its words, in order: the sha256\'s form, a finished job, no current result, another result (naming the current one), no difference; nothing is appended', async () => {
  const job = jobOf();
  const jobs = await storeWith(job);
  const ports = portsOf(jobs);
  const confirm = (sha256: string, ticket = 'T-1') => confirmScreenshots(ports, WS, ticket, sha256, 'cli');
  for (const bad of ['', 'C'.repeat(64), 'c'.repeat(63), 'c'.repeat(65), `${'c'.repeat(63)}g`, ` ${'c'.repeat(64)}`]) {
    await assert.rejects(confirm(bad), refusal(CONFIRM_REFUSALS.sha256), JSON.stringify(bad));
  }
  await assert.rejects(confirm('c'.repeat(64)), refusal('The job has no screenshots to confirm.'));
  const equal = await putVisual(jobs, job, A1, ['equal', 'equal']);
  await assert.rejects(confirm('c'.repeat(64)), refusal(`These are not the job's current screenshots: the current ones are ${equal}.`));
  await assert.rejects(confirm(equal), refusal('The current screenshots have no differences to confirm.'));
  // Failed cases alone have nothing to confirm either.
  const failed = await putVisual(jobs, job, A2, ['failed', 'equal']);
  await assert.rejects(confirm(failed), refusal(CONFIRM_REFUSALS.same));
  // An older result than the current one is another result.
  await assert.rejects(confirm(equal), refusal(CONFIRM_REFUSALS.other(failed)));
  // Finished: aborted, merged, archived; the form is checked first.
  for (const finished of [jobOf({ state: 'aborted' }), jobOf({ state: 'pushed', mr: { host: 'github', number: 7, url: 'https://github.com/a/b/pull/7', state: 'merged' } })]) {
    await jobs.write(finished);
    await assert.rejects(confirm(failed), refusal('The job is finished.'), finished.state);
    await assert.rejects(confirm('nope'), refusal(CONFIRM_REFUSALS.sha256), finished.state);
  }
  await jobs.write(job);
  await jobs.archive(WS, 'T-1');
  await assert.rejects(confirm(failed), refusal(CONFIRM_REFUSALS.finished));
  await assert.rejects(confirm(failed, 'T-2'), { code: 'job_not_found' });
  await assert.rejects(confirm(failed, '../T-1'), { code: 'invalid_ticket' });
  assert.deepEqual(await confirmedEvents(jobs, job), []);
});

test('a confirmation of the current result with a different case appends one visual_confirmed event; again (from either actor), or twice at once, it returns the first and appends nothing; a later capture needs its own', async () => {
  const job = jobOf();
  const jobs = await storeWith(job);
  const ports = portsOf(jobs);
  const sha256 = await putVisual(jobs, job, A1, ['equal', 'different', 'failed']);
  assert.equal(await screenshotsUnconfirmed(jobs, job), true);
  assert.deepEqual(await visualConfirmation(jobs, job), { sha256, confirmed: null });
  // Two at once under the operation lock: one event, the same answer.
  const [first, second] = await Promise.all([confirmScreenshots(ports, WS, 'T-1', sha256, 'dashboard'), confirmScreenshots(ports, WS, 'T-1', sha256, 'cli')]);
  assert.equal(first.actor, 'dashboard');
  assert.deepEqual(second, first);
  assert.deepEqual(first, { sha256, at: first.at, actor: 'dashboard' });
  const events = await confirmedEvents(jobs, job);
  assert.deepEqual(events, [{ ts: first.at, iteration: 2, type: 'visual_confirmed', sha256, actor: 'dashboard', at: first.at }]);
  assert.deepEqual(await confirmScreenshots(ports, WS, 'T-1', sha256, 'cli'), first);
  assert.equal((await confirmedEvents(jobs, job)).length, 1);
  assert.equal(await screenshotsUnconfirmed(jobs, job), false);
  assert.deepEqual(await visualConfirmation(jobs, job), { sha256, confirmed: { at: first.at, actor: 'dashboard' } });
  // A later capture with differences is another result: unconfirmed until its own confirmation.
  const later = await putVisual(jobs, job, A2, ['different']);
  assert.notEqual(later, sha256);
  assert.equal(await screenshotsUnconfirmed(jobs, job), true);
  assert.deepEqual(await visualConfirmation(jobs, job), { sha256: later, confirmed: null });
  const own = await confirmScreenshots(ports, WS, 'T-1', later, 'cli');
  assert.deepEqual(await visualConfirmation(jobs, job), { sha256: later, confirmed: { at: own.at, actor: 'cli' } });
  assert.equal((await confirmedEvents(jobs, job)).length, 2);
});

test('the job\'s detail shows no confirmation without a current result with differences: none, equal only, failed only; an event of another shape confirms nothing', async () => {
  const job = jobOf();
  const jobs = await storeWith(job);
  assert.equal(await visualConfirmation(jobs, job), null);
  assert.equal(await screenshotsUnconfirmed(jobs, job), false);
  await putVisual(jobs, job, A1, ['equal']);
  assert.equal(await visualConfirmation(jobs, job), null);
  await putVisual(jobs, job, A2, ['failed', 'failed']);
  assert.equal(await visualConfirmation(jobs, job), null);
  assert.equal(await screenshotsUnconfirmed(jobs, job), false);
  // Events of another shape never confirm.
  await mkdir(jobs.dir(WS, 'T-1'), { recursive: true });
  await jobs.appendEvent(WS, 'T-1', { ts: T0, iteration: 2, type: 'visual_unsaved', attempt: A2 });
  assert.equal(await screenshotsUnconfirmed(jobs, job), false);
});
