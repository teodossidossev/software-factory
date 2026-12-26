// What the dashboard says of the messages after the merge (src/dashboard-messages.ts), from records in
// archived job folders on the disk: those of one archived run (readMessageViews), at each of the sender's own
// tries (src/landing-messages.ts) and for every kind of record; and the last results of a workspace's messages
// (lastMessagesOf, also through src/dashboard-workflow.ts readWorkflowView), with the runs that are left out.
// The answers over HTTP are test/dashboard.test.ts's and test/workflow-shared-page.test.ts's.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import { type MessageHistoryItem, type MessageView, lastMessagesOf, readMessageViews } from '../src/dashboard-messages.js';
import { readWorkflowView } from '../src/dashboard-workflow.js';
import { type Job, JobStore } from '../src/jobs.js';
import { LandingMessages, MESSAGES_FILE, type MessagesRecord } from '../src/landing-messages.js';
import { saveRegistry } from '../src/registry.js';
import { newEnv } from './support/harness.js';
import { pushedJob } from './support/merged.js';

const RUN = '2026-11-04T10:00:00.000Z'; // the run of pushedJob
const TRIED = '2026-11-04T12:00:00.000Z';
const ROOT = process.getuid?.() === 0; // no permission holds root back

type Entry = MessagesRecord['messages'][number];
const entry = (extra: Partial<Entry> = {}): Entry => ({ step: 'tell_team', to: 'SF_TEAM_SECRET', text: 'T-1 is merged', attempts: 0, attempted_at: null, status: 'pending', reason: null, ...extra });
const tried = (attempts: number, extra: Partial<Entry> = {}): Entry => entry({ attempts, attempted_at: TRIED, ...extra });
const sent = (extra: Partial<Entry> = {}): Entry => tried(1, { status: 'sent', ...extra });
const recordOf = (created: string, ...messages: Entry[]): MessagesRecord => ({ version: 1, created_at: created, messages });
const view = (extra: Partial<MessageView> = {}): MessageView => ({ step: 'tell_team', status: 'pending', attempts: 0, attempted_at: null, next_at: null, reason: null, text: 'T-1 is merged', ...extra });

const jobOf = (ticket: string, created: string, extra: Partial<Job> = {}): Job => ({ ...pushedJob(ticket, `${ticket}-x`, 'a'.repeat(40)), created_at: created, ...extra });
const stamp = (hour: number): string => `20261105T${String(hour).padStart(2, '0')}0000Z`;

// A job store with a writer of its folders: job.json and the record, each left out when undefined and
// written as it is when a text.
async function store(name: string) {
  const env = await newEnv(name);
  const jobs = new JobStore(env.state);
  const put = async (folder: string, job: unknown, record: unknown, workspace = 'app'): Promise<string> => {
    const dir = join(jobs.root, workspace, folder);
    await mkdir(dir, { recursive: true });
    for (const [file, value] of [['job.json', job], [MESSAGES_FILE, record]] as const) {
      if (value !== undefined) {
        await writeFile(join(dir, file), typeof value === 'string' ? value : JSON.stringify(value));
      }
    }
    return dir;
  };
  return { env, jobs, put };
}

// ---------- One archived run ----------

test('a run\'s message at each of the sender\'s own tries: when the next one is due is when the sender makes it, five minutes after the first and fifteen after the second, and there is none once it is sent or has failed', async () => {
  const { env, jobs, put } = await store('views-tries');
  process.env.SF_CONFIG_DIR = env.config;
  await mkdir(env.config, { recursive: true });
  await writeFile(join(env.config, 'secrets.env'), 'SF_TEAM_SECRET=https://chat.invalid/services/T0/B0\n', { mode: 0o600 });
  const dirs = [await put(`T-1.${stamp(1)}`, jobOf('T-1', RUN), recordOf(RUN, entry())), await put(`T-2.${stamp(1)}`, jobOf('T-2', RUN), recordOf(RUN, entry({ text: 'T-2 is merged' })))];
  for (const dir of dirs) {
    await writeFile(join(dir, 'events.jsonl'), `${JSON.stringify({ ts: RUN, iteration: 1, type: 'merge_request', action: 'merged', host: 'github', number: 1, url: 'https://github.com/acme/app/pull/1', mr_state: 'merged' })}\n`);
  }
  const clock = { now: Date.parse(TRIED) };
  const requests: string[] = [];
  const sender = new LandingMessages({
    jobsDir: jobs.root, now: () => new Date(clock.now), notifyModeOf: async () => 'off', notifyConfig: { desktop: false, iterations: false, ntfyUrl: undefined, ntfyToken: undefined }, sendNotification: async () => [],
    // The second run's message gets through at its second try.
    fetch: async (_url, init) => {
      const { text } = JSON.parse(String(init?.body)) as { text: string };
      requests.push(text);
      return new Response('nope', { status: text.startsWith('T-2') && requests.filter((each) => each === text).length === 2 ? 200 : 404 });
    },
  });
  const views = () => Promise.all(dirs.map(async (dir) => (await readMessageViews(dir, RUN) as MessageView[])[0]!));
  const logged = mock.method(console, 'error', () => undefined);
  try {
    assert.deepEqual(await views(), [view(), view({ text: 'T-2 is merged' })]);
    const failure = { reason: 'The address answered 404: nope' };
    await sender.look();
    const first = { attempts: 1, attempted_at: TRIED, next_at: '2026-11-04T12:05:00.000Z', ...failure };
    assert.deepEqual(await views(), [view(first), view({ ...first, text: 'T-2 is merged' })]);
    // Not a moment before the time that the page shows.
    clock.now = Date.parse(first.next_at) - 1;
    await sender.look();
    assert.equal(requests.length, 2);
    clock.now += 1;
    await sender.look();
    const second = { attempts: 2, attempted_at: first.next_at, next_at: '2026-11-04T12:20:00.000Z', ...failure };
    assert.deepEqual([requests.length, await views()], [4, [view(second), view({ status: 'sent', attempts: 2, attempted_at: first.next_at, text: 'T-2 is merged' })]]);
    clock.now = Date.parse(second.next_at) - 1;
    await sender.look();
    assert.equal(requests.length, 4);
    clock.now += 1;
    await sender.look();
    assert.deepEqual([requests.length, (await views())[0]], [5, view({ status: 'failed', attempts: 3, attempted_at: second.next_at, ...failure })]);
  } finally {
    logged.mock.restore();
  }
});

test('a run\'s messages: each status after one and after three tries, in the record\'s order; the text whole; the name of an address in no field, with "[redacted]" in its place in a reason and one sentence where there was no address', async () => {
  const { put } = await store('views-status');
  const dir = await put(`T-1.${stamp(1)}`, jobOf('T-1', RUN), recordOf(
    RUN,
    sent({ step: 'a', text: 'Done <b>\nnow' }), tried(3, { step: 'b', status: 'sent' }),
    tried(1, { step: 'c', reason: 'No answer within ten seconds.' }), tried(3, { step: 'd', reason: null }),
    tried(1, { step: 'e', status: 'failed', reason: 'The address answered 404.' }), tried(3, { step: 'f', status: 'failed', reason: 'It may have been sent.' }),
    tried(3, { step: 'g', to: 'SF_OTHER_SECRET', status: 'failed', reason: 'SF_OTHER_SECRET has no https address in secrets.env or machine.env.' }),
    // An answer that repeats the names, its own twice and another message's; one of the names is a part of the other.
    tried(3, { step: 'h', to: 'SF_OTHER_SECRET_SECRET', status: 'failed', reason: 'The address answered 400: SF_OTHER_SECRET_SECRET, not "SF_OTHER_SECRET_SECRET" or SF_TEAM_SECRET' }),
    tried(3, { step: 'i', status: 'failed', reason: 'The address answered 400: SF_TEAM_SECRET has no https address in secrets.env or machine.env.' }),
  ));
  const views = await readMessageViews(dir, RUN);
  const at = { attempted_at: TRIED };
  assert.deepEqual(views, [
    view({ step: 'a', status: 'sent', attempts: 1, ...at, text: 'Done <b>\nnow' }), view({ step: 'b', status: 'sent', attempts: 3, ...at }),
    view({ step: 'c', attempts: 1, ...at, next_at: '2026-11-04T12:05:00.000Z', reason: 'No answer within ten seconds.' }),
    // The third try was cut off: none comes after it.
    view({ step: 'd', attempts: 3, ...at }),
    view({ step: 'e', status: 'failed', attempts: 1, ...at, reason: 'The address answered 404.' }), view({ step: 'f', status: 'failed', attempts: 3, ...at, reason: 'It may have been sent.' }),
    view({ step: 'g', status: 'failed', attempts: 3, ...at, reason: 'No https address is set in secrets.env or machine.env.' }),
    view({ step: 'h', status: 'failed', attempts: 3, ...at, reason: 'The address answered 400: [redacted], not "[redacted]" or [redacted]' }),
    view({ step: 'i', status: 'failed', attempts: 3, ...at, reason: 'The address answered 400: [redacted] has no https address in secrets.env or machine.env.' }),
  ]);
  assert.doesNotMatch(JSON.stringify(views), /SF_\w+_SECRET|"to"/);
});

test('a run\'s record: nothing for one that is missing, has no message or is of another run; "broken" for one of another shape, that is no regular file or cannot be read; its run is matched by the moment', async () => {
  const { put } = await store('views-kinds');
  const of = async (folder: string, record: unknown, run = RUN): Promise<unknown> => readMessageViews(await put(folder, jobOf('T-1', RUN), record), run);
  assert.equal(await of(`T-1.${stamp(1)}`, undefined), undefined);
  assert.equal(await of(`T-1.${stamp(2)}`, recordOf(RUN)), undefined);
  assert.equal(await of(`T-1.${stamp(3)}`, recordOf('2026-11-04T10:00:00.001Z', sent())), undefined);
  assert.deepEqual(await of(`T-1.${stamp(4)}`, recordOf('2026-11-04T11:00:00+01:00', sent())), [view({ status: 'sent', attempts: 1, attempted_at: TRIED })]);
  // Of another shape: no JSON, nothing at all, another version, and a try without its time.
  for (const [index, record] of ['{not json', '', { ...recordOf(RUN, sent()), version: 2 }, recordOf(RUN, entry({ attempts: 1 }))].entries()) {
    assert.equal(await of(`T-1.${stamp(5 + index)}`, record), 'broken', JSON.stringify(record));
  }
  // A link to a good record, a link to nowhere, a folder and a pipe, for whose writer nobody waits.
  const good = join(await put(`T-1.${stamp(10)}`, undefined, recordOf(RUN, sent())), MESSAGES_FILE);
  for (const [index, make] of [
    (path: string) => symlink(good, path), (path: string) => symlink(`${good}.nowhere`, path), (path: string) => mkdir(path), async (path: string) => void execFileSync('mkfifo', [path]),
  ].entries()) {
    const dir = await put(`T-1.${stamp(11 + index)}`, jobOf('T-1', RUN), undefined);
    await make(join(dir, MESSAGES_FILE));
    assert.equal(await readMessageViews(dir, RUN), 'broken', String(index));
  }
  if (!ROOT) {
    const dir = await put(`T-1.${stamp(20)}`, jobOf('T-1', RUN), recordOf(RUN, sent()));
    await chmod(join(dir, MESSAGES_FILE), 0o000);
    assert.equal(await readMessageViews(dir, RUN), 'broken');
  }
});

// Two moments of one millisecond, and one below it that Date.parse reads as 610 milliseconds.
const [EARLY, LATE, LOWEST] = ['2026-11-09T10:00:00.1231Z', '2026-11-09T10:00:00.1239Z', '2026-11-09T10:00:00.0610303190Z'];

test('a run\'s record is of another run also when the two began within one millisecond; one moment written in another way, with an offset or more digits, is the same run', async () => {
  const { put } = await store('views-instants');
  const cases: Array<[string, string, boolean]> = [
    [EARLY, EARLY, true], [EARLY, LATE, false], [LATE, EARLY, false], [EARLY, '2026-11-09T10:00:00.123Z', false],
    [EARLY, '2026-11-09T11:00:00.12310+01:00', true], [EARLY, '2026-11-09T11:00:00.1239+01:00', false], [EARLY, '2026-11-09T10:00:00.1231+01:00', false],
    [LOWEST, '2026-11-09T10:00:00.061030319Z', true], [LOWEST, '2026-11-09T10:00:00.610Z', false],
    ['2026-11-09T10:00:00Z', '2026-11-09T12:00:00.000+02:00', true],
  ];
  for (const [index, [run, created, same]] of cases.entries()) {
    const dir = await put(`T-1.${stamp(index)}`, jobOf('T-1', run), recordOf(created, sent()));
    assert.deepEqual(await readMessageViews(dir, run), same ? [view({ status: 'sent', attempts: 1, attempted_at: TRIED })] : undefined, `${run} and ${created}`);
  }
});

const LAST_DATE = '+275760-09-13T00:00:00.000Z'; // the last moment that a date can be

test('a run\'s record whose next try would be later than a date can be is broken; a try at that moment that has no next one is read', async () => {
  const { put } = await store('views-last-date');
  for (const [index, attempts] of [1, 2].entries()) {
    assert.equal(await readMessageViews(await put(`T-1.${stamp(index)}`, jobOf('T-1', RUN), recordOf(RUN, sent({ step: 'tell_ops' }), tried(attempts, { attempted_at: LAST_DATE }))), RUN), 'broken');
  }
  const settled = await put(`T-1.${stamp(3)}`, jobOf('T-1', RUN), recordOf(RUN, sent({ attempted_at: LAST_DATE })));
  assert.deepEqual(await readMessageViews(settled, RUN), [view({ status: 'sent', attempts: 1, attempted_at: LAST_DATE })]);
});

// ---------- The last results of a workspace ----------

const day = (number: number): string => `2026-11-0${number}T10:00:00.000Z`;
const item = (ticket: string, run: string, extra: Partial<MessageHistoryItem> = {}): MessageHistoryItem => ({ ticket, run, step: 'tell_team', status: 'sent', attempts: 1, attempted_at: TRIED, next_at: null, reason: null, ...extra });

test('the last results: three of five for each message, the run created last first and those of one moment by the folder\'s name; a message without a try, another workspace\'s and a job that is not archived do not count, and [] stands for none', async () => {
  const { jobs, put } = await store('history-order');
  // Archived in another order than they were created.
  for (const [ticket, created, hour] of [['T-3', 3, 1], ['T-1', 1, 2], ['T-5', 5, 3], ['T-2', 2, 4], ['T-4', 4, 5]] as const) {
    await put(`${ticket}.${stamp(hour)}`, jobOf(ticket, day(created)), recordOf(day(created), sent(), sent({ step: 'tell_ops', status: created > 3 ? 'sent' : 'failed', reason: created > 3 ? null : 'SF_TEAM_SECRET has no https address in secrets.env or machine.env.' })));
  }
  // Newer, but not tried yet, not asked for, live, or of another workspace.
  await put(`T-6.${stamp(6)}`, jobOf('T-6', day(6)), recordOf(day(6), entry(), sent({ step: 'tell_all' })));
  await put('T-7', jobOf('T-7', day(7)), recordOf(day(7), sent()));
  await put(`T-8.${stamp(8)}`, jobOf('T-8', day(8), { workspace: 'web' }), recordOf(day(8), tried(2, { reason: 'No answer within ten seconds.' })), 'web');
  assert.deepEqual(await lastMessagesOf(jobs, 'app', ['tell_ops', 'tell_team', 'tell_boss']), {
    tell_ops: [item('T-5', day(5), { step: 'tell_ops' }), item('T-4', day(4), { step: 'tell_ops' }), item('T-3', day(3), { step: 'tell_ops', status: 'failed', reason: 'No https address is set in secrets.env or machine.env.' })],
    tell_team: [item('T-5', day(5)), item('T-4', day(4)), item('T-3', day(3))], tell_boss: [],
  });
  assert.deepEqual(await lastMessagesOf(jobs, 'web', ['tell_team']), { tell_team: [item('T-8', day(8), { status: 'pending', attempts: 2, next_at: '2026-11-04T12:15:00.000Z', reason: 'No answer within ten seconds.' })] });
  assert.deepEqual(await lastMessagesOf(jobs, 'none', ['tell_team']), { tell_team: [] });
  // Three of one moment, one of them written without its fraction, which the run keeps.
  for (const [ticket, created] of [['B-1', '2026-11-09T10:00:00.000Z'], ['A-2', '2026-11-09T10:00:00Z'], ['A-10', '2026-11-09T10:00:00.000Z']] as const) {
    await put(`${ticket}.${stamp(9)}`, jobOf(ticket, created), recordOf('2026-11-09T10:00:00.000Z', sent()));
  }
  assert.deepEqual((await lastMessagesOf(jobs, 'app', ['tell_team'])).tell_team!.map(({ ticket, run }) => [ticket, run]), [['A-10', '2026-11-09T10:00:00.000Z'], ['A-2', '2026-11-09T10:00:00Z'], ['B-1', '2026-11-09T10:00:00.000Z']]);
});

test('the last results: runs that began within one millisecond stand in the order in which they began, and a record of another run of that millisecond does not count', async () => {
  const { jobs, put } = await store('history-instants');
  // By the folders' names it would be another order.
  for (const [ticket, run] of [['A-1', LOWEST], ['A-2', EARLY], ['A-3', LATE]] as const) {
    await put(`${ticket}.${stamp(1)}`, jobOf(ticket, run), recordOf(run, sent()));
  }
  await put(`A-0.${stamp(1)}`, jobOf('A-0', LATE), recordOf(EARLY, sent()));
  assert.deepEqual(await lastMessagesOf(jobs, 'app', ['tell_team']), { tell_team: [item('A-3', LATE), item('A-2', EARLY), item('A-1', LOWEST)] });
  // The same moment in more digits is no later one: then the name decides.
  await put(`A-4.${stamp(1)}`, jobOf('A-4', '2026-11-09T10:00:00.12390Z'), recordOf(LATE, sent()));
  assert.deepEqual((await lastMessagesOf(jobs, 'app', ['tell_team'])).tell_team!.map(({ ticket }) => ticket), ['A-3', 'A-4', 'A-2']);
});

test('the last results: a record whose next try would be later than a date can be is left out alone', async () => {
  const { jobs, put } = await store('history-last-date');
  for (const [index, attempts] of [1, 2].entries()) {
    await put(`T-${index + 2}.${stamp(1)}`, jobOf(`T-${index + 2}`, day(2)), recordOf(day(2), tried(attempts, { attempted_at: LAST_DATE })));
  }
  await put(`T-1.${stamp(1)}`, jobOf('T-1', RUN), recordOf(RUN, sent()));
  assert.deepEqual(await lastMessagesOf(jobs, 'app', ['tell_team']), { tell_team: [item('T-1', RUN)] });
});

test('the last results: a ticket whose name the archived run\'s address does not take is left out, and so is each job of a workspace whose folder is a symbolic link, which is no folder to list', async () => {
  const { jobs, put } = await store('history-names');
  for (const ticket of ['bad ticket', '-1', 'T'.repeat(65), 'T-1']) {
    await put(`${ticket}.${stamp(1)}`, jobOf(ticket, RUN), recordOf(RUN, sent()));
  }
  assert.deepEqual(await lastMessagesOf(jobs, 'app', ['tell_team']), { tell_team: [item('T-1', RUN)] });
  await put(`T-1.${stamp(1)}`, jobOf('T-1', RUN, { workspace: 'web' }), recordOf(RUN, sent()), 'elsewhere');
  await symlink(join(jobs.root, 'elsewhere'), join(jobs.root, 'web'));
  await assert.rejects(lastMessagesOf(jobs, 'web', ['tell_team']), { code: 'ENOTDIR' });
});

test('the last results: a run is left out when its record or its job.json is missing, broken, no regular file, unreadable or another run\'s, when its page could not open it, and when its folder is a symbolic link', async () => {
  const { jobs, put } = await store('history-skipped');
  const job = jobOf('T-1', RUN);
  const record = recordOf(RUN, sent());
  const { updated_at: _updated, ...short } = job;
  const cases: Array<[unknown, unknown]> = [
    [job, undefined], [job, '{not json'], [job, recordOf('2026-11-04T10:00:01.000Z', sent())], [undefined, record], ['{not json', record],
    [jobOf('T-2', RUN), record], [{ ...job, workspace: 'web' }, record],
    // No job as the archived run's page reads one: a field too few, one too many, and a moment that its address does not take.
    [short, record], [{ ...job, nope: 1 }, record], [{ ...job, created_at: '2026-11-04T10:00Z' }, record],
  ];
  for (const [index, [own, kept]] of cases.entries()) {
    await put(`T-1.${stamp(index)}`, own, kept);
  }
  const linked = async (hour: number, file: string): Promise<void> => {
    const dir = await put(`T-1.${stamp(hour)}`, job, record);
    await put('elsewhere', job, record, 'other');
    await rm(join(dir, file));
    await symlink(join(jobs.root, 'other', 'elsewhere', file), join(dir, file));
  };
  await linked(15, 'job.json');
  await linked(16, MESSAGES_FILE);
  await symlink(join(jobs.root, 'other', 'elsewhere'), join(jobs.root, 'app', `T-1.${stamp(17)}`));
  // The two other files that the archived run's page reads, each of which it takes only as a regular file.
  await symlink('job.json', join(await put(`T-1.${stamp(20)}`, job, record), 'mr.md'));
  await mkdir(join(await put(`T-1.${stamp(21)}`, job, record), 'events.jsonl'));
  if (!ROOT) {
    for (const [hour, file] of [[18, 'job.json'], [19, MESSAGES_FILE]] as const) {
      await chmod(join(await put(`T-1.${stamp(hour)}`, job, record), file), 0o000);
    }
  }
  assert.deepEqual(await lastMessagesOf(jobs, 'app', ['tell_team']), { tell_team: [] });
  // The good one among them.
  const good = await put(`T-1.${stamp(23)}`, job, record);
  await writeFile(join(good, 'mr.md'), 'T-1\n');
  assert.deepEqual(await lastMessagesOf(jobs, 'app', ['tell_team']), { tell_team: [item('T-1', RUN)] });
});

test('the last results: a run whose merge request text or event log is a regular file that cannot be read is left out, as its page could not open it, and it counts again once the file can be read', { skip: ROOT }, async () => {
  const { jobs, put } = await store('history-unreadable');
  await put(`T-1.${stamp(1)}`, jobOf('T-1', RUN), recordOf(RUN, sent()));
  const dir = await put(`T-2.${stamp(1)}`, jobOf('T-2', day(5)), recordOf(day(5), sent()));
  const all = { tell_team: [item('T-2', day(5)), item('T-1', RUN)] };
  for (const file of ['mr.md', 'events.jsonl']) {
    await writeFile(join(dir, file), '', { mode: 0o600 });
    assert.deepEqual(await lastMessagesOf(jobs, 'app', ['tell_team']), all, file);
    await chmod(join(dir, file), 0o000);
    assert.deepEqual(await lastMessagesOf(jobs, 'app', ['tell_team']), { tell_team: [item('T-1', RUN)] }, file);
    await chmod(join(dir, file), 0o600);
    assert.deepEqual(await lastMessagesOf(jobs, 'app', ['tell_team']), all, file);
  }
});

test('the Workflow page\'s read: the last results by the messages\' IDs beside their addresses; for all workspaces, a file that is not valid and one without a message no folder is looked at; archived jobs that cannot be listed leave the field out, with a line in the log', async () => {
  const { env, jobs, put } = await store('history-read');
  delete process.env.SF_ENV_FILE;
  process.env.SF_CONFIG_DIR = env.config;
  await mkdir(join(env.config, 'workflows'), { recursive: true });
  await saveRegistry({ workspaces: { app: { read_checkout: env.home }, web: { read_checkout: env.home } } }, env.config);
  const HEAD = 'schema_version: 1\nextends: classic\n';
  const tells = ['tell_boss', 'tell_team'].map((id) => `  - {after: merge, step: {id: ${id}, executor: builtin, action: message, to: SF_TEAM_SECRET, text: Merged.}}\n`).join('');
  const own = (text: string): Promise<void> => writeFile(join(env.config, 'workflows', 'app.yaml'), text);
  await put(`T-1.${stamp(1)}`, jobOf('T-1', RUN), recordOf(RUN, sent()));
  const read = async (workspace: string, given: JobStore | undefined = jobs): Promise<unknown[]> => {
    const payload = (await readWorkflowView(workspace, env.config, false, undefined, given))!;
    return [payload.selection!.state, payload.last_messages, payload.addresses];
  };
  const addresses = { SF_TEAM_SECRET: false };

  await own(`${HEAD}insert_after:\n${tells}`);
  assert.deepEqual(await read('app'), ['ok', { tell_boss: [], tell_team: [item('T-1', RUN)] }, addresses]);
  const { last_messages: without } = (await readWorkflowView('app', env.config))!;
  assert.equal(without, undefined);
  // A job store that counts how often its folder is asked for. It throws nothing: the read catches what the
  // look at the folders throws, so a failure in here would not reach the test.
  let looks = 0;
  const counted = Object.defineProperty(new JobStore(env.state), 'root', { get: () => {
    looks += 1;
    return jobs.root;
  } });
  assert.deepEqual(await read('app', counted), ['ok', { tell_boss: [], tell_team: [item('T-1', RUN)] }, addresses]);
  assert.notEqual(looks, 0, 'a look at the folders is counted');
  looks = 0;
  assert.deepEqual([await read('_shared', counted), looks], [['ok', undefined, undefined], 0]);
  assert.deepEqual([await read('web', counted), looks], [['ok', undefined, undefined], 0]);
  await own(HEAD);
  assert.deepEqual([await read('app', counted), looks], [['ok', undefined, undefined], 0]);
  await own(`${HEAD}insert_after:\n${tells}nope: 1\n`);
  assert.deepEqual([await read('app', counted), looks], [['invalid', undefined, undefined], 0]);

  // The workspace's folder is a file, then a link to a folder with a result: it is there and has no list,
  // which is not the same as no result.
  await own(`${HEAD}insert_after:\n${tells}`);
  await rename(join(jobs.root, 'app'), join(jobs.root, 'elsewhere'));
  const logged = mock.method(console, 'error', () => undefined);
  try {
    for (const make of [(path: string) => writeFile(path, ''), (path: string) => symlink(join(jobs.root, 'elsewhere'), path)]) {
      await make(join(jobs.root, 'app'));
      assert.deepEqual(await read('app'), ['ok', undefined, addresses]);
      await rm(join(jobs.root, 'app'));
    }
    const line = 'warning: the archived jobs of app could not be listed for the last messages (ENOTDIR).';
    assert.deepEqual(logged.mock.calls.map((call) => call.arguments), [[line], [line]]);
  } finally {
    logged.mock.restore();
  }
});
