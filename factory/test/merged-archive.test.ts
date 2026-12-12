// The pass of merged jobs (Execution.archiveMergedJobs): a pushed job whose commit is on its
// target's history after a fetch of the target, or whose merge request the Git host reports merged
// (recorded, or found by its branch), is logged merged_on_target (with how, mr and commit) and
// archived as the Done card's Archive does (its active Task file too); one not merged stays; a
// failed fetch or host read leaves the jobs alone and is logged once. A handed-over job is archived
// only on the host's word, after Merged — archive's first step; no ref is read and nothing fetched
// for it; a job with continues is never looked up on the host. The pass never pulls, checks out or
// writes in the user's checkout (a git first on PATH records every command), and sends the host
// only GET requests (a fake GitHub on loopback). The MR findings record of each archived run: staged
// by the pass's automatic discovery, Merged — archive, a Reset after sf mr merge, and Start and
// Restart over a finished job; the drain the pass starts completes it, and the Archive and the
// next passes complete while its reads stall.
import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import type { EventRecord, Job } from '../src/jobs.js';
import { type FindingsRecord, readFindings } from '../src/mr-findings.js';
import { startFakeForge } from './support/fake-forge.js';
import { git, putTask } from './support/harness.js';
import {
  archivedDirs, checkoutView, fakeGithub, githubOrigin, handedOver, localConfig, loggedCommands, mergedEvents, mergeOnHost, pushedBranch, pushedJob, recordingGit, WRITES, type World, world,
} from './support/merged.js';

const TIMEOUT = { timeout: 60_000 };
const mr = (number: number, state: 'open' | 'closed' | 'merged', merge_commit: string | null = null, merged_at?: string): Job['mr'] => ({
  host: 'github', number, url: `https://github.com/acme/app/pull/${number}`, state, merge_commit, ...(merged_at !== undefined ? { merged_at } : {}),
});

// The ticket T-9 that lands after the given tickets, and their states as the start screen shows them.
async function landsAfter(w: World, tickets: string[]): Promise<() => Promise<string[]>> {
  await mkdir(join(w.repo, '.software-factory'), { recursive: true });
  await writeFile(join(w.repo, '.software-factory', 'T-9.md'), `---\nticket: T-9\ntitle: Nine\nbase: main\nlands_after: [${tickets.join(', ')}]\n---\n\n# T-9: Nine\n`);
  return async () => ((await w.setup.tickets()).find((row) => row.ticket === 'T-9')?.lands_after ?? []).map((row) => `${row.ticket} ${row.state}`);
}

// console.error's lines while work runs.
async function logged(work: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const error = console.error;
  console.error = (...args: unknown[]) => void lines.push(args.map(String).join(' '));
  try {
    await work();
  } finally {
    console.error = error;
  }
  return lines;
}

test('merged pass: a pushed job whose commit is on the target after a fetch is logged (how base) and archived with its Task file; one not on it stays', TIMEOUT, async () => {
  const w = await world('merged-pass');
  const merged = pushedBranch(w, 'T-1-one', 'one.txt');
  const open = pushedBranch(w, 'T-2-two', 'two.txt');
  mergeOnHost(w, 'T-1-one');
  await putTask(w.env, w.repo, 'T-1', 'One');
  await putTask(w.env, w.repo, 'T-2', 'Two');
  await w.jobs.write(pushedJob('T-1', 'T-1-one', merged));
  await w.jobs.write(pushedJob('T-2', 'T-2-two', open));
  const before = checkoutView(w.repo);
  const recorder = await recordingGit(w.env);
  let archived: Job[];
  try {
    archived = await w.execution.archiveMergedJobs();
  } finally {
    recorder.restore();
  }

  assert.deepEqual(archived.map((job) => job.ticket), ['T-1']);
  assert.equal(await w.jobs.read('app', 'T-1'), undefined);
  const [dir] = await archivedDirs(w, 'T-1');
  assert.equal(dir?.job.ticket, 'T-1');
  assert.deepEqual(mergedEvents(dir), [{ commit: merged, target: 'main', how: 'base' }]);
  // The active Task file went to the archive, as the Done card's Archive does.
  assert.deepEqual(await readdir(join(w.repo, '.software-factory', 'archive')), ['T-1.md']);
  // T-2 is not on main: untouched.
  assert.equal((await w.jobs.read('app', 'T-2'))?.state, 'pushed');
  assert.ok((await readdir(join(w.repo, '.software-factory'))).includes('T-2.md'));
  // The branches and their commits stay; the checkout's HEAD, branches and files are as they were.
  assert.equal(git(w.repo, 'rev-parse', 'refs/remotes/origin/T-1-one').trim(), merged);
  assert.equal(checkoutView(w.repo), before);
  // No pull, checkout, reset, merge, commit or branch change; the fetch is the one of the target.
  const commands = await loggedCommands(recorder.log);
  for (const { command } of commands) {
    assert.doesNotMatch(command, WRITES, command);
  }
  assert.ok(commands.some(({ cwd, command }) => cwd === w.repo && command === 'fetch --no-tags origin main'), JSON.stringify(commands));
});

test('merged pass with the Git host: a recorded merged merge request archives without a request; a recorded open one the host reports merged, and a merged pull request of the branch after a squash merge, archive (how host); one merged before the job was created does not; only GET requests', TIMEOUT, async () => {
  const fake = await startFakeForge('github', 'acme/app');
  try {
    const w = await world('merged-pass-host', fakeGithub(fake.url));
    await githubOrigin(w);
    const one = pushedBranch(w, 'T-1-one', 'one.txt');
    const two = pushedBranch(w, 'T-2-two', 'two.txt');
    const three = pushedBranch(w, 'T-3-three', 'three.txt');
    const four = pushedBranch(w, 'T-4-four', 'four.txt');
    // None of them is on main: no ancestor of origin/main tells (T-3's squash merge left none).
    const squash = 'f'.repeat(40);
    const opened = (number: number, branch: string) => ({ number, branch, base: 'main', title: `PR ${number}`, body: '', state: 'open' as const, draft: false, mergeable: true, mergeableState: 'clean', detailed: 'mergeable', merge_commit: null, author_id: 5 });
    fake.mrs.push(
      { ...opened(1, 'T-2-two'), state: 'merged', merge_commit: 'a'.repeat(40) },
      { ...opened(2, 'T-3-three'), state: 'merged', merge_commit: squash },
      // T-4-four's pull request of an older job of the same name, merged before T-4's job was created.
      { ...opened(3, 'T-4-four'), state: 'merged', merge_commit: 'b'.repeat(40), merged_at: '2026-11-01T10:00:00Z' },
      // T-1's recorded one, read only by the findings drain after the Archive.
      { ...opened(7, 'elsewhere'), state: 'merged', merge_commit: 'e'.repeat(40), merged_at: '2026-11-04T12:00:00Z' },
    );
    for (const number of [1, 2, 7]) {
      for (const path of [`/repos/acme/app/pulls/${number}/comments`, `/repos/acme/app/issues/${number}/comments`, `/repos/acme/app/pulls/${number}/reviews`]) {
        fake.lists[path] = [];
      }
    }
    await w.jobs.write(pushedJob('T-1', 'T-1-one', one, mr(7, 'merged', 'e'.repeat(40), '2026-11-04T12:00:00Z')));
    await w.jobs.write(pushedJob('T-2', 'T-2-two', two, mr(1, 'open')));
    await w.jobs.write(pushedJob('T-3', 'T-3-three', three));
    await w.jobs.write(pushedJob('T-4', 'T-4-four', four));
    const states = await landsAfter(w, ['T-3', 'T-4']);
    assert.deepEqual(await states(), ['T-3 pushed', 'T-4 pushed']);

    assert.deepEqual((await w.execution.archiveMergedJobs()).map((job) => job.ticket), ['T-1', 'T-2', 'T-3']);
    assert.deepEqual(mergedEvents((await archivedDirs(w, 'T-1'))[0]), [{ commit: 'e'.repeat(40), target: 'main', how: 'host', mr: 7 }]);
    assert.deepEqual(mergedEvents((await archivedDirs(w, 'T-2'))[0]), [{ commit: 'a'.repeat(40), target: 'main', how: 'host', mr: 1 }]);
    assert.deepEqual(mergedEvents((await archivedDirs(w, 'T-3'))[0]), [{ commit: squash, target: 'main', how: 'host', mr: 2 }]);
    assert.equal((await w.jobs.read('app', 'T-4'))?.state, 'pushed');
    // The auto-archived job counts as merged for the ticket that lands after it (its merged_on_target).
    assert.deepEqual(await states(), ['T-3 merged', 'T-4 pushed']);
    // GET only; T-1's recorded merge was not asked again: the one status read of #7 is the findings
    // drain's, which completes every record once.
    await w.execution.drainFindings();
    assert.deepEqual([...new Set(fake.requests.map((r) => r.method))], ['GET']);
    assert.equal(fake.requests.filter((r) => r.path === '/repos/acme/app/pulls/7').length, 1, JSON.stringify(fake.requests.map((r) => r.path)));
    assert.ok(fake.requests.some((r) => r.path === '/repos/acme/app/pulls/1'));
    // The branches stay on origin.
    assert.equal(git(w.repo, 'rev-parse', 'refs/remotes/origin/T-3-three').trim(), three);
  } finally {
    await fake.close();
  }
});

test('merged pass and the host merge time: a stored time needs no read, a missing one one status read, a failed read still archives; an open record the host merged is written merged; a branch discovery leaves job.mr null; old and continued branches are left out; a retry keeps the first mark', TIMEOUT, async () => {
  const fake = await startFakeForge('github', 'acme/app');
  try {
    const w = await world('merged-pass-time', fakeGithub(fake.url));
    await githubOrigin(w);
    const tips = Object.fromEntries(['T-1', 'T-2', 'T-3', 'T-4', 'T-5', 'T-6', 'T-7', 'T-8'].map((ticket, index) => [ticket, pushedBranch(w, `${ticket}-b`, `${index}.txt`)]));
    const pull = (number: number, branch: string, state: 'open' | 'merged', merged_at?: string) => ({
      number, branch, base: 'main', title: `PR ${number}`, body: '', state, draft: false, mergeable: true, mergeableState: 'clean', detailed: 'mergeable',
      merge_commit: state === 'merged' ? 'a'.repeat(40) : null, ...(merged_at !== undefined ? { merged_at } : {}), author_id: 5,
    });
    // The findings drain reads each archived merge request once, after the Archive (T-1's #7 too).
    for (const number of [1, 2, 3, 4, 7]) {
      for (const path of [`/repos/acme/app/pulls/${number}/comments`, `/repos/acme/app/issues/${number}/comments`, `/repos/acme/app/pulls/${number}/reviews`]) {
        fake.lists[path] = [];
      }
    }
    fake.mrs.push(
      pull(7, 'elsewhere', 'merged', '2026-11-04T10:00:00Z'),
      pull(1, 'T-2-b', 'merged', '2026-11-04T13:00:00.000+01:00'),
      pull(2, 'T-3-b', 'merged', '2026-11-04T14:00:00Z'),
      pull(3, 'T-4-b', 'merged', '2026-11-04T15:00:00-05:00'),
      pull(4, 'T-5-b', 'merged', '2026-11-04T16:00:00Z'),
      // T-6-b's pull request of an older job of the same name; T-7 continues T-7-old, merged without a time.
      pull(5, 'T-6-b', 'merged', '2026-11-01T10:00:00Z'),
      pull(6, 'T-7-old', 'merged', '2026-11-04T17:00:00Z'),
      pull(8, 'T-8-b', 'merged', '2026-11-04T18:00:00Z'),
    );
    const url = (number: number): string => `https://github.com/acme/app/pull/${number}`;
    await w.jobs.write(pushedJob('T-1', 'T-1-b', tips['T-1']!, mr(7, 'merged', 'e'.repeat(40), '2026-11-04T12:00:00+02:00')));
    await w.jobs.write(pushedJob('T-2', 'T-2-b', tips['T-2']!, mr(1, 'merged', null)));
    await w.jobs.write(pushedJob('T-3', 'T-3-b', tips['T-3']!, mr(2, 'merged', 'b'.repeat(40))));
    await w.jobs.write(pushedJob('T-4', 'T-4-b', tips['T-4']!, mr(3, 'open')));
    await w.jobs.write(pushedJob('T-5', 'T-5-b', tips['T-5']!));
    await w.jobs.write(pushedJob('T-6', 'T-6-b', tips['T-6']!));
    await w.jobs.write({ ...pushedJob('T-7', 'T-7-b', tips['T-7']!, mr(6, 'merged')), continues: 'T-7-old' });
    // T-8 was marked by an earlier run whose Archive failed: the mark and its ts stay.
    await w.jobs.write(pushedJob('T-8', 'T-8-b', tips['T-8']!, mr(8, 'merged', null, '2026-11-04T18:00:00Z')));
    const earlier = { ts: '2026-11-04T18:30:00.000Z', iteration: 1, type: 'merged_on_target', commit: null, target: 'main', how: 'host', mr: 8 };
    await writeFile(w.jobs.eventsPath('app', 'T-8'), `${JSON.stringify(earlier)}\n`);
    fake.fail.push({ match: /^GET \/repos\/acme\/app\/pulls\/2$/, status: 500, body: { message: 'Server Error' } });

    let archived: Job[] = [];
    const lines = await logged(async () => {
      archived = await w.execution.archiveMergedJobs();
      await w.execution.drainFindings();
    });
    assert.deepEqual(archived.map((job) => job.ticket), ['T-1', 'T-2', 'T-3', 'T-4', 'T-5', 'T-8']);
    assert.equal(lines.length, 1, lines.join('\n'));
    assert.match(lines[0]!, /^app: the pass of merged jobs could not read GitHub: .*500/);
    // The pass's reads, then one status read each of the drain (T-8's mark names no merge request:
    // its record is a gap, never read).
    const reads = (number: number): number => fake.requests.filter((r) => r.path === `/repos/acme/app/pulls/${number}`).length;
    assert.deepEqual([7, 1, 2, 3, 6, 8].map(reads), [1, 2, 2, 2, 0, 0]);
    assert.deepEqual([...new Set(fake.requests.map((r) => r.method))], ['GET']);

    const raw = async (ticket: string): Promise<{ job: Job; marks: Array<Record<string, unknown>> }> => {
      const [dir] = await archivedDirs(w, ticket);
      return { job: dir!.job, marks: dir!.events.filter((event) => event.type === 'merged_on_target').map(({ iteration: _iteration, ...mark }) => mark) };
    };
    const mark = (fields: Record<string, unknown>): Record<string, unknown> => ({ type: 'merged_on_target', target: 'main', how: 'host', ...fields, ts: undefined });
    const withoutTs = (marks: Array<Record<string, unknown>>): Array<Record<string, unknown>> => marks.map((entry) => ({ ...entry, ts: undefined }));
    // A stored time: the mark carries it, no read.
    const t1 = await raw('T-1');
    assert.deepEqual(withoutTs(t1.marks), [mark({ commit: 'e'.repeat(40), mr: 7, mr_host: 'github', mr_url: url(7), merged_at: '2026-11-04T12:00:00+02:00' })]);
    // A missing time and a null commit: both filled from the one status read.
    const t2 = await raw('T-2');
    assert.deepEqual(t2.job.mr, { ...mr(1, 'merged', 'a'.repeat(40)), merged_at: '2026-11-04T13:00:00.000+01:00' });
    assert.deepEqual(withoutTs(t2.marks), [mark({ commit: 'a'.repeat(40), mr: 1, mr_host: 'github', mr_url: url(1), merged_at: '2026-11-04T13:00:00.000+01:00' })]);
    // The read failed: the recorded merge archives without a time.
    const t3 = await raw('T-3');
    assert.deepEqual(t3.job.mr, mr(2, 'merged', 'b'.repeat(40)));
    assert.deepEqual(withoutTs(t3.marks), [mark({ commit: 'b'.repeat(40), mr: 2, mr_host: 'github', mr_url: url(2) })]);
    // Recorded open, merged on the host: job.json says merged, with the commit and the time.
    const t4 = await raw('T-4');
    assert.deepEqual(t4.job.mr, { ...mr(3, 'merged', 'a'.repeat(40)), merged_at: '2026-11-04T15:00:00-05:00' });
    assert.deepEqual(withoutTs(t4.marks), [mark({ commit: 'a'.repeat(40), mr: 3, mr_host: 'github', mr_url: url(3), merged_at: '2026-11-04T15:00:00-05:00' })]);
    // Found by its branch: the mark names the pull request, job.mr stays null.
    const t5 = await raw('T-5');
    assert.equal(t5.job.mr, null);
    assert.deepEqual(withoutTs(t5.marks), [mark({ commit: 'a'.repeat(40), mr: 4, mr_host: 'github', mr_url: url(4), merged_at: '2026-11-04T16:00:00Z' })]);
    // Merged before the job was created, or a continued branch: not archived, not read for T-7.
    assert.deepEqual([(await w.jobs.read('app', 'T-6'))?.state, (await w.jobs.read('app', 'T-7'))?.state], ['pushed', 'pushed']);
    // The retry: one mark, the first, with its ts.
    const t8 = await raw('T-8');
    assert.deepEqual(t8.marks, [{ ts: earlier.ts, type: 'merged_on_target', commit: null, target: 'main', how: 'host', mr: 8 }]);
  } finally {
    await fake.close();
  }
});

test('merged pass: a merge request recorded or replaced while the host answered is not marked: no merged_on_target, job.json as the other writer left it', TIMEOUT, async () => {
  const fake = await startFakeForge('github', 'acme/app');
  try {
    const w = await world('merged-pass-race', fakeGithub(fake.url));
    await githubOrigin(w);
    const one = pushedBranch(w, 'T-1-b', 'one.txt');
    const two = pushedBranch(w, 'T-2-b', 'two.txt');
    const pull = (number: number, branch: string) => ({
      number, branch, base: 'main', title: `PR ${number}`, body: '', state: 'merged' as const, draft: false, mergeable: true, mergeableState: 'clean', detailed: 'mergeable', merge_commit: 'a'.repeat(40), merged_at: '2026-11-04T13:00:00Z',
    });
    fake.mrs.push(pull(1, 'T-1-b'), pull(2, 'T-2-b'));
    await w.jobs.write(pushedJob('T-1', 'T-1-b', one, mr(1, 'open')));
    await w.jobs.write(pushedJob('T-2', 'T-2-b', two));
    // T-1's record replaced by another merge request, T-2 given one, while the host answers.
    const replaced = mr(9, 'open');
    fake.hold.push(
      { match: /^GET \/repos\/acme\/app\/pulls\/1$/, run: async () => { await w.jobs.write({ ...(await w.jobs.read('app', 'T-1'))!, mr: replaced }); } },
      { match: /^GET \/repos\/acme\/app\/pulls$/, run: async () => { await w.jobs.write({ ...(await w.jobs.read('app', 'T-2'))!, mr: replaced }); } },
    );
    assert.deepEqual(await w.execution.archiveMergedJobs(), []);
    for (const ticket of ['T-1', 'T-2']) {
      const job = (await w.jobs.read('app', ticket))!;
      assert.deepEqual([job.state, job.mr], ['pushed', replaced], ticket);
      const events = await readFile(w.jobs.eventsPath('app', ticket), 'utf8').catch(() => '');
      assert.doesNotMatch(events, /merged_on_target/, ticket);
    }
  } finally {
    await fake.close();
  }
});

test('merged pass: a status of another URL than the record\'s is no merge (a merged record archives on its own evidence); a time recorded during the read is the mark\'s; a job that became a continuation during the read is not marked', TIMEOUT, async () => {
  const fake = await startFakeForge('github', 'acme/app');
  try {
    const w = await world('merged-pass-identity', fakeGithub(fake.url));
    await githubOrigin(w);
    const tips = Object.fromEntries(['T-1', 'T-2', 'T-3', 'T-4'].map((ticket, index) => [ticket, pushedBranch(w, `${ticket}-b`, `${index}.txt`)]));
    const pull = (number: number, branch: string) => ({
      number, branch, base: 'main', title: `PR ${number}`, body: '', state: 'merged' as const, draft: false, mergeable: true, mergeableState: 'clean', detailed: 'mergeable', merge_commit: 'a'.repeat(40), merged_at: '2026-11-04T13:00:00Z',
    });
    fake.mrs.push(pull(1, 'T-1-b'), pull(2, 'T-2-b'), pull(3, 'T-3-b'), pull(4, 'T-4-b'));
    // T-1 and T-2 recorded with another repository's URL (the origin moved): the host's #1 and #2 are not theirs.
    const elsewhere = (number: number, state: 'open' | 'merged'): Job['mr'] => ({ host: 'github', number, url: `https://github.com/acme/other/pull/${number}`, state, merge_commit: null });
    await w.jobs.write(pushedJob('T-1', 'T-1-b', tips['T-1']!, elsewhere(1, 'open')));
    await w.jobs.write(pushedJob('T-2', 'T-2-b', tips['T-2']!, elsewhere(2, 'merged')));
    await w.jobs.write(pushedJob('T-3', 'T-3-b', tips['T-3']!, mr(3, 'open')));
    await w.jobs.write(pushedJob('T-4', 'T-4-b', tips['T-4']!, mr(4, 'open')));
    fake.hold.push(
      // A Refresh records T-3's first time while the pass reads it; the host then answers another.
      { match: /^GET \/repos\/acme\/app\/pulls\/3$/, run: async () => { await w.jobs.write({ ...(await w.jobs.read('app', 'T-3'))!, mr: { ...mr(3, 'merged', 'b'.repeat(40))!, merged_at: '2026-11-04T12:59:00+01:00' } }); } },
      // T-4 becomes a continuation while the pass reads it.
      { match: /^GET \/repos\/acme\/app\/pulls\/4$/, run: async () => { await w.jobs.write({ ...(await w.jobs.read('app', 'T-4'))!, continues: 'T-4-old' }); } },
    );
    assert.deepEqual((await w.execution.archiveMergedJobs()).map((job) => job.ticket), ['T-2', 'T-3']);
    // T-1: not archived, its record untouched.
    assert.deepEqual([(await w.jobs.read('app', 'T-1'))?.state, (await w.jobs.read('app', 'T-1'))?.mr], ['pushed', elsewhere(1, 'open')]);
    const marks = async (ticket: string): Promise<Array<Record<string, unknown>>> => (await archivedDirs(w, ticket))[0]!.events
      .filter((event) => event.type === 'merged_on_target').map(({ ts: _ts, iteration: _iteration, ...mark }) => mark);
    // T-2: archived on its recorded merge, without the other repository's time or commit.
    assert.deepEqual((await archivedDirs(w, 'T-2'))[0]!.job.mr, elsewhere(2, 'merged'));
    assert.deepEqual(await marks('T-2'), [{ type: 'merged_on_target', commit: null, target: 'main', how: 'host', mr: 2, mr_host: 'github', mr_url: 'https://github.com/acme/other/pull/2' }]);
    // T-3: the first time and commit recorded stay, in job.json and in the mark.
    assert.deepEqual((await archivedDirs(w, 'T-3'))[0]!.job.mr, { ...mr(3, 'merged', 'b'.repeat(40)), merged_at: '2026-11-04T12:59:00+01:00' });
    assert.deepEqual(await marks('T-3'), [{
      type: 'merged_on_target', commit: 'b'.repeat(40), target: 'main', how: 'host', mr: 3, mr_host: 'github', mr_url: 'https://github.com/acme/app/pull/3', merged_at: '2026-11-04T12:59:00+01:00',
    }]);
    // T-4: not marked, not archived.
    assert.equal((await w.jobs.read('app', 'T-4'))?.state, 'pushed');
    assert.doesNotMatch(await readFile(w.jobs.eventsPath('app', 'T-4'), 'utf8').catch(() => ''), /merged_on_target/);
  } finally {
    await fake.close();
  }
});

test('merged pass: a host error is logged once and the ancestor check still archives a merge-commit merge; without a forge no host request is sent and the base decides for any merge request record', TIMEOUT, async () => {
  const fake = await startFakeForge('github', 'acme/app');
  try {
    const w = await world('merged-pass-host-error', fakeGithub(fake.url));
    await githubOrigin(w);
    const one = pushedBranch(w, 'T-1-one', 'one.txt');
    const two = pushedBranch(w, 'T-2-two', 'two.txt');
    mergeOnHost(w, 'T-1-one');
    await w.jobs.write(pushedJob('T-1', 'T-1-one', one));
    await w.jobs.write(pushedJob('T-2', 'T-2-two', two));
    for (let index = 0; index < 3; index += 1) {
      fake.fail.push({ match: /^GET \/repos\/acme\/app\/pulls$/, status: 500, body: { message: 'Server Error' } });
    }
    let archived: Job[] = [];
    const lines = await logged(async () => {
      archived = await w.execution.archiveMergedJobs();
      assert.deepEqual(await w.execution.archiveMergedJobs(), []);
    });
    assert.deepEqual(archived.map((job) => job.ticket), ['T-1']);
    assert.deepEqual(mergedEvents((await archivedDirs(w, 'T-1'))[0]), [{ commit: one, target: 'main', how: 'base' }]);
    assert.equal((await w.jobs.read('app', 'T-2'))?.state, 'pushed');
    assert.equal(lines.length, 1, lines.join('\n'));
    assert.match(lines[0]!, /^app: the pass of merged jobs could not read GitHub: .*500/);
    assert.equal(fake.fail.length, 0);
  } finally {
    await fake.close();
  }

  // No token: the forge is off; the base decides, also for a job whose merge request is recorded open.
  const silent = await startFakeForge('github', 'acme/app');
  try {
    const w = await world('merged-pass-no-forge', { ...fakeGithub(silent.url), githubToken: undefined });
    await githubOrigin(w);
    const one = pushedBranch(w, 'T-1-one', 'one.txt');
    mergeOnHost(w, 'T-1-one');
    await w.jobs.write(pushedJob('T-1', 'T-1-one', one, mr(4, 'open')));
    assert.deepEqual((await w.execution.archiveMergedJobs()).map((job) => job.ticket), ['T-1']);
    assert.deepEqual(mergedEvents((await archivedDirs(w, 'T-1'))[0]), [{ commit: one, target: 'main', how: 'base' }]);
    assert.deepEqual(silent.requests, []);
  } finally {
    await silent.close();
  }
});

test('merged pass: a failed fetch leaves the jobs untouched and is logged once until a fetch works again', TIMEOUT, async () => {
  const w = await world('merged-pass-fetch');
  const merged = pushedBranch(w, 'T-1-one', 'one.txt');
  mergeOnHost(w, 'T-1-one');
  // The checkout's own origin/main already has the merge, so only the failed fetch keeps the job.
  git(w.repo, 'fetch', '-q', 'origin');
  await w.jobs.write(pushedJob('T-1', 'T-1-one', merged));
  const url = git(w.repo, 'remote', 'get-url', 'origin').trim();
  git(w.repo, 'remote', 'set-url', 'origin', join(w.env.home, 'no-such-origin.git'));
  const lines = await logged(async () => {
    assert.deepEqual(await w.execution.archiveMergedJobs(), []);
    assert.deepEqual(await w.execution.archiveMergedJobs(), []);
  });
  assert.equal((await w.jobs.read('app', 'T-1'))?.state, 'pushed');
  assert.equal(lines.length, 1, lines.join('\n'));
  assert.match(lines[0]!, /app.*fetch.*main/);
  git(w.repo, 'remote', 'set-url', 'origin', url);
  assert.deepEqual((await w.execution.archiveMergedJobs()).map((job) => job.ticket), ['T-1']);
});

// The user's work on a handed-over branch: a commit, pushed to origin, merged there by a merge commit.
async function userMerges(w: World, branch: string): Promise<string> {
  await writeFile(join(w.repo, 'mine.txt'), 'mine\n');
  git(w.repo, 'add', 'mine.txt');
  git(w.repo, 'commit', '-q', '-m', 'feat: mine');
  git(w.repo, 'push', '-q', 'origin', branch);
  mergeOnHost(w, branch);
  return git(w.repo, 'rev-parse', 'HEAD').trim();
}

test('merged pass on a handed-over job: without a forge it stays as it is and nothing is fetched, although its commit is on origin/main; with a merged pull request of its branch it goes through Merged — archive\'s first step and is archived (how host)', TIMEOUT, async () => {
  const w = await world('merged-pass-handed');
  const job = await handedOver(w, 'H-1', 'H-1-hand');
  const mine = await userMerges(w, 'H-1-hand');
  git(w.repo, 'fetch', '-q', 'origin');
  // origin/main has the user's commit by a merge commit, and origin/H-1-hand names a commit of it.
  assert.equal(git(w.repo, 'rev-parse', 'refs/remotes/origin/H-1-hand').trim(), mine);
  git(w.repo, 'merge-base', '--is-ancestor', mine, 'refs/remotes/origin/main');
  await w.jobs.write(job);
  const template = localConfig(w.repo, 'commit.template');
  const recorder = await recordingGit(w.env);
  try {
    assert.deepEqual(await w.execution.archiveMergedJobs(), []);
  } finally {
    recorder.restore();
  }
  assert.equal((await w.jobs.read('app', 'H-1'))?.state, 'handed_over');
  assert.equal(localConfig(w.repo, 'commit.template'), template);
  const commands = await loggedCommands(recorder.log);
  assert.ok(commands.every(({ command }) => !command.startsWith('fetch') && !WRITES.test(command)), JSON.stringify(commands));

  const fake = await startFakeForge('github', 'acme/app');
  try {
    const h = await world('merged-pass-handed-host', fakeGithub(fake.url));
    await githubOrigin(h);
    await h.jobs.write(await handedOver(h, 'H-2', 'H-2-hand'));
    const theirs = await userMerges(h, 'H-2-hand');
    fake.mrs.push({ number: 5, branch: 'H-2-hand', base: 'main', title: 'Mine', body: '', state: 'merged', draft: false, mergeable: true, mergeableState: 'clean', detailed: 'mergeable', merge_commit: 'c'.repeat(40) });
    const before = { head: git(h.repo, 'symbolic-ref', 'HEAD').trim(), tip: git(h.repo, 'rev-parse', 'HEAD').trim() };
    const archived = await h.execution.archiveMergedJobs();
    assert.deepEqual(archived.map((done) => [done.ticket, done.state]), [['H-2', 'pushed']]);
    assert.equal(await h.jobs.read('app', 'H-2'), undefined);
    const [dir] = await archivedDirs(h, 'H-2');
    assert.deepEqual([dir?.job.state, dir?.job.handover], ['pushed', undefined]);
    assert.equal(dir!.events.filter((event) => event.type === 'handover_marked_done').length, 1);
    assert.deepEqual(mergedEvents(dir), [{ commit: 'c'.repeat(40), target: 'main', how: 'host', mr: 5 }]);
    // markHandedDone's steps: the factory's commit settings go; the user's branch and commit stay.
    assert.deepEqual([localConfig(h.repo, 'commit.template'), localConfig(h.repo, 'commit.cleanup')], [null, null]);
    assert.deepEqual({ head: git(h.repo, 'symbolic-ref', 'HEAD').trim(), tip: git(h.repo, 'rev-parse', 'HEAD').trim() }, before);
    assert.equal(before.tip, theirs);
    assert.deepEqual([...new Set(fake.requests.map((r) => r.method))], ['GET']);
  } finally {
    await fake.close();
  }
});

test('merged pass: a job with continues is never looked up on the host; a pushed one is archived once its prepared_commit is on origin/main, a handed-over one stays', TIMEOUT, async () => {
  const fake = await startFakeForge('github', 'acme/app');
  try {
    const w = await world('merged-pass-continues', fakeGithub(fake.url));
    await githubOrigin(w);
    const five = pushedBranch(w, 'feature-five', 'five.txt');
    const six = pushedBranch(w, 'feature-six', 'six.txt');
    for (const [number, branch] of [[1, 'feature-five'], [2, 'feature-six'], [3, 'T-5-five'], [4, 'T-6-six']] as const) {
      fake.mrs.push({ number, branch, base: 'main', title: 'Before', body: '', state: 'merged', draft: false, mergeable: true, mergeableState: 'clean', detailed: 'mergeable', merge_commit: 'c'.repeat(40) });
    }
    await w.jobs.write({ ...pushedJob('T-5', 'T-5-five', five, mr(1, 'merged')), continues: 'feature-five' });
    const handed: Job = {
      ...pushedJob('T-6', 'T-6-six', six), continues: 'feature-six', state: 'handed_over',
      handover: { branch: 'feature-six', saved: six, base: six, previous: { branch: 'main' }, untracked: [], template: null, cleanup: null, at: '2026-11-04T11:00:00.000Z', checked_at: null, step: null },
    };
    await w.jobs.write(handed);
    // Not on main yet: nothing archives.
    assert.deepEqual(await w.execution.archiveMergedJobs(), []);
    mergeOnHost(w, 'feature-five');
    mergeOnHost(w, 'feature-six');
    assert.deepEqual((await w.execution.archiveMergedJobs()).map((job) => job.ticket), ['T-5']);
    assert.deepEqual(mergedEvents((await archivedDirs(w, 'T-5'))[0]), [{ commit: five, target: 'main', how: 'base' }]);
    assert.equal((await w.jobs.read('app', 'T-6'))?.state, 'handed_over');
    assert.deepEqual(fake.requests, []);
  } finally {
    await fake.close();
  }
});

test('Archive of a Done job: with an active Task file the Task file goes to the archive too; without one the job alone; the branch and its commits stay; a live job is refused', TIMEOUT, async () => {
  const w = await world('archive-done');
  const commit = pushedBranch(w, 'T-1-one', 'one.txt');
  await putTask(w.env, w.repo, 'T-1', 'One');
  await w.jobs.write(pushedJob('T-1', 'T-1-one', commit));
  const failed: Job = { ...pushedJob('T-2', 'T-2-two', commit), state: 'failed', prepared_commit: null };
  await w.jobs.write(failed);
  await putTask(w.env, w.repo, 'T-3', 'Three');
  await w.jobs.write({ ...pushedJob('T-3', 'T-3-three', commit), state: 'aborted', prepared_commit: null });
  await w.jobs.write({ ...pushedJob('T-4', 'T-4-four', commit), state: 'needs_human', prepared_commit: null });
  const before = git(w.repo, 'for-each-ref', '--format=%(refname) %(objectname)');

  const pushed = await w.execution.archiveFinished('app', 'T-1');
  assert.deepEqual([pushed.branch, /^jobs\/app\/T-1\.\d{8}T\d{6}Z$/.test(pushed.archived)], ['T-1-one', true]);
  // T-2 has no Task file: the job alone.
  assert.equal((await w.execution.archiveFinished('app', 'T-2')).branch, 'T-2-two');
  assert.equal((await w.execution.archiveFinished('app', 'T-3')).branch, 'T-3-three');
  await assert.rejects(w.execution.archiveFinished('app', 'T-4'), (error: Error & { code?: string }) => error.code === 'invalid_state');
  for (const ticket of ['T-1', 'T-2', 'T-3']) {
    assert.equal(await w.jobs.read('app', ticket), undefined, ticket);
  }
  assert.equal((await w.jobs.read('app', 'T-4'))?.state, 'needs_human');
  assert.deepEqual((await readdir(join(w.repo, '.software-factory', 'archive'))).sort(), ['T-1.md', 'T-3.md']);
  assert.equal(git(w.repo, 'for-each-ref', '--format=%(refname) %(objectname)'), before);
});

// The MR findings record of the ticket's archived job directories, oldest first.
async function findingsOf(w: World, ticket: string): Promise<Array<FindingsRecord | 'invalid' | undefined>> {
  const root = join(w.env.state, 'jobs', 'app');
  const names = (await readdir(root)).filter((name) => name.startsWith(`${ticket}.`)).sort();
  return Promise.all(names.map((name) => readFindings(join(root, name))));
}

// A merge_request event of a merge sf mr merge recorded, at ts.
const mergedMark = (number: number, ts: string, mergedAt?: string): EventRecord => ({
  ts, iteration: 1, type: 'merge_request', action: 'merged', host: 'github', number, url: `https://github.com/acme/app/pull/${number}`, mr_state: 'merged', ...(mergedAt !== undefined ? { merged_at: mergedAt } : {}),
}) as EventRecord;

const merging = (number: number, branch: string, mergedAt: string) => ({
  number, branch, base: 'main', title: `PR ${number}`, body: '', state: 'merged' as const, draft: false, mergeable: false, mergeableState: 'clean', detailed: 'not_open', merge_commit: 'a'.repeat(40), merged_at: mergedAt, author_id: 5,
});

test('MR findings: the pass discovers a merge and stages its record, the drain completes it after the pass; Merged — archive and a Reset after sf mr merge stage the first landing; a mark without a merge request is a gap', TIMEOUT, async () => {
  const fake = await startFakeForge('github', 'acme/app');
  try {
    const w = await world('findings-pass', fakeGithub(fake.url));
    await githubOrigin(w);
    const one = pushedBranch(w, 'T-1-one', 'one.txt');
    fake.mrs.push(merging(1, 'T-1-one', '2026-11-04T12:00:00Z'));
    const user = (id: number): Record<string, unknown> => ({ id, login: `u${id}`, type: 'User' });
    fake.lists['/repos/acme/app/pulls/1/comments'] = [{ id: 1, pull_request_review_id: null, user: user(9), created_at: '2026-11-04T11:00:00Z', body: 'Rename it.' }, { id: 2, pull_request_review_id: null, user: user(9), created_at: '2026-11-04T12:00:00Z', body: 'Late.' }];
    fake.lists['/repos/acme/app/issues/1/comments'] = [{ id: 3, user: user(5), created_at: '2026-11-04T11:30:00Z', body: 'My own.' }];
    fake.lists['/repos/acme/app/pulls/1/reviews'] = [];
    await w.jobs.write(pushedJob('T-1', 'T-1-one', one, mr(1, 'open')));
    assert.deepEqual((await w.execution.archiveMergedJobs()).map((job) => job.ticket), ['T-1']);
    await w.execution.drainFindings();
    const [found] = await findingsOf(w, 'T-1');
    assert.deepEqual(found, {
      version: 1, created_at: '2026-11-04T10:00:00.000Z', mr_key: 'github:github.com/acme/app#1', observed_at: (found as FindingsRecord).observed_at, cutoff: '2026-11-04T12:00:00Z',
      attempts: 1, attempted_at: (found as FindingsRecord).attempted_at, status: 'complete', roots: [{ id: 'diff-1', created_at: '2026-11-04T11:00:00Z' }],
    });

    // Merged — archive after sf mr merge: the merge request's mark is the first landing.
    const two = pushedBranch(w, 'T-2-two', 'two.txt');
    await w.jobs.write(pushedJob('T-2', 'T-2-two', two, mr(2, 'merged', 'a'.repeat(40), '2026-11-04T13:00:00Z')));
    await w.jobs.appendEvent('app', 'T-2', mergedMark(2, '2026-11-04T13:00:05.000Z', '2026-11-04T13:00:00Z'));
    await w.execution.markMerged('app', 'T-2');
    assert.deepEqual(await findingsOf(w, 'T-2'), [{
      version: 1, created_at: '2026-11-04T10:00:00.000Z', mr_key: 'github:github.com/acme/app#2', observed_at: '2026-11-04T13:00:05.000Z', cutoff: '2026-11-04T13:00:00Z',
      attempts: 0, attempted_at: null, status: 'pending', roots: [],
    }]);
    // Merged — archive without a merge request: its mark names none, a gap.
    const three = pushedBranch(w, 'T-3-three', 'three.txt');
    await w.jobs.write(pushedJob('T-3', 'T-3-three', three));
    await w.execution.markMerged('app', 'T-3');
    const [gap] = await findingsOf(w, 'T-3');
    assert.deepEqual([(gap as FindingsRecord).status, (gap as FindingsRecord).mr_key, (gap as FindingsRecord).attempts], ['gap', null, 0]);
    // sf mr merge, then Reset: the merge's mark, without the host's time: the observed one.
    const four = pushedBranch(w, 'T-4-four', 'four.txt');
    await w.jobs.write(pushedJob('T-4', 'T-4-four', four, mr(4, 'merged', 'a'.repeat(40))));
    await w.jobs.appendEvent('app', 'T-4', mergedMark(4, '2026-11-04T14:00:00.000Z'));
    await w.execution.reset('app', 'T-4');
    const [reset] = await findingsOf(w, 'T-4');
    assert.deepEqual([(reset as FindingsRecord).status, (reset as FindingsRecord).mr_key, (reset as FindingsRecord).cutoff], ['pending', 'github:github.com/acme/app#4', '2026-11-04T14:00:00.000Z']);
    // Only GET requests, none for T-2, T-3 and T-4 (Merged — archive and Reset start no drain).
    assert.deepEqual([...new Set(fake.requests.map((r) => r.method))], ['GET']);
    assert.ok(fake.requests.every((r) => !/\/pulls\/[24]\b/.test(r.path)), JSON.stringify(fake.requests.map((r) => r.path)));
  } finally {
    await fake.close();
  }
});

test('MR findings: the Archive and the next passes complete while the drain\'s reads stall; the stalled drain is the only one; it completes once released', TIMEOUT, async () => {
  const fake = await startFakeForge('github', 'acme/app');
  try {
    const w = await world('findings-stall', fakeGithub(fake.url));
    await githubOrigin(w);
    const one = pushedBranch(w, 'T-1-one', 'one.txt');
    const two = pushedBranch(w, 'T-2-two', 'two.txt');
    fake.mrs.push(merging(1, 'T-1-one', '2026-11-04T12:00:00Z'));
    for (const path of ['/repos/acme/app/pulls/1/comments', '/repos/acme/app/issues/1/comments', '/repos/acme/app/pulls/1/reviews']) {
      fake.lists[path] = [];
    }
    // A recorded merge with its time: the pass asks nothing; the drain's status read stalls.
    await w.jobs.write(pushedJob('T-1', 'T-1-one', one, mr(1, 'merged', 'a'.repeat(40), '2026-11-04T12:00:00Z')));
    const release = fake.stall(/^GET \/repos\/acme\/app\/pulls\/1$/);
    assert.deepEqual((await w.execution.archiveMergedJobs()).map((job) => job.ticket), ['T-1']);
    assert.equal(await w.jobs.read('app', 'T-1'), undefined);
    // The next pass archives another job while the drain still waits; it starts no second drain.
    await w.jobs.write(pushedJob('T-2', 'T-2-two', two, mr(2, 'merged', 'a'.repeat(40), '2026-11-04T13:00:00Z')));
    assert.deepEqual((await w.execution.archiveMergedJobs()).map((job) => job.ticket), ['T-2']);
    assert.equal(fake.requests.filter((r) => r.path === '/repos/acme/app/pulls/1').length, 1);
    const [pending] = await findingsOf(w, 'T-1');
    assert.deepEqual([(pending as FindingsRecord).status, (pending as FindingsRecord).attempts], ['pending', 1]);
    release();
    await w.execution.drainFindings();
    assert.equal(((await findingsOf(w, 'T-1'))[0] as FindingsRecord).status, 'complete');
  } finally {
    await fake.close();
  }
});

test('MR findings: Start over a finished job and Restart archive it with its record staged', TIMEOUT, async () => {
  const w = await world('findings-start');
  const origin = git(w.repo, 'remote', 'get-url', 'origin').trim();
  const commit = pushedBranch(w, 'T-5-five', 'five.txt');
  await putTask(w.env, w.repo, 'T-5', 'Five');
  await putTask(w.env, w.repo, 'T-6', 'Six');
  await w.jobs.write(pushedJob('T-5', 'T-5-five', commit, mr(5, 'merged', 'a'.repeat(40), '2026-11-04T15:00:00Z')));
  await w.jobs.appendEvent('app', 'T-5', mergedMark(5, '2026-11-04T15:00:01.000Z', '2026-11-04T15:00:00Z'));
  await w.jobs.write({ ...pushedJob('T-6', 'T-6-six', commit), state: 'failed', prepared_commit: null });
  await w.jobs.appendEvent('app', 'T-6', mergedMark(6, '2026-11-04T16:00:00.000Z'));
  // Origin is out of reach: each new job fails its fetch, after the old one was archived.
  await rename(origin, `${origin}.away`);
  try {
    await assert.rejects(w.execution.start('app', 'T-5', { queued: true }), { code: 'fetch_failed' });
    await w.execution.restart('app', 'T-6').catch(() => undefined);
  } finally {
    await rename(`${origin}.away`, origin);
  }
  const [started] = await findingsOf(w, 'T-5');
  assert.deepEqual([(started as FindingsRecord).status, (started as FindingsRecord).mr_key, (started as FindingsRecord).cutoff], ['pending', 'github:github.com/acme/app#5', '2026-11-04T15:00:00Z']);
  const [restarted] = await findingsOf(w, 'T-6');
  assert.deepEqual([(restarted as FindingsRecord).status, (restarted as FindingsRecord).mr_key, (restarted as FindingsRecord).observed_at], ['pending', 'github:github.com/acme/app#6', '2026-11-04T16:00:00.000Z']);
});
