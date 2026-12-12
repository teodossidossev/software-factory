// The MR findings records (src/mr-findings.ts) and their staging (archiveWithFindings,
// src/execution/archive.ts) against the fake GitHub of test/support/fake-forge.ts: the staged
// record (the host's exact merge time, the same run's merge request, the observed time, a gap
// without an identity, a kept record on a retry, a staging failure that leaves the archive going);
// the drain's due order and cap, its single flight, each configuration refusal (an unregistered
// workspace, no token, an unsupported host, an origin of another project or kind), the restart of
// an interrupted record and the exhaustion of its attempts, the attempt written before the host is
// asked, the cutoff (strictly before, the author's own and bots' left out), an empty success and
// storage without text.
import assert from 'node:assert/strict';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { FactoryError } from '../src/errors.js';
import { archiveWithFindings } from '../src/execution/archive.js';
import type { JobStorePort } from '../src/execution/ports.js';
import { forgeSettings, type ForgeSettings } from '../src/forge.js';
import { type EventRecord, type Job, JobStore } from '../src/jobs.js';
import { FINDINGS_FILE, type FindingsRecord, MrFindings, readFindings, writeFindings } from '../src/mr-findings.js';
import type { Workspace } from '../src/registry.js';
import { startFakeForge, type FakeForge, type FakeMr } from './support/fake-forge.js';
import { git, newEnv } from './support/harness.js';

const GH_TOKEN = 'fake-github-token-TESTTOKEN';
const key = (number: number, project = 'acme/app', kind = 'github', host = 'github.com'): string => `${kind}:${host}/${project}#${number}`;
const at = (minute: number): string => `2026-11-10T10:${String(minute).padStart(2, '0')}:00.000Z`;

function record(number: number | null, cutoff: string, extra: Partial<FindingsRecord> = {}): FindingsRecord {
  return {
    version: 1, created_at: '2026-11-09T09:00:00.000Z', mr_key: number === null ? null : key(number), observed_at: cutoff, cutoff,
    attempts: 0, attempted_at: null, status: number === null ? 'gap' : 'pending', roots: [], ...extra,
  };
}

interface World {
  jobs: JobStore;
  checkout: string;
  fake: FakeForge;
  findings: (settings?: ForgeSettings, now?: () => Date) => MrFindings;
  // An archived job directory of the workspace with its record; its path.
  archived: (name: string, data: FindingsRecord, workspace?: string) => Promise<string>;
  read: (name: string, workspace?: string) => Promise<FindingsRecord | 'invalid' | undefined>;
  mr: (number: number, extra?: Partial<FakeMr>) => void;
  close: () => Promise<void>;
}

async function world(name: string, origin = 'git@github.com:acme/app.git'): Promise<World> {
  const env = await newEnv(name);
  const jobs = new JobStore(env.state);
  const checkout = join(env.home, 'checkout');
  await mkdir(checkout, { recursive: true });
  git(checkout, 'init', '-q', '-b', 'main');
  git(checkout, 'remote', 'add', 'origin', origin);
  const fake = await startFakeForge('github', 'acme/app');
  const resolve = async (workspace: string): Promise<Workspace> => {
    if (workspace !== 'app') {
      throw new FactoryError('workspace_not_found', `No workspace ${workspace}.`);
    }
    return { name: 'app', readCheckout: checkout, workCheckout: checkout } as Workspace;
  };
  const settings = forgeSettings({ SF_GITHUB_TOKEN: GH_TOKEN, SF_GITHUB_API: fake.url });
  return {
    jobs, checkout, fake,
    findings: (forge = settings, now) => new MrFindings(() => ({ jobs, resolve, forge }), now),
    archived: async (dir, data, workspace = 'app') => {
      const path = join(jobs.root, workspace, dir);
      await mkdir(path, { recursive: true });
      await writeFindings(path, data);
      return path;
    },
    read: (dir, workspace = 'app') => readFindings(join(jobs.root, workspace, dir)),
    mr: (number, extra = {}) => {
      fake.mrs.push({ number, branch: `b${number}`, base: 'main', title: 't', body: '', state: 'merged', draft: false, mergeable: false, mergeableState: 'clean', detailed: 'not_open', merge_commit: null, author_id: 5, ...extra });
      for (const path of [`/repos/acme/app/pulls/${number}/comments`, `/repos/acme/app/issues/${number}/comments`, `/repos/acme/app/pulls/${number}/reviews`]) {
        fake.lists[path] ??= [];
      }
    },
    close: () => fake.close(),
  };
}

const statusReads = (fake: FakeForge): number[] => fake.requests.flatMap((request) => {
  const match = /^\/repos\/acme\/app\/pulls\/(\d+)$/.exec(request.path);
  return match === null ? [] : [Number(match[1])];
});

test('drain: at most ten due records, the oldest cutoff first and ties by workspace and directory name; one drain at a time; an empty read completes with no roots; the others wait', async () => {
  const w = await world('findings-due');
  try {
    // Twelve due records, written in no order; T-3 and T-4 share their cutoff.
    const cutoffs = [9, 1, 2, 2, 5, 6, 7, 8, 3, 10, 11, 4];
    for (const [index, minute] of cutoffs.entries()) {
      const number = index + 1;
      w.mr(number);
      await w.archived(`T-${number}.20261110T100000Z`, record(number, at(minute)));
    }
    // Not due: complete, gap, invalid, and a current (not archived) directory's record.
    await w.archived('C-1.20261110T100000Z', record(20, at(0), { status: 'complete' }));
    await w.archived('G-1.20261110T100000Z', record(null, at(0)));
    await mkdir(join(w.jobs.root, 'app', 'I-1.20261110T100000Z'), { recursive: true });
    await writeFile(join(w.jobs.root, 'app', 'I-1.20261110T100000Z', FINDINGS_FILE), '{"version":1');
    await w.archived('L-1', record(21, at(0)));
    const findings = w.findings();
    const first = findings.drain();
    // A second drain asked meanwhile is the same one.
    assert.equal(findings.drain(), first);
    await first;
    assert.deepEqual(statusReads(w.fake), [2, 3, 4, 9, 12, 5, 6, 7, 8, 1]);
    const statuses = await Promise.all(cutoffs.map((_, index) => w.read(`T-${index + 1}.20261110T100000Z`)));
    assert.deepEqual(statuses.map((entry) => (entry as FindingsRecord).status), ['complete', 'complete', 'complete', 'complete', 'complete', 'complete', 'complete', 'complete', 'complete', 'pending', 'pending', 'complete']);
    const done = statuses[1] as FindingsRecord;
    assert.deepEqual([done.attempts, done.roots, typeof done.attempted_at], [1, [], 'string']);
    assert.deepEqual([(statuses[9] as FindingsRecord).attempts, (statuses[9] as FindingsRecord).attempted_at], [0, null]);
    assert.equal((await w.read('L-1') as FindingsRecord).attempts, 0);
    // The next drain takes the rest.
    await findings.drain();
    assert.deepEqual(statusReads(w.fake).slice(10), [10, 11]);
  } finally {
    await w.close();
  }
});

test('drain: an unregistered workspace, no token and an unsupported host each use an attempt with no request, the third a gap; an origin of another project or kind is a gap at once, with no attempt', async () => {
  const w = await world('findings-config');
  try {
    w.mr(1);
    await w.archived('T-1.20261110T100000Z', record(1, at(1)), 'gone');
    const findings = w.findings();
    await findings.drain();
    const once = await w.read('T-1.20261110T100000Z', 'gone') as FindingsRecord;
    assert.deepEqual([once.status, once.attempts, typeof once.attempted_at], ['pending', 1, 'string']);
    await findings.drain();
    await findings.drain();
    assert.deepEqual([(await w.read('T-1.20261110T100000Z', 'gone') as FindingsRecord).status, (await w.read('T-1.20261110T100000Z', 'gone') as FindingsRecord).attempts], ['gap', 3]);
    assert.deepEqual(w.fake.requests, []);

    // No token: chooseForge refuses.
    await w.archived('T-2.20261110T100000Z', record(1, at(2)));
    await w.findings(forgeSettings({ SF_GITHUB_API: w.fake.url })).drain();
    assert.deepEqual([(await w.read('T-2.20261110T100000Z') as FindingsRecord).status, (await w.read('T-2.20261110T100000Z') as FindingsRecord).attempts], ['pending', 1]);
    assert.deepEqual(w.fake.requests, []);

    // Another project of the same host, and another kind: gaps, no attempt.
    await w.archived('T-3.20261110T100000Z', record(1, at(3), { mr_key: key(1, 'acme/other') }));
    await w.archived('T-4.20261110T100000Z', record(1, at(4), { mr_key: key(1, 'acme/app', 'gitlab', 'gitlab.com') }));
    // The origin's own project (an ssh origin has no port; the key's host name is its): read.
    await w.archived('T-5.20261110T100000Z', record(1, at(5), { mr_key: key(1, 'acme/app') }));
    await w.findings().drain();
    assert.deepEqual([(await w.read('T-3.20261110T100000Z') as FindingsRecord).status, (await w.read('T-3.20261110T100000Z') as FindingsRecord).attempts], ['gap', 0]);
    assert.deepEqual([(await w.read('T-4.20261110T100000Z') as FindingsRecord).status, (await w.read('T-4.20261110T100000Z') as FindingsRecord).attempts], ['gap', 0]);
    assert.equal((await w.read('T-5.20261110T100000Z') as FindingsRecord).status, 'complete');
    assert.deepEqual(statusReads(w.fake), [1, 1]);
  } finally {
    await w.close();
  }
  // An origin on a host that is not supported: an attempt, no request.
  const other = await world('findings-unsupported', 'git@bitbucket.org:acme/app.git');
  try {
    other.mr(1);
    await other.archived('T-1.20261110T100000Z', record(1, at(1)));
    await other.findings().drain();
    assert.deepEqual([(await other.read('T-1.20261110T100000Z') as FindingsRecord).status, (await other.read('T-1.20261110T100000Z') as FindingsRecord).attempts], ['pending', 1]);
    assert.deepEqual(other.fake.requests, []);
  } finally {
    await other.close();
  }
});

test('drain: an https origin on the default port is not the project of a key on another port: a gap, with no attempt and no request', async () => {
  const w = await world('findings-port');
  try {
    git(w.checkout, 'remote', 'set-url', 'origin', 'https://gitlab.example/group/app.git');
    await w.archived('T-1.20261110T100000Z', record(1, at(1), { mr_key: key(1, 'group/app', 'gitlab', 'gitlab.example:8443') }));
    await w.findings(forgeSettings({ SF_GITLAB_TOKEN: 'fake-gitlab-token-TESTTOKEN', SF_GITLAB_URL: 'https://gitlab.example/api/v4' })).drain();
    const kept = await w.read('T-1.20261110T100000Z') as FindingsRecord;
    assert.deepEqual([kept.status, kept.attempts, kept.attempted_at], ['gap', 0, null]);
    assert.deepEqual(w.fake.requests, []);
  } finally {
    await w.close();
  }
});

test('drain: an https origin whose path holds escapes is the project of its key, compared decoded, and its requests name the decoded project: the snapshot completes', async () => {
  const w = await world('findings-escaped', 'https://github.com/acme/%61pp.git');
  try {
    w.mr(1);
    await w.archived('T-1.20261110T100000Z', record(1, at(1)));
    await w.findings().drain();
    const read = await w.read('T-1.20261110T100000Z') as FindingsRecord;
    assert.deepEqual([read.status, read.attempts, read.roots], ['complete', 1, []]);
    assert.deepEqual(w.fake.requests.map((request) => request.path.split('?')[0]), [
      '/repos/acme/app/pulls/1', '/repos/acme/app/pulls/1/comments', '/repos/acme/app/issues/1/comments', '/repos/acme/app/pulls/1/reviews',
    ]);
  } finally {
    await w.close();
  }
});

test('drain: a GitLab origin whose path holds escapes (an escaped hyphen) completes against the project path the API expects, encoded once', async () => {
  const env = await newEnv('findings-escaped-gitlab');
  const jobs = new JobStore(env.state);
  const checkout = join(env.home, 'checkout');
  await mkdir(checkout, { recursive: true });
  const fake = await startFakeForge('gitlab', 'Group/My-App');
  try {
    git(checkout, 'init', '-q', '-b', 'main');
    git(checkout, 'remote', 'add', 'origin', `${fake.url}/Group/My%2DApp.git`);
    fake.mrs.push({ number: 1, branch: 'b1', base: 'main', title: 't', body: '', state: 'merged', draft: false, mergeable: false, mergeableState: 'clean', detailed: 'not_open', merge_commit: null, author_id: 5 });
    const discussions = '/api/v4/projects/Group%2FMy-App/merge_requests/1/discussions';
    fake.lists[discussions] = [
      { id: 'd1', individual_note: true, notes: [{ id: 11, body: 'x', author: { id: 7, username: 'reviewer' }, created_at: at(0), system: false }] },
    ];
    const host = new URL(fake.url).host;
    const dir = join(jobs.root, 'app', 'T-1.20261110T100000Z');
    await mkdir(dir, { recursive: true });
    await writeFindings(dir, record(1, at(1), { mr_key: key(1, 'Group/My-App', 'gitlab', host) }));
    const resolve = async (): Promise<Workspace> => ({ name: 'app', readCheckout: checkout, workCheckout: checkout }) as Workspace;
    const forge = forgeSettings({ SF_GITLAB_TOKEN: 'fake-gitlab-token-TESTTOKEN', SF_GITLAB_URL: `${fake.url}/api/v4` });
    await new MrFindings(() => ({ jobs, resolve, forge })).drain();
    const read = await readFindings(dir) as FindingsRecord;
    assert.deepEqual([read.status, read.attempts, read.roots], ['complete', 1, [{ id: '11', created_at: at(0) }]]);
    assert.deepEqual(fake.requests.map((request) => request.path.split('?')[0]), ['/api/v4/projects/Group%2FMy-App/merge_requests/1', discussions]);
  } finally {
    await fake.close();
  }
});

test('drain: an interrupted third attempt becomes a gap with no request; the attempt is written before the host is asked; a failure stays pending until the third makes a gap; a status of another state or without its author fails', async () => {
  const w = await world('findings-retry');
  try {
    w.mr(1);
    w.mr(2);
    w.mr(3, { state: 'open' });
    w.mr(4, { author_id: undefined });
    await w.archived('T-1.20261110T100000Z', record(1, at(1), { attempts: 3, attempted_at: at(0) }));
    await w.archived('T-2.20261110T100000Z', record(2, at(2), { attempts: 1, attempted_at: at(0) }));
    await w.archived('T-3.20261110T100000Z', record(3, at(3)));
    await w.archived('T-4.20261110T100000Z', record(4, at(4)));
    let during: FindingsRecord | 'invalid' | undefined;
    w.fake.hold.push({ match: /^GET \/repos\/acme\/app\/pulls\/2$/, run: async () => {
      during = await w.read('T-2.20261110T100000Z');
    } });
    w.fake.fail.push({ match: /^GET \/repos\/acme\/app\/pulls\/2$/, status: 500, body: { message: 'boom' } });
    const lines: string[] = [];
    const error = console.error;
    console.error = (...args: unknown[]) => void lines.push(args.map(String).join(' '));
    try {
      await w.findings(undefined, () => new Date(at(30))).drain();
    } finally {
      console.error = error;
    }
    assert.deepEqual((await w.read('T-1.20261110T100000Z') as FindingsRecord).status, 'gap');
    assert.deepEqual([(during as FindingsRecord).attempts, (during as FindingsRecord).attempted_at, (during as FindingsRecord).status], [2, at(30), 'pending']);
    const failed = await w.read('T-2.20261110T100000Z') as FindingsRecord;
    assert.deepEqual([failed.status, failed.attempts], ['pending', 2]);
    assert.deepEqual([(await w.read('T-3.20261110T100000Z') as FindingsRecord).status, (await w.read('T-4.20261110T100000Z') as FindingsRecord).status], ['pending', 'pending']);
    assert.deepEqual(statusReads(w.fake), [2, 3, 4]);
    // The log names the code only, never the host's words or the token.
    assert.ok(lines.some((line) => line === 'app/T-2.20261110T100000Z: the findings read of its merge request failed (mr_host_error), attempt 2 of 3.'), lines.join('\n'));
    assert.doesNotMatch(lines.join('\n'), /boom|TESTTOKEN/);
    // The third failure is a gap.
    w.fake.fail.push({ match: /^GET \/repos\/acme\/app\/pulls\/2$/, status: 500, body: {} });
    await w.findings().drain();
    assert.deepEqual([(await w.read('T-2.20261110T100000Z') as FindingsRecord).status, (await w.read('T-2.20261110T100000Z') as FindingsRecord).attempts], ['gap', 3]);
  } finally {
    await w.close();
  }
});

test('drain: the roots strictly before the cutoff, of others than the author, no bot\'s, each once; stored without text', async () => {
  const w = await world('findings-cutoff');
  try {
    w.mr(1);
    const user = (id: number, type = 'User'): Record<string, unknown> => ({ id, login: `secret-login-${id}`, type });
    w.fake.lists['/repos/acme/app/pulls/1/comments'] = [
      { id: 1, pull_request_review_id: null, user: user(7), created_at: '2026-11-10T10:04:59.999Z', body: 'SECRET-BODY before' },
      { id: 2, pull_request_review_id: null, user: user(7), created_at: at(5), body: 'SECRET-BODY at the cutoff' },
      { id: 3, pull_request_review_id: null, user: user(7), created_at: at(6), body: 'after' },
      { id: 4, pull_request_review_id: null, user: user(5), created_at: at(1), body: 'the author' },
      { id: 5, pull_request_review_id: null, user: user(8, 'Bot'), created_at: at(1), body: 'a bot' },
    ];
    w.fake.lists['/repos/acme/app/issues/1/comments'] = [{ id: 1, user: user(9), created_at: at(2), body: 'SECRET-BODY talk' }];
    w.fake.lists['/repos/acme/app/pulls/1/reviews'] = [{ id: 1, state: 'APPROVED', user: user(9), submitted_at: at(3), body: 'SECRET-BODY ok' }];
    const path = await w.archived('T-1.20261110T100000Z', record(1, at(5)));
    await w.findings().drain();
    const done = await w.read('T-1.20261110T100000Z') as FindingsRecord;
    assert.deepEqual([done.status, done.roots], ['complete', [
      { id: 'conversation-1', created_at: at(2) }, { id: 'review-1', created_at: at(3) }, { id: 'diff-1', created_at: '2026-11-10T10:04:59.999Z' },
    ]]);
    assert.doesNotMatch(await readFile(join(path, FINDINGS_FILE), 'utf8'), /SECRET|secret-login|TESTTOKEN|alice/);
  } finally {
    await w.close();
  }
});

// A JobStorePort over a store, for archiveWithFindings.
const portOf = (jobs: JobStore): JobStorePort => ({ jobs }) as unknown as JobStorePort;

function job(ticket: string, mr: Job['mr'] = null): Job {
  return {
    workspace: 'app', ticket, branch: `${ticket}-x`, base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, target_commit: null, worktree: null, prepared_commit: null,
    mr_attempts: 0, mr_conflict_turn: false, state: 'pushed', iteration: 0, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null, created_at: '2026-11-09T09:00:00.000Z', updated_at: '2026-11-09T09:00:00.000Z', mr,
  } as Job;
}

test('staging: the run\'s first landing with the host\'s exact time, else the same run\'s merge request\'s, else the observed time; a gap without an identity or with names that disagree; none without a landing; a retry keeps its record, one of another merge request is staged anew; a failure logs fixed words and the archive goes on', async () => {
  const env = await newEnv('findings-stage');
  const jobs = new JobStore(env.state);
  const url = (number: number): string => `https://github.com/acme/app/pull/${number}`;
  const write = async (record: Job): Promise<void> => {
    await mkdir(jobs.dir('app', record.ticket), { recursive: true });
    await writeFile(join(jobs.dir('app', record.ticket), 'job.json'), JSON.stringify(record));
  };
  const stage = async (ticket: string, events: Array<Record<string, unknown>>, mr: Job['mr'] = null): Promise<FindingsRecord | 'invalid' | undefined> => {
    await write(job(ticket, mr));
    for (const event of events) {
      await jobs.appendEvent('app', ticket, { iteration: 1, ...event } as EventRecord);
    }
    const name = await archiveWithFindings(portOf(jobs), job(ticket, mr));
    return readFindings(join(jobs.root, 'app', name));
  };
  const merged = (ts: string, number: number, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ ts, type: 'merge_request', action: 'merged', host: 'github', number, url: url(number), mr_state: 'merged', ...extra });
  // The host's time of the first mark; a later mark's does not count.
  const exact = await stage('S-1', [merged(at(10), 1, { merged_at: '2026-11-10T10:09:30+00:00' }), merged(at(20), 1, { merged_at: at(19) })]);
  assert.deepEqual(exact, record(1, '2026-11-10T10:09:30+00:00', { observed_at: at(10) }));
  // The same run's merged merge request of the same identity gives it.
  const fallback = await stage('S-2', [merged(at(10), 2)], { host: 'github', number: 2, url: url(2), state: 'merged', merge_commit: null, merged_at: at(8) });
  assert.equal((fallback as FindingsRecord).cutoff, at(8));
  // Another number in job.json: the observed time.
  const observed = await stage('S-3', [merged(at(10), 3)], { host: 'github', number: 4, url: url(4), state: 'merged', merge_commit: null, merged_at: at(8) });
  assert.deepEqual(observed, record(3, at(10)));
  // A mark of the base, and one whose URL names another number: gaps.
  assert.deepEqual(await stage('S-4', [{ ts: at(10), type: 'merged_on_target', commit: null, target: 'main', how: 'base' }]), record(null, at(10)));
  assert.deepEqual(await stage('S-5', [merged(at(10), 5, { url: url(6) })]), record(null, at(10)));
  // No dated landing: no record.
  assert.equal(await stage('S-6', [{ ts: 'never', type: 'merge_request', host: 'github', number: 7, url: url(7), mr_state: 'merged' }]), undefined);
  // A retry of the same run and landing keeps the record as it is.
  await write(job('S-7'));
  await jobs.appendEvent('app', 'S-7', { iteration: 1, ...merged(at(10), 7) } as EventRecord);
  const kept = record(7, at(10), { attempts: 2, attempted_at: at(11) });
  await writeFindings(jobs.dir('app', 'S-7'), kept);
  const name = await archiveWithFindings(portOf(jobs), job('S-7'));
  assert.deepEqual(await readFindings(join(jobs.root, 'app', name)), kept);
  // A record of the same run and time but of another merge request is no retry's: staged anew.
  await write(job('S-10'));
  await jobs.appendEvent('app', 'S-10', { iteration: 1, ...merged(at(10), 10) } as EventRecord);
  await writeFindings(jobs.dir('app', 'S-10'), record(11, at(10), { status: 'complete', attempts: 1, attempted_at: at(11), roots: [{ id: 'diff-1', created_at: at(9) }] }));
  const restaged = await archiveWithFindings(portOf(jobs), job('S-10'));
  assert.deepEqual(await readFindings(join(jobs.root, 'app', restaged)), record(10, at(10)));
  // An event log that cannot be read: fixed words, no record, the archive done.
  await write(job('S-8'));
  await mkdir(jobs.eventsPath('app', 'S-8'));
  const lines: string[] = [];
  const error = console.error;
  console.error = (...args: unknown[]) => void lines.push(args.map(String).join(' '));
  let archived: string;
  try {
    archived = await archiveWithFindings(portOf(jobs), job('S-8'));
  } finally {
    console.error = error;
  }
  assert.match(archived, /^S-8\.\d{8}T\d{6}Z$/);
  assert.deepEqual(lines, ['app/S-8: the MR findings record could not be staged; the job is archived without it.']);
  assert.equal(await readFindings(join(jobs.root, 'app', archived)), undefined);
  // A record that is a symbolic link reads as invalid.
  await mkdir(join(jobs.root, 'app', 'S-9.20261110T100000Z'), { recursive: true });
  await symlink('/etc/hostname', join(jobs.root, 'app', 'S-9.20261110T100000Z', FINDINGS_FILE));
  assert.equal(await readFindings(join(jobs.root, 'app', 'S-9.20261110T100000Z')), 'invalid');
});
