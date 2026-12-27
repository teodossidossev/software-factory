// One morning digest run (SF-103, src/digest-run.ts) with a fake model on a temporary origin and
// read checkout: the output stored with the Git data, cost and period; an invalid output retried
// once, then the Git data stored with the error; the output's {text, en} texts and the record's
// in_progress; the period from the earliest time on the previous digest day,
// whatever digests ran before; old digests deleted; digest_running for a second run; the notification of a
// scheduled run (counts only); and the model call's options: no tools but the structured output, no
// setting sources, the empty cwd. Then sf serve's timer, sf digest --now and sf digest through the
// socket, with the fake Claude as the model.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type { DailyJob } from '../src/digest-jobs.js';
import { backedTickets, dailiesOf, dailyDays, type DailySource, digestOutput, digestPeriod, DIGEST_SCHEMA, type DigestModel, type DigestOutput, Digests, digestSessionOptions, stamp, supportedTickets } from '../src/digest-run.js';
import { JobStore } from '../src/jobs.js';
import type { Notification } from '../src/notify.js';
import { DIGEST_DEFAULTS, type DigestSettings, saveRegistry } from '../src/registry.js';
import { readOnlySessionOptions } from '../src/review.js';
import { newEnv, newRepo, reviewLog, reviewScript, runCli, serve, stop } from './support/harness.js';

const ME = 'me@example.invalid';
let temp: string;
let checkout: string;
let web: string;
let count = 0;

function git(cwd: string, email: string, ...args: string[]): string {
  const date = new Date(Date.now() - 3_600_000).toISOString();
  return execFileSync('git', ['-c', 'user.name=Someone', '-c', `user.email=${email}`, '-c', 'commit.gpgsign=false', ...args], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
  });
}

async function repo(name: string): Promise<string> {
  const seed = join(temp, `${name}-seed`);
  await mkdir(seed);
  git(seed, 'x@example.invalid', 'init', '-q', '-b', 'main');
  await writeFile(join(seed, 'README.md'), `# ${name}\n\nThe ${name} of the shop.\n`);
  git(seed, 'x@example.invalid', 'add', '.');
  execFileSync('git', ['-c', 'user.name=x', '-c', 'user.email=x@example.invalid', 'commit', '-q', '-m', 'Initial'], { cwd: seed, env: { ...process.env, GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z' } });
  const origin = join(temp, `${name}.git`);
  execFileSync('git', ['clone', '-q', '--bare', seed, origin]);
  // My branch starts before the colleague's change to the same file.
  const read = join(temp, name);
  execFileSync('git', ['clone', '-q', origin, read]);
  execFileSync('git', ['config', 'user.email', ME], { cwd: read });
  git(read, ME, 'switch', '-q', '-c', 'SHOP-8-mine');
  await writeFile(join(read, 'orders.ts'), 'export const orders = [1];\n');
  git(read, ME, 'add', '.');
  git(read, ME, 'commit', '-q', '-m', 'SHOP-8: My orders');
  const work = join(temp, `${name}-colleague`);
  execFileSync('git', ['clone', '-q', origin, work]);
  await writeFile(join(work, 'orders.ts'), 'export const orders = [];\n');
  git(work, 'colleague@example.invalid', 'add', '.');
  git(work, 'colleague@example.invalid', 'commit', '-q', '-m', 'SHOP-7: Add the orders\n\n## Why\n\nThe shop needs a list of the orders it took.');
  git(work, 'colleague@example.invalid', 'push', '-q', 'origin', 'main');
  return read;
}

before(async () => {
  temp = await mkdtemp(join(tmpdir(), 'sf-digest-run-'));
  checkout = await repo('backend');
  web = await repo('frontend');
});

after(async () => {
  await rm(temp, { recursive: true, force: true });
});

// A model text in the settings' language (Deutsch here) and in English.
const t = (text: string, en: string) => ({ text, en });
const OUTPUT: DigestOutput = {
  repos: [{ name: 'backend', headline: t('Die Bestellungen sind da.', 'The orders landed.'), merged: [{ sha: 'abc', problem: t('Der Shop listet seine Bestellungen.', 'The shop lists its orders.') }], branches: [], impact_on_me: [t('SHOP-8 teilt orders.ts.', 'SHOP-8 shares orders.ts.')] }],
  cross_repo: [{ ticket: 'SHOP-7', by_workspace: { backend: t('Die Liste.', 'The list.'), frontend: t('Noch nichts.', 'Nothing yet.') }, for_me: t('', '') }],
  dailies: [{
    app: 'shop', workspaces: ['backend', 'frontend'], yesterday: [{ topic: t('Die Bestellungen', 'The orders'), text: t('Der Shop listet sie.', 'The shop lists them.'), tickets: [] }],
    today_done: [], problems: [], plan: [], next: [t('SHOP-8 aktualisieren.', 'Update SHOP-8.')],
  }],
};
// A themed item of a daily with its keys.
const item = (topic: string, ...tickets: string[]) => ({ topic: t(topic, topic), text: t(`${topic} done.`, `${topic} done.`), tickets });

interface Setup {
  digests: Digests;
  state: string;
  calls: Array<{ prompt: string; model: string; cwd: string }>;
  notifications: Notification[];
  clock: { now: Date };
}

// A state and config directory of its own; the model answers from outcomes in order.
async function setUp(outcomes: Array<Awaited<ReturnType<DigestModel>>>, now = new Date(), settings: Partial<DigestSettings> = {}, workspaces?: Parameters<typeof saveRegistry>[0]['workspaces']): Promise<Setup> {
  count += 1;
  const state = join(temp, `state-${count}`);
  const config = join(temp, `config-${count}`);
  await saveRegistry({
    workspaces: workspaces ?? {
      backend: { read_checkout: checkout, app: 'shop', digest: { track: true, my_work: true } },
      frontend: { read_checkout: web, app: 'shop', description: 'The shop\'s web front end.', digest: { track: true, my_work: true } },
      other: { read_checkout: checkout },
    },
    digest: { model: 'fake-model', language: 'Deutsch', ...settings },
  }, config);
  const calls: Setup['calls'] = [];
  const notifications: Notification[] = [];
  const clock = { now };
  const model: DigestModel = async (prompt, options) => {
    calls.push({ prompt, model: options.model, cwd: options.cwd });
    const outcome = outcomes.shift();
    assert.ok(outcome !== undefined, 'one model call too many');
    return outcome;
  };
  const digests = new Digests({
    stateDir: state, configDir: config, model, now: () => clock.now,
    notify: async (notification) => {
      notifications.push(notification);
      return [];
    },
  });
  return { digests, state, calls, notifications, clock };
}

const ok = (output: unknown = OUTPUT, costUsd = 0.25) => ({ ok: true as const, output: output as DigestOutput, costUsd, model: 'fake-model', startedAt: '', endedAt: '' });
const failed = (message: string) => ({ ok: false as const, message, model: null, startedAt: '', endedAt: '' });

test('a manual digest: the output stored with the Git data, the cost and the period; the prompt and the counts', async () => {
  const fx = await setUp([ok()]);
  const result = await fx.digests.run('manual');
  const record: any = JSON.parse(await readFile(result.path, 'utf8'));
  assert.equal(result.path, join(fx.state, 'digest', `${result.id}.json`));
  assert.match(result.id, /^\d{8}T\d{6}Z-manual$/);
  assert.deepEqual(JSON.parse(JSON.stringify(result.record)), { ...record });
  assert.equal(result.cost_usd, 0.25);
  assert.deepEqual(record.output, OUTPUT);
  assert.equal(record.error, null);
  assert.deepEqual(record.period, digestPeriod(new Date(record.started_at), DIGEST_DEFAULTS));
  assert.equal(record.period.to, record.started_at);
  assert.deepEqual(record.daily_days, dailyDays(new Date(record.started_at)));
  assert.deepEqual([record.model, record.language, record.trigger], ['fake-model', 'Deutsch', 'manual']);
  // Only the workspaces with track or my_work; the description from the workspace, else from the repository.
  assert.deepEqual(record.workspaces.map((workspace: { name: string }) => workspace.name), ['backend', 'frontend']);
  const [backend, frontend] = record.workspaces;
  assert.deepEqual([backend.description, backend.description_source], ['The backend of the shop.', 'repository']);
  assert.deepEqual([frontend.description, frontend.description_source], ['The shop\'s web front end.', 'workspace']);
  assert.equal(backend.fetch.status, 'ok');
  assert.deepEqual(backend.git.landed.map((entry: { subject: string }) => entry.subject), ['SHOP-7: Add the orders']);
  assert.deepEqual(backend.git.branches.map((branch: { name: string; local: boolean; mine: boolean; overlap: string[] }) => [branch.name, branch.local, branch.mine, branch.overlap]), [['SHOP-8-mine', true, true, ['orders.ts']]]);
  // The counts from the Git data: one landed per followed workspace, my local branch in each.
  assert.deepEqual(record.counts, { landed: 2, live_branches: 2, impact: 2 });
  assert.deepEqual(record.daily_sources.map((source: { app: string; workspaces: string[] }) => [source.app, source.workspaces]), [['shop', ['backend', 'frontend']]]);
  // One model call with the settings' model, the rules and the data.
  assert.equal(fx.calls.length, 1);
  const [call] = fx.calls;
  assert.equal(call!.model, 'fake-model');
  assert.match(call!.prompt, /Short, plain sentences in Deutsch, one fact per sentence\./);
  // The whole prompt, rules and data, within the cap.
  assert.ok(call!.prompt.length <= 150_000);
  assert.match(call!.prompt, /the data wins/);
  // A guess in the digest's language, never the English word; no English word in any script.
  assert.doesNotMatch(call!.prompt, /Mark a guess with "likely"/);
  assert.match(call!.prompt, /Mark a guess with the word for "likely" in Deutsch\./);
  assert.match(call!.prompt, /Ticket keys and people's names stay as they are\. Unless Deutsch is English, no English word in any script in a text \(a transliteration counts as English\), except ticket keys, people's names and product names\./);
  assert.match(call!.prompt, /a transliteration counts as English/);
  assert.doesNotMatch(call!.prompt, /In repos and cross_repo, identifiers/);
  // The Repositories tab is plain too: the page shows the SHAs and branch names beside the
  // sentences, which name work by ticket and topic; sha and ref stay exactly as given.
  assert.match(call!.prompt, /In headline, problem, what, impact_on_me, by_workspace and for_me: no commit SHAs, no branch names, no counts of commits ahead or behind/);
  assert.match(call!.prompt, /sha: its sha exactly as given/);
  assert.match(call!.prompt, /ref: its name exactly as given/);
  assert.match(call!.prompt, /One item per ticket, never one per file or commit\./);
  // A daily is spoken at the stand-up and holds no SHAs, branch names or paths.
  assert.match(call!.prompt, /stand-up/);
  assert.match(call!.prompt, /A daily never holds commit SHAs, branch names, file paths, counts of commits ahead or behind, or the words commit, push, rebase, merge, branch, master or main in any spelling\./);
  // Problems, plan and next name work by its key; yesterday and today_done are themed items of
  // merged work, their keys only in tickets.
  assert.match(call!.prompt, /In problems, plan and next, name a piece of work by its ticket key exactly as in the data and a topic of two to five words/);
  assert.match(call!.prompt, /Done means merged: only my commits in daily\[\]\.commits with landed: true and the jobs in daily\[\]\.jobs with state "merged" count as done/);
  assert.match(call!.prompt, /Each holds at most 5 items, grouped by theme: topic, the theme in two to five words; text, one plain sentence/);
  assert.match(call!.prompt, /Ticket keys go only in tickets, never in topic or text\./);
  // A branch of mine that is behind and shares an area with landed work is a problem; upkeep alone is not.
  assert.match(call!.prompt, /- problems: what blocks or risks my work, in plain words, only from daily\[\]\.open_branches \(the live ones\), from the data on those branches \(behind, overlap, hit_by\)/);
  assert.match(call!.prompt, /so a conflict is likely/);
  assert.match(call!.prompt, /Not a problem: being behind with nothing shared, duplicate or local-only commits\./);
  assert.match(call!.prompt, /- plan: one plain step per problem/);
  assert.match(call!.prompt, /- next: only what I will do today, the work still ahead, never what is done \(that is today_done\): each "<key> \(<topic>\): <what I will do>"\./);
  // The SF-172 rules that dropped the problems and the "what was done" are gone.
  assert.doesNotMatch(call!.prompt, /keeping a branch up to date, duplicate or unpushed commits are never a problem/);
  assert.doesNotMatch(call!.prompt, /in product words, one item per ticket/);
  const data = JSON.parse(/<git_data>\n(.*)\n<\/git_data>/s.exec(call!.prompt)![1]!);
  assert.deepEqual(data.apps, { shop: ['backend', 'frontend'] });
  assert.equal(data.workspaces[1].description, 'The shop\'s web front end.');
  assert.equal(data.workspaces[0].landed[0].why, 'The shop needs a list of the orders it took.');
  // The daily's commits: my branch's commit, not on the main branch, with its key.
  assert.deepEqual(data.daily[0].commits.map((entry: { subject: string; landed: boolean; ticket: string }) => [entry.subject, entry.landed, entry.ticket]), [['SHOP-8: My orders', false, 'SHOP-8'], ['SHOP-8: My orders', false, 'SHOP-8']]);
  // The empty session directory.
  assert.equal(call!.cwd, join(fx.state, 'digest', 'session'));
  assert.deepEqual(await readdir(call!.cwd), []);
  // A manual run does not notify.
  assert.deepEqual(fx.notifications, []);
  assert.deepEqual((await fx.digests.list()).digests.map((summary) => [summary.id, summary.counts, summary.cost_usd, summary.error]), [[result.id, { landed: 2, live_branches: 2, impact: 2 }, 0.25, null]]);
});

test('an invalid output is retried once; a second failure stores the Git data with the error', async () => {
  const retried = await setUp([failed('The digest returned an invalid digest: repos: required'), ok(OUTPUT, 0.1)]);
  const first = await retried.digests.run('manual');
  assert.equal(retried.calls.length, 2);
  assert.deepEqual([first.record.output, first.record.error], [OUTPUT, null]);
  const broken = await setUp([failed('first'), failed('The digest ended with error_during_execution: boom')]);
  const second = await broken.digests.run('manual');
  assert.equal(broken.calls.length, 2);
  assert.equal(second.record.output, null);
  assert.equal(second.record.error, 'The digest ended with error_during_execution: boom');
  assert.equal(second.record.workspaces[0]!.git!.landed.length, 1);
  assert.equal(second.record.cost_usd, null);
});

test('the output\'s schema: every model text is {text, en}; an answer with plain strings is refused (the SDK\'s failed outcome, retried as above)', () => {
  assert.equal(digestOutput.safeParse(OUTPUT).success, true);
  const plain = {
    repos: [{ name: 'backend', headline: 'The orders landed.', merged: [{ sha: 'abc', problem: 'The shop lists its orders.' }], branches: [], impact_on_me: ['SHOP-8 shares orders.ts.'] }],
    cross_repo: [], dailies: [{ app: 'shop', workspaces: ['backend'], yesterday: ['Worked on SHOP-8.'], problems: [], plan: [], next: [] }],
  };
  assert.equal(digestOutput.safeParse(plain).success, false);
  // One plain string anywhere is enough.
  assert.equal(digestOutput.safeParse({ ...OUTPUT, dailies: [{ ...OUTPUT.dailies[0]!, plan: ['Plain.'] }] }).success, false);
  assert.equal(digestOutput.safeParse({ ...OUTPUT, cross_repo: [{ ...OUTPUT.cross_repo[0]!, by_workspace: { backend: 'Plain.' } }] }).success, false);
  // The JSON schema the model gets asks for both keys.
  assert.match(JSON.stringify(DIGEST_SCHEMA), /"required":\["text","en"\]/);
});

test('the output\'s schema: yesterday and today_done are required, each at most 5 themed items of {topic, text, tickets}, nothing else', () => {
  const daily = OUTPUT.dailies[0]!;
  const parse = (change: Record<string, unknown>): boolean => digestOutput.safeParse({ ...OUTPUT, dailies: [{ ...daily, ...change }] }).success;
  assert.equal(parse({ yesterday: [item('A', 'SHOP-1', 'SHOP-2')], today_done: [item('B')] }), true);
  assert.equal(parse({ yesterday: Array.from({ length: 5 }, () => item('A')), today_done: Array.from({ length: 5 }, () => item('B')) }), true);
  assert.equal(parse({ yesterday: Array.from({ length: 6 }, () => item('A')) }), false);
  assert.equal(parse({ today_done: Array.from({ length: 6 }, () => item('B')) }), false);
  const { today_done: _done, ...noDone } = daily;
  const { yesterday: _yesterday, ...noYesterday } = daily;
  assert.deepEqual([digestOutput.safeParse({ ...OUTPUT, dailies: [noDone] }).success, digestOutput.safeParse({ ...OUTPUT, dailies: [noYesterday] }).success], [false, false]);
  // The older shapes: a {text, en} or plain item, a plain topic, keys that are not strings, an extra key.
  assert.equal(parse({ yesterday: [t('Worked.', 'Worked.')] }), false);
  assert.equal(parse({ yesterday: ['Worked.'] }), false);
  assert.equal(parse({ today_done: [{ ...item('B'), topic: 'Plain' }] }), false);
  assert.equal(parse({ today_done: [{ ...item('B'), tickets: [7] }] }), false);
  assert.equal(parse({ today_done: [{ topic: t('B', 'B'), text: t('B.', 'B.') }] }), false);
  assert.equal(parse({ yesterday: [{ ...item('A'), key: 'SHOP-1' }] }), false);
  // The JSON schema: the item's three keys required, at most 5 items, no extra key.
  const schema = JSON.stringify(DIGEST_SCHEMA);
  assert.match(schema, /"required":\["topic","text","tickets"\]/);
  assert.match(schema, /"maxItems":5/);
  assert.match(schema, /"required":\["app","workspaces","yesterday","today_done","problems","plan","next"\]/);
});

// A daily's source: my commits (landed or not) and the factory's jobs, of the app shop.
const DAYS = { yesterday: { from: '2026-11-09T22:00:00.000Z', to: '2026-11-10T22:00:00.000Z' }, today: { from: '2026-11-10T22:00:00.000Z', to: '2026-11-11T07:00:00.000Z' } };
function source(app: string, commits: Array<[string, string, boolean, string?]>, jobs: Array<[string, DailyJob['state'], string]> = []): DailySource {
  return {
    app, workspaces: ['backend'], open_branches: [],
    commits: commits.map(([subject, date, landed, ref = 'main']) => ({ sha: 'abc', ref, date, subject, why: '', stat: '', workspace: 'backend', landed })),
    jobs: jobs.map(([ticket, state, at]) => ({ workspace: 'backend', ticket, title: ticket, state, at, branch: ticket })),
  };
}
const outputWith = (app: string, yesterday: DigestOutput['dailies'][number]['yesterday'], todayDone: DigestOutput['dailies'][number]['today_done']): DigestOutput => ({
  ...OUTPUT, dailies: [{ ...OUTPUT.dailies[0]!, app, yesterday, today_done: todayDone }],
});

test('the dailies\' keys: only merged work of the app and the day backs a key; midnight is today; every other key goes with a note, a repeat each time; the items stay', () => {
  const sources = [
    source('shop', [
      ['SHOP-1: Landed yesterday', '2026-11-10T09:00:00.000Z', true],
      // Midnight: today's, not yesterday's.
      ['SHOP-2: Landed at midnight', '2026-11-10T22:00:00.000Z', true],
      // Not on the main branch.
      ['SHOP-3: Only on my branch', '2026-11-10T09:00:00.000Z', false],
      // The key from the branch when the subject has none.
      ['Tidy the list', '2026-11-11T06:00:00.000Z', true, 'SHOP-4-tidy'],
      // The last moment before midnight is yesterday's.
      ['SHOP-9: Just before midnight', '2026-11-10T21:59:59.999Z', true],
    ], [
      ['SHOP-5', 'merged', '2026-11-11T01:00:00.000Z'],
      // Handed over or pushed is not merged.
      ['SHOP-6', 'handed_over', '2026-11-10T10:00:00.000Z'],
      ['SHOP-7', 'pushed', '2026-11-11T02:00:00.000Z'],
    ]),
    // Another app's merged work backs nothing of shop.
    source('tools', [['SHOP-8: In tools', '2026-11-10T09:00:00.000Z', true]]),
  ];
  const output = outputWith('shop',
    [item('Lists', 'SHOP-1', 'SHOP-2', 'SHOP-9'), item('Mine', 'SHOP-3', 'SHOP-6', 'SHOP-8', 'SHOP-3'), item('No key')],
    [item('Today', 'SHOP-2', 'SHOP-4', 'SHOP-5', 'SHOP-1', 'SHOP-7')]);
  const { output: kept, notes } = supportedTickets(output, sources, DAYS);
  assert.deepEqual(kept.dailies[0]!.yesterday.map((entry) => entry.tickets), [['SHOP-1', 'SHOP-9'], [], []]);
  assert.deepEqual(kept.dailies[0]!.today_done.map((entry) => entry.tickets), [['SHOP-2', 'SHOP-4', 'SHOP-5']]);
  // The items and their wording stay as the model wrote them.
  assert.deepEqual(kept.dailies[0]!.yesterday.map((entry) => [entry.topic, entry.text]), output.dailies[0]!.yesterday.map((entry) => [entry.topic, entry.text]));
  assert.deepEqual(notes, [
    'Removed SHOP-2 from shop yesterday: no merged source in that window',
    'Removed SHOP-3 from shop yesterday: no merged source in that window',
    'Removed SHOP-6 from shop yesterday: no merged source in that window',
    'Removed SHOP-8 from shop yesterday: no merged source in that window',
    'Removed SHOP-3 from shop yesterday: no merged source in that window',
    'Removed SHOP-1 from shop today_done: no merged source in that window',
    'Removed SHOP-7 from shop today_done: no merged source in that window',
  ]);
  // A daily of an app without a source keeps no key.
  const none = supportedTickets(outputWith('docs', [item('Docs', 'DOC-1')], []), sources, DAYS);
  assert.deepEqual([none.output.dailies[0]!.yesterday[0]!.tickets, none.notes], [[], ['Removed DOC-1 from docs yesterday: no merged source in that window']]);
  assert.deepEqual([...backedTickets(sources[0], DAYS.today, true)], ['SHOP-2', 'SHOP-4', 'SHOP-5']);
});

test('a run keeps only the keys merged work backs: a job running on a key backs nothing and vetoes nothing; the notes are stored with the record', async () => {
  // My commit of SHOP-8 is on my branch only; a job of SHOP-8 runs; SHOP-30 was merged by the factory.
  const fx = await setUp([ok(outputWith('shop', [item('Orders', 'SHOP-8', 'SHOP-30')], [item('Orders', 'SHOP-30', 'SHOP-8')]))]);
  const jobs = new JobStore(fx.state);
  const base = { base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, target_commit: null, worktree: null, prepared_commit: null, mr_attempts: 0, mr_conflict_turn: false, iteration: 2, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null, created_at: '2026-11-01T08:00:00.000Z' };
  await jobs.write({ ...base, workspace: 'backend', ticket: 'SHOP-8', branch: 'SHOP-8-mine', state: 'working', updated_at: new Date().toISOString(), mr: null });
  const { record } = await fx.digests.run('manual');
  assert.deepEqual(record.in_progress.map((row) => row.ticket), ['SHOP-8']);
  const daily = record.output!.dailies[0]!;
  assert.deepEqual([daily.yesterday, daily.today_done].map((part) => part.map((entry) => (typeof entry === 'object' && 'tickets' in entry ? entry.tickets : null))), [[[]], [[]]]);
  assert.deepEqual(record.notes, ['SHOP-8', 'SHOP-30', 'SHOP-30', 'SHOP-8'].map((key, index) => `Removed ${key} from shop ${index < 2 ? 'yesterday' : 'today_done'}: no merged source in that window`));
  // The same keys backed by a merged job: they stay, though a job of SHOP-8 still runs.
  const days = record.daily_days;
  const merged = source('shop', [], [['SHOP-8', 'merged', days.today.from], ['SHOP-30', 'merged', days.today.to]]);
  const kept = supportedTickets(outputWith('shop', [], [item('Orders', 'SHOP-30', 'SHOP-8')]), [merged], days);
  assert.deepEqual([kept.output.dailies[0]!.today_done[0]!.tickets, kept.notes], [['SHOP-30', 'SHOP-8'], []]);
});

test('runs completed without a change: stored in the daily\'s sources, none of them to the model, nor an app or a workspace that has only them; they back no key and change no count', async () => {
  // A checkout without a commit or a branch of mine.
  const quiet = join(temp, 'quiet');
  execFileSync('git', ['clone', '-q', join(temp, 'backend.git'), quiet]);
  execFileSync('git', ['config', 'user.email', ME], { cwd: quiet });
  const mine = { track: true, my_work: true };
  const workspaces = {
    backend: { read_checkout: checkout, app: 'shop', digest: mine },
    broken: { read_checkout: join(temp, 'no-such-checkout'), app: 'shop', digest: mine },
    tools: { read_checkout: quiet, app: 'tools', digest: mine },
  };
  const now = new Date();
  const run = async (tickets: Array<[string, string, 'completed' | 'pushed']>) => {
    const fx = await setUp([ok(outputWith('shop', [], [item('Orders', 'SHOP-50', 'SHOP-51')]))], now, {}, workspaces);
    const jobs = new JobStore(fx.state);
    const base = { base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, target_commit: null, worktree: null, prepared_commit: null, mr_attempts: 0, mr_conflict_turn: false, iteration: 2, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null, created_at: '2026-11-01T08:00:00.000Z', updated_at: now.toISOString() };
    for (const [workspace, ticket, state] of tickets) {
      await jobs.write({ ...base, workspace, ticket, branch: ticket, state, mr: state === 'pushed' ? { host: 'github', number: 7, url: 'https://x/7', state: 'merged' } : null });
      await jobs.appendEvent(workspace, ticket, { ts: now.toISOString(), iteration: 2, state: { from: 'working', to: state } });
    }
    const { record } = await fx.digests.run('manual');
    const data = JSON.parse(/<git_data>\n(.*)\n<\/git_data>/s.exec(fx.calls[0]!.prompt)![1]!);
    return { record, prompt: fx.calls[0]!.prompt, daily: data.daily as Array<{ app: string; workspaces: string[]; jobs: DailyJob[] }> };
  };
  const plain = await run([['backend', 'SHOP-50', 'pushed']]);
  const full = await run([['backend', 'SHOP-50', 'pushed'], ['backend', 'SHOP-51', 'completed'], ['broken', 'SHOP-52', 'completed'], ['tools', 'TOOL-1', 'completed']]);
  assert.deepEqual(full.record.daily_sources.map((entry) => [entry.app, entry.workspaces, entry.jobs.map((row) => `${row.ticket} ${row.state}`).sort()]), [
    ['shop', ['backend', 'broken'], ['SHOP-50 merged', 'SHOP-51 completed', 'SHOP-52 completed']], ['tools', ['tools'], ['TOOL-1 completed']],
  ]);
  assert.deepEqual(full.record.daily_sources[1]!.jobs, [{ workspace: 'tools', ticket: 'TOOL-1', title: 'TOOL-1', state: 'completed', at: now.toISOString(), branch: 'TOOL-1' }]);
  // The model reads what it would without them.
  assert.deepEqual(full.daily.map((entry) => [entry.app, entry.workspaces, entry.jobs.map((row) => row.ticket)]), [['shop', ['backend'], ['SHOP-50']]]);
  assert.equal(full.prompt, plain.prompt);
  assert.deepEqual(full.record.counts, plain.record.counts);
  assert.ok(full.record.counts.landed > 0);
  // The model called SHOP-51 merged: the completed run does not back it.
  assert.deepEqual([...backedTickets(full.record.daily_sources[0], full.record.daily_days.today, true)], ['SHOP-50']);
  assert.deepEqual(full.record.notes, ['Removed SHOP-51 from shop today_done: no merged source in that window']);
});

test('a run: my commit landed at the daily\'s yesterday\'s midnight, before the period, is in the daily and backs its key; one a second before backs nothing', async () => {
  // 2026-11-11 is a Wednesday; at 07:00 every day the period starts Tuesday 07:00, the daily's
  // yesterday Tuesday 00:00.
  const now = new Date(2026, 10, 11, 9);
  const days = dailyDays(now);
  const midnight = new Date(days.yesterday.from);
  const seed = join(temp, 'midnight-seed');
  await mkdir(seed);
  const commitAt = async (date: Date, file: string, text: string): Promise<void> => {
    await writeFile(join(seed, file), `${file}\n`);
    const options = { cwd: seed, stdio: 'ignore' as const, env: { ...process.env, GIT_AUTHOR_DATE: date.toISOString(), GIT_COMMITTER_DATE: date.toISOString() } };
    const config = ['-c', 'user.name=Me', '-c', `user.email=${ME}`, '-c', 'commit.gpgsign=false'];
    execFileSync('git', [...config, 'add', file], options);
    execFileSync('git', [...config, 'commit', '-q', '-m', text], options);
  };
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: seed });
  await commitAt(new Date(midnight.getTime() - 1000), 'before.txt', 'SHOP-41: A second before');
  await commitAt(midnight, 'midnight.txt', 'SHOP-40: At midnight');
  const origin = join(temp, 'midnight.git');
  execFileSync('git', ['clone', '-q', '--bare', seed, origin]);
  const read = join(temp, 'midnight');
  execFileSync('git', ['clone', '-q', origin, read]);
  execFileSync('git', ['config', 'user.email', ME], { cwd: read });
  const fx = await setUp([ok(outputWith('shop', [item('Midnight', 'SHOP-40', 'SHOP-41')], []))], now, { times: ['07:00'], weekdays_only: false }, {
    shop: { read_checkout: read, app: 'shop', digest: { track: true, my_work: true } },
  });
  const { record } = await fx.digests.run('manual');
  assert.deepEqual(record.period.from, new Date(2026, 10, 10, 7).toISOString());
  // In the daily's source and the model's input, landed with its key; not in the repositories part.
  assert.deepEqual(record.daily_sources[0]!.commits.map((entry) => [entry.subject, Date.parse(entry.date), entry.landed]),[['SHOP-40: At midnight', midnight.getTime(), true]]);
  const data = JSON.parse(/<git_data>\n(.*)\n<\/git_data>/s.exec(fx.calls[0]!.prompt)![1]!);
  assert.deepEqual(data.daily[0].commits.map((entry: { landed: boolean; ticket: string }) => [entry.ticket, entry.landed]), [['SHOP-40', true]]);
  assert.deepEqual(data.workspaces[0].my_commits, []);
  // SHOP-40 stays; SHOP-41 goes with a note.
  const daily = record.output!.dailies[0]!;
  assert.deepEqual(daily.yesterday.map((entry) => (typeof entry === 'object' && 'tickets' in entry ? entry.tickets : null)), [['SHOP-40']]);
  assert.deepEqual(record.notes, ['Removed SHOP-41 from shop yesterday: no merged source in that window']);
});

test('a record of before the themed items reads as stored: plain and {text, en} texts stay; no today_done, daily jobs or in_progress read as []', async () => {
  const fx = await setUp([]);
  const id = '20261101T060000Z-scheduled';
  await mkdir(join(fx.state, 'digest'), { recursive: true });
  const dailies = [{ app: 'shop', workspaces: ['backend'], yesterday: ['Plain.', t('Bilingual.', 'Bilingual.')], problems: ['Old.'], plan: [], next: [t('Next.', 'Next.')] }];
  await writeFile(join(fx.state, 'digest', `${id}.json`), JSON.stringify({
    id, trigger: 'scheduled', started_at: '2026-11-01T06:00:00.000Z', ended_at: '2026-11-01T06:01:00.000Z', period: { from: '2026-10-31T06:00:00.000Z', to: '2026-11-01T06:00:00.000Z' },
    workspaces: [], daily_sources: [{ app: 'shop', workspaces: ['backend'], commits: [], open_branches: [] }], cost_usd: null, error: null, notes: [],
    output: { repos: [], cross_repo: [], dailies },
  }));
  const record = (await fx.digests.read(id))!;
  assert.deepEqual(record.output!.dailies, [{ ...dailies[0], today_done: [] }]);
  assert.deepEqual(record.daily_sources, [{ app: 'shop', workspaces: ['backend'], commits: [], open_branches: [], jobs: [] }]);
  assert.deepEqual(record.in_progress, []);
  // A record whose model call failed keeps its null output.
  await writeFile(join(fx.state, 'digest', '20261102T060000Z-scheduled.json'), JSON.stringify({ id: '20261102T060000Z-scheduled', trigger: 'scheduled', started_at: '2026-11-02T06:00:00.000Z', workspaces: [], output: null, error: 'boom' }));
  assert.deepEqual([(await fx.digests.read('20261102T060000Z-scheduled'))!.output, (await fx.digests.read('20261102T060000Z-scheduled'))!.daily_sources], [null, []]);
});

test('the record holds the bilingual output and in_progress: my live jobs of the my_work workspaces, waiting first; none to the model', async () => {
  const fx = await setUp([ok()]);
  const jobs = new JobStore(fx.state);
  const base = { branch: 'b', base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, target_commit: null, worktree: null, prepared_commit: null, mr_attempts: 0, mr_conflict_turn: false, iteration: 2, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null, created_at: '2026-11-01T08:00:00.000Z', mr: null };
  await jobs.write({ ...base, workspace: 'backend', ticket: 'SHOP-21', state: 'working', updated_at: '2026-11-01T09:00:00.000Z' });
  await jobs.write({ ...base, workspace: 'frontend', ticket: 'SHOP-22', state: 'needs_human', updated_at: '2026-11-01T10:00:00.000Z', error: { code: 'gate_failed', message: 'The gate failed.' } });
  await jobs.write({ ...base, workspace: 'backend', ticket: 'SHOP-23', state: 'aborted', updated_at: '2026-11-01T11:00:00.000Z' });
  await jobs.write({ ...base, workspace: 'other', ticket: 'SHOP-24', state: 'working', updated_at: '2026-11-01T11:00:00.000Z' });
  await jobs.writeTaskCopy('backend', 'SHOP-21', Buffer.from('---\nticket: SHOP-21\ntitle: The order export\n---\n'));
  const { record } = await fx.digests.run('manual');
  assert.deepEqual(record.output, OUTPUT);
  assert.deepEqual(record.in_progress, [
    { workspace: 'frontend', app: 'shop', ticket: 'SHOP-22', title: 'SHOP-22', state: 'needs_human', stop_code: 'gate_failed', iteration: 2, since: '2026-11-01T10:00:00.000Z' },
    { workspace: 'backend', app: 'shop', ticket: 'SHOP-21', title: 'The order export', state: 'working', stop_code: null, iteration: 2, since: '2026-11-01T09:00:00.000Z' },
  ]);
  assert.doesNotMatch(fx.calls[0]!.prompt, /in_progress|The order export/);
  assert.match(fx.calls[0]!.prompt, /"en"/);
  // A record written before in_progress reads with none.
  const { in_progress: _none, ...old } = record;
  await writeFile(fx.digests.store.path('20261101T060000Z-manual'), JSON.stringify({ ...old, id: '20261101T060000Z-manual' }));
  assert.deepEqual((await fx.digests.read('20261101T060000Z-manual'))!.in_progress, []);
});

test('a scheduled run notifies with counts only; a manual one does not', async () => {
  // Near the commits, which are an hour old.
  const start = new Date(Math.floor(Date.now() / 1000) * 1000);
  const later = (hours: number): Date => new Date(start.getTime() + hours * 3_600_000);
  const fx = await setUp([ok(), ok(), ok()], start);
  const scheduled = await fx.digests.run('scheduled');
  assert.equal(scheduled.id, `${stamp(start)}-scheduled`);
  assert.deepEqual(fx.notifications, [{ title: 'Morning digest ready', body: 'Morning digest ready: 2 landed, 2 of mine need attention', priority: 'default', tags: 'newspaper' }]);
  fx.clock.now = later(2.5);
  const manual = await fx.digests.run('manual');
  assert.equal(fx.notifications.length, 1);
  fx.clock.now = later(72);
  const next = await fx.digests.run('scheduled');
  assert.equal(await fx.digests.scheduledSince(later(71)), true);
  assert.equal(await fx.digests.scheduledSince(later(73)), false);
  assert.deepEqual((await fx.digests.list()).digests.map((summary) => summary.id), [next.id, manual.id, scheduled.id]);
});

test('the period on a Monday is Friday 07:00 to the run, whatever scheduled digest ran before: none, Friday 16:40 or Monday 07:00 itself', async () => {
  // 2026-11-09 is a Monday; one time, 07:00, on weekdays only.
  const local = (day: number, hours: number, minutes = 0): Date => new Date(2026, 10, day, hours, minutes);
  const friday = local(6, 7).toISOString();
  const fx = await setUp([ok(), ok(), ok()], local(9, 6, 30), { times: ['07:00'], weekdays_only: true });
  const none = await fx.digests.run('manual');
  assert.deepEqual(none.record.period, { from: friday, to: local(9, 6, 30).toISOString() });
  // Friday's scheduled digest ran late, at 16:40.
  const late = local(6, 16, 40);
  await writeFile(join(fx.state, 'digest', `${stamp(late)}-scheduled.json`), JSON.stringify({ trigger: 'scheduled', started_at: late.toISOString(), ended_at: late.toISOString(), period: { from: local(5, 7).toISOString(), to: late.toISOString() }, workspaces: [], cost_usd: null, error: null }));
  fx.clock.now = local(9, 7, 1);
  const scheduled = await fx.digests.run('scheduled');
  assert.deepEqual(scheduled.record.period, { from: friday, to: local(9, 7, 1).toISOString() });
  // A manual run later on Monday, after Monday's scheduled one.
  fx.clock.now = local(9, 15, 30);
  const manual = await fx.digests.run('manual');
  assert.deepEqual(manual.record.period, { from: friday, to: local(9, 15, 30).toISOString() });
  // The daily's days: yesterday from Friday 00:00 to Monday 00:00.
  assert.deepEqual(manual.record.daily_days, dailyDays(local(9, 15, 30)));
});

test('a record is never overwritten: the same start gets -2; digests older than 60 days are deleted at the next run', async () => {
  const start = new Date('2026-11-06T07:00:00Z');
  const fx = await setUp([ok(), ok()], start);
  await mkdir(join(fx.state, 'digest'), { recursive: true });
  const old = join(fx.state, 'digest', '20260901T060000Z-scheduled.json');
  const recent = join(fx.state, 'digest', '20261001T060000Z-manual.json');
  for (const path of [old, recent]) {
    await writeFile(path, JSON.stringify({ trigger: 'scheduled', started_at: '2026-09-01T06:00:00.000Z', ended_at: '2026-09-01T06:01:00.000Z', period: { from: '2026-08-31T06:00:00.000Z', to: '2026-09-01T06:00:00.000Z' }, workspaces: [], cost_usd: null, error: null }));
  }
  const first = await fx.digests.run('manual');
  const second = await fx.digests.run('manual');
  assert.deepEqual([first.id, second.id], [`${stamp(start)}-manual`, `${stamp(start)}-manual-2`]);
  const files = (await readdir(join(fx.state, 'digest'))).filter((name) => name.endsWith('.json')).sort();
  assert.deepEqual(files, ['20261001T060000Z-manual.json', `${stamp(start)}-manual-2.json`, `${stamp(start)}-manual.json`]);
});

test('digest_running: a second run is refused while one goes; the flag is cleared after a failure', async () => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const fx = await setUp([]);
  const slow = new Digests({
    stateDir: fx.state, configDir: join(temp, `config-${count}`), now: () => new Date(),
    model: async () => {
      await gate;
      return failed('no model');
    },
  });
  assert.deepEqual(slow.start('manual'), { started: true });
  assert.equal(slow.running, true);
  assert.equal((await slow.list()).running, true);
  await assert.rejects(slow.run('scheduled'), { code: 'digest_running' });
  assert.throws(() => slow.start('manual'), { code: 'digest_running' });
  release();
  for (let tries = 0; slow.running && tries < 200; tries += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(slow.running, false);
  const [stored] = (await slow.list()).digests;
  assert.equal(stored!.error, 'no model');
  // A registry that cannot be read fails the run, and the next one may start.
  const broken = new Digests({ stateDir: fx.state, configDir: join(temp, 'no-such-config'), model: async () => ok(), now: () => new Date() });
  const bad = join(temp, 'bad-config');
  await mkdir(bad, { recursive: true });
  await writeFile(join(bad, 'workspaces.json'), '{');
  const failing = new Digests({ stateDir: fx.state, configDir: bad, model: async () => ok(), now: () => new Date() });
  await assert.rejects(failing.run('manual'), { code: 'registry_invalid' });
  assert.equal(failing.running, false);
  // No workspace that follows: the digest says so, no model call.
  const none = await broken.run('manual');
  assert.equal(none.record.error, 'No workspace is followed or has My daily on.');
});

test('the model call\'s options: no tools but the structured output, no setting sources, no MCP server, the empty cwd, three turns', () => {
  const signal = new AbortController().signal;
  const options = readOnlySessionOptions(digestSessionOptions('/state/digest/session', 'sonnet', '/bin/claude', signal), new AbortController(), DIGEST_SCHEMA);
  assert.deepEqual(options.tools, []);
  assert.deepEqual(options.settingSources, []);
  assert.equal(options.cwd, '/state/digest/session');
  assert.equal(options.maxTurns, 3);
  assert.equal(options.model, 'sonnet');
  assert.equal(options.pathToClaudeCodeExecutable, '/bin/claude');
  assert.deepEqual(options.outputFormat, { type: 'json_schema', schema: DIGEST_SCHEMA });
  assert.equal(options.sandbox, undefined);
  assert.equal('$schema' in DIGEST_SCHEMA, false);
  // No MCP server, the user's included (SF-164).
  assert.equal(options.strictMcpConfig, true);
  assert.deepEqual(options.mcpServers, {});
  assert.ok(options.disallowedTools?.includes('mcp__*'), options.disallowedTools?.join(', '));
});

test('the daily\'s days: yesterday from the last working day to today (Friday and the weekend on a Monday), today until now; a Saturday commit of mine is in the daily', () => {
  const monday = new Date(2026, 10, 9, 7);
  const days = dailyDays(monday);
  assert.deepEqual(days.yesterday, { from: new Date(2026, 10, 6).toISOString(), to: new Date(2026, 10, 9).toISOString() });
  assert.deepEqual(days.today, { from: new Date(2026, 10, 9).toISOString(), to: monday.toISOString() });
  // No moment between the two.
  assert.equal(days.yesterday.to, days.today.from);
  const wednesday = new Date(2026, 10, 11, 9);
  assert.deepEqual(dailyDays(wednesday).yesterday, { from: new Date(2026, 10, 10).toISOString(), to: new Date(2026, 10, 11).toISOString() });
  assert.deepEqual(dailyDays(wednesday).today, { from: new Date(2026, 10, 11).toISOString(), to: wednesday.toISOString() });

  // My commit on a ticket's branch on Saturday afternoon, and one of Thursday outside the days.
  const commit = (sha: string, date: Date) => ({ sha, ref: 'SHOP-9-feature', date: date.toISOString(), subject: `SHOP-9: ${sha}`, why: '', stat: '' });
  const workspace = {
    name: 'backend', app: 'shop', description: null, description_source: null, track: false, my_work: true,
    fetch: { status: 'ok' as const, message: null, last_fetch_ok_at: null, notes: [] },
    git: { main: 'main', me: ME, landed: [], branches: [], my_commits: [commit('saturday', new Date(2026, 10, 7, 15, 30)), commit('thursday', new Date(2026, 10, 5, 18))], notes: [] },
    error: null,
  };
  const [daily] = dailiesOf([workspace], days, { done: [], current: [] });
  assert.deepEqual(daily!.commits.map((entry) => [entry.sha, entry.workspace]), [['saturday', 'backend']]);
});

test('sf serve starts the timer; sf digest --now and sf digest through the socket; digest_running through the socket', async () => {
  const env = await newEnv('digest-cli');
  const repo = await newRepo(env, 'digest-cli-repo', true);
  // Due at once: 00:00 every day (a workspaces.json of before `times`, with `at`), the workspace followed.
  await saveRegistry({ workspaces: { app: { read_checkout: repo, digest: { track: true, my_work: true } } }, digest: { at: '00:00', weekdays_only: false, model: 'fake-digest' } }, env.config);
  const output = { repos: [{ name: 'app', headline: { text: 'Nothing landed.', en: 'Nothing landed.' }, merged: [], branches: [], impact_on_me: [] }], cross_repo: [], dailies: [] };
  await reviewScript(env, [{ output, delayMs: 3000, costTotal: 0.31 }, { output, costTotal: 0.27 }]);
  const before = (await stat(join(repo, '.git', 'index'))).mtimeMs;
  const served = await serve(env);
  try {
    // The scheduled run started by serve()'s timer is going: a second run is refused.
    const busy = await runCli(env, ['digest', '--now']);
    assert.equal(busy.code, 1);
    assert.match(busy.stderr, /^sf: A digest \(scheduled\) is running; it is not started twice\./);
    let files: string[] = [];
    for (let tries = 0; files.length === 0 && tries < 200; tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      files = (await readdir(join(env.state, 'digest')).catch(() => [])).filter((name) => name.endsWith('.json'));
    }
    assert.match(files[0]!, /^\d{8}T\d{6}Z-scheduled\.json$/);
    const now = await runCli(env, ['digest', '--now']);
    assert.equal(now.code, 0, now.stderr);
    const [pathLine, costLine] = now.stdout.trim().split('\n');
    assert.match(pathLine!, new RegExp(`^digest: ${join(env.state, 'digest').replace(/[.]/g, '\\.')}/\\d{8}T\\d{6}Z-manual\\.json$`));
    assert.equal(costLine, 'cost: $0.2700');
    const latest = await runCli(env, ['digest']);
    assert.equal(latest.code, 0, latest.stderr);
    // The repository's first commit, made just now, falls in the period (yesterday's 00:00 to the run).
    assert.match(latest.stdout, /^digest: \d{8}T\d{6}Z-manual\nperiod: \d{4}-\d\d-\d\d \d\d:\d\d:\d\d to \d{4}-\d\d-\d\d \d\d:\d\d:\d\d\nlanded: 1\nlive branches: 0\nmine need attention: 0\n$/);
    // The sessions: no tools but the structured output, no setting sources, the empty cwd.
    const sessions = await reviewLog(env);
    assert.equal(sessions.length, 2);
    for (const entry of sessions) {
      assert.equal(entry.cwd, join(env.state, 'digest', 'session'));
      assert.ok(entry.argv.includes('--model') || entry.argv.some((arg) => arg.startsWith('--model')), entry.argv.join(' '));
      const value = (name: string): string | undefined => {
        const index = entry.argv.indexOf(`--${name}`);
        return index >= 0 ? entry.argv[index + 1] : entry.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
      };
      assert.equal(value('tools'), '');
      assert.equal(value('setting-sources'), '');
      assert.ok(entry.argv.includes('--strict-mcp-config'), entry.argv.join(' '));
      assert.ok(!entry.argv.some((arg) => arg.startsWith('--mcp-config')), entry.argv.join(' '));
      assert.equal(value('model'), 'fake-digest');
    }
    // The read checkout is untouched.
    assert.equal((await stat(join(repo, '.git', 'index'))).mtimeMs, before);
  } finally {
    await stop(served);
  }
});
