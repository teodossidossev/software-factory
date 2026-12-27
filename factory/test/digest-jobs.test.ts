// My daily's factory material (src/digest-jobs.ts): the jobs of the my_work workspaces handed over,
// pushed or merged within the daily's two days, current and archived, as daily material; which open
// branches of mine are live (a commit of mine in the two days, or a current job not done with it);
// the dailies built from both; the prompt's daily lines and its two languages; and the jobs in
// progress now (inProgressOf).
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { dailiesOf, dailyDays, type DigestWorkspace } from '../src/digest-run.js';
import { inProgressOf, jobsOf, liveBranch } from '../src/digest-jobs.js';
import type { LiveBranch, MyCommit } from '../src/digest.js';
import { type Job, type JobState, JobStore } from '../src/jobs.js';
import { digestPrompt } from '../src/prompts.js';

let temp: string;
before(async () => {
  temp = await mkdtemp(join(tmpdir(), 'sf-digest-jobs-'));
});
after(async () => {
  await rm(temp, { recursive: true, force: true });
});

// The days around the real clock: events.jsonl written now counts as touched within them.
const now = new Date();
const days = dailyDays(now);
const middle = (span: { from: string; to: string }): string => new Date((Date.parse(span.from) + Date.parse(span.to)) / 2).toISOString();
const yesterday = middle(days.yesterday);
const today = middle(days.today);
const threeDaysAgo = new Date(Date.parse(days.yesterday.from) - 2 * 86_400_000).toISOString();

function job(workspace: string, ticket: string, state: JobState, at: string, extra: Partial<Job> = {}): Job {
  return {
    workspace, ticket, branch: ticket, base: 'main', continues: null, builds_on: null, builds_on_commit: null,base_commit: null, target_commit: null, worktree: null, prepared_commit: null,
    mr_attempts: 0, mr_conflict_turn: false, state, iteration: 1, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null,
    created_at: threeDaysAgo, updated_at: at, mr: null, ...extra,
  };
}

async function put(store: JobStore, value: Job, title?: string): Promise<void> {
  await store.write(value);
  await store.appendEvent(value.workspace, value.ticket, { ts: value.created_at, iteration: 0, state: { from: null, to: 'starting' } });
  await store.appendEvent(value.workspace, value.ticket, { ts: value.updated_at, iteration: value.iteration, state: { from: 'working', to: value.state } });
  if (title !== undefined) {
    await store.writeTaskCopy(value.workspace, value.ticket, Buffer.from(`---\nticket: ${value.ticket}\ntitle: ${title}\n---\n\n# ${value.ticket}\n`));
  }
}

const mr = (state: 'open' | 'merged' | 'closed') => ({ host: 'github' as const, number: 7, url: 'https://example.invalid/pull/7', state });

test('jobsOf: the handed-over, pushed and merged jobs of the workspaces within the two days, archived too; the current jobs', async () => {
  const store = new JobStore(join(temp, 'state-jobs'));
  await put(store, job('backend', 'SHOP-1', 'handed_over', yesterday), 'The checkout total');
  await put(store, job('backend', 'SHOP-2', 'handed_over', threeDaysAgo), 'An old one');
  // Pushed five days ago, its merge request merged this morning.
  const merged = job('backend', 'SHOP-3', 'pushed', new Date(Date.parse(threeDaysAgo) - 2 * 86_400_000).toISOString(), { mr: mr('merged') });
  await put(store, merged, 'The order history');
  await store.appendEvent('backend', 'SHOP-3', { ts: today, iteration: 1, type: 'merge_request', action: 'updated', host: 'github', number: 7, url: 'https://example.invalid/pull/7', mr_state: 'merged' });
  await put(store, job('backend', 'SHOP-4', 'pushed', yesterday, { mr: mr('open') }));
  await put(store, job('backend', 'SHOP-5', 'handed_over', yesterday), 'An archived one');
  await store.archive('backend', 'SHOP-5');
  await put(store, job('backend', 'SHOP-6', 'working', today));
  await put(store, job('backend', 'SHOP-7', 'aborted', today));
  await put(store, job('other', 'SHOP-8', 'handed_over', yesterday), 'Not my_work');

  const { done, current } = await jobsOf(store, ['backend'], days);
  assert.deepEqual(done.map((entry) => [entry.ticket, entry.title, entry.state, entry.at, entry.workspace, entry.branch]).sort(), [
    ['SHOP-1', 'The checkout total', 'handed_over', yesterday, 'backend', 'SHOP-1'],
    ['SHOP-3', 'The order history', 'merged', today, 'backend', 'SHOP-3'],
    ['SHOP-4', 'SHOP-4', 'pushed', yesterday, 'backend', 'SHOP-4'],
    ['SHOP-5', 'An archived one', 'handed_over', yesterday, 'backend', 'SHOP-5'],
  ]);
  assert.deepEqual(current.map((entry) => entry.ticket), ['SHOP-1', 'SHOP-2', 'SHOP-3', 'SHOP-4', 'SHOP-6', 'SHOP-7']);
});

test('jobsOf: a pushed job sf serve found on its target and archived (merged_on_target) is merged, at that event', async () => {
  const store = new JobStore(join(temp, 'state-merged-on-target'));
  // Pushed five days ago with no merge request (merged by hand), found merged this morning.
  await put(store, job('backend', 'SHOP-9', 'pushed', new Date(Date.parse(threeDaysAgo) - 2 * 86_400_000).toISOString()), 'Merged by hand');
  await store.appendEvent('backend', 'SHOP-9', { ts: today, iteration: 1, type: 'merged_on_target', commit: 'a'.repeat(40), target: 'main' });
  await store.archive('backend', 'SHOP-9');
  // Pushed five days ago, a closed merge request, never found merged: not in the two days.
  await put(store, job('backend', 'SHOP-10', 'pushed', new Date(Date.parse(threeDaysAgo) - 2 * 86_400_000).toISOString(), { mr: mr('closed') }));
  const { done } = await jobsOf(store, ['backend'], days);
  assert.deepEqual(done.map((entry) => [entry.ticket, entry.title, entry.state, entry.at]), [['SHOP-9', 'Merged by hand', 'merged', today]]);
});

const running = { from: 'running_step', to: 'completed' } as const;

test('jobsOf: a run completed without a change within the two days, archived too, with its own title or the ticket key, at its first mark; one before the days is out', async () => {
  const store = new JobStore(join(temp, 'state-completed'));
  // put writes the mark of the run at its last update.
  await put(store, job('backend', 'SHOP-1', 'completed', days.yesterday.from), 'Compare the carts');
  await put(store, job('backend', 'SHOP-2', 'completed', days.today.from), 'At midnight');
  await put(store, job('backend', 'SHOP-3', 'completed', new Date(Date.parse(days.yesterday.from) - 1).toISOString()), 'A moment too early');
  // Two runs of one ticket, the first archived; the second keeps no copy of its Task.
  await put(store, job('backend', 'SHOP-4', 'completed', yesterday), 'The first question');
  await store.archive('backend', 'SHOP-4');
  await put(store, job('backend', 'SHOP-4', 'completed', today, { branch: 'SHOP-4-again' }));
  // Its record was written again today: the first mark is the end, here within the days and there before them.
  await put(store, job('backend', 'SHOP-5', 'completed', yesterday), 'Written again');
  await store.write(job('backend', 'SHOP-5', 'completed', today));
  await store.appendEvent('backend', 'SHOP-5', { ts: today, iteration: 1, state: running });
  await put(store, job('backend', 'SHOP-6', 'completed', threeDaysAgo), 'Ended before');
  await store.write(job('backend', 'SHOP-6', 'completed', today));
  await put(store, job('other', 'SHOP-7', 'completed', today), 'Not my_work');

  const { done, current } = await jobsOf(store, ['backend'], days);
  const rows = done.map((entry) => [entry.ticket, entry.title, entry.state, entry.at, entry.workspace, entry.branch]);
  assert.deepEqual(rows.sort((a, b) => a.join().localeCompare(b.join())), [
    ['SHOP-1', 'Compare the carts', 'completed', days.yesterday.from, 'backend', 'SHOP-1'],
    ['SHOP-2', 'At midnight', 'completed', days.today.from, 'backend', 'SHOP-2'],
    ['SHOP-4', 'SHOP-4', 'completed', today, 'backend', 'SHOP-4-again'],
    ['SHOP-4', 'The first question', 'completed', yesterday, 'backend', 'SHOP-4'],
    ['SHOP-5', 'Written again', 'completed', yesterday, 'backend', 'SHOP-5'],
  ]);
  assert.deepEqual(current.map((entry) => entry.ticket), ['SHOP-1', 'SHOP-2', 'SHOP-3', 'SHOP-4', 'SHOP-5', 'SHOP-6']);
});

test('jobsOf: records that are no completion mark are passed over for the first one that is; without one, and without a log, the last update is the end', async () => {
  const store = new JobStore(join(temp, 'state-completed-marks'));
  const mark = { ts: yesterday, iteration: 1, state: running };
  // The records of the same case in test/stats.test.ts: typed, a text for the iteration, no time, cut off.
  const none = [JSON.stringify({ ...mark, type: 'note' }), JSON.stringify({ ...mark, iteration: '1' }), JSON.stringify({ ...mark, ts: 'yesterday' }), `{"ts":"${yesterday}","iteration":1,"state":{"to":"completed"}`];
  const write = async (ticket: string, lines: string): Promise<void> => {
    await store.write(job('backend', ticket, 'completed', today));
    await writeFile(store.eventsPath('backend', ticket), lines);
  };
  await write('SHOP-1', [...none, JSON.stringify(mark), ''].join('\n'));
  // A last line without its newline may still be being written.
  await write('SHOP-2', [...none, JSON.stringify(mark)].join('\n'));
  await write('SHOP-3', JSON.stringify(mark));
  await store.write(job('backend', 'SHOP-4', 'completed', today));
  const { done } = await jobsOf(store, ['backend'], days);
  assert.deepEqual(done.map((entry) => [entry.ticket, entry.at]).sort(), [['SHOP-1', yesterday], ['SHOP-2', today], ['SHOP-3', today], ['SHOP-4', today]]);
});

const branch = (name: string): LiveBranch => ({
  name, local: false, author: 'Me', mine: true, date: threeDaysAgo, age_days: 4, ahead: 2, behind: 171, local_only: 0,
  subject: `${name}: work`, ticket: name, landed: false, earlier_merge: false, files: ['a.ts'], overlap: ['a.ts'], hit_by: [],
});
const commit = (ref: string, date: string): MyCommit => ({ sha: `sha-${ref}-${date}`, ref, date, subject: 'work', why: '', stat: '' });

test('liveBranch: a commit of mine in the two days, or a current job of the branch not done with it', () => {
  const parked = branch('SHOP-9');
  assert.equal(liveBranch(parked, 'backend', [commit('SHOP-9', threeDaysAgo)], [], days), false);
  assert.equal(liveBranch(parked, 'backend', [commit('SHOP-9 (local)', today)], [], days), true);
  assert.equal(liveBranch(parked, 'backend', [commit('SHOP-9', yesterday)], [], days), true);
  assert.equal(liveBranch(parked, 'backend', [commit('SHOP-10', today)], [], days), false);
  assert.equal(liveBranch(parked, 'backend', [], [job('backend', 'SHOP-9', 'pushed', threeDaysAgo, { mr: mr('open') })], days), true);
  assert.equal(liveBranch(parked, 'backend', [], [job('backend', 'SHOP-9', 'pushed', threeDaysAgo)], days), true);
  assert.equal(liveBranch(parked, 'backend', [], [job('backend', 'SHOP-9', 'pushed', threeDaysAgo, { mr: mr('merged') })], days), false);
  assert.equal(liveBranch(parked, 'backend', [], [job('backend', 'SHOP-9', 'failed', today)], days), false);
  assert.equal(liveBranch(parked, 'backend', [], [job('backend', 'SHOP-9', 'aborted', today)], days), false);
  assert.equal(liveBranch(parked, 'backend', [], [job('backend', 'SHOP-9', 'handed_over', threeDaysAgo)], days), true);
  assert.equal(liveBranch(parked, 'backend', [], [job('frontend', 'SHOP-9', 'working', today)], days), false);
  assert.equal(liveBranch(parked, 'backend', [], [job('backend', 'SHOP-11', 'working', today, { branch: 'SHOP-11', continues: 'SHOP-9' })], days), true);
  // A completed run has nothing under way on its branch; a commit of mine or another job of it still has.
  const completed = job('backend', 'SHOP-9', 'completed', today);
  assert.equal(liveBranch(parked, 'backend', [], [completed], days), false);
  assert.equal(liveBranch(parked, 'backend', [commit('SHOP-9', today)], [completed], days), true);
  assert.equal(liveBranch(parked, 'backend', [], [completed, job('backend', 'SHOP-11', 'working', today, { continues: 'SHOP-9' })], days), true);
});

function workspace(name: string, branches: LiveBranch[], myCommits: MyCommit[]): DigestWorkspace {
  return {
    name, app: 'shop', description: null, description_source: null, track: false, my_work: true,
    fetch: { status: 'ok', message: null, last_fetch_ok_at: null, notes: [] },
    git: { main: 'main', me: 'me@example.invalid', landed: [], branches, my_commits: myCommits, notes: [] },
    error: null,
  };
}

test('dailiesOf: a job handed over yesterday makes a daily without commits; one of three days ago does not; parked branches stay out', async () => {
  const store = new JobStore(join(temp, 'state-dailies'));
  await put(store, job('backend', 'SHOP-1', 'handed_over', yesterday), 'The checkout total');
  await put(store, job('backend', 'SHOP-2', 'handed_over', threeDaysAgo), 'An old one');
  const jobs = await jobsOf(store, ['backend'], days);

  const [daily] = dailiesOf([workspace('backend', [branch('SHOP-9')], [])], days, jobs);
  assert.deepEqual(daily!.jobs.map((entry) => entry.ticket), ['SHOP-1']);
  assert.deepEqual(daily!.commits, []);
  assert.deepEqual(daily!.open_branches, []);

  // The same branch with a pushed job waiting for review, or with a commit of mine today, is live.
  const pushed = { done: [], current: [job('backend', 'SHOP-9', 'pushed', threeDaysAgo, { mr: mr('open') })] };
  assert.deepEqual(dailiesOf([workspace('backend', [branch('SHOP-9')], [])], days, pushed)[0]!.open_branches.map((entry) => entry.name), ['SHOP-9']);
  const committed = dailiesOf([workspace('backend', [branch('SHOP-9')], [commit('SHOP-9', today)])], days, { done: [], current: [] });
  assert.deepEqual(committed[0]!.open_branches.map((entry) => [entry.name, entry.workspace]), [['SHOP-9', 'backend']]);

  // Nothing of mine: no daily.
  assert.deepEqual(dailiesOf([workspace('backend', [branch('SHOP-9')], [])], days, { done: [], current: [] }), []);

  // A workspace whose Git data could not be read still gives the factory's jobs.
  const unread = { ...workspace('backend', [], []), git: null, error: 'the checkout is gone' };
  assert.deepEqual(dailiesOf([unread], days, jobs).map((entry) => [entry.workspaces, entry.jobs.map((job) => job.ticket)]), [[['backend'], ['SHOP-1']]]);
  assert.deepEqual(dailiesOf([unread], days, { done: [], current: [] }), []);
});

test('digestPrompt: yesterday and today_done are themed items of merged work (landed commits, merged jobs), keys only in tickets; next is the future only; problems and plan from the live branches', () => {
  const prompt = digestPrompt('2026-11-10', 'English', null);
  assert.match(prompt, /from the Git data and the factory's jobs below only/);
  assert.match(prompt, /an app where I have commits, the factory's jobs or live branches/);
  assert.match(prompt, /Done means merged: only my commits in daily\[\]\.commits with landed: true and the jobs in daily\[\]\.jobs with state "merged" count as done \(the factory's work for me counts as mine\)\. Work that is not merged is never done/);
  assert.match(prompt, /- yesterday: what was done yesterday: the landed commits dated in daily_days\.yesterday and the merged jobs whose `at` is in it\. today_done: the same for daily_days\.today\./);
  assert.match(prompt, /Each holds at most 5 items, grouped by theme: topic, the theme in two to five words; text, one plain sentence of what changed for the product's users or the team; tickets, the keys of the work in the item exactly as in the data \(a commit's ticket, a job's ticket\), each once, \[\] for work without a key\. Ticket keys go only in tickets, never in topic or text\./);
  assert.match(prompt, /- next: only what I will do today, the work still ahead, never what is done \(that is today_done\)/);
  assert.doesNotMatch(prompt, /done: <what changed>/);
  assert.match(prompt, /only from daily\[\]\.open_branches \(the live ones\)/);
  // next, plan and problems stay {text, en}; tickets are plain keys.
  assert.match(prompt, /Every text of the output is an object \{"text", "en"\}/);
  assert.match(prompt, /A daily item's tickets is a list of plain keys, not a text\./);
});

test('digestPrompt: every text is {text, en}, en in plain English (repeating text in English); the rule on English words holds for text only', () => {
  const prompt = digestPrompt('2026-11-10', 'Bulgarian', null);
  assert.match(prompt, /Every text of the output is an object \{"text", "en"\}: text in Bulgarian under these rules; en the same content in plain English, with ticket keys, people's names and product names unchanged and the same rules on SHAs, branch names and Git words\. When Bulgarian is English, en repeats text\. The rule on English words applies to text only\./);
  assert.match(prompt, /Unless Bulgarian is English, no English word in any script in a text/);
});

test('inProgressOf: the live current jobs only, waiting for me first, then running, then paused or parked, each group oldest first; title and stop code', async () => {
  const store = new JobStore(join(temp, 'state-progress'));
  const at = (hour: number): string => new Date(Date.UTC(2026, 10, 10, hour)).toISOString();
  const rows: Array<[string, JobState, string, Partial<Job>?]> = [
    ['SHOP-31', 'working', at(9)],
    ['SHOP-32', 'needs_human', at(10), { error: { code: 'gate_failed', message: 'The gate failed.' } }],
    ['SHOP-33', 'paused', at(7)],
    ['SHOP-34', 'ready_for_human_review', at(8)],
    ['SHOP-35', 'awaiting_review', at(6)],
    ['SHOP-36', 'pushed', at(5)],
    ['SHOP-37', 'aborted', at(5)],
    ['SHOP-38', 'failed', at(5)],
    ['SHOP-39', 'waiting_limit', at(6)],
    ['SHOP-40', 'handed_over', at(11)],
  ];
  for (const [ticket, state, updated, extra] of rows) {
    await put(store, job(ticket === 'SHOP-31' ? 'web' : 'backend', ticket, state, updated, extra), ticket === 'SHOP-31' ? 'The order export' : undefined);
  }
  const { current } = await jobsOf(store, ['backend', 'web'], days);
  const progress = await inProgressOf(store, current, [{ name: 'backend', app: 'shop' }]);
  assert.deepEqual(progress.map((row) => [row.ticket, row.state]), [
    ['SHOP-34', 'ready_for_human_review'], ['SHOP-32', 'needs_human'], ['SHOP-40', 'handed_over'],
    ['SHOP-35', 'awaiting_review'], ['SHOP-31', 'working'],
    ['SHOP-39', 'waiting_limit'], ['SHOP-33', 'paused'],
  ]);
  assert.deepEqual(progress.find((row) => row.ticket === 'SHOP-31'), { workspace: 'web', app: 'web', ticket: 'SHOP-31', title: 'The order export', state: 'working', stop_code: null, iteration: 1, since: at(9) });
  assert.deepEqual(progress.find((row) => row.ticket === 'SHOP-32'), { workspace: 'backend', app: 'shop', ticket: 'SHOP-32', title: 'SHOP-32', state: 'needs_human', stop_code: 'gate_failed', iteration: 1, since: at(10) });
  assert.equal(progress.find((row) => row.ticket === 'SHOP-40')!.stop_code, null);
});
