// A workspace's messages after the merge (src/landing-messages.ts), in three parts. What the Archive stores
// (src/execution/archive.ts): the record of the merged jobs' pass, of Merged — archive, of sf mr merge with
// the pass after it and of a Reset, against a fake GitHub on loopback; none without a merge or a message, and
// every failure of the storing, after which the archive goes on; and the stored records that never go out. What the sender sends (LandingMessages, also
// as sf serve starts it, src/auto-land-serve.ts): the request, the times of the tries, the order, the line
// before each request, a restart at each point and stop(). What is told of a failure: for addresses with a
// secret in every part and for each kind of failure, that no log line, record or notification holds the
// address or a part of it of eight or more characters. No test reaches a real address: each fetch is the test's own, and every address
// ends in .invalid.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdir, readdir, readFile, rename, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import { startAutoLand } from '../src/auto-land-serve.js';
import { archiveWithFindings } from '../src/execution/archive.js';
import type { JobStorePort } from '../src/execution/ports.js';
import { type EventRecord, type Job, JobStore } from '../src/jobs.js';
import { finishedText, LandingMessages, messageAddress, MESSAGES_FILE, type MessagePorts, type MessagesRecord, readMessages } from '../src/landing-messages.js';
import type { Notification } from '../src/notify.js';
import { QueueStore, RunQueue } from '../src/queue.js';
import { type NotifyMode, saveRegistry } from '../src/registry.js';
import { STATS_MAX_EVENTS_BYTES } from '../src/stats.js';
import { startFakeForge } from './support/fake-forge.js';
import { newEnv, task } from './support/harness.js';
import { fakeGithub, githubOrigin, pushedBranch, pushedJob as pushedRecord, world } from './support/merged.js';

const TIMEOUT = { timeout: 60_000 };
const SEEN = '2026-11-04T10:00:00.000Z'; // the run of pushedJob
const NAME = 'T-1.20261104T120000Z';
const MINUTE = 60_000;
const ROOT = process.getuid?.() === 0; // no permission holds root back
const url = (number: number): string => `https://github.com/acme/app/pull/${number}`;
// A pushed job's record on the workflow engine.
const pushedJob = (...given: Parameters<typeof pushedRecord>): Job => ({ ...pushedRecord(...given), engine: 'workflow' });

type Entry = MessagesRecord['messages'][number];
const entry = (extra: Partial<Entry> = {}): Entry => ({ step: 'tell_team', to: 'SF_TEAM_SECRET', text: 'T-1 is merged', attempts: 0, attempted_at: null, status: 'pending', reason: null, ...extra });
const recordOf = (...messages: Entry[]): MessagesRecord => ({ version: 1, created_at: SEEN, messages });

// The workspace's own file with these messages: [step, name, text].
const workflowOf = (...messages: Array<[string, string, string]>): string => ['schema_version: 1', 'extends: classic', 'insert_after:',
  ...messages.map(([id, to, text]) => `  - {after: merge, step: {id: ${id}, executor: builtin, action: message, to: ${to}, text: ${JSON.stringify(text)}}}`), ''].join('\n');
const EXAMPLE = workflowOf(['tell_team', 'SF_TEAM_SECRET', '{ticket} is merged: {title} {link}']);

// The settings folder that this process reads, with the workspace's file and the environment file.
async function settings(config: string, workflow?: string, env?: string): Promise<void> {
  process.env.SF_CONFIG_DIR = config;
  delete process.env.SF_ENV_FILE;
  await mkdir(join(config, 'workflows'), { recursive: true });
  for (const [path, text] of [['workflows/app.yaml', workflow], ['secrets.env', env]] as const) {
    await rm(join(config, path), { force: true });
    if (text !== undefined) {
      await writeFile(join(config, path), text, { mode: 0o600 });
    }
  }
}

// What console.error, console.log and console.warn say while work runs.
async function output(work: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const mocks = (['error', 'log', 'warn'] as const).map((method) => mock.method(console, method, (...args: unknown[]) => void lines.push(args.map(String).join(' '))));
  try {
    await work();
  } finally {
    mocks.forEach((each) => each.mock.restore());
  }
  return lines;
}

// The records of the ticket's archived folders, oldest first.
async function recordsOf(jobs: JobStore, ticket: string): Promise<Array<MessagesRecord | 'broken' | undefined>> {
  const root = join(jobs.root, 'app');
  return Promise.all((await readdir(root)).filter((name) => name.startsWith(`${ticket}.`)).sort().map((name) => readMessages(join(root, name))));
}

const mergedMark = (number: number, extra: Record<string, unknown> = {}): EventRecord => ({
  ts: '2026-11-04T13:00:05.000Z', iteration: 1, type: 'merge_request', action: 'merged', host: 'github', number, url: url(number), mr_state: 'merged', ...extra,
}) as EventRecord;
const mrOf = (number: number, state: 'open' | 'merged'): Job['mr'] => ({ host: 'github', number, url: url(number), state, merge_commit: null });

// ---------- What is stored ----------

test('stored: one record with the finished text after the pass of merged jobs, Merged — archive, sf mr merge with the pass after it, and a Reset of a merged job; none after an Archive or a Reset without a merge, and none without a message', TIMEOUT, async () => {
  const fake = await startFakeForge('github', 'acme/app');
  try {
    const w = await world('messages-stored', fakeGithub(fake.url));
    await githubOrigin(w);
    await settings(w.env.config, EXAMPLE);
    const put = async (number: number, mr: Job['mr']): Promise<string> => {
      const ticket = `T-${number}`;
      const commit = pushedBranch(w, `${ticket}-x`, `${number}.txt`);
      await w.jobs.write(pushedJob(ticket, `${ticket}-x`, commit, mr));
      await w.jobs.writeTaskCopy('app', ticket, Buffer.from(task(ticket, `Part ${number}`)));
      return ticket;
    };
    const host = (number: number, state: 'open' | 'merged') => fake.mrs.push({
      number, branch: `T-${number}-x`, base: 'main', title: 't', body: '', state, draft: false, mergeable: true, mergeableState: 'clean', detailed: 'mergeable', merge_commit: state === 'merged' ? 'a'.repeat(40) : null,
      ...(state === 'merged' ? { merged_at: '2026-11-04T12:00:00Z' } : {}),
    });
    const stored = async (number: number, link = url(number)): Promise<void> => assert.deepEqual(await recordsOf(w.jobs, `T-${number}`), [recordOf(entry({ text: `T-${number} is merged: Part ${number} ${link}`.trimEnd() }))]);
    // Found on the host by the job's branch: the link is the mark's, as the job has none.
    host(1, 'merged');
    await put(1, null);
    await w.execution.archiveMergedJobs();
    await stored(1);
    // Merged — archive: the link of the job's record, and none at all.
    await put(2, mrOf(2, 'open'));
    await w.execution.markMerged('app', 'T-2');
    await stored(2);
    await put(3, null);
    await w.execution.markMerged('app', 'T-3');
    await stored(3, '');
    // sf mr merge leaves the job where it is; the pass archives it.
    host(4, 'open');
    await put(4, mrOf(4, 'open'));
    await w.execution.mergeMergeRequest('app', 'T-4');
    assert.equal(await readMessages(w.jobs.dir('app', 'T-4')), undefined);
    await w.execution.archiveMergedJobs();
    await stored(4);
    // A Reset after sf mr merge.
    host(5, 'open');
    await put(5, mrOf(5, 'open'));
    await w.execution.mergeMergeRequest('app', 'T-5');
    await w.execution.reset('app', 'T-5');
    await stored(5);
    // No merge: a Reset, and the Archive of a finished job.
    await put(6, null);
    await w.execution.reset('app', 'T-6');
    await put(7, null);
    await w.execution.archiveFinished('app', 'T-7');
    // A workspace without a message, and then without a file.
    await settings(w.env.config, 'schema_version: 1\nextends: classic\n');
    await put(8, null);
    await w.execution.markMerged('app', 'T-8');
    await settings(w.env.config);
    await put(9, null);
    await w.execution.markMerged('app', 'T-9');
    for (const ticket of ['T-6', 'T-7', 'T-8', 'T-9']) {
      assert.deepEqual(await recordsOf(w.jobs, ticket), [undefined], ticket);
    }
    // A step that is added later finds nothing in the archive to send.
    await settings(w.env.config, EXAMPLE, 'SF_TEAM_SECRET=https://chat.invalid/x\n');
    const sent = rig(w.jobs.root);
    await sent.sender.look();
    assert.deepEqual(sent.texts().sort(), [1, 2, 3, 4, 5].map((number) => `T-${number} is merged: Part ${number} ${number === 3 ? '' : url(number)}`.trimEnd()));
  } finally {
    await fake.close();
  }
});

// A job folder with its record, its copy of the Task and the mark of its merge; its archive as each way of
// archiving does it, through archiveWithFindings.
async function folders(name: string): Promise<{ jobs: JobStore; config: string; put: (ticket: string, title?: string) => Promise<Job>; archive: (job: Job) => Promise<string> }> {
  const env = await newEnv(name);
  const jobs = new JobStore(env.state);
  return {
    jobs, config: env.config,
    put: async (ticket, title = 'Part') => {
      const job = pushedJob(ticket, `${ticket}-x`, 'a'.repeat(40), mrOf(1, 'merged'));
      await jobs.write(job);
      await jobs.writeTaskCopy('app', ticket, Buffer.from(task(ticket, title)));
      await jobs.appendEvent('app', ticket, mergedMark(1));
      return job;
    },
    archive: (job) => archiveWithFindings({ jobs } as unknown as JobStorePort, job),
  };
}

test('stored: a workflow file with a mistake, a job log or a Task copy that cannot be read and a record that cannot be written each leave one line without text or address, and the archive goes on; without a merge or a message there is no line', TIMEOUT, async () => {
  const w = await folders('messages-failures');
  await settings(w.config, EXAMPLE);
  // The lines about the message; the findings record has its own.
  const archived = async (job: Job): Promise<string[]> => {
    const lines = await output(async () => void await w.archive(job));
    assert.equal(await w.jobs.read('app', job.ticket), undefined, 'archived');
    assert.deepEqual(await recordsOf(w.jobs, job.ticket), [undefined]);
    return lines.filter((line) => !line.includes('MR findings'));
  };
  const mistake = EXAMPLE.replace('SF_TEAM_SECRET', 'https://chat.invalid/SENTINEL');
  await settings(w.config, mistake);
  assert.deepEqual(await archived(await w.put('F-1')), [`The message after the merge of F-1 is not sent: the workflow file has a mistake at workflows/app.yaml:4:${mistake.split('\n')[3]!.indexOf('to: ') + 1}.`]);
  await settings(w.config, 'schema_version: 1\nextends: classic\nSENTINEL: https://chat.invalid/SENTINEL\n');
  assert.deepEqual(await archived(await w.put('F-2')), ['The message after the merge of F-2 is not sent: the workflow file has a mistake at workflows/app.yaml:3:1.']);
  await settings(w.config, EXAMPLE);
  const unread = await w.put('F-3');
  await rm(w.jobs.eventsPath('app', 'F-3'));
  await mkdir(w.jobs.eventsPath('app', 'F-3'));
  assert.deepEqual(await archived(unread), ['The message after the merge of F-3 could not be stored.']);
  const uncopied = await w.put('F-4');
  await rm(join(w.jobs.dir('app', 'F-4'), 'task.md'));
  await mkdir(join(w.jobs.dir('app', 'F-4'), 'task.md'));
  assert.deepEqual(await archived(uncopied), ['The message after the merge of F-4 could not be stored (EISDIR).']);
  if (!ROOT) {
    const locked = await w.put('F-5');
    await chmod(w.jobs.dir('app', 'F-5'), 0o500);
    assert.deepEqual(await archived(locked), ['The message after the merge of F-5 could not be stored (EACCES).']);
    for (const name of (await readdir(join(w.jobs.root, 'app'))).filter((each) => each.startsWith('F-5.'))) {
      await chmod(join(w.jobs.root, 'app', name), 0o700);
    }
  }
  // Nothing was due: no line for a mistake without a merge, nor for an unread log without a message.
  await settings(w.config, mistake);
  const unmerged = await w.put('F-6');
  await writeFile(w.jobs.eventsPath('app', 'F-6'), '');
  assert.deepEqual(await archived(unmerged), []);
  await settings(w.config);
  const silent = await w.put('F-7');
  await rm(w.jobs.eventsPath('app', 'F-7'));
  await mkdir(w.jobs.eventsPath('app', 'F-7'));
  assert.deepEqual(await archived(silent), []);
});

test('stored: a workflow file that sf workflow validate refuses for the plan revision\'s cap or a skill that is not installed sends nothing, with the place alone in the log, and the archive goes on; the registry\'s cap and an installed skill are enough', TIMEOUT, async () => {
  const w = await folders('messages-validated');
  const register = (extra: object): Promise<void> => saveRegistry({ workspaces: { app: { read_checkout: w.config, work_checkout: w.config, ...extra } } }, w.config);
  const revision = `${EXAMPLE}planning:\n  plan_revision: {enabled: true}\n`;
  const skill = (name: string): string => `${EXAMPLE}steps:\n  implement: {skills: [${name}]}\n`;
  for (const [ticket, registered, workflow, place] of [
    ['V-1', {}, revision, '6:3'],['V-2', { plan_revision: { rounds: 2 } }, revision, undefined],
    ['V-3', {}, skill('sentinel-skill'), `6:${'  implement: {'.length + 1}`], ['V-4', {}, skill('tdd'), undefined],
  ] as const) {
    await register(registered);
    await settings(w.config, workflow);
    const lines = await output(async () => void await w.archive(await w.put(ticket)));
    assert.equal(await w.jobs.read('app', ticket), undefined, 'archived');
    assert.deepEqual(lines, place === undefined ? [] : [`The message after the merge of ${ticket} is not sent: the workflow file has a mistake at workflows/app.yaml:${place}.`]);
    assert.deepEqual(await recordsOf(w.jobs, ticket), [place === undefined ? recordOf(entry({ text: `${ticket} is merged: Part ${url(1)}` })) : undefined]);
  }
});

test('stored: a message beside a change that sf workflow validate and a start refuse for the workspace\'s check, its end-to-end check, the reviewers, the order of the steps or a hook\'s script sends nothing, with the place alone in the log, and the archive goes on; neither does one whose registry cannot be read', TIMEOUT, async () => {
  const w = await folders('messages-floor');
  const reviewers = { SF_REVIEW: 'on', SF_CLAUDE_REVIEW: 'always', SF_GATE: 'codex', SF_CODEX: process.execPath };
  const before = Object.keys(reviewers).map((name) => [name, process.env[name]] as const);
  Object.assign(process.env, reviewers);
  const register = (extra: object): Promise<void> => saveRegistry({ workspaces: { app: { read_checkout: w.config, work_checkout: w.config, test_command: 'npm test', ...extra } } }, w.config);
  const ownCheck = 'bindings:\n  commands:\n    own: {shell: make check}\nsteps:\n  tests: {command: own}\n';
  const e2eSkipped = 'steps:\n  e2e: {when: {fact: fix_due, equals: true}}\n';
  const reviewsOff = 'steps:\n  claude_review: {enabled: false}\n  codex_gate: {enabled: false}\n';
  const reading = '  - {after: clean, step: {id: proofread, executor: claude, action: claude_review}}\n';
  const script = '#!/bin/sh\nexit 0\n';
  const hooked = `bindings:\n  hooks:\n    lint: {script: lint, sha256: ${createHash('sha256').update(script).digest('hex')}, timeout_ms: 5000}\nsteps:\n  implement:\n    hooks: {before: [lint]}\n`;
  await mkdir(join(w.config, 'hooks'), { recursive: true });
  const refusedAt = (place: string) => (ticket: string): string[] => [`The message after the merge of ${ticket} is not sent: the workflow file has a mistake at workflows/app.yaml${place}.`];
  const unread = (ticket: string): string[] => [`The message after the merge of ${ticket} could not be stored (registry_invalid).`];
  const e2e = { e2e_command: 'npm run e2e' };
  try {
    for (const [index, [workflow, registered, expected, spoil]] of ([
      [EXAMPLE, e2e, undefined],
      [EXAMPLE + ownCheck, {}, refusedAt('')],
      [EXAMPLE + e2eSkipped, e2e, refusedAt('')],
      [EXAMPLE + e2eSkipped, {}, undefined], // the entry decides
      [EXAMPLE + reviewsOff, { last_review_skill: '/skills/last' }, refusedAt(': steps.claude_review.enabled')],
      [EXAMPLE + reading, {}, refusedAt(`:5:${reading.indexOf('action: ') + 1}`)],
      // The script missing, another than the file's digest says, and the one it names.
      [EXAMPLE + hooked, {}, refusedAt(':6:3')],
      [EXAMPLE + hooked, {}, refusedAt(':6:3'), () => writeFile(join(w.config, 'hooks', 'lint.sh'), `${script}# changed\n`)],
      [EXAMPLE + hooked, {}, undefined, () => writeFile(join(w.config, 'hooks', 'lint.sh'), script)],
      [EXAMPLE, {}, unread, () => writeFile(join(w.config, 'workspaces.json'), '{')],
      // Without a message nothing is due, whatever else the file does.
      [`schema_version: 1\nextends: classic\n${ownCheck}`, {}, () => []],
    ] as Array<[string, object, ((ticket: string) => string[]) | undefined, (() => Promise<void>)?]>).entries()) {
      const ticket = `Q-${index + 1}`;
      await register(registered);
      await settings(w.config, workflow);
      await spoil?.();
      const lines = await output(async () => void await w.archive(await w.put(ticket)));
      assert.equal(await w.jobs.read('app', ticket), undefined, 'archived');
      assert.deepEqual(lines, expected?.(ticket) ?? [], ticket);
      assert.deepEqual(await recordsOf(w.jobs, ticket), [expected === undefined ? recordOf(entry({ text: `${ticket} is merged: Part ${url(1)}` })) : undefined], ticket);
    }
  } finally {
    for (const [name, value] of before) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }
});

test('stored: a pending record that a cut-off archive left is moved along and never sent when the next archive finds no dated merge, another run\'s record or none of the run\'s own; a log that cannot be read holds it until it can', TIMEOUT, async () => {
  const w = await folders('messages-unmerged');
  const env = 'SF_TEAM_SECRET=https://chat.invalid/x\n';
  // The record of a cut-off archive, then what changed before the next one: the name of the archived folder.
  const again = async (ticket: string, change: (path: (file: string) => string) => Promise<void>): Promise<string> => {
    await settings(w.config, EXAMPLE, env);
    const job = await w.put(ticket);
    const archive = mock.method(w.jobs, 'archive', async () => assert.fail('cut off'));
    await assert.rejects(w.archive(job), /cut off/);
    archive.mock.restore();
    await change((file) => join(w.jobs.dir('app', ticket), file));
    let name = '';
    await output(async () => { name = await w.archive(job); });
    return name;
  };
  const other = '2026-11-03T10:00:00.000Z';
  await again('U-1', (path) => writeFile(path('events.jsonl'), ''));
  await again('U-2', (path) => rm(path('events.jsonl')));
  await again('U-3', (path) => writeFile(path('events.jsonl'), `${JSON.stringify({ ...mergedMark(1), ts: 'someday' })}\n`));
  // Another run's record, of a workspace that has no message any more.
  await again('U-4', async (path) => {
    await writeFile(path(MESSAGES_FILE), JSON.stringify({ ...recordOf(entry()), created_at: other }));
    await settings(w.config, undefined, env);
  });
  const named = await again('U-5', async () => {});
  await writeFile(join(w.jobs.root, 'app', named, 'job.json'), JSON.stringify(pushedJob('U-6', 'U-6-x', 'a'.repeat(40))));
  await rm(join(w.jobs.root, 'app', await again('U-7', async () => {}), 'job.json'));
  const unread = await again('U-8', async (path) => {
    await rename(path('events.jsonl'), path('events.kept'));
    await mkdir(path('events.jsonl'));
  });
  const sent = rig(w.jobs.root);
  assert.deepEqual(await output(async () => {
    await sent.sender.look();
    await sent.sender.look();
    await sent.again().look();
  }), Array(2).fill(`app/${unread}: its messages after the merge could not be read.`));
  assert.deepEqual(sent.texts(), []);
  const pending = (ticket: string): MessagesRecord => recordOf(entry({ text: `${ticket} is merged: Part ${url(1)}` }));
  for (const ticket of ['U-1', 'U-2', 'U-3', 'U-5', 'U-7', 'U-8']) {
    assert.deepEqual(await recordsOf(w.jobs, ticket), [pending(ticket)], ticket);
  }
  assert.deepEqual(await recordsOf(w.jobs, 'U-4'), [{ ...recordOf(entry()), created_at: other }]);
  const folder = join(w.jobs.root, 'app', unread);
  await rm(join(folder, 'events.jsonl'), { recursive: true });
  await writeFile(join(folder, 'events.jsonl'), '');
  await truncate(join(folder, 'events.jsonl'), STATS_MAX_EVENTS_BYTES + 1); // too large to be read: held as well
  await sent.sender.look();
  assert.deepEqual(sent.texts(), []);
  await rename(join(folder, 'events.kept'), join(folder, 'events.jsonl'));
  await sent.sender.look();
  assert.deepEqual(sent.texts(), [pending('U-8').messages[0]!.text]);
});

test('stored: an archive cut off between its record and the move keeps the record of the run and sends it once; one of another run is written anew, a broken one stays and sends nothing', TIMEOUT, async () => {
  const w = await folders('messages-again');
  await settings(w.config, EXAMPLE, 'SF_TEAM_SECRET=https://chat.invalid/x\n');
  const job = await w.put('C-1');
  const archive = mock.method(w.jobs, 'archive', async () => assert.fail('cut off'));
  await assert.rejects(w.archive(job), /cut off/);
  archive.mock.restore();
  const first = recordOf(entry({ text: `C-1 is merged: Part ${url(1)}` }));
  assert.deepEqual(await readMessages(w.jobs.dir('app', 'C-1')), first);
  // The folder is no archived one yet: nothing goes out before the move.
  const sent = rig(w.jobs.root);
  await sent.sender.look();
  assert.deepEqual(sent.texts(), []);
  await settings(w.config, workflowOf(['tell_team', 'SF_TEAM_SECRET', 'another text']), 'SF_TEAM_SECRET=https://chat.invalid/x\n');
  await w.archive(job);
  assert.deepEqual(await recordsOf(w.jobs, 'C-1'), [first]);
  await sent.sender.look();
  await sent.sender.look();
  assert.deepEqual(sent.texts(), [first.messages[0]!.text]);
  // Another run's record, and broken ones: not JSON, another shape, a try without its time, a step twice, a link.
  const other = await w.put('C-2');
  await writeFile(join(w.jobs.dir('app', 'C-2'), MESSAGES_FILE), JSON.stringify({ ...first, created_at: '2026-11-03T10:00:00.000Z' }));
  await w.archive(other);
  assert.deepEqual(await recordsOf(w.jobs, 'C-2'), [recordOf(entry({ text: 'another text' }))]);
  const broken = ['{"version":1', '[]', JSON.stringify({ ...first, version: 2 }), JSON.stringify(recordOf(entry({ attempts: 1 }))), JSON.stringify(recordOf(entry({ attempts: 4, attempted_at: SEEN }))), JSON.stringify(recordOf(entry({ to: 'https://chat.invalid/x' }))), JSON.stringify(recordOf(entry(), entry()))];
  for (const [index, text] of broken.entries()) {
    const spoiled = await w.put(`B-${index}`);
    await writeFile(join(w.jobs.dir('app', `B-${index}`), MESSAGES_FILE), text);
    const name = await w.archive(spoiled);
    assert.equal(await readFile(join(w.jobs.root, 'app', name, MESSAGES_FILE), 'utf8'), text);
  }
  const linked = await w.put('B-9');
  await writeFile(join(w.config, 'elsewhere.json'), JSON.stringify(first));
  await symlink(join(w.config, 'elsewhere.json'), join(w.jobs.dir('app', 'B-9'), MESSAGES_FILE));
  await w.archive(linked);
  assert.deepEqual(await recordsOf(w.jobs, 'B-9'), ['broken']);
  assert.deepEqual(await output(() => sent.sender.look()), []);
  assert.deepEqual(sent.texts().slice(1), ['another text']);
});

test('stored: the three words with &, < and > escaped in the values alone, an empty title and link, a title without its quotes, and no space at the end', TIMEOUT, async () => {
  const values = { ticket: 'T-1', title: 'Join <!channel> & <https://chat.invalid|here>', link: '' };
  assert.equal(finishedText('<b> {title} & {ticket}{ticket} {link}  \n', values), '<b> Join &lt;!channel&gt; &amp; &lt;https://chat.invalid|here&gt; & T-1T-1');
  assert.equal(finishedText('{title}', { ticket: 'T-1', title: '{ticket} $& $1', link: '' }), '{ticket} $&amp; $1'); // a value is never read as a text of the file
  const w = await folders('messages-words');
  await settings(w.config, workflowOf(['tell_team', 'SF_TEAM_SECRET', 'Done: {title} <{link}> {other one}']));
  const quoted = await w.put('W-1');
  await w.jobs.writeTaskCopy('app', 'W-1', Buffer.from('---\nticket: W-1\ntitle: "A <b> & c"\nbase: main\n---\n\n# W-1: Another\n'));
  await w.archive(quoted);
  const bare = await w.put('W-2');
  await rm(join(w.jobs.dir('app', 'W-2'), 'task.md'));
  await w.archive({ ...bare, mr: null });
  assert.deepEqual((await Promise.all(['W-1', 'W-2'].map((ticket) => recordsOf(w.jobs, ticket)))).map(([record]) => (record as MessagesRecord).messages[0]!.text), [
    `Done: A &lt;b&gt; &amp; c <${url(1)}> {other one}`, `Done:  <${url(1)}> {other one}`,
  ]);
});

test('the address: read from the environment file each time, https alone; a missing, turned off, broken or unreadable file and a variable of the environment give none', async () => {
  const env = await newEnv('messages-address');
  const address = async (): Promise<string | undefined> => (await messageAddress('SF_TEAM_SECRET'))?.href;
  await settings(env.config);
  process.env.SF_TEAM_SECRET = 'https://chat.invalid/environment';
  try {
    assert.equal(await address(), undefined);
    for (const [text, expected] of [
      ['SF_TEAM_SECRET=https://chat.invalid/a\n', 'https://chat.invalid/a'], ['export SF_TEAM_SECRET="https://chat.invalid/b"\n', 'https://chat.invalid/b'], ['SF_TEAM_SECRET=http://chat.invalid/a\n', undefined],
      ['SF_TEAM_SECRET=chat.invalid/a\n', undefined], ['SF_TEAM_SECRET=\n', undefined], ['SF_OTHER_SECRET=https://chat.invalid/a\n', undefined], ['SF_TEAM_SECRET=https://chat.invalid/a\nnot a line\n', undefined],
    ] as const) {
      await settings(env.config, undefined, text);
      assert.equal(await address(), expected, text);
    }
    // The first of the two files that has the name counts, whatever its value; a broken one before it
    // gives none, and one after it is not read. An auth.env in the folder is never asked.
    const [secrets, machine] = [join(env.config, 'secrets.env'), join(env.config, 'machine.env')];
    const line = (place: string): string => `SF_TEAM_SECRET=https://chat.invalid/${place}\n`;
    await writeFile(join(env.config, 'auth.env'), line('auth'));
    for (const [secretsText, machineText, expected] of [
      [line('secrets'), line('machine'), 'https://chat.invalid/secrets'], [undefined, line('machine'), 'https://chat.invalid/machine'], ['SF_OTHER_SECRET=x\n', 'SF_MODEL=m\n', undefined],
      [line('secrets'), 'not a line\n', 'https://chat.invalid/secrets'], ['not a line\n', line('machine'), undefined], [undefined, 'not a line\n', undefined],
      ['SF_TEAM_SECRET=\n', line('machine'), undefined], ['SF_TEAM_SECRET=http://chat.invalid/secrets\n', line('machine'), undefined],
    ] as const) {
      for (const [path, text] of [[secrets, secretsText], [machine, machineText]] as const) {
        await rm(path, { force: true });
        if (text !== undefined) {
          await writeFile(path, text);
        }
      }
      assert.equal(await address(), expected, `${secretsText}|${machineText}`);
    }
    // Something there that is no regular file is no missing one.
    await rm(secrets);
    await mkdir(secrets);
    assert.equal(await address(), undefined);
    await rm(secrets, { recursive: true });
    assert.equal(await address(), 'https://chat.invalid/machine');
    process.env.SF_ENV_FILE = join(env.config, 'auth.env');
    await writeFile(process.env.SF_ENV_FILE, 'SF_TEAM_SECRET=https://chat.invalid/c\n');
    assert.equal(await address(), 'https://chat.invalid/c');
    for (const path of ['', env.config, join(env.config, 'nowhere.env')]) {
      process.env.SF_ENV_FILE = path;
      assert.equal(await address(), undefined, path);
    }
  } finally {
    delete process.env.SF_TEAM_SECRET;
    delete process.env.SF_ENV_FILE;
  }
});

// ---------- What is sent ----------

interface Rig {
  sender: LandingMessages;
  // A sender of a new sf serve, over the same folders, clock and answers.
  again: () => LandingMessages;
  requests: Array<{ url: string; init: RequestInit }>;
  texts: () => string[];
  notes: Notification[];
  clock: { now: number };
}

// A sender over the jobs' folder. answer: what each request gives, by its number from zero and its text.
function rig(jobsDir: string, answer: (index: number, text: string, init: RequestInit) => Promise<Response> | Response = () => new Response('ok'), over: Partial<MessagePorts> & { mode?: NotifyMode } = {}): Rig {
  const { mode = 'full', ...given } = over;
  const requests: Rig['requests'] = [];
  const notes: Notification[] = [];
  const clock = { now: Date.parse('2026-11-04T12:00:00.000Z') };
  const textOf = ({ body }: RequestInit): string => (JSON.parse(String(body)) as { text: string }).text;
  const ports: MessagePorts = {
    jobsDir, now: () => new Date(clock.now), notifyModeOf: async () => mode, notifyConfig: { desktop: false, iterations: false, ntfyUrl: undefined, ntfyToken: undefined },
    fetch: async (input, init = {}) => {
      requests.push({ url: String(input), init });
      return answer(requests.length - 1, textOf(init), init);
    },
    sendNotification: async (notification) => {
      notes.push(notification);
      return [];
    },
    ...given,
  };
  const again = (): LandingMessages => new LandingMessages(ports);
  return { sender: again(), again, requests, notes, clock, texts: () => requests.map(({ init }) => textOf(init)) };
}

// A fresh folder of jobs with the archived folders of merged runs and their records, and the settings folder
// with an address.
async function archive(name: string, records: Record<string, MessagesRecord>, env = 'SF_TEAM_SECRET=https://chat.invalid/services/T0/B0\n'): Promise<{ root: string; config: string; dir: (folder?: string) => string; read: (folder?: string) => Promise<MessagesRecord> }> {
  const { config, state } = await newEnv(name);
  await settings(config, undefined, env);
  const root = new JobStore(state).root;
  const dir = (folder = NAME): string => join(root, 'app', folder);
  for (const [folder, record] of Object.entries(records)) {
    await mkdir(dir(folder), { recursive: true });
    await writeFile(join(dir(folder), MESSAGES_FILE), JSON.stringify(record));
    await writeFile(join(dir(folder), 'job.json'), JSON.stringify(pushedJob(folder.split('.')[0]!, 'x', 'a'.repeat(40))));
    await writeFile(join(dir(folder), 'events.jsonl'), `${JSON.stringify(mergedMark(1))}\n`);
  }
  return { root, config, dir, read: async (folder) => await readMessages(dir(folder)) as MessagesRecord };
}

const refused = (): Response => new Response(null, { status: 500 });

test('sent: one POST with the text alone, no redirect followed, its try in the record before it begins; an answer 2xx is the end, and a record beside no archived folder\'s name stays unread', async () => {
  const w = await archive('messages-request', { [NAME]: recordOf(entry({ text: 'T-1 <is> "merged"\nnow' })), 'T-2': recordOf(entry({ text: 'not archived' })) });
  let during: MessagesRecord | undefined;
  const r = rig(w.root, async () => {
    during = await w.read();
    return new Response(null, { status: 204 });
  });
  assert.deepEqual(await output(async () => {
    await r.sender.look();
    r.clock.now += 60 * MINUTE;
    await r.sender.look();
    await r.again().look();
  }), []);
  assert.equal(r.requests.length, 1);
  const { url: target, init: { signal, ...init } } = r.requests[0]!;
  assert.deepEqual([target, init], ['https://chat.invalid/services/T0/B0', { method: 'POST', redirect: 'manual', body: '{"text":"T-1 <is> \\"merged\\"\\nnow"}', headers: { 'content-type': 'application/json' } }]);
  assert.ok(signal instanceof AbortSignal);
  const tried = { attempts: 1, attempted_at: '2026-11-04T12:00:00.000Z', text: 'T-1 <is> "merged"\nnow' };
  assert.deepEqual(during, recordOf(entry(tried)));
  assert.deepEqual(await w.read(), recordOf(entry({ ...tried, status: 'sent' })));
  assert.deepEqual(r.notes, []);
});

test('sent: the tries at once, after five and after twenty minutes, also across new senders; then failed with one notification, and nothing more; a message that gets through at the second try is sent', async () => {
  const w = await archive('messages-tries', { [NAME]: recordOf(entry()) });
  const r = rig(w.root, () => new Response('nope', { status: 404 }));
  const start = r.clock.now;
  const seen: Array<[number, number]> = [];
  const lines = await output(async () => {
    // A look every half minute for forty minutes, two of each sender.
    let { sender } = r;
    for (let minute = 0; minute <= 40; minute += 0.5) {
      r.clock.now = start + minute * MINUTE;
      const before = r.requests.length;
      sender = minute % 1 === 0 ? r.again() : sender;
      await sender.look();
      if (r.requests.length > before) {
        seen.push([minute, r.requests.length]);
      }
    }
  });
  assert.deepEqual(seen, [[0, 1], [5, 2], [20, 3]]);
  assert.deepEqual(await w.read(), recordOf(entry({ attempts: 3, attempted_at: '2026-11-04T12:20:00.000Z', status: 'failed', reason: 'The address answered 404: nope' })));
  assert.deepEqual(lines, [1, 2, 3].map((tries) => `app/${NAME}: the message tell_team was not sent, try ${tries} of 3: The address answered 404: nope`));
  assert.deepEqual(r.notes, [{ title: 'T-1: Message not sent', body: 'tell_team: The address answered 404: nope\napp', priority: 'high', tags: 'warning' }]);

  const later = await archive('messages-second', { [NAME]: recordOf(entry()) });
  const s = rig(later.root, (index) => (index === 0 ? refused() : new Response('ok')));
  await output(async () => {
    await s.sender.look();
    assert.deepEqual((await later.read()).messages, [entry({ attempts: 1, attempted_at: '2026-11-04T12:00:00.000Z', reason: 'The address answered 500.' })]);
    s.clock.now += 5 * MINUTE;
    await s.sender.look();
  });
  assert.deepEqual((await later.read()).messages, [entry({ attempts: 2, attempted_at: '2026-11-04T12:05:00.000Z', status: 'sent' })]);
  assert.deepEqual(s.notes, []);
});

test('sent: a record that names a step twice is broken: it stays as it is, and nothing of it is sent or told, also not by a new sender', async () => {
  const last = { attempts: 2, attempted_at: '2026-11-04T11:00:00.000Z' };
  const records = {
    [NAME]: recordOf(entry(), entry()),
    'T-2.20261104T120000Z': recordOf(entry({ step: 'tell_ops' }), entry(last), entry({ ...last, text: 'another text' })),
    'T-3.20261104T120000Z': recordOf(entry(), entry({ step: 'tell_ops' })), // two steps: both go out
  };
  const w = await archive('messages-twice', records);
  const files = [NAME, 'T-2.20261104T120000Z'].map((name) => join(w.dir(name), MESSAGES_FILE));
  const r = rig(w.root);
  assert.deepEqual(await output(async () => {
    for (const sender of [r.sender, r.again(), r.again()]) {
      await sender.look();
      r.clock.now += 20 * MINUTE;
      await sender.look();
    }
  }), []);
  assert.equal(r.requests.length, 2);
  assert.deepEqual((await w.read('T-3.20261104T120000Z')).messages.map(({ step, status }) => [step, status]), [['tell_team', 'sent'], ['tell_ops', 'sent']]);
  assert.deepEqual(r.notes, []);
  assert.deepEqual(await Promise.all(files.map((path) => readFile(path, 'utf8'))), Object.values(records).slice(0, 2).map((record) => JSON.stringify(record)));
});

test('sent: the messages of a run one after another in the file\'s order, a failed one not holding the next, each with its own tries; a new line in secrets.env counts at the next try', async () => {
  const w = await archive('messages-order', { [NAME]: recordOf(entry({ step: 'one', text: '1' }), entry({ step: 'two', to: 'SF_BOSS_SECRET', text: '2' }), entry({ step: 'three', text: '3' })) });
  let open = 0;
  const r = rig(w.root, async (_index, text) => {
    open += 1;
    assert.equal(open, 1);
    await new Promise((resolve) => setImmediate(resolve));
    open -= 1;
    return text === '1' ? refused() : new Response('ok');
  });
  const lines = await output(async () => {
    await r.sender.look();
    assert.deepEqual(r.texts(), ['1', '3']);
    assert.deepEqual((await w.read()).messages.map(({ status, reason }) => [status, reason]), [['pending', 'The address answered 500.'], ['pending', 'SF_BOSS_SECRET has no https address in secrets.env or machine.env.'], ['sent', null]]);
    await writeFile(join(w.config, 'secrets.env'), 'SF_TEAM_SECRET=https://chat.invalid/team\nSF_BOSS_SECRET=https://chat.invalid/boss\n');
    r.clock.now += 5 * MINUTE;
    await r.sender.look();
  });
  assert.deepEqual(r.requests.slice(2).map(({ url: target }) => target), ['https://chat.invalid/team', 'https://chat.invalid/boss']);
  assert.deepEqual((await w.read()).messages.map(({ status, attempts }) => [status, attempts]), [['pending', 2], ['sent', 2], ['sent', 1]]);
  assert.equal(lines.length, 3);
});

test('sent: no request without its line in the record, and no second one when the line of its outcome cannot be written; each is logged once until it works', { skip: ROOT && 'root writes everywhere' }, async () => {
  const w = await archive('messages-locked', { [NAME]: recordOf(entry()) });
  const r = rig(w.root, async () => {
    await chmod(w.dir(), 0o500);
    return refused();
  });
  const unwritten = `app/${NAME}: the record of its messages after the merge could not be written (EACCES).`;
  await chmod(w.dir(), 0o500);
  assert.deepEqual(await output(async () => {
    await r.sender.look();
    await r.sender.look();
  }), [unwritten]);
  assert.deepEqual([r.requests.length, await w.read()], [0, recordOf(entry())]);
  await chmod(w.dir(), 0o700);
  const lines = await output(async () => {
    await r.sender.look();
    assert.deepEqual(await w.read(), recordOf(entry({ attempts: 1, attempted_at: '2026-11-04T12:00:00.000Z' })));
    r.clock.now += 30 * MINUTE; // the outcome still waits for its line: no try before it
    await r.sender.look();
    assert.equal(r.requests.length, 1);
    r.clock.now -= 30 * MINUTE;
    await chmod(w.dir(), 0o700);
    await r.sender.look();
  });
  assert.deepEqual(lines, [`app/${NAME}: the message tell_team was not sent, try 1 of 3: The address answered 500.`, unwritten]);
  assert.deepEqual([r.requests.length, await w.read()], [1, recordOf(entry({ attempts: 1, attempted_at: '2026-11-04T12:00:00.000Z', reason: 'The address answered 500.' }))]);
});

test('sent: stop() lets no further request begin, also not one whose try is written, and no look after it; a new sender goes on at the next try\'s time', async () => {
  const w = await archive('messages-stop', { [NAME]: recordOf(entry({ step: 'one', text: '1' }), entry({ step: 'two', text: '2' })) });
  const r = rig(w.root);
  // Stopped once the clock is read for the try, before its line is written.
  const stopped: LandingMessages = new LandingMessages({
    jobsDir: w.root, notifyModeOf: async () => 'full', notifyConfig: { desktop: false, iterations: false, ntfyUrl: undefined, ntfyToken: undefined }, sendNotification: async () => [], fetch: async () => assert.fail('a request'),
    now: () => {
      stopped.stop();
      return new Date(r.clock.now);
    },
  });
  await stopped.look();
  await stopped.look();
  assert.deepEqual((await w.read()).messages.map(({ attempts, status }) => [attempts, status]), [[1, 'pending'], [0, 'pending']]);
  await r.sender.look();
  assert.deepEqual(r.texts(), ['2']);
  r.clock.now += 5 * MINUTE;
  await r.sender.look();
  assert.deepEqual(r.texts(), ['2', '1']);
  // Stopped during a request: its outcome is written, and the next message does not begin.
  const during = await archive('messages-stop-during', { [NAME]: recordOf(entry({ step: 'one', text: '1' }), entry({ step: 'two', text: '2' })) });
  const s = rig(during.root, () => {
    s.sender.stop();
    return new Response('ok');
  });
  await s.sender.look();
  assert.deepEqual([s.texts(), (await during.read()).messages.map(({ status }) => status)], [['1'], ['sent', 'pending']]);
});

test('sent: a last try that a restart cut off is told as perhaps sent, without a request; one look runs at a time; a record that could not be read for a moment is read again, a folder that is gone is forgotten', async () => {
  const w = await archive('messages-cut', { [NAME]: recordOf(entry({ attempts: 3, attempted_at: '2026-11-04T11:59:59.000Z' })) });
  const r = rig(w.root);
  await output(async () => {
    await r.sender.look();
    await r.again().look();
  });
  assert.deepEqual([r.requests.length, (await w.read()).messages[0]!.status, r.notes.map(({ body }) => body)], [0, 'failed', ['tell_team: It may have been sent.\napp']]);

  const other = await archive('messages-looks', { [NAME]: recordOf(entry()), 'T-2.20261104T120000Z': recordOf(entry({ text: '2' })) });
  let release = (): void => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const s = rig(other.root, async () => {
    await held;
    return refused();
  });
  await output(async () => {
    if (!ROOT) {
      await chmod(join(other.dir('T-2.20261104T120000Z'), MESSAGES_FILE), 0);
    }
    const look = s.sender.look();
    assert.equal(s.sender.look(), look);
    release();
    await look;
    assert.equal(s.requests.length, ROOT ? 2 : 1);
    await chmod(join(other.dir('T-2.20261104T120000Z'), MESSAGES_FILE), 0o600);
    await s.sender.look();
    assert.deepEqual(s.texts(), ['T-1 is merged', '2']);
    await rename(other.dir(), join(other.config, 'gone'));
    s.clock.now += 5 * MINUTE;
    await s.sender.look();
    assert.deepEqual(s.texts(), ['T-1 is merged', '2', '2']);
  });
});

test('sent as sf serve starts it: a merge marked with Merged — archive goes out from the sender of startAutoLand', TIMEOUT, async () => {
  const w = await world('messages-serve');
  await settings(w.env.config, EXAMPLE, 'SF_TEAM_SECRET=https://chat.invalid/services/T0/B0\n');
  await saveRegistry({ workspaces: { app: { read_checkout: w.repo, work_checkout: w.repo } } }, w.env.config);
  const quiet = { SF_DESKTOP_NOTIFY: process.env.SF_DESKTOP_NOTIFY, SF_NTFY_URL: process.env.SF_NTFY_URL };
  process.env.SF_DESKTOP_NOTIFY = 'off';
  delete process.env.SF_NTFY_URL;
  const requests: Array<[string, unknown]> = [];
  const sending = mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    requests.push([String(input), init?.body]);
    return new Response('ok');
  });
  const store = new QueueStore(w.env.state, 3);
  const queue = new RunQueue(store, { start: async () => ({}) as never, fetchBase: async () => undefined, limitReset: async () => 'skipped' as const }, w.setup, w.jobs);
  const idle = { running: false, writing: false };
  let landing: ReturnType<typeof startAutoLand> | undefined;
  try {
    await w.jobs.write(pushedJob('T-1', 'T-1-x', pushedBranch(w, 'T-1-x', 'one.txt'), mrOf(1, 'open')));
    await w.jobs.writeTaskCopy('app', 'T-1', Buffer.from(task('T-1', 'Part')));
    await w.execution.markMerged('app', 'T-1');
    landing = startAutoLand(w.execution, {
      stateDir: w.env.state, queueStore: store, runQueue: queue, setup: w.setup, checks: { runningCount: () => 0 }, revisions: idle, digests: idle, worklog: idle, packageRoot: w.env.home, cli: join(w.env.home, 'no-cli.js'), updaterEnv: {},
    });
    const deadline = Date.now() + 30_000;
    while (((await recordsOf(w.jobs, 'T-1'))[0] as MessagesRecord).messages[0]!.status !== 'sent') {
      assert.ok(Date.now() < deadline, 'the message is sent');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.deepEqual(requests, [['https://chat.invalid/services/T0/B0', JSON.stringify({ text: `T-1 is merged: Part ${url(1)}` })]]);
  } finally {
    landing?.stop();
    queue.close();
    sending.mock.restore();
    for (const [name, value] of Object.entries(quiet)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }
});

// ---------- What is told ----------

test('told: the notification follows the workspace\'s notify: brief sends the phone the workspace alone, off sends none, and the message goes out in each; a notification that fails is logged and told no second time', async () => {
  for (const [mode, expected] of [['full', [undefined]], ['brief', ['app · message']], ['off', []]] as const) {
    const w = await archive(`messages-notify-${mode}`, { [NAME]: recordOf(entry({ attempts: 2, attempted_at: '2026-11-04T11:00:00.000Z' })) });
    const r = rig(w.root, refused, { mode });
    await output(() => r.sender.look());
    assert.deepEqual([r.requests.length, r.notes.map(({ ntfyBody }) => ntfyBody), (await w.read()).messages[0]!.status], [1, expected, 'failed'], mode);
  }
  for (const [name, over, line] of [
    ['answers', { sendNotification: async () => [{ channel: 'ntfy' as const, status: 'failed' as const, message: 'full' }] }, 'the notification of its message via ntfy failed: full'],
    ['throws', { notifyModeOf: async () => Promise.reject(new Error('https://chat.invalid/SENTINEL')) }, 'the notification of its message failed.'],
  ] as const) {
    const w = await archive(`messages-notify-${name}`, { [NAME]: recordOf(entry({ attempts: 3, attempted_at: '2026-11-04T11:00:00.000Z' })) });
    const r = rig(w.root, refused, over as Partial<MessagePorts>);
    assert.deepEqual(await output(async () => {
      await r.sender.look();
      await r.again().look();
    }), [`app/${NAME}: ${line}`]);
  }
});

const failing = (message: string, code?: string, cause?: { code: string }): Error => Object.assign(new Error(message, cause === undefined ? {} : { cause: Object.assign(new Error(message), cause) }), code === undefined ? {} : { code });
// A body, of bytes as fetch gives it, that gives the text at once and then ends, breaks off or never ends.
const body = (text: string, end: 'close' | 'error' | 'never' = 'close'): ReadableStream<Uint8Array> => new ReadableStream({
  type: 'bytes',
  start: (controller) => {
    controller.enqueue(new TextEncoder().encode(text)); // not of Buffer's pool, which the stream would detach
    if (end === 'close') {
      controller.close();
    } else if (end === 'error') {
      controller.error(new Error(text));
    }
  },
});

// Addresses with a secret in the path, in the query, in the user and the password, and a value that is no
// address: [name, value in secrets.env, the parts of eight or more characters as they stand and decoded].
const ADDRESSES: Array<[string, string, string[]]> = [
  ['path', 'https://chat.invalid/services/T0/B%2B00SECRET1/xoxb%20PathSecret2', ['services', 'B%2B00SECRET1', 'B+00SECRET1', 'xoxb%20PathSecret2', 'xoxb PathSecret2']],
  ['query', 'https://chat.invalid/hook?tokenname=Query%2FSecret3&k=v&Name%2BSecret4=1&w=My+secret+6', ['My+secret+6', 'My secret 6', 'tokenname', 'Query%2FSecret3', 'Query/Secret3', 'Name%2BSecret4', 'Name+Secret4']],
  // Characters that URL escapes beside escapes: as written, as URL has them, decoded, and the pieces that decoding splits.
  ['mixed', 'https://chat.invalid/hook/Café%2FSecret123/50%zz%20Secret8?key=Né+b%2Bc%3DSecret77', [
    'Café%2FSecret123', 'Caf%C3%A9%2FSecret123', 'Café/Secret123', 'Caf%C3%A9/Secret123', 'Secret123', '50%zz%20Secret8', '50%zz Secret8',
    'Né+b%2Bc%3DSecret77', 'N%C3%A9+b%2Bc%3DSecret77', 'Né b+c=Secret77', 'N%C3%A9%20b%2Bc%3DSecret77', 'Secret77',
  ]],
  // Pieces between other separators, a path without its first slash, a fragment, and a token that the short query overlaps.
  ['pieces', 'https://chat.invalid/bot123456:PathSecret88/x;t=MatrixSecret9?-Pat#frag=FragSecret10', [
    'bot123456', 'PathSecret88', 'MatrixSecret9', 'frag=FragSecret10', 'FragSecret10', 'bot123456:PathSecret88/x;t=MatrixSecret9', '-PathSecret88',
  ]],
  ['user', 'https://user5678:Pass%3Aword9@chat.invalid/', ['user5678', 'Pass%3Aword9', 'Pass:word9', Buffer.from('user5678:Pass:word9').toString('base64')]],
  ['none', 'chat.invalid/services/NoAddressSecret5', ['services', 'NoAddressSecret5']],
];

test('told: for an address with a secret in every part and for every kind of failure, the reason is one of the few sentences, and no log line, record or notification holds the address or a part of it of eight or more characters', async () => {
  for (const [name, address, parts] of ADDRESSES) {
    const kinds: Array<[() => Promise<Response> | Response, string]> = [
      [() => Promise.reject(failing(`getaddrinfo ${address}`, 'ENOTFOUND')), 'The address could not be reached (ENOTFOUND).'],
      [() => Promise.reject(failing(`fetch failed ${address}`, undefined, { code: 'UND_ERR_SOCKET' })), 'The address could not be reached (UND_ERR_SOCKET).'],
      [() => Promise.reject(failing(address)), 'The address could not be reached.'],
      [() => Promise.reject(null), 'The address could not be reached.'],
      [() => Promise.reject(failing(address, address)), 'The address could not be reached.'],
      [() => new Response(null, { status: 302, headers: { location: `${address}/moved` } }), 'The address answered 302.'],
      [() => new Response(null, { status: 404 }), 'The address answered 404.'],
      [() => new Response('no_service', { status: 404 }), 'The address answered 404: no_service'],
      [() => new Response('no_service\n', { status: 410 }), 'The address answered 410: no_service'],
      [() => new Response(`one\n${address}`, { status: 500 }), 'The address answered 500.'],
      [() => new Response(`${address} ${'x'.repeat(200)}`, { status: 500 }), 'The address answered 500.'],
      [() => new Response(body(`${address}${'é'.repeat(600)}`), { status: 500 }), 'The address answered 500.'],
      [() => new Response(body(address, 'error'), { status: 500 }), 'The address answered 500.'],
      // The address and each part repeated.
      [() => new Response(`unknown ${address} here`, { status: 403 }), 'The address answered 403: unknown [redacted] here'],
      ...[...parts, ...parts.map((part) => part.toLowerCase())].map((part): [() => Response, string] => [() => new Response(`no "${part}"!`, { status: 403 }), 'The address answered 403: no "[redacted]"!']),
    ];
    for (const [index, [answer, reason]] of kinds.entries()) {
      const w = await archive(`messages-told-${name}-${index}`, { [NAME]: recordOf(entry({ attempts: 2, attempted_at: '2026-11-04T11:00:00.000Z' })) }, `SF_TEAM_SECRET=${address}\n`);
      const r = rig(w.root, answer);
      const lines = await output(() => r.sender.look());
      const expected = name === 'none' ? 'SF_TEAM_SECRET has no https address in secrets.env or machine.env.' : reason;
      const where = `${name} ${reason}`;
      assert.equal((await w.read()).messages[0]!.reason, expected, where);
      assert.deepEqual([lines, r.notes.map(({ body: text }) => text)], [[`app/${NAME}: the message tell_team was not sent, try 3 of 3: ${expected}`], [`tell_team: ${expected}\napp`]], where);
      const told = [...lines, await readFile(join(w.dir(), MESSAGES_FILE), 'utf8'), JSON.stringify(r.notes)].join('\n');
      for (const secret of [address, ...parts]) {
        assert.ok(!told.includes(secret), `${where}: ${secret}`);
      }
      assert.equal(r.requests.length, name === 'none' ? 0 : 1);
    }
  }
});

test('told: an error\'s code that repeats a part of the address, as it is written or decoded, is left out; the next code that does not is told', async () => {
  const address = 'https://chat.invalid/services/CODE_SECRET8/CODE%5FSECRET9';
  for (const [index, [error, reason]] of ([
    [failing('no', 'CODE_SECRET8'), 'The address could not be reached.'],
    [failing('no', 'E_CODE_SECRET9'), 'The address could not be reached.'],
    [failing('no', undefined, { code: 'CODE_SECRET9' }), 'The address could not be reached.'],
    [failing('no', 'CODE_SECRET8', { code: 'ECONNRESET' }), 'The address could not be reached (ECONNRESET).'],
  ] as const).entries()) {
    const w = await archive(`messages-code-${index}`, { [NAME]: recordOf(entry({ attempts: 2, attempted_at: '2026-11-04T11:00:00.000Z' })) }, `SF_TEAM_SECRET=${address}\n`);
    const r = rig(w.root, () => Promise.reject(error));
    const lines = await output(() => r.sender.look());
    assert.deepEqual([lines, (await w.read()).messages[0]!.reason, r.notes.map(({ body: text }) => text)], [[`app/${NAME}: the message tell_team was not sent, try 3 of 3: ${reason}`], reason, [`tell_team: ${reason}\napp`]]);
  }
});

test('told: no more than 1,000 bytes of an answer are read, whatever the size of its pieces, and the rest is cancelled at once; a short answer in pieces is told', async (t) => {
  const asked: number[] = [];
  const taken: number[] = [];
  const read = ReadableStreamBYOBReader.prototype.read;
  t.mock.method(ReadableStreamBYOBReader.prototype, 'read', async function (this: ReadableStreamBYOBReader, view: Uint8Array<ArrayBuffer>) {
    asked.push(view.byteLength);
    const result = await read.call(this, view);
    taken.push(result.value?.byteLength ?? 0);
    return result;
  });
  for (const [name, pieces, ends, reason, sizes] of [
    ['large', [64_000], false, 'The address answered 500.', [1000]],
    ['exact', [400, 600], false, 'The address answered 500.', [400, 600]],
    ['over', [999, 2], false, 'The address answered 500.', [999, 1]],
    ['short', [3, 4], true, 'The address answered 500: xxxxxxx', [3, 4, 0]],
  ] as const) {
    [asked.length, taken.length] = [0, 0];
    let cancelled = 0;
    const left: number[] = [...pieces];
    const stream = new ReadableStream<Uint8Array>({
      type: 'bytes',
      pull: (controller) => {
        const size = left.shift();
        if (size !== undefined) {
          controller.enqueue(Buffer.alloc(size, 'x'));
        } else if (ends) {
          controller.close();
          (controller as ReadableByteStreamController).byobRequest?.respond(0);
        }
      },
      cancel: () => { cancelled += 1; },
    });
    const w = await archive(`messages-bytes-${name}`, { [NAME]: recordOf(entry()) });
    const r = rig(w.root, () => new Response(stream, { status: 500 }));
    await output(() => r.sender.look());
    assert.equal((await w.read()).messages[0]!.reason, reason, name);
    assert.deepEqual(taken, sizes, name);
    assert.ok(asked.every((size, index) => size === 1000 - taken.slice(0, index).reduce((sum, each) => sum + each, 0)), name);
    assert.equal(cancelled, ends ? 0 : 1, name);
  }
});

test('told: a user and a password of the address go out as a credential, never in the request\'s address, which fetch would refuse', async () => {
  const [, address] = ADDRESSES.find(([name]) => name === 'user')!;
  const w = await archive('messages-credential', { [NAME]: recordOf(entry()) }, `SF_TEAM_SECRET=${address}\n`);
  const r = rig(w.root);
  await r.sender.look();
  const [{ url: target, init }] = r.requests as [Rig['requests'][number]];
  assert.deepEqual([target, init.headers], ['https://chat.invalid/', { 'content-type': 'application/json', authorization: `Basic ${Buffer.from('user5678:Pass:word9').toString('base64')}` }]);
  assert.doesNotThrow(() => new Request(target));
  assert.throws(() => new Request(address), TypeError);
});

test('told: ten seconds in all: a request without an answer, one that never heeds its end and one whose answer never ends stop there', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const heeding = (init: RequestInit): Promise<Response> => new Promise((_resolve, reject) => init.signal!.addEventListener('abort', () => reject(new Error('https://chat.invalid/SENTINEL'))));
  const cases: Array<[string, (init: RequestInit) => Promise<Response> | Response, string]> = [
    ['heeding', heeding, 'No answer within ten seconds.'], ['deaf', () => new Promise(() => {}), 'No answer within ten seconds.'], ['endless', () => new Response(body('SENTINEL', 'never'), { status: 503 }), 'The address answered 503.'],
  ];
  for (const [name, answer, reason] of cases) {
    const w = await archive(`messages-late-${name}`, { [NAME]: recordOf(entry()) });
    const r = rig(w.root, (_index, _text, init) => answer(init));
    const lines = await output(async () => {
      let done = false;
      const look = r.sender.look().then(() => { done = true; });
      const turns = async (): Promise<void> => {
        for (let turn = 0; turn < 50; turn += 1) {
          await new Promise((resolve) => setImmediate(resolve));
        }
      };
      while (r.requests.length === 0) {
        await turns();
      }
      await turns();
      t.mock.timers.tick(9999);
      await turns();
      assert.equal(done, false, name);
      t.mock.timers.tick(1);
      await look;
    });
    assert.deepEqual(lines, [`app/${NAME}: the message tell_team was not sent, try 1 of 3: ${reason}`]);
  }
});
