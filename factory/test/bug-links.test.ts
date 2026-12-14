// sf bug link (src/commands.ts, Execution.linkBug, src/bug-links.ts) and the canonical merge request
// identity it selects by (src/landings.ts): the help line with its required flag unbracketed and the
// optional ones still bracketed and checked; the count checked before the required flag, by the CLI
// and the socket; a link written through sf serve; a ticket and its merge request linking one bug
// once, from an archived run beyond the Goals page's scan limit; each refusal with its code;
// concurrent duplicates; a conflicting report time; distinct trackers; the URL forms accepted and
// refused.
import assert from 'node:assert/strict';
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { BUG_LINKS_FILE, BugLinks, bugLinksFile } from '../src/bug-links.js';
import { checkArgs, COMMANDS, UsageError, usageLine, usageMessage } from '../src/commands.js';
import { FactoryError } from '../src/errors.js';
import { Execution } from '../src/execution.js';
import { Goals } from '../src/goals.js';
import { callSocket } from '../src/ipc.js';
import { type EventRecord, type Job, JobStore } from '../src/jobs.js';
import { mrIdentity, ofProject } from '../src/landings.js';
import { resolveWorkspace } from '../src/registry.js';
import { STATS_MAX_JOBS } from '../src/stats.js';
import { newEnv, newRepo, runCli, serve, stop } from './support/harness.js';
import { config } from './support/merged.js';

const E2E = { timeout: 120_000 };
const url = (number: number): string => `https://github.com/acme/app/pull/${number}`;

function job(ticket: string, createdAt: string, state: Job['state'] = 'pushed'): Job {
  return {
    workspace: 'app', ticket, branch: `${ticket}-x`, base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, target_commit: null, worktree: null, prepared_commit: null,
    mr_attempts: 0, mr_conflict_turn: false, state, iteration: 0, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null, created_at: createdAt, updated_at: createdAt, mr: null,
  } as Job;
}

// A job directory of its own name with its job.json and its merge_request marks (number, ts).
async function run(jobs: JobStore, name: string, record: Job, marks: Array<[number, string]> = []): Promise<void> {
  const dir = join(jobs.root, 'app', name);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'job.json'), JSON.stringify(record));
  for (const [number, ts] of marks) {
    await jobs.appendEvent('app', name, { ts, iteration: 1, type: 'merge_request', action: 'merged', host: 'github', number, url: url(number), mr_state: 'merged' } as EventRecord);
  }
}

async function refusal(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (error) {
    assert.ok(error instanceof FactoryError, String(error));
    return error.code;
  }
  assert.fail('expected a refusal');
}

test('bug link: the help line with --reported unbracketed; the count before the required flag; only the workspace checked as a name; optional flags keep their brackets and checks', async () => {
  assert.equal(usageLine(COMMANDS.bugLink).trimEnd(), `${'  sf bug link <workspace> <ticket-or-mr> <bug-id> --reported <time>'.padEnd(54)}  Link a reported bug to a Task's first landing`);
  assert.equal(usageMessage(COMMANDS.bugLink), 'bug link needs <workspace> <ticket-or-mr> <bug-id> --reported <time>.');
  assert.equal(usageMessage(COMMANDS.queueAdd), 'queue add needs <workspace> <ticket> [--at N].');
  assert.equal(usageMessage(COMMANDS.approve), 'approve needs <workspace> <ticket> [--as-is] [--commit <oid>].');
  const usage = (argv: string[]): string => {
    try {
      checkArgs(COMMANDS.bugLink, argv);
    } catch (error) {
      return `${(error as FactoryError).code}${error instanceof UsageError ? ' usage' : ''}: ${(error as Error).message}`;
    }
    return 'ok';
  };
  // A wrong count first, with or without the flag.
  assert.equal(usage(['app', 'T-1']), 'bad_request usage: bug link needs <workspace> <ticket-or-mr> <bug-id> --reported <time>.');
  assert.equal(usage(['app', 'T-1', '--reported', '2026-11-10T10:00:00Z']), 'bad_request usage: bug link needs <workspace> <ticket-or-mr> <bug-id> --reported <time>.');
  assert.equal(usage(['app', 'T-1', 'jira:1', 'extra']), 'bad_request usage: bug link needs <workspace> <ticket-or-mr> <bug-id> --reported <time>.');
  // Then the flag.
  assert.equal(usage(['app', 'T-1', 'jira:1']), 'bad_request usage: --reported is required.');
  assert.match(usage(['app', 'T-1', 'jira:1', '--reported']), /^bad_request usage: /);
  // The workspace is a name; the origin and the bug id are left to sf serve.
  assert.equal(usage(['Bad/Name', 'T-1', 'jira:1', '--reported', 'x']).split(':')[0], 'invalid_name');
  assert.equal(usage(['app', 'https://github.com/acme/app/pull/1?x#y', 'NOT A BUG', '--reported', 'never']), 'ok');
  // An optional flag keeps its check.
  assert.throws(() => checkArgs(COMMANDS.queueAdd, ['app', 'T-1', '--at', 'x']), (error: Error) => error instanceof UsageError && error.message === '--at must be a whole number.');
  assert.deepEqual({ ...checkArgs(COMMANDS.queueAdd, ['app', 'T-1']).flags }, {});
});

test('bug link through sf serve and the CLI: the required flag after the count, on the socket and in the CLI; a link written as written: and link: lines', E2E, async () => {
  const env = await newEnv('bug-link-cli');
  await newRepo(env, 'bug-link-cli-repo', false);
  const jobs = new JobStore(env.state);
  await run(jobs, 'T-1.20261105T100000Z', job('T-1', '2026-11-04T10:00:00.000Z'), [[7, '2026-11-05T10:00:00.000Z']]);
  const help = await runCli(env, ['help']);
  assert.ok(help.stdout.split('\n').includes(usageLine(COMMANDS.bugLink)), help.stdout);
  const served = await serve(env);
  try {
    assert.deepEqual(await callSocket(env.state, { command: 'bug-link', args: ['app', 'T-1'] }), { ok: false, error: { code: 'bad_request', message: usageMessage(COMMANDS.bugLink) } });
    assert.deepEqual(await callSocket(env.state, { command: 'bug-link', args: ['app', 'T-1', 'jira:1'] }), { ok: false, error: { code: 'bad_request', message: '--reported is required.' } });
    const missing = await runCli(env, ['bug', 'link', 'app', 'T-1', 'jira:1']);
    assert.equal(missing.code, 2);
    assert.match(missing.stderr, /--reported is required\./);
    const short = await runCli(env, ['bug', 'link', 'app', 'T-1', '--reported', '2026-11-10T10:00:00Z']);
    assert.equal(short.code, 2);
    assert.match(short.stderr, /bug link needs <workspace> <ticket-or-mr> <bug-id> --reported <time>\./);
    const linked = await runCli(env, ['bug', 'link', 'app', 'T-1', 'jira:APP-12', '--reported', '2026-11-10T10:00:00Z']);
    assert.equal(linked.code, 0, linked.stderr);
    const link = { bug_id: 'jira:APP-12', reported_at: '2026-11-10T10:00:00Z', selector: 'T-1', created_at: '2026-11-04T10:00:00.000Z', landed_at: '2026-11-05T10:00:00.000Z', mr_key: 'github:github.com/acme/app#7' };
    assert.equal(linked.stdout, `written: true\nlink: ${JSON.stringify(link)}\n`);
    const again = await runCli(env, ['bug', 'link', 'app', url(7), 'jira:APP-12', '--reported', '2026-11-10T12:00:00+02:00']);
    assert.equal(again.code, 0, again.stderr);
    assert.equal(again.stdout, `written: false\nlink: ${JSON.stringify(link)}\n`);
    const conflict = await runCli(env, ['bug', 'link', 'app', 'T-1', 'jira:APP-12', '--reported', '2026-11-11T10:00:00Z']);
    assert.equal(conflict.code, 1);
    assert.match(conflict.stderr, /jira:APP-12 is already linked to that landing of app\/T-1, reported at 2026-11-10T10:00:00Z\./);
  } finally {
    await stop(served);
  }
});

test('bug link: a ticket and its merge request link one bug once, from an archived run beyond the Goals scan limit; distinct trackers; refusals with their codes; concurrent duplicates; a conflicting time', E2E, async () => {
  const env = await newEnv('bug-link');
  await newRepo(env, 'bug-link-repo', false);
  const jobs = new JobStore(env.state);
  const execution = new Execution(config(env), (name) => resolveWorkspace(name, env.config));
  const link = (origin: string, bug: string, reported = '2026-11-10T10:00:00Z') => execution.linkBug('app', origin, bug, reported);
  // A-1 first landed in its oldest run, older than every run the Goals page scans; a later run
  // landed again with another merge request.
  await run(jobs, 'A-1.20261001T100000Z', job('A-1', '2026-09-30T10:00:00.000Z'), [[3, '2026-10-01T10:00:00.000Z']]);
  await run(jobs, 'A-1.20261101T100000Z', job('A-1', '2026-10-31T10:00:00.000Z'), [[4, '2026-11-01T10:00:00.000Z']]);
  for (let index = 0; index < STATS_MAX_JOBS; index += 1) {
    await run(jobs, `F-${index}.20261102T100000Z`, job(`F-${index}`, '2026-11-02T10:00:00.000Z'));
  }
  const first = await link('A-1', 'jira:APP-1');
  assert.deepEqual(first, { written: true, link: { bug_id: 'jira:APP-1', reported_at: '2026-11-10T10:00:00Z', selector: 'A-1', created_at: '2026-09-30T10:00:00.000Z', landed_at: '2026-10-01T10:00:00.000Z', mr_key: 'github:github.com/acme/app#3' } });
  // The merge request's URL in another form names the same landing: the same instant changes nothing.
  assert.deepEqual(await link('https://GitHub.com/Acme/App/pull/3/?tab=files#top', 'jira:APP-1', '2026-11-10T11:00:00.000+01:00'), { written: false, link: first.link });
  // The later run's merge request is no first landing.
  assert.equal(await refusal(link(url(4), 'jira:APP-1')), 'bug_origin_unconfirmed');
  // Another tracker's bug of the same id is its own link.
  assert.equal((await link(url(3), 'github:APP-1', '2026-11-11T10:00:00Z')).written, true);
  assert.equal(await refusal(link('A-1', 'jira:APP-1', '2026-11-12T10:00:00Z')), 'bug_timestamp_conflict');
  const file = JSON.parse(await readFile(join(env.state, 'tickets', 'app', 'A-1', BUG_LINKS_FILE), 'utf8')) as { version: number; links: Array<{ bug_id: string; selector: string }> };
  assert.deepEqual([file.version, file.links.map((entry) => `${entry.bug_id} ${entry.selector}`)], [1, ['jira:APP-1 A-1', 'github:APP-1 https://github.com/acme/app/pull/3']]);

  // Concurrent duplicates: one written, the other the same link unchanged.
  await run(jobs, 'B-1.20261103T100000Z', job('B-1', '2026-11-03T09:00:00.000Z'), [[5, '2026-11-03T10:00:00.000Z']]);
  const both = await Promise.all([link('B-1', 'jira:APP-2'), link(url(5), 'jira:APP-2')]);
  assert.deepEqual(both.map((entry) => entry.written).sort(), [false, true]);
  assert.deepEqual(both[0]!.link, both[1]!.link);

  // Refusals, each with its code.
  for (const origin of ['not a url', 'https://example.com/acme/app/pull/1', 'http://github.com/acme/app/pull/3', 'https://user:pw@github.com/acme/app/pull/3', 'https://github.com/acme/app/pull/0', 'https://github.com/acme/../app/pull/3', 'https://github.com/acme/%2e%2e/pull/3', 'https://gitlab.com/group%2Fapp/-/merge_requests/3']) {
    assert.equal(await refusal(link(origin, 'jira:APP-3')), 'invalid_bug_origin', origin);
  }
  for (const bug of ['JIRA:1', 'jira:', 'jira-:1', 'jira:-1', 'APP-1', 'jira:a b']) {
    assert.equal(await refusal(link('A-1', bug)), 'invalid_bug_id', bug);
  }
  for (const time of ['', 'yesterday', '2026-02-30T00:00:00Z', '2026-11-10T10:00:00', '2026-11-10t10:00:00z']) {
    assert.equal(await refusal(link('A-1', 'jira:APP-3', time)), 'invalid_reported_at', time);
  }
  assert.equal(await refusal(execution.linkBug('nope', 'A-1', 'jira:APP-3', '2026-11-10T10:00:00Z')), 'workspace_not_found');
  // A ticket without a dated landing, or a running one: unconfirmed.
  await run(jobs, 'C-1', job('C-1', '2026-11-04T09:00:00.000Z', 'failed'));
  await run(jobs, 'D-1', job('D-1', '2026-11-04T09:00:00.000Z', 'working'), [[8, '2026-11-04T10:00:00.000Z']]);
  assert.equal(await refusal(link('C-1', 'jira:APP-3')), 'bug_origin_unconfirmed');
  assert.equal(await refusal(link('D-1', 'jira:APP-3')), 'bug_origin_unconfirmed');
  assert.equal(await refusal(link(url(99), 'jira:APP-3')), 'bug_origin_unconfirmed');
  // One merge request that two Tasks first landed with: ambiguous.
  await run(jobs, 'E-1.20261104T100000Z', job('E-1', '2026-11-04T09:00:00.000Z'), [[9, '2026-11-04T10:00:00.000Z']]);
  await run(jobs, 'E-2.20261104T100000Z', job('E-2', '2026-11-04T09:00:00.000Z'), [[9, '2026-11-04T11:00:00.000Z']]);
  assert.equal(await refusal(link(url(9), 'jira:APP-3')), 'bug_origin_ambiguous');
  assert.equal((await link('E-2', 'jira:APP-3')).written, true);
  // A malformed file, and a ticket directory that is a symbolic link: nothing written.
  const bDir = join(env.state, 'tickets', 'app', 'B-1');
  await writeFile(join(bDir, BUG_LINKS_FILE), '{"version":1,"links":[{"bug_id":"jira:x"}]}');
  assert.equal(await refusal(link('B-1', 'jira:APP-4')), 'bug_links_invalid');
  assert.equal(await readFile(join(bDir, BUG_LINKS_FILE), 'utf8'), '{"version":1,"links":[{"bug_id":"jira:x"}]}');
  // An entry complete but for its selector or key: malformed too, nothing rewritten.
  const stored = { bug_id: 'jira:APP-2', reported_at: '2026-11-10T10:00:00Z', selector: 'B-1', created_at: '2026-11-03T09:00:00.000Z', landed_at: '2026-11-03T10:00:00.000Z', mr_key: 'github:github.com/acme/app#5' };
  for (const bad of [{ selector: 'not a valid selector!' }, { mr_key: 'invalid' }, { selector: url(6) }]) {
    const text = JSON.stringify({ version: 1, links: [{ ...stored, ...bad }] });
    await writeFile(join(bDir, BUG_LINKS_FILE), text);
    assert.equal(await refusal(link('B-1', 'jira:APP-4')), 'bug_links_invalid', text);
    assert.equal(await readFile(join(bDir, BUG_LINKS_FILE), 'utf8'), text);
  }
  await rm(bDir, { recursive: true });
  await mkdir(join(env.home, 'elsewhere'), { recursive: true });
  await symlink(join(env.home, 'elsewhere'), bDir);
  assert.equal(await refusal(link('B-1', 'jira:APP-4')), 'bug_links_invalid');
  await assert.rejects(readFile(join(env.home, 'elsewhere', BUG_LINKS_FILE)), { code: 'ENOENT' });
});

test('merge request identity: GitHub on github.com over https, its path lowercased; GitLab with its case kept, subgroups, a port, http on loopback; query, fragment and trailing slash ignored; credentials, traversal and encoded separators refused', () => {
  const key = (raw: string): string | undefined => mrIdentity(raw)?.key;
  assert.equal(key('https://github.com/Acme/App/pull/12'), 'github:github.com/acme/app#12');
  assert.equal(key('https://GITHUB.COM/acme/app/pull/12/?a=1#x'), 'github:github.com/acme/app#12');
  assert.equal(mrIdentity('https://github.com/Acme/App/pull/12')!.url, 'https://github.com/acme/app/pull/12');
  assert.equal(key('https://gitlab.example:8443/Group/Sub/App/-/merge_requests/3'), 'gitlab:gitlab.example:8443/Group/Sub/App#3');
  assert.equal(key('https://gitlab.example:443/group/app/-/merge_requests/3'), 'gitlab:gitlab.example/group/app#3');
  assert.equal(key('http://127.0.0.1:4100/group/app/-/merge_requests/3/'), 'gitlab:127.0.0.1:4100/group/app#3');
  assert.equal(key('https://gitlab.example/group/my%20app/-/merge_requests/3'), 'gitlab:gitlab.example/group/my app#3');
  assert.equal(mrIdentity('https://gitlab.example/group/my%20app/-/merge_requests/3')!.url, 'https://gitlab.example/group/my%20app/-/merge_requests/3');
  assert.equal(key(`https://github.com/acme/app/pull/${Number.MAX_SAFE_INTEGER}`), `github:github.com/acme/app#${Number.MAX_SAFE_INTEGER}`);
  for (const raw of [
    `https://github.com/acme/app/pull/${Number.MAX_SAFE_INTEGER}0`, 'https://github.com/acme/app/pull/01', 'https://github.com/acme/app/pulls/1', 'https://github.com/acme/app/pull/1/files',
    'https://github.com:8443/acme/app/pull/1', 'http://gitlab.example/group/app/-/merge_requests/3', 'https://gitlab.example/app/-/merge_requests/3', 'https://gitlab.example/group/app/-/issues/3',
    'https://u@gitlab.example/group/app/-/merge_requests/3', 'https://gitlab.example/group/./app/-/merge_requests/3', 'https://gitlab.example/group/%2E%2E/app/-/merge_requests/3',
    'https://gitlab.example/group%5capp/-/merge_requests/3', 'https://gitlab.example/group//app/-/merge_requests/3', 'https://gitlab.example/group/app/-/merge_requests/3/..', 'ftp://github.com/acme/app/pull/1', 'https://github.com/acme/app/pull/%31x',
  ]) {
    assert.equal(mrIdentity(raw), undefined, raw);
  }
  // The origin's project: an ssh, git or scp-like origin names no web port, so its host name matches
  // whatever the key's port; an http(s) origin names its web port (none: the default), so it must be the key's.
  const lab = mrIdentity('https://gitlab.example:8443/Group/App/-/merge_requests/3')!;
  const plain = mrIdentity('https://gitlab.example/Group/App/-/merge_requests/3')!;
  const origin = (host: string, path = 'Group/App') => ({ kind: 'gitlab' as const, host, path });
  assert.equal(ofProject(lab, origin('gitlab.example'), 'git@gitlab.example:Group/App.git'), true);
  assert.equal(ofProject(lab, origin('gitlab.example'), 'ssh://git@gitlab.example:2222/Group/App.git'), true);
  assert.equal(ofProject(plain, origin('gitlab.example'), 'git@gitlab.example:Group/App.git'), true);
  assert.equal(ofProject(lab, origin('gitlab.example:8443'), 'https://gitlab.example:8443/Group/App.git'), true);
  assert.equal(ofProject(lab, origin('gitlab.example:9443'), 'https://gitlab.example:9443/Group/App.git'), false);
  assert.equal(ofProject(lab, origin('gitlab.example'), 'https://gitlab.example/Group/App.git'), false);
  assert.equal(ofProject(plain, origin('gitlab.example:8443'), 'https://gitlab.example:8443/Group/App.git'), false);
  assert.equal(ofProject(plain, origin('gitlab.example'), 'https://gitlab.example/Group/App.git'), true);
  assert.equal(ofProject(plain, origin('GitLab.Example'), 'HTTPS://GitLab.Example/Group/App.git'), true);
  assert.equal(ofProject(lab, origin('gitlab.example', 'group/app'), 'git@gitlab.example:group/app.git'), false);
  assert.equal(ofProject(mrIdentity('https://github.com/acme/app/pull/1')!, { kind: 'github', host: 'github.com', path: 'Acme/App' }, 'git@github.com:Acme/App.git'), true);
  // A URL origin's path keeps its escapes; it is compared decoded, as the identity's project is.
  const spaced = mrIdentity('https://gitlab.example/Group/My%20App/-/merge_requests/3')!;
  assert.equal(ofProject(spaced, origin('gitlab.example', 'Group/My%20App'), 'https://gitlab.example/Group/My%20App.git'), true);
  assert.equal(ofProject(spaced, origin('gitlab.example', 'Group/My%20App'), 'ssh://git@gitlab.example/Group/My%20App.git'), true);
  assert.equal(ofProject(spaced, origin('gitlab.example', 'Group/My%20app'), 'https://gitlab.example/Group/My%20app.git'), false);
  assert.equal(ofProject(spaced, origin('gitlab.example', 'Group/My%20App'), 'git@gitlab.example:Group/My%20App.git'), false);
  assert.equal(ofProject(spaced, origin('gitlab.example', 'Group/My App'), 'git@gitlab.example:Group/My App.git'), true);
  assert.equal(ofProject(mrIdentity('https://gitlab.example/Group/Sub/App/-/merge_requests/3')!, origin('gitlab.example', 'Group%2FSub/App'), 'https://gitlab.example/Group%2FSub/App.git'), false);
  assert.equal(ofProject(plain, origin('gitlab.example', 'Group/App%zz'), 'https://gitlab.example/Group/App%zz.git'), false);
  assert.equal(ofProject(mrIdentity('https://github.com/acme/my-app/pull/1')!, { kind: 'github', host: 'github.com', path: 'Acme/My%2DApp' }, 'https://github.com/Acme/My%2DApp.git'), true);
});

test('bug link of a loopback http merge request on port 443: its key keeps the port, the link reads back, later links are written and Goals counts them with no link gap', E2E, async () => {
  const env = await newEnv('bug-link-loopback');
  await newRepo(env, 'bug-link-loopback-repo', false);
  const jobs = new JobStore(env.state);
  const execution = new Execution(config(env), (name) => resolveWorkspace(name, env.config));
  const mrUrl = 'http://127.0.0.1:443/group/app/-/merge_requests/2';
  const key = 'gitlab:127.0.0.1:443/group/app#2';
  assert.equal(mrIdentity(mrUrl)?.key, key);
  await run(jobs, 'G-1.20261103T100000Z', job('G-1', '2026-11-03T09:00:00.000Z'));
  await jobs.appendEvent('app', 'G-1.20261103T100000Z', {
    ts: '2026-11-03T10:00:00.000Z', iteration: 1, type: 'merge_request', action: 'merged', host: 'gitlab', number: 2, url: mrUrl, mr_state: 'merged', merged_at: '2026-11-03T09:30:00Z',
  } as EventRecord);
  const first = await execution.linkBug('app', mrUrl, 'jira:APP-1', '2026-11-04T10:00:00Z');
  assert.deepEqual([first.written, first.link.selector, first.link.mr_key], [true, mrUrl, key]);
  const read = await new BugLinks(env.state, jobs, (name) => resolveWorkspace(name, env.config)).read('app', 'G-1');
  assert.deepEqual(read, { version: 1, links: [first.link] });
  assert.deepEqual(await execution.linkBug('app', mrUrl, 'jira:APP-1', '2026-11-04T10:00:00Z'), { written: false, link: first.link });
  assert.equal((await execution.linkBug('app', 'G-1', 'jira:APP-2', '2026-11-05T10:00:00Z')).written, true);
  const payload = await new Goals(env.state, jobs, { now: () => new Date('2026-11-12T10:00:00.000Z') }).compute({ workspace: 'app' });
  const week = payload.weeks.find((entry) => entry.completed > 0)!;
  assert.deepEqual(week.recorded_linked_bugs, { known: 2, merge_time_known: 1, link_gaps: 0, maturity: 'immature' });
});

test('stored links: a selector is a ticket or a merge request\'s normalized URL, the key a canonical one or null, a URL selector\'s key the link\'s; any other entry makes the file malformed', () => {
  const entry = (selector: string, mrKey: string | null): Record<string, unknown> => ({
    bug_id: 'jira:1', reported_at: '2026-11-10T10:00:00Z', selector, created_at: '2026-11-01T10:00:00.000Z', landed_at: '2026-11-02T10:00:00.000Z', mr_key: mrKey,
  });
  const valid = (...links: Array<Record<string, unknown>>): boolean => bugLinksFile({ version: 1, links }) !== undefined;
  const gh = 'github:github.com/acme/app#3';
  const lab = 'gitlab:gitlab.example:8443/Group/My App#7';
  const loopback = 'gitlab:127.0.0.1:4100/group/app#2';
  assert.equal(valid(entry('A-1', gh), entry('A-1', null), entry('a.b_c-9', lab), entry('A-1', loopback)), true);
  assert.equal(valid(entry('https://github.com/acme/app/pull/3', gh)), true);
  assert.equal(valid(entry('https://gitlab.example:8443/Group/My%20App/-/merge_requests/7', lab)), true);
  assert.equal(valid(entry('http://127.0.0.1:4100/group/app/-/merge_requests/2', loopback)), true);
  assert.equal(valid(entry(`https://github.com/acme/app/pull/${Number.MAX_SAFE_INTEGER}`, `github:github.com/acme/app#${Number.MAX_SAFE_INTEGER}`)), true);
  assert.equal(valid(), true);
  // Selectors that are neither a ticket nor a normalized URL, or a URL of another merge request
  // than the link's key (or of none).
  for (const selector of ['', 'not a valid selector!', '-A', `A${'1'.repeat(64)}`, 'A/1', 'https://GitHub.com/Acme/App/pull/3', 'https://github.com/acme/app/pull/3/',
    'https://github.com/acme/app/pull/3?tab=files', 'https://github.com/acme/app/pull/4', 'https://example.com/acme/app/pull/3', 'https://gitlab.example:8443/Group/My App/-/merge_requests/7']) {
    assert.equal(valid(entry(selector, gh)), false, selector);
  }
  assert.equal(valid(entry('https://github.com/acme/app/pull/3', null)), false);
  // Keys that are no canonical key.
  for (const key of ['invalid', '', 'github:github.com/Acme/App#3', 'github:github.com/acme/app#0', 'github:github.com/acme/app#03', `github:github.com/acme/app#${Number.MAX_SAFE_INTEGER}0`,
    'github:github.com/acme/app/x#3', 'github:example.com/acme/app#3', 'github:github.com:8443/acme/app#3', 'gitlab:gitlab.example/app#3', 'gitlab:gitlab.example/group/../app#3',
    'gitlab:gitlab.example/group/-/app#3', 'gitlab:GitLab.Example/group/app#3', 'gitlab:gitlab.example:443/group/app#3', 'bitbucket:bitbucket.org/acme/app#3', 'gitlab:gitlab.example/group//app#3']) {
    assert.equal(valid(entry('A-1', key)), false, key);
  }
  for (const key of [1, true, {}, ['github:github.com/acme/app#3']]) {
    assert.equal(valid({ ...entry('A-1', null), mr_key: key }), false, JSON.stringify(key));
  }
  // One bad entry among good ones: the whole file.
  assert.equal(valid(entry('A-1', gh), entry('not a valid selector!', gh)), false);
  assert.equal(valid(entry('A-1', gh), entry('A-1', 'invalid')), false);
});
