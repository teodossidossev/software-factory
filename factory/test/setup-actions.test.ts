// Archive, restore and delete of a ticket (SF-027): the files move or go, a live job refuses, a
// finished job leaves the Jobs list through the lock's retireFinished; the HTTP routes with the
// action checks; the archived Task's drawer with Restore and Delete… and the delete confirmation.
import assert from 'node:assert/strict';
import fsPromises, { mkdir, readdir, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import { FactoryError } from '../src/errors.js';
import { type Job, JobStore } from '../src/jobs.js';
import { saveRegistry } from '../src/registry.js';
import { Setup } from '../src/setup.js';
import { act, fakeActions, fakeSetup, fetchRaw, openStream, type Reply, served, ticketRow, workspaceRow } from './support/dashboard-client.js';
import { withDashboard } from './support/dashboard-state.js';
import { loadPage } from './support/fake-dom.js';
import { newEnv, newRepo, putTask, temp } from './support/harness.js';

const job = (ticket: string, state: Job['state']): Job => ({
  workspace: 'app', ticket, branch: `${ticket}-x`, base: 'main', continues: null, builds_on: null, builds_on_commit: null,base_commit: null, target_commit: null, worktree: null, prepared_commit: null,
  mr_attempts: 0, mr_conflict_turn: false, fixes: 0, gate_fixes: 0, gate_tokens: 0, state, iteration: 0, session_id: null, mr: null, created_at: '2026-11-01T10:00:00.000Z', updated_at: '2026-11-01T10:00:00.000Z',
});

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

test('setup: archive moves the Task file and the MR text, restore brings them back, delete removes them; a live job refuses; a finished job is retired', async () => {
  const env = await newEnv('ticket-actions');
  const repo = await newRepo(env, 'ticket-actions-repo', false);
  const jobs = new JobStore(env.state);
  const retired: string[] = [];
  // An immediate lock whose scope archives the job record; test/ticket-retirement.test.ts runs
  // the real Execution lock and retirement.
  const setup = new Setup({
    configDir: env.config, jobs,
    exclusive: (work) => work({
      retireFinished: async (workspace, ticket) => {
        retired.push(`${workspace}/${ticket}`);
        const { branch } = (await jobs.read(workspace, ticket))!;
        return { archived: `jobs/${workspace}/${await jobs.archive(workspace, ticket)}`, branch };
      },
    }),
  });
  const dir = join(repo, '.software-factory');
  await putTask(env, repo, 'T-1', 'One');
  await putTask(env, repo, 'T-2', 'Two');
  await writeFile(join(dir, 'T-1.mr.md'), 'feat(T-1): One\n');
  await jobs.write(job('T-1', 'pushed'));
  await jobs.write(job('T-2', 'working'));

  // A live job refuses every action.
  for (const action of ['archiveTicket', 'deleteTicket', 'restoreTicket'] as const) {
    await assert.rejects(setup[action]('app', 'T-2'), (error: unknown) => error instanceof FactoryError && error.code === 'job_active', action);
  }
  // Archive: both files move; the pushed job is retired.
  const archived = await setup.archiveTicket('app', 'T-1');
  assert.deepEqual({ ...archived, retired: undefined }, { workspace: 'app', ticket: 'T-1', path: '.software-factory/archive/T-1.md', jobArchived: true, retired: undefined });
  assert.equal(archived.retired?.branch, 'T-1-x');
  assert.deepEqual((await readdir(join(dir, 'archive'))).sort(), ['T-1.md', 'T-1.mr.md']);
  assert.equal(await exists(join(dir, 'T-1.md')), false);
  assert.deepEqual(retired, ['app/T-1']);
  assert.equal(await jobs.read('app', 'T-1'), undefined);
  assert.deepEqual((await setup.tickets()).map((row) => row.ticket), []);
  assert.deepEqual(await setup.archivedTickets(), [{ workspace: 'app', ticket: 'T-1', title: 'One' }]);
  await assert.rejects(setup.archiveTicket('app', 'T-1'), { code: 'task_not_found' });

  // Restore: back, with its MR text; a second restore is refused once a Task file exists.
  assert.deepEqual(await setup.restoreTicket('app', 'T-1'), { workspace: 'app', ticket: 'T-1', path: '.software-factory/T-1.md' });
  assert.equal(await readFile(join(dir, 'T-1.mr.md'), 'utf8'), 'feat(T-1): One\n');
  assert.deepEqual(await setup.archivedTickets(), []);
  await setup.archiveTicket('app', 'T-1');
  await putTask(env, repo, 'T-1', 'One again');
  await assert.rejects(setup.restoreTicket('app', 'T-1'), { code: 'ticket_exists' });

  // Delete: the active and the archived copies go; no job, nothing retired.
  const deleted = await setup.deleteTicket('app', 'T-1');
  assert.deepEqual(deleted.deleted.sort(), ['.software-factory/T-1.md', '.software-factory/archive/T-1.md', '.software-factory/archive/T-1.mr.md']);
  assert.equal(deleted.jobArchived, false);
  assert.equal(await exists(join(dir, 'T-1.md')), false);
  await assert.rejects(setup.deleteTicket('app', 'T-1'), { code: 'task_not_found' });
  await assert.rejects(setup.archiveTicket('app', '../x'), { code: 'invalid_ticket' });
  assert.deepEqual(retired, ['app/T-1']);
});

const error = (reply: Reply): { status: number; code: string } => ({ status: reply.status, code: JSON.parse(reply.body).error.code });

test('setup: a .software-factory/archive, then a .software-factory, linked out of the checkout: Delete, Archive and Restore refuse with forbidden_path and leave the outside folder; the listings leave it out, another workspace\'s stay; no title, no archived text', async () => {
  const env = await newEnv('ticket-actions-linked');
  const repo = await newRepo(env, 'ticket-actions-linked-repo', false);
  const other = await newRepo(env, 'ticket-actions-linked-other', false);
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo }, other: { read_checkout: other, work_checkout: other } } }, env.config);
  const jobs = new JobStore(env.state);
  const setup = new Setup({ configDir: env.config, jobs, exclusive: (work) => work({ retireFinished: () => Promise.reject(new Error('no job to retire')) }) });
  const part = (ticket: string, n: number, partOf: string): string => `---\nticket: ${ticket}\ntitle: Part ${ticket}\nbase: main\npart_of: ${partOf}\nslice: ${n}/2\n---\n\n# ${ticket}\n\nChange it.\n`;
  // app: an active part P-1 in its real .software-factory, the archived part P-2 (with its images'
  // folder) in a folder outside the checkout that .software-factory/archive links to.
  const outside = join(temp, 'ticket-actions-linked-outside');
  await mkdir(join(outside, 'P-2'), { recursive: true });
  await writeFile(join(outside, 'P-2.md'), part('P-2', 2, 'C-1'));
  await writeFile(join(outside, 'P-2', 'shot.png'), 'png');
  await mkdir(join(repo, '.software-factory'));
  await writeFile(join(repo, '.software-factory', 'P-1.md'), part('P-1', 1, 'C-1'));
  await symlink(outside, join(repo, '.software-factory', 'archive'));
  // other: the same chain with both folders real.
  await mkdir(join(other, '.software-factory', 'archive'), { recursive: true });
  await writeFile(join(other, '.software-factory', 'Q-1.md'), part('Q-1', 1, 'C-2'));
  await writeFile(join(other, '.software-factory', 'archive', 'Q-2.md'), part('Q-2', 2, 'C-2'));
  const outsideFiles = async (): Promise<string[]> => (await readdir(outside, { recursive: true })).sort();
  const before = await outsideFiles();

  const forbidden = (error: unknown): boolean => error instanceof FactoryError && error.code === 'forbidden_path';
  await assert.rejects(setup.archiveTicket('app', 'P-1'), forbidden);
  await assert.rejects(setup.restoreTicket('app', 'P-2'), forbidden);
  await assert.rejects(setup.deleteTicket('app', 'P-2'), forbidden);
  assert.deepEqual(await outsideFiles(), before);
  assert.ok(await exists(join(repo, '.software-factory', 'P-1.md')));
  // The active folder is real: P-1 is listed; the linked archive's P-2 is left out, other's Q-2 is in.
  assert.deepEqual((await setup.tickets()).map((row) => `${row.workspace}/${row.ticket}`), ['app/P-1', 'other/Q-1']);
  assert.deepEqual((await setup.chains()).map((row) => [row.workspace, row.ticket, row.parts.map((each) => each.ticket)]), [['app', 'C-1', ['P-1']], ['other', 'C-2', ['Q-1', 'Q-2']]]);
  assert.deepEqual(await setup.archivedTickets(), [{ workspace: 'other', ticket: 'Q-2', title: 'Part Q-2' }]);
  assert.equal(await setup.taskTitle('app', 'P-2'), null);
  assert.equal(await setup.taskTitle('app', 'P-1'), 'Part P-1');
  assert.equal(await setup.taskTitle('other', 'Q-2'), 'Part Q-2');
  await assert.rejects(setup.taskText('app', 'P-2', true), forbidden);

  // .software-factory itself a link to a folder outside, with an active P-3 and an archived P-4.
  const outsideDir = join(temp, 'ticket-actions-linked-dir');
  await mkdir(join(outsideDir, 'archive'), { recursive: true });
  await writeFile(join(outsideDir, 'P-3.md'), part('P-3', 1, 'C-3'));
  await writeFile(join(outsideDir, 'archive', 'P-4.md'), part('P-4', 2, 'C-3'));
  await rm(join(repo, '.software-factory'), { recursive: true });
  await symlink(outsideDir, join(repo, '.software-factory'));
  const dirBefore = (await readdir(outsideDir, { recursive: true })).sort();
  await assert.rejects(setup.archiveTicket('app', 'P-3'), forbidden);
  await assert.rejects(setup.restoreTicket('app', 'P-4'), forbidden);
  await assert.rejects(setup.deleteTicket('app', 'P-3'), forbidden);
  await assert.rejects(setup.deleteTicket('app', 'P-4'), forbidden);
  assert.deepEqual((await readdir(outsideDir, { recursive: true })).sort(), dirBefore);
  assert.deepEqual((await setup.tickets()).map((row) => `${row.workspace}/${row.ticket}`), ['other/Q-1']);
  assert.deepEqual((await setup.chains()).map((row) => row.workspace), ['other']);
  assert.deepEqual(await setup.archivedTickets(), [{ workspace: 'other', ticket: 'Q-2', title: 'Part Q-2' }]);
  assert.equal(await setup.taskTitle('app', 'P-3'), null);
  assert.equal(await setup.taskTitle('app', 'P-4'), null);
  await assert.rejects(setup.taskText('app', 'P-3'), forbidden);
  await assert.rejects(setup.taskText('app', 'P-4', true), forbidden);
});

// Two workspaces with an archive each and a Setup whose lock runs held first, once.
async function archives(name: string): Promise<{ setup: Setup; jobs: JobStore; state: string; app: string; web: string; held: { work: (() => Promise<unknown>) | undefined }; retired: string[] }> {
  const env = await newEnv(name);
  const [app, web] = [await newRepo(env, `${name}-app`, false), await newRepo(env, `${name}-web`, false)];
  await saveRegistry({ workspaces: { app: { read_checkout: app, work_checkout: app }, web: { read_checkout: web, work_checkout: web } } }, env.config);
  const jobs = new JobStore(env.state);
  const retired: string[] = [];
  const held: { work: (() => Promise<unknown>) | undefined } = { work: undefined };
  const setup = new Setup({
    configDir: env.config, jobs,
    exclusive: async (work) => {
      const { work: first } = held;
      held.work = undefined;
      await first?.();
      return work({
        retireFinished: async (workspace, ticket) => {
          retired.push(`${workspace}/${ticket}`);
          return { archived: `jobs/${workspace}/${await jobs.archive(workspace, ticket)}`, branch: `${ticket}-x` };
        },
      });
    },
  });
  return { setup, jobs, state: env.state, app: join(app, '.software-factory'), web: join(web, '.software-factory'), held, retired };
}

const taskText = (ticket: string, title: string): string => `---\nticket: ${ticket}\ntitle: ${title}\nbase: main\n---\n\n# ${ticket}\n`;

// Writes files with their folders, by their path in a .software-factory folder.
async function put(dir: string, files: Readonly<Record<string, string>>): Promise<void> {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(dir, path, '..'), { recursive: true });
    await writeFile(join(dir, path), text);
  }
}

const filesOf = async (dir: string): Promise<string[]> => (await readdir(dir, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name).slice(dir.length + 1)).sort();

test('setup: deleteArchivedTicket deletes the plan, its MR text and its images in the archive with the saved request, retires its finished job, and leaves the MR text and the images outside the archive', async () => {
  const w = await archives('delete-archived');
  await put(w.app, {
    'archive/T-1.md': taskText('T-1', 'One'), 'archive/T-1.mr.md': 'feat(T-1): One\n', 'archive/T-1/1.png': 'png', 'archive/T-2.md': taskText('T-2', 'Two'), 'T-1.mr.md': 'kept\n', 'T-1/2.png': 'kept',
  });
  await put(join(w.state, 'requests', 'app'), { 'T-1.md': 'words', 'T-1.owner': 'chatgpt', 'T-2.md': 'words' });
  await w.jobs.write(job('T-1', 'pushed'));
  assert.deepEqual(await w.setup.deleteArchivedTicket('app', 'T-1'), {
    workspace: 'app', ticket: 'T-1', deleted: ['T-1.md', 'T-1.mr.md', 'T-1/'].map((path) => `.software-factory/archive/${path}`), jobArchived: true,
  });
  assert.deepEqual(await filesOf(w.app), ['T-1.mr.md', 'T-1/2.png', 'archive/T-2.md']);
  assert.equal(await exists(join(w.app, 'archive', 'T-1')), false);
  assert.deepEqual([await readdir(join(w.state, 'requests', 'app')), w.retired], [['T-2.md'], ['app/T-1']]);
  await assert.rejects(w.setup.deleteArchivedTicket('app', 'T-1'), { code: 'task_not_found' });
});

test('setup: deleteArchivedTicket refuses and changes nothing while a plan of this number stands outside the archive, also one restored before its turn, or anything else at that path, or when the path cannot be looked at; without a plan in the archive, or for an MR text, it is task_not_found', async () => {
  const w = await archives('delete-archived-refused');
  const both = { 'T-1.md': taskText('T-1', 'Active'), 'T-1.mr.md': 'active\n', 'T-1/1.png': 'active', 'archive/T-1.md': taskText('T-1', 'Old'), 'archive/T-1.mr.md': 'old\n', 'archive/T-1/1.png': 'old' };
  await put(w.app, { ...both, 'archive/T-2.md': taskText('T-2', 'Two'), 'archive/T-2/1.png': 'png', 'archive/T-3.md': taskText('T-3', 'Three') });
  await put(join(w.state, 'requests', 'app'), { 'T-1.md': 'words', 'T-2.md': 'words', 'T-3.md': 'words' });
  await w.jobs.write(job('T-1', 'pushed'));
  await w.jobs.write(job('T-3', 'pushed'));
  let before = await filesOf(w.app);
  const refused = async (ticket: string, code: string): Promise<void> => {
    await assert.rejects(w.setup.deleteArchivedTicket('app', ticket), { code }, ticket);
    assert.deepEqual([await filesOf(w.app), w.retired, (await readdir(join(w.state, 'requests', 'app'))).sort()], [before, [], ['T-1.md', 'T-2.md', 'T-3.md']], ticket);
  };

  await refused('T-1', 'ticket_exists');
  assert.deepEqual([await readFile(join(w.app, 'T-1.md'), 'utf8'), await readFile(join(w.app, 'T-1', '1.png'), 'utf8')], [both['T-1.md'], 'active']);

  // Restored after the request came, before it has the lock.
  w.held.work = async () => {
    await rename(join(w.app, 'archive', 'T-2.md'), join(w.app, 'T-2.md'));
    await rename(join(w.app, 'archive', 'T-2'), join(w.app, 'T-2'));
    before = await filesOf(w.app);
  };
  await refused('T-2', 'ticket_exists');
  assert.ok(before.includes('T-2.md') && before.includes('T-2/1.png'));

  // A folder, then a link to nowhere, at the path of the active plan.
  await mkdir(join(w.app, 'T-3.md'));
  await refused('T-3', 'ticket_exists');
  await rm(join(w.app, 'T-3.md'), { recursive: true });
  await symlink(join(w.app, 'nowhere'), join(w.app, 'T-3.md'));
  await refused('T-3', 'ticket_exists');
  await rm(join(w.app, 'T-3.md'));

  // The path cannot be looked at.
  const { lstat } = fsPromises;
  const failing = mock.method(fsPromises, 'lstat', (path: string, ...rest: []) => (String(path) === join(w.app, 'T-3.md') ? Promise.reject(Object.assign(new Error('EIO: i/o error'), { code: 'EIO' })) : lstat(path, ...rest)));
  syncBuiltinESMExports();
  try {
    await refused('T-3', 'EIO');
  } finally {
    failing.mock.restore();
    syncBuiltinESMExports();
  }

  // No plan in the archive, a folder in its place, and an MR text, with and without an active one.
  await refused('T-9', 'task_not_found');
  await mkdir(join(w.app, 'archive', 'T-8.md'));
  await refused('T-8', 'task_not_found');
  await refused('T-1.mr', 'task_not_found');
  await rm(join(w.app, 'T-1.mr.md'));
  before = await filesOf(w.app);
  await refused('T-1.mr', 'task_not_found');
  assert.equal(await readFile(join(w.app, 'archive', 'T-1.mr.md'), 'utf8'), 'old\n');

  // The way is free: the finished job is retired with the plan.
  assert.equal((await w.setup.deleteArchivedTicket('app', 'T-3')).jobArchived, true);
  assert.deepEqual(w.retired, ['app/T-3']);
});

test('setup: searchArchivedTickets reads the archive of one workspace or of all: a missing one is empty, a workspace that cannot be used has none, and an invalid one fails the search there and in all until it is repaired, while the live listing skips it', async () => {
  const w = await archives('search-archived');
  const [one, two] = [{ workspace: 'app', ticket: 'A-1', title: 'App one' }, { workspace: 'web', ticket: 'W-1', title: 'Web one' }];
  await put(w.web, { 'archive/W-1.md': taskText('W-1', 'Web one'), 'archive/W-1.mr.md': 'feat(W-1): One\n' });
  assert.deepEqual([await w.setup.searchArchivedTickets('app'), await w.setup.searchArchivedTickets('web'), await w.setup.searchArchivedTickets(null)], [[], [two], [two]]);

  // A file stands where the folder belongs.
  await put(w.app, { archive: 'no folder' });
  for (const only of ['app', null]) {
    await assert.rejects(w.setup.searchArchivedTickets(only), { code: 'forbidden_path' }, String(only));
  }
  assert.deepEqual([await w.setup.searchArchivedTickets('web'), await w.setup.archivedTickets()], [[two], [two]]);
  await rm(join(w.app, 'archive'));
  await put(w.app, { 'archive/A-1.md': taskText('A-1', 'App one') });
  assert.deepEqual([await w.setup.searchArchivedTickets('app'), await w.setup.searchArchivedTickets(null)], [[one], [one, two]]);

  // A checkout that is gone.
  await rm(join(w.app, '..'), { recursive: true });
  assert.deepEqual([await w.setup.searchArchivedTickets('app'), await w.setup.searchArchivedTickets('web'), await w.setup.searchArchivedTickets(null)], [[], [two], [two]]);
});

test('dashboard: the ticket action routes are POST only with the action checks, dispatch exactly, map the errors and refresh the jobs and tickets of every page', async () => {
  const setup = fakeSetup([workspaceRow('app')], [ticketRow('app', 'T-5')], [{ workspace: 'app', ticket: 'T-4', title: 'Old' }]);
  await withDashboard('dash-ticket-actions', fakeActions(), async (dashboard) => {
    const base = dashboard.url;
    const port = Number(base.port);
    assert.deepEqual(JSON.parse((await fetchRaw(new URL('api/tickets', base))).body).archived, [{ workspace: 'app', ticket: 'T-4', title: 'Old' }]);
    for (const action of ['archive', 'restore', 'delete']) {
      const path = `api/tickets/app/T-5/${action}`;
      for (const method of ['GET', 'HEAD', 'PUT']) {
        const reply = await act(base, path, {}, { method });
        assert.deepEqual([reply.status, reply.headers.allow], [405, 'POST'], `${method} ${action}`);
      }
      assert.deepEqual(error(await act(base, path, {}, { headers: { origin: `http://localhost:${port}` } })), { status: 403, code: 'invalid_origin' });
      assert.deepEqual(error(await act(base, path, undefined, { body: '{"x":1}' })), { status: 400, code: 'invalid_body' });
      assert.equal((await act(base, `api/tickets/App/T-5/${action}`, {})).status, 404);
    }
    assert.equal((await act(base, 'api/tickets/app/T-5/other', {})).status, 405);
    assert.deepEqual(setup.calls, []);

    const stream = await openStream(new URL('api/stream', base));
    await stream.next('tickets');
    assert.equal(JSON.parse((await act(base, 'api/tickets/app/T-5/archive', {})).body).result.path, '.software-factory/archive/T-5.md');
    await stream.next('jobs');
    await stream.next('tickets');
    assert.equal((await act(base, 'api/tickets/app/T-4/restore', {})).status, 200);
    await stream.next('tickets');
    assert.equal((await act(base, 'api/tickets/app/T-4/delete', {})).status, 200);
    await stream.next('jobs');
    assert.deepEqual(setup.calls, [['archiveTicket', 'app', 'T-5'], ['restoreTicket', 'app', 'T-4'], ['deleteArchivedTicket', 'app', 'T-4']]);
    for (const [code, status] of [['job_active', 409], ['task_not_found', 404], ['ticket_exists', 409]] as const) {
      setup.answer = new FactoryError(code, `The ${code} message.`);
      assert.deepEqual(error(await act(base, 'api/tickets/app/T-5/delete', {})), { status, code });
    }
    stream.close();
  }, setup);
});

test('dashboard (SF-103): workspace-edit and digest-settings are POST only with strict bodies, dispatch exactly, map the errors and refresh the setup', async () => {
  const setup = fakeSetup([workspaceRow('app')]);
  await withDashboard('dash-workspace-edit', fakeActions(), async (dashboard) => {
    const base = dashboard.url;
    const edit = { path: '/srv/app', description: 'The backend.', app: 'shop', handoff: 'default', color: 'auto', digest: { track: true, my_work: false } };
    for (const path of ['api/workspaces/app/edit', 'api/digest-settings']) {
      for (const method of ['GET', 'PUT']) {
        const reply = await act(base, path, {}, { method });
        assert.deepEqual([reply.status, reply.headers.allow], [405, 'POST'], `${method} ${path}`);
      }
      assert.deepEqual(error(await act(base, path, {}, { headers: { origin: `http://localhost:${base.port}` } })), { status: 403, code: 'invalid_origin' });
    }
    assert.equal((await act(base, 'api/workspaces/App/edit', edit)).status, 404);
    const bad: unknown[] = [
      {}, { ...edit, name: 'other' }, { ...edit, handoff: 'on' }, { ...edit, handoff: null }, { ...edit, color: 'pink' }, { ...edit, description: 1 }, { ...edit, path: null },
      { ...edit, digest: { track: true } }, { ...edit, digest: { track: true, my_work: false, extra: 1 } }, { ...edit, work_checkout: '/x' }, [],
    ];
    for (const body of bad) {
      assert.deepEqual(error(await act(base, 'api/workspaces/app/edit', body)), { status: 400, code: 'invalid_body' }, JSON.stringify(body));
    }
    for (const body of [
      {}, { at: '08:00' }, { at: '08:00', weekdays_only: true }, { times: ['08:00'], weekdays_only: 'yes', language: 'English' }, { times: ['08:00'], weekdays_only: true, language: 'English', model: 'opus' },
      { times: '08:00' }, { times: [8] }, { times: null }, [],
    ]) {
      assert.deepEqual(error(await act(base, 'api/digest-settings', body)), { status: 400, code: 'invalid_body' }, JSON.stringify(body));
    }
    assert.deepEqual(setup.calls, []);

    const stream = await openStream(new URL('api/stream', base));
    const first = await stream.next('workspaces');
    assert.deepEqual([first.handoff_default, first.digest], ['checkout', { times: ['08:00'], weekdays_only: true, language: 'English' }]);
    const edited = JSON.parse((await act(base, 'api/workspaces/app/edit', edit)).body).result;
    assert.deepEqual([edited.app, edited.description, edited.digest], ['shop', 'The backend.', { track: true, my_work: false }]);
    assert.deepEqual(setup.calls.at(-1), ['editWorkspace', 'app', edit]);
    await stream.next('workspaces');
    const settings = { times: ['07:30', '12:00'], weekdays_only: false, language: 'Deutsch' };
    assert.deepEqual(JSON.parse((await act(base, 'api/digest-settings', settings)).body).result, settings);
    assert.deepEqual(setup.calls.at(-1), ['saveDigestSettings', settings]);
    await stream.next('workspaces');
    // Only times: it reaches saveDigestSettings as given.
    const times = { times: ['07:30', '12:00'] };
    assert.deepEqual(JSON.parse((await act(base, 'api/digest-settings', times)).body).result, { times: ['07:30', '12:00'], weekdays_only: true, language: 'English' });
    assert.deepEqual(setup.calls.at(-1), ['saveDigestSettings', times]);
    await stream.next('workspaces');
    for (const [code, status] of [['workspace_busy', 409], ['workspace_invalid', 400], ['workspace_not_found', 404]] as const) {
      setup.answer = new FactoryError(code, `The ${code} message.`);
      assert.deepEqual(error(await act(base, 'api/workspaces/app/edit', edit)), { status, code });
    }
    setup.answer = new FactoryError('invalid_digest_settings', 'The time must be HH:MM.');
    assert.deepEqual(error(await act(base, 'api/digest-settings', settings)), { status: 400, code: 'invalid_digest_settings' });
    stream.close();
  }, setup);
});

test('client: an archived Task opens in the drawer from the search with Restore and Delete… (delete asks first); an open job that leaves the board closes its page', async () => {
  const STATIC_DIR = new URL('../../static/', import.meta.url);
  // A failed job: its ticket is in the Queue (a pushed one is only on Done, SF-057).
  const finished = {
    workspace: 'app', ticket: 'T-1', branch: 'T-1-x', base: 'main', state: 'failed', iteration: 1, mr_attempts: 1, updated_at: '2026-11-01T10:05:00.000Z',
    created_at: '2026-11-01T10:00:00.000Z', error: null, worktree: null, prepared_commit: 'a'.repeat(40), files: 0, undeclared: 0, deleted: 0,
  };
  const page = await loadPage(STATIC_DIR, (path) => (path === 'api/jobs' ? { jobs: [finished] } : path === 'api/jobs/app/T-1' ? { job: finished, iterations: [], mr: false, history: [] } : undefined));
  page.location.hash = '#app/T-1';
  page.document.dispatch('DOMContentLoaded');
  await page.flush();
  const stream = page.streams.at(-1)!;
  stream.emit('open');
  stream.emit('jobs', { jobs: [finished] });
  stream.emit('workspaces', { workspaces: [workspaceRow('app')] });
  // With the run queue (SF-071): T-1 is not queued, below "Not queued".
  const queue = { max_running: 3, running: 0, held: false, hold_reason: null, next: null };
  stream.emit('tickets', {
    tickets: [{ ...ticketRow('app', 'T-1', 'One', false, 'failed'), conversation: { message: 'm', url: 'https://chatgpt.com/?q=m' }, queue_position: null, queue_error: null }],
    archived: [{ workspace: 'app', ticket: 'T-0', title: 'Zero' }], queue,
  });
  await page.flush();
  const posts = (): typeof page.requests => page.requests.filter((request) => request.method === 'POST');
  // The board: a search for T-0 finds it in the archive (GET api/landings); its row opens the Task.
  page.$('drawer-close').click();
  page.location.hash = '#board?q=T-0';
  page.window.dispatch('hashchange');
  await page.flush();
  const search = page.requests.find((request) => request.method === 'GET' && request.path.startsWith('api/landings?'));
  assert.equal(search?.path, 'api/landings?ws=&q=T-0');
  search!.respond(200, { landings: [], archived: [{ workspace: 'app', ticket: 'T-0', title: 'Zero' }] });
  await page.flush();
  page.$('list-landed').all().find((element) => element.tagName === 'BUTTON' && element.dataset.group === 'landed:archive')!.click();
  const row = page.$('list-landed').all().find((element) => element.dataset.task === 'app/T-0')!;
  row.click();
  await page.flush();
  assert.deepEqual([page.$('drawer').hidden, page.$('task-actions').hidden, page.$('drawer-title').textContent], [false, false, 'T-0 · Zero']);
  // Delete… asks first; Cancel sends nothing.
  page.$('task-delete').click();
  assert.equal(page.$('ticket-confirm').hidden, false);
  assert.equal(page.$('ticket-confirm-title').textContent, 'Delete app/T-0?');
  assert.match(page.$('ticket-confirm-text').textContent, /from the archive\. Cannot be undone/);
  page.$('ticket-cancel').click();
  assert.equal(posts().length, 0);
  // Restore: one request.
  page.$('task-restore').click();
  await page.flush();
  assert.deepEqual([posts().length, posts()[0]!.path, posts()[0]!.body], [1, 'api/tickets/app/T-0/restore', '{}']);
  posts()[0]!.respond(200, { ok: true, result: { workspace: 'app', ticket: 'T-0', path: '.software-factory/T-0.md' } });
  await page.flush();
  assert.equal(page.$('drawer').hidden, true);
  // The open job leaves the board: its page closes, the board shows, and the stream follows no job.
  page.location.hash = '#app/T-1';
  page.window.dispatch('hashchange');
  await page.flush();
  page.streams.at(-1)!.emit('job', { job: finished, iterations: [], mr: false, history: [] });
  assert.deepEqual([page.$('job').hidden, page.$('scrStream').hidden], [false, false]);
  page.streams.at(-1)!.emit('jobs', { jobs: [] });
  await page.flush();
  assert.deepEqual([page.$('job').hidden, page.$('board').hidden], [true, false]);
  assert.equal(page.$('drawer').hidden, true);
  assert.doesNotMatch(page.streams.at(-1)!.url, /job=/);
});

test('dashboard: a finished job is archived from its card; a live one is refused; the page shows Archive only for a finished job', async () => {
  const actions = fakeActions({ archived: 'jobs/app/T-0.20261103T100000Z', branch: 'T-0-old' });
  await withDashboard('dash-archive-job', actions, async (dashboard) => {
    const base = dashboard.url;
    // T-0 is failed in the fixture, T-1 awaiting_review. The terminal guard is the Execution's
    // archiveFinished (never reset); its refusal reaches the page as 409 invalid_state.
    const done = await act(base, 'api/jobs/app/T-0/archive', {});
    assert.equal(done.status, 200, done.body);
    assert.deepEqual(actions.calls, [['archiveFinished', 'app', 'T-0']]);
    actions.answer = new FactoryError('invalid_state', 'Only a finished job can be archived; the job is awaiting_review. Abort it first.');
    assert.deepEqual(error(await act(base, 'api/jobs/app/T-1/archive', {})), { status: 409, code: 'invalid_state' });
    assert.deepEqual(error(await act(base, 'api/jobs/app/T-0/archive', undefined, { body: '{"x":1}' })), { status: 400, code: 'invalid_body' });
    assert.equal((await act(base, 'api/jobs/app/T-0/archive', {}, { method: 'GET' })).status, 405);
    assert.deepEqual(actions.calls, [['archiveFinished', 'app', 'T-0'], ['archiveFinished', 'app', 'T-1']]);
  });

  const STATIC_DIR = new URL('../../static/', import.meta.url);
  // The job as the server sends it, with its actions (SF-129).
  const shape = (state: string) => served({
    workspace: 'app', ticket: 'T-1', branch: 'T-1-x', base: 'main', state, iteration: 0, mr_attempts: 0, updated_at: '2026-11-01T10:05:00.000Z',
    created_at: '2026-11-01T10:00:00.000Z', error: null, worktree: null, prepared_commit: null, files: 0, undeclared: 0, deleted: 0,
  });
  const page = await loadPage(STATIC_DIR, (path) => (path === 'api/jobs' ? { jobs: [shape('aborted')] } : path === 'api/jobs/app/T-1' ? { job: shape('aborted'), iterations: [], mr: false, history: [] } : undefined));
  page.location.hash = '#app/T-1';
  page.document.dispatch('DOMContentLoaded');
  await page.flush();
  const stream = page.streams.at(-1)!;
  stream.emit('job', { job: shape('aborted'), iterations: [], mr: false, history: [] });
  // A finished job: the header's Job ▾ holds Restart… and Archive…, no Approve or Stop…; the composer
  // has none of them. Archive asks first.
  const shown = (id: string): boolean => page.document.getElementById(id) !== null;
  assert.deepEqual([shown('job-archive'), shown('approve-button'), shown('job-abort')], [true, false, false]);
  assert.deepEqual(page.$('jhead').querySelectorAll('.job-menu [role="menuitem"]').map((item) => item.textContent), ['Restart…', 'Archive…']);
  assert.deepEqual(page.$('acts').children.map((button) => button.textContent), []);
  page.$('job-archive').click();
  await page.flush();
  assert.deepEqual([page.$('confirm').hidden, page.$('confirm-title').textContent, page.$('confirm-ok').textContent], [false, 'Archive app/T-1?', 'Archive']);
  assert.equal(page.requests.filter((request) => request.method === 'POST').length, 0);
  page.$('confirm-ok').click();
  await page.flush();
  const post = page.requests.filter((request) => request.method === 'POST');
  assert.deepEqual([post.length, post[0]!.path, post[0]!.body], [1, 'api/jobs/app/T-1/archive', '{}']);
  post[0]!.respond(200, { ok: true, result: { archived: 'jobs/app/T-1.20261103T100000Z', branch: 'T-1-x' } });
  await page.flush();
  assert.equal(page.$('action-status').textContent, 'Archived: the ticket left the board (its history is in jobs/app/T-1.20261103T100000Z); the branch T-1-x is untouched.');
  // A live job: Job ▾ offers Stop…, not Archive.
  stream.emit('jobs', { jobs: [shape('working')] });
  stream.emit('job', { job: shape('working'), iterations: [], mr: false, history: [] });
  assert.deepEqual([shown('job-archive'), shown('job-abort')], [false, true]);
});
