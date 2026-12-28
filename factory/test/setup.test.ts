// The start screen's server side (src/setup.ts) against throwaway repositories: the workspace
// list with live jobs and problems, add with the CLI's rules, remove and its guard, the ticket
// list (drafts, finished jobs, skipped files) and the ticket draft (exact content, the base from
// origin/HEAD, refusals); the lists' caches (Task files and merged_on_target read again only when
// they changed, each workspace verified once per tickets payload) and JobStore.list's archive skip.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFile, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../src/config.js';
import { conversationUrl, ticketConversation } from '../src/conversation.js';
import { ticketsPayload } from '../src/dashboard-payloads.js';
import { targetMarks } from '../src/digest-jobs.js';
import { FactoryError } from '../src/errors.js';
import type { ExclusiveScope } from '../src/execution.js';
import { type Job, JobStore } from '../src/jobs.js';
import { readPlanningSource } from '../src/planning-source.js';
import { loadRegistry, resolveWorkspace, saveRegistry, workspaceColor } from '../src/registry.js';
import { defaultBranch, DRAFT_MARKER, DRAFT_NOTE, draftContent, isDraft, MAX_REQUEST_BYTES, MERGE_CHECK_TTL_MS, requestFile, Setup } from '../src/setup.js';
import { ticketLandedAt, ticketMerged } from '../src/setup-dependencies.js';
import { taskDisplay } from '../src/setup-display.js';
import { MAX_TASK_BYTES, parseFrontMatter, taskSha256, withTaskWriteLock, writeTask } from '../src/task-file.js';
import { skillMembers } from '../src/skills.js';
import { ticketWorkflows } from '../src/ticket-workflows.js';
import { CAP_MISSING, loadWorkflow } from '../src/workflow.js';
import { prepareWorkflowSnapshot } from '../src/workflow-snapshot.js';
import { taskWorkflow } from '../src/task-workflow.js';
import { TicketHistory } from '../src/ticket-history.js';
import { git, newEnv, newRepo, processEnv, putTask, temp } from './support/harness.js';

// These tests have no finished job to retire: a call would be a bug.
const NO_RETIREMENT: ExclusiveScope = {
  retireFinished: async () => assert.fail('no job is retired here'),
};

function setupOf(config: string, jobs: JobStore, now?: () => number, history?: TicketHistory): Setup {
  let lock: Promise<unknown> = Promise.resolve();
  return new Setup({
    configDir: config, jobs, ...(now !== undefined ? { now } : {}), ...(history !== undefined ? { history } : {}),
    exclusive: (work) => {
      const next = lock.catch(() => undefined).then(() => work(NO_RETIREMENT));
      lock = next;
      return next;
    },
  });
}

function jobOf(workspace: string, ticket: string, state: Job['state']): Job {
  return {
    workspace, ticket, branch: `${ticket}-x`, base: 'main', continues: null, builds_on: null, builds_on_commit: null,base_commit: null, target_commit: null, worktree: null, prepared_commit: null, mr_attempts: 0, mr_conflict_turn: false, fixes: 0, gate_fixes: 0, gate_tokens: 0, state,
    iteration: 0, session_id: null, mr: null, created_at: '2026-11-01T10:00:00.000Z', updated_at: '2026-11-01T10:00:00.000Z',
  };
}

async function refused(work: Promise<unknown>, code: string): Promise<string> {
  try {
    await work;
  } catch (error) {
    assert.ok(error instanceof FactoryError, String(error));
    assert.equal(error.code, code, error.message);
    return error.message;
  }
  assert.fail(`expected ${code}`);
}

test('setup: draftContent is the skeleton without the user\'s words; isDraft knows it and the older draft', () => {
  const content = draftContent('T-1', 'Do it', 'main');
  assert.equal(content, `---\nticket: T-1\ntitle: Do it\nbase: main\n---\n\n# T-1: Do it\n\n${DRAFT_MARKER}\n\n${DRAFT_NOTE}\n`);
  assert.equal(DRAFT_MARKER, '## Status: waiting for the Context owner');
  assert.equal(isDraft('---\nticket: T-1\n---\n## Status: draft\n'), true);
  assert.equal(isDraft(content), true);
  assert.equal(isDraft(content.replace(`${DRAFT_MARKER}\n\n${DRAFT_NOTE}\n`, '## Acceptance\n- done\n')), false);
  assert.equal(isDraft(`---\nticket: T-1\n---\n  ${DRAFT_MARKER}  \n`), true);
});

test('new ticket workflows isolate faults, preserve the draft selection, and refuse a stale selection before writing', async () => {
  const env = await newEnv('setup-workflow-choice');
  const repo = await newRepo(env, 'setup-workflow-repo', false);
  const setup = setupOf(env.config, new JobStore(env.state));
  const folder = join(env.config, 'workflows', 'app');
  const overlay = join(folder, '..', 'app.yaml');
  const own = (id: string, steps: string, description = ''): string => `schema_version: 1\nid: ${id}\n${description}flow:\n  id: read\n  kind: sequential\n  children:\n    - ${steps}\n`;
  const notes = '{id: like_it, action: run, shell: "./ask.sh"}\n    - {id: extra, action: run, shell: "./skip.sh", optional: true, enabled: false}';
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'notes.yaml'), own('notes', notes));
  await writeFile(join(folder, 'bad.yaml'), 'broken: [');
  await writeFile(join(folder, 'classic.yaml'), own('classic', notes));
  await writeFile(join(folder, 'missing.yaml'), own('missing', '{id: read_it, action: skill, skills: [no-such-ticket-skill]}', 'description: Reads the guide.\n'));
  const catalog = await ticketWorkflows('app', env.config);
  assert.deepEqual(catalog.map(({ id, code, default: primary, problem }) => [id, code, primary, Boolean(problem)]), [
    ['classic', true, true, false], ['bad', false, false, true], ['missing', false, false, true], ['notes', false, false, false], ['classic.yaml', false, false, true],
  ]);
  assert.equal(catalog.find(({ id }) => id === 'notes')?.description, 'Like it');
  assert.deepEqual(catalog.find(({ id }) => id === 'missing'), { id: 'missing', description: 'Reads the guide.', code: false, default: false, problem: 'This workflow names a skill that is not installed.' });
  await writeFile(overlay, 'schema_version: 1\nextends: bad\n');
  // Every row says the same then, also the file with an invalid name, which stays the last one.
  const brokenDefault = await ticketWorkflows('app', env.config);
  assert.deepEqual(brokenDefault, ['classic', 'bad', 'missing', 'notes', 'classic.yaml'].map((id) => ({
    id, description: '', code: false, default: false, problem: 'This workflow could not be loaded. Run sf workflow validate for details.',
  })));
  // A missing skill in the settings stops every job of the workspace, also one of another workflow.
  await writeFile(overlay, 'schema_version: 1\nextends: classic\nsteps:\n  fix: {skills: [no-such-ticket-skill]}\n');
  await assert.rejects(loadWorkflow('app', env.config, { label: 'Task file', workflow: 'notes', overrides: [] }, undefined, undefined, () => skillMembers()), /is not installed/);
  const unusable = await ticketWorkflows('app', env.config);
  assert.deepEqual(unusable, brokenDefault);
  await refused(setup.createTicket({ workspace: 'app', ticket: 'T-1', title: 'Choose', request: '', workflow: 'classic' }), 'ticket_workflow_changed');
  await rm(overlay);
  const draft = { workspace: 'app', ticket: 'T-1', title: 'Choose', request: 'Read this' };
  const path = (key: string) => join(repo, '.software-factory', `${key}.md`);
  await setup.createTicket({ ...draft, workflow: 'classic' });
  assert.equal(await readFile(path('T-1'), 'utf8'), draftContent('T-1', 'Choose', 'main'));

  await writeFile(overlay, 'schema_version: 1\nextends: notes\n');
  const changed = await ticketWorkflows('app', env.config);
  assert.deepEqual(changed.slice(0, 2).map(({ id, default: primary }) => [id, primary]), [['notes', true], ['classic', false]]);
  await setup.createTicket({ ...draft, ticket: 'T-2', workflow: 'classic' });
  const skeleton = await readFile(path('T-2'), 'utf8');
  assert.equal(parseFrontMatter(skeleton)?.get('workflow'), 'classic');
  // A planner that writes over the draft keeps the choice. A person's own save writes what it says.
  const written = draftContent('T-2', 'Choose', 'main').split(DRAFT_MARKER)[0]! + '## Goal\n\nRead.\n';
  await writeTask(await resolveWorkspace('app', env.config), 'T-2', written, new JobStore(env.state));
  const planned = await readFile(path('T-2'), 'utf8');
  assert.equal(parseFrontMatter(planned)?.get('workflow'), 'classic');
  await setup.saveTask('app', 'T-2', written, taskSha256(planned));
  assert.equal(await readFile(path('T-2'), 'utf8'), written);
  await setup.createTicket({ ...draft, ticket: 'T-13', workflow: 'classic' });
  await setup.saveTask('app', 'T-13', written.replaceAll('T-2', 'T-13'), taskSha256(await readFile(path('T-13'), 'utf8')));
  assert.equal(await readFile(path('T-13'), 'utf8'), written.replaceAll('T-2', 'T-13'));

  await setup.createTicket({ ...draft, ticket: 'T-3' });
  const legacy = await readFile(path('T-3'), 'utf8');
  assert.equal(legacy, draftContent('T-3', 'Choose', 'main'));
  assert.equal((await loadWorkflow('app', env.config, taskWorkflow(legacy))).workflow.id, 'notes');

  const direct = { ...draft, ticket: 'T-4', workflow: 'notes', request: 'Read the guide.\n\n- each step\n- each link', outcome: 'A list of what **no longer** works.' };
  const created = await setup.createTicket(direct);
  const complete = await readFile(path('T-4'), 'utf8');
  assert.deepEqual(created.plan, { text: complete, sha256: taskSha256(complete) });
  assert.equal(isDraft(complete), false);
  assert.equal(taskWorkflow(complete).workflow, 'notes');
  assert.ok(complete.endsWith(`## Goal\n\n${direct.request}\n\n## Outcome\n\n${direct.outcome}\n`));
  await refused(setup.createTicket(direct), 'ticket_exists');
  // A text that begins with a code block keeps the indent of its first line.
  await setup.createTicket({ ...direct, ticket: 'T-14', request: '\n    npm ci\n    npm test\n\nRun these.  \n' });
  assert.ok((await readFile(path('T-14'), 'utf8')).includes('## Goal\n\n    npm ci\n    npm test\n\nRun these.\n\n## Outcome\n'));
  // A text that is too long is refused for its length, also a blank one and one that marks a draft.
  for (const long of ['x'.repeat(MAX_REQUEST_BYTES + 1), ' '.repeat(MAX_REQUEST_BYTES + 1), `## Status: draft\n${'x'.repeat(MAX_REQUEST_BYTES)}`]) {
    for (const extra of [{ request: long }, { outcome: long }, { request: ' ', outcome: long }]) {
      await refused(setup.createTicket({ ...direct, ticket: 'T-15', ...extra }), 'invalid_content');
    }
  }
  // An empty text gets the sentence of the form. The form with a planner keeps its own for the title.
  const lineOf = 'The title must be one line of 1 to 200 characters.';
  for (const [input, code, message] of [
    [{ ...direct, title: ' \n' }, 'invalid_content', 'Enter a title.'], [{ ...direct, title: 'Two\nlines' }, 'invalid_content', lineOf],
    [{ ...draft, title: ' ', workflow: 'classic' }, 'invalid_content', lineOf], [{ ...draft, title: ' ' }, 'invalid_content', lineOf],
    [{ ...direct, request: ' ' }, 'ticket_goal_invalid', 'Say what you want.'], [{ ...direct, outcome: '\n' }, 'ticket_outcome_invalid', 'Say how you will see that it is done.'],
  ] as const) {
    await assert.rejects(setup.createTicket({ ...input, ticket: 'T-16' }), { code, message });
  }

  // With screenshots on their way the same Task is a draft by one line, which their save removes.
  const waiting = await setup.createTicket({ ...direct, ticket: 'T-11', draft: true });
  const text = await readFile(path('T-11'), 'utf8');
  assert.deepEqual([isDraft(text), waiting.plan], [true, { text, sha256: taskSha256(text) }]);
  assert.equal(text.replace('## Status: draft\n\n', ''), complete.replaceAll('T-4', 'T-11'));
  // A picture of this Task has no upload yet, whatever a deleted Task left in its folder.
  const orphan = join(dirname(path('T-12')), 'T-12', '1.png');
  await mkdir(dirname(orphan), { recursive: true });
  await writeFile(orphan, 'left');
  for (const field of ['request', 'outcome']) {
    await refused(setup.createTicket({ ...direct, ticket: 'T-12', [field]: 'See ![it](T-12/1.png).' }), 'attachment_missing');
  }
  assert.equal(await readFile(orphan, 'utf8'), 'left');
  // A creation that succeeds takes nothing over from that ticket, so its own first picture has a free name.
  const left = [undefined, 'owner', 'chat'].map((ext) => requestFile(env.state, 'app', 'T-12', ext));
  await mkdir(dirname(left[0]!), { recursive: true });
  await Promise.all(left.map((file) => writeFile(file, 'left')));
  await setup.createTicket({ ...direct, ticket: 'T-12', draft: true });
  for (const file of [orphan, ...left]) await assert.rejects(readFile(file), { code: 'ENOENT' }, file);
  await writeFile(overlay, 'schema_version: 1\nextends: classic\n');
  assert.equal((await loadWorkflow('app', env.config, taskWorkflow(complete))).workflow.id, 'notes');
  await writeFile(join(folder, 'notes.yaml'), own('notes', notes, 'description: New words.\n'));
  await setup.createTicket({ ...direct, ticket: 'T-5' });

  await refused(setup.createTicket({ ...draft, ticket: 'T-6', workflow: 'notes' }), 'ticket_workflow_changed');
  await refused(setup.createTicket({ ...direct, ticket: 'T-7', workflow: 'classic' }), 'ticket_workflow_changed');
  await refused(setup.createTicket({ ...direct, ticket: 'T-9', request: 'Read it.\n## Status: draft' }), 'ticket_goal_invalid');
  await refused(setup.createTicket({ ...direct, ticket: 'T-10', outcome: DRAFT_MARKER }), 'ticket_outcome_invalid');
  await rm(join(folder, 'notes.yaml'));
  await refused(setup.createTicket({ ...direct, ticket: 'T-8' }), 'ticket_workflow_changed');
  for (const ticket of ['T-6', 'T-7', 'T-8', 'T-9', 'T-10', 'T-15', 'T-16']) await assert.rejects(readFile(path(ticket)), { code: 'ENOENT' });
});

test('new ticket workflows: a plan revision switched on without rounds stops no choice, because it stops no job; the source of a plan is still checked with the rounds', async () => {
  const env = await newEnv('setup-workflow-rounds');
  const repo = await newRepo(env, 'setup-workflow-rounds-repo', false, 'npm test');
  const setup = setupOf(env.config, new JobStore(env.state));
  const folder = join(env.config, 'workflows', 'app');
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'notes.yaml'), 'schema_version: 1\nid: notes\nflow:\n  id: read\n  kind: sequential\n  children:\n    - {id: like_it, action: run, shell: "./ask.sh"}\n');
  await writeFile(`${folder}.yaml`, 'schema_version: 1\nextends: classic\nplanning: {plan_revision: {enabled: true}}\n');

  assert.deepEqual((await ticketWorkflows('app', env.config)).map(({ id, code, default: usual, problem }) => [id, code, usual, problem]), [
    ['classic', true, true, null], ['notes', false, false, null],
  ]);
  const draft = { workspace: 'app', title: 'Choose', request: 'Read the guide.' };
  await setup.createTicket({ ...draft, ticket: 'T-1', workflow: 'classic' });
  await setup.createTicket({ ...draft, ticket: 'T-2', workflow: 'notes', outcome: 'A list.' });
  // The claim of a job takes both Tasks as they were written.
  const workspace = await resolveWorkspace('app', env.config);
  const config = loadConfig(processEnv(env));
  for (const [ticket, id] of [['T-1', 'classic'], ['T-2', 'notes']] as const) {
    const task = await readFile(join(repo, '.software-factory', `${ticket}.md`), 'utf8');
    const bytes = await prepareWorkflowSnapshot(workspace, config, task, undefined, env.config, { members: () => skillMembers() });
    assert.equal((JSON.parse(bytes.toString('utf8')) as { payload: { template_id: string } }).payload.template_id, id);
  }

  // A plan from Jira needs settings that pass the check with the rounds, also with a chosen workflow.
  const { planning_source: source, planning_problem: problem } = await readPlanningSource('app', env.config);
  assert.equal(source, 'planner');
  assert.ok(problem?.includes(CAP_MISSING), String(problem));
  assert.equal(await refused(setup.createTicket({ ...draft, ticket: 'T-3', workflow: 'classic', planning_source: 'jira' }), 'invalid_content'), problem);
  await assert.rejects(readFile(join(repo, '.software-factory', 'T-3.md')), { code: 'ENOENT' });
});

test('new ticket workflows: a file of differences is a choice with code: Create saves a planner draft with its ID, and without it when it is the usual one', async () => {
  const env = await newEnv('setup-workflow-code');
  const repo = await newRepo(env, 'setup-workflow-code-repo', false, 'npm test');
  const setup = setupOf(env.config, new JobStore(env.state));
  const folder = join(env.config, 'workflows', 'app');
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'careful.yaml'), 'schema_version: 1\nextends: classic\nlimits: {review_max_turns: 45}\n');
  await writeFile(join(folder, 'notes.yaml'), 'schema_version: 1\nid: notes\nflow:\n  id: read\n  kind: sequential\n  children:\n    - {id: like_it, action: run, shell: "./ask.sh"}\n');
  const choices = async () => (await ticketWorkflows('app', env.config)).map(({ id, code, default: usual, problem }) => [id, code, usual, problem]);
  const taskOf = (ticket: string): Promise<string> => readFile(join(repo, '.software-factory', `${ticket}.md`), 'utf8');
  const draft = { workspace: 'app', title: 'Choose', request: 'Fix the guide.' };

  assert.deepEqual(await choices(), [['classic', true, true, null], ['careful', true, false, null], ['notes', false, false, null]]);
  await setup.createTicket({ ...draft, ticket: 'T-1', workflow: 'careful' });
  const chosen = await taskOf('T-1');
  assert.deepEqual([isDraft(chosen), taskWorkflow(chosen).workflow, chosen.includes('## Goal')], [true, 'careful', false]);
  // A workflow with code has a planner, so it takes no Task that says its goal and its outcome.
  await refused(setup.createTicket({ ...draft, ticket: 'T-2', workflow: 'careful', outcome: 'A list.' }), 'ticket_workflow_changed');
  await assert.rejects(taskOf('T-2'), { code: 'ENOENT' });
  await setup.createTicket({ ...draft, ticket: 'T-3', workflow: 'notes', outcome: 'A list.' });
  const complete = await taskOf('T-3');
  assert.deepEqual([isDraft(complete), taskWorkflow(complete).workflow], [false, 'notes']);
  assert.ok(complete.endsWith('## Goal\n\nFix the guide.\n\n## Outcome\n\nA list.\n'));

  // The claim of a job reads the written header: the workspace's own numbers on the installed template.
  const bytes = await prepareWorkflowSnapshot(await resolveWorkspace('app', env.config), loadConfig(processEnv(env)), chosen, undefined, env.config, { members: () => skillMembers() });
  const { payload } = JSON.parse(bytes.toString('utf8')) as { payload: { template_id: string; workflow: { limits: { review_max_turns?: number } } } };
  assert.deepEqual([payload.template_id, payload.workflow.limits.review_max_turns], ['classic', 45]);

  await writeFile(`${folder}.yaml`, 'schema_version: 1\nextends: careful\n');
  assert.deepEqual(await choices(), [['careful', true, true, null], ['classic', true, false, null], ['notes', false, false, null]]);
  await setup.createTicket({ ...draft, ticket: 'T-4', workflow: 'careful' });
  assert.equal(await taskOf('T-4'), draftContent('T-4', 'Choose', 'main'));
  await setup.createTicket({ ...draft, ticket: 'T-5', workflow: 'classic' });
  assert.equal(taskWorkflow(await taskOf('T-5')).workflow, 'classic');
});

test('setup: workspaces, add with the CLI rules, remove and its live-job guard', async () => {
  const env = await newEnv('setup-ws');
  const repo = await newRepo(env, 'setup-ws-repo', true);
  const jobs = new JobStore(env.state);
  const setup = setupOf(env.config, jobs);
  assert.deepEqual(await setup.workspaces(), [{ name: 'app', path: repo, liveJobs: 0, problem: null, handoff: null, color: 'teal', app: 'app', description: null, derived_description: 'hello', digest: { track: false, my_work: false }, planning_source: 'planner', planning_problem: null, jira_available: false, suggested_key: null }]);

  // The CLI's rules: the name pattern, an absolute path, an existing Git work tree root, no duplicate.
  assert.match(await refused(setup.addWorkspace('Bad', repo), 'invalid_name'), /workspace name must be/);
  assert.equal(await refused(setup.addWorkspace('rel', 'relative/path'), 'workspace_invalid'), 'The path must be absolute.');
  assert.equal(await refused(setup.addWorkspace('gone', join(temp, 'missing')), 'workspace_invalid'), 'The path does not exist.');
  const plain = join(temp, 'setup-plain');
  await mkdir(plain);
  assert.equal(await refused(setup.addWorkspace('plain', plain), 'workspace_invalid'), 'The path is not the root of a non-bare Git work tree.');
  await mkdir(join(repo, 'sub'));
  assert.equal(await refused(setup.addWorkspace('sub', join(repo, 'sub')), 'workspace_invalid'), 'The path is not the root of a non-bare Git work tree.');
  await rm(join(repo, 'sub'), { recursive: true });
  assert.match(await refused(setup.addWorkspace('app', repo), 'workspace_exists'), /already registered/);
  // Added: the real path, read and work alike, and the CLI's registry sees it.
  const second = await newRepo({ ...env, config: join(temp, 'setup-ws-other') }, 'setup-ws-second', false);
  const added = await setup.addWorkspace('second', `${second}/`);
  assert.deepEqual(added, { name: 'second', path: second, liveJobs: 0, problem: null, handoff: null, color: 'orange', app: 'second', description: null, derived_description: 'hello', digest: { track: false, my_work: false }, planning_source: 'planner', planning_problem: null, jira_available: false, suggested_key: null });
  assert.deepEqual((await loadRegistry(env.config)).workspaces.second, { read_checkout: second });
  assert.deepEqual((await setup.workspaces()).map((row) => row.name), ['app', 'second']);
  // The workspace's own hand-over setting (SF-083): stored in the registry and shown in the row.
  const third = await newRepo({ ...env, config: join(temp, 'setup-ws-third-config') }, 'setup-ws-third', false);
  assert.deepEqual(await setup.addWorkspace('third', third, { handoff: 'off' }), { name: 'third', path: third, liveJobs: 0, problem: null, handoff: 'off', color: 'olive', app: 'third', description: null, derived_description: 'hello', digest: { track: false, my_work: false }, planning_source: 'planner', planning_problem: null, jira_available: false, suggested_key: null });
  assert.deepEqual((await loadRegistry(env.config)).workspaces.third, { read_checkout: third, handoff: 'off' });
  assert.deepEqual((await setup.workspaces()).map((row) => [row.name, row.handoff]), [['app', null], ['second', null], ['third', 'off']]);
  await setup.removeWorkspace('third');
  // Its colour on the board (SF-084): stored when given, else the hash of the name.
  assert.equal((await setup.addWorkspace('third', third, { color: 'grey' })).color, 'grey');
  assert.deepEqual((await loadRegistry(env.config)).workspaces.third, { read_checkout: third, color: 'grey' });
  assert.deepEqual((await setup.workspaces()).map((row) => [row.name, row.color]), [['app', 'teal'], ['second', 'orange'], ['third', 'grey']]);
  await setup.removeWorkspace('third');
  // Its label: on the row when the registry gives one, else no label key.
  const registry = await loadRegistry(env.config);
  await saveRegistry({ ...registry, workspaces: { ...registry.workspaces, second: { ...registry.workspaces.second!, label: 'second' } } }, env.config);
  const labelled = await setup.workspaces();
  assert.equal(labelled.find((row) => row.name === 'second')?.label, 'second');
  assert.deepEqual(labelled.filter((row) => row.name !== 'second').map((row) => 'label' in row), [false]);
  // auto_land: true only for the registry's explicit auto_land on the factory's own workspace
  // (registrySchema refuses it elsewhere and on a product); absent otherwise.
  const withLanding = await loadRegistry(env.config);
  await saveRegistry({ ...withLanding, workspaces: { ...withLanding.workspaces, 'software-factory': { read_checkout: repo, auto_land: true } } }, env.config);
  assert.deepEqual((await setup.workspaces()).map((row) => [row.name, 'auto_land' in row, row.auto_land]), [['app', false, undefined], ['second', false, undefined], ['software-factory', true, true]]);
  await saveRegistry({ ...withLanding, workspaces: { ...withLanding.workspaces, 'software-factory': { read_checkout: repo, auto_land: false } } }, env.config);
  assert.equal('auto_land' in (await setup.workspaces()).find((row) => row.name === 'software-factory')!, false);
  await saveRegistry(withLanding, env.config);

  // Live jobs are counted; a workspace with a live job cannot be removed; a missing checkout is a problem, not a failure.
  await jobs.write(jobOf('second', 'S-1', 'working'));
  await jobs.write(jobOf('second', 'S-2', 'pushed'));
  await jobs.write(jobOf('app', 'A-1', 'failed'));
  assert.deepEqual((await setup.workspaces()).map((row) => [row.name, row.liveJobs]), [['app', 0], ['second', 1]]);
  assert.match(await refused(setup.removeWorkspace('second'), 'workspace_busy'), /has a live job \(S-1 working\)/);
  await refused(setup.removeWorkspace('nope'), 'workspace_not_found');
  await refused(setup.removeWorkspace('Nope'), 'invalid_name');
  await jobs.write(jobOf('second', 'S-1', 'aborted'));
  assert.deepEqual(await setup.removeWorkspace('second'), { removed: 'second' });
  assert.deepEqual(Object.keys((await loadRegistry(env.config)).workspaces), ['app']);
  await rm(second, { recursive: true });
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo }, lost: { read_checkout: second, work_checkout: second } } }, env.config);
  const rows = await setup.workspaces();
  assert.deepEqual(rows.map((row) => [row.name, row.problem]), [['app', null], ['lost', 'The checkout does not exist.']]);
});

test('setup (SF-103): add with the digest fields; edit keeps the name and the keys the form does not show, writes atomically, validates the path; a path change with a live job is workspace_busy', async () => {
  const env = await newEnv('setup-edit');
  const repo = await newRepo(env, 'setup-edit-repo', true);
  const jobs = new JobStore(env.state);
  const setup = setupOf(env.config, jobs);
  const web = await newRepo({ ...env, config: join(temp, 'setup-edit-web-config') }, 'setup-edit-web', false);
  const added = await setup.addWorkspace('web', web, { description: '  The shop\'s web front end. ', app: ' shop ', digest: { track: true, my_work: false } });
  assert.deepEqual([added.app, added.description, added.derived_description, added.digest], ['shop', 'The shop\'s web front end.', 'hello', { track: true, my_work: false }]);
  assert.deepEqual((await loadRegistry(env.config)).workspaces.web, { read_checkout: web, description: 'The shop\'s web front end.', app: 'shop', digest: { track: true, my_work: false } });
  assert.match(await refused(setup.addWorkspace('long', web, { app: 'x'.repeat(65) }), 'workspace_invalid'), /app must be at most 64/);

  // Keys the form does not show stay; "" removes description and app, default and auto the handoff and color.
  const registry = await loadRegistry(env.config);
  registry.workspaces.app = { ...registry.workspaces.app!, rules_skip: ['docs/**'], handoff: 'off', color: 'red' };
  await saveRegistry(registry, env.config);
  const edit = { path: repo, description: 'The shop\'s backend.', app: 'shop', handoff: 'default' as const, color: 'auto' as const, digest: { track: true, my_work: true } };
  const row = await setup.editWorkspace('app', edit);
  assert.deepEqual(row, { name: 'app', path: repo, liveJobs: 0, problem: null, handoff: null, color: 'teal', app: 'shop', description: 'The shop\'s backend.', derived_description: 'hello', digest: { track: true, my_work: true }, planning_source: 'planner', planning_problem: null, jira_available: false, suggested_key: null });
  assert.deepEqual((await loadRegistry(env.config)).workspaces.app, { read_checkout: repo, work_checkout: repo, rules_skip: ['docs/**'], description: 'The shop\'s backend.', app: 'shop', digest: { track: true, my_work: true } });
  // The label: a text sets it trimmed, an absent label keeps it, too long is refused with nothing
  // written, "" removes it.
  const labelled = { read_checkout: repo, work_checkout: repo, rules_skip: ['docs/**'], description: 'The shop\'s backend.', app: 'shop', label: 'exp', digest: { track: true, my_work: true } };
  assert.deepEqual(await setup.editWorkspace('app', { ...edit, label: ' exp ' }), { ...row, label: 'exp' });
  assert.deepEqual((await loadRegistry(env.config)).workspaces.app, labelled);
  assert.equal((await setup.editWorkspace('app', edit)).label, 'exp');
  assert.deepEqual((await loadRegistry(env.config)).workspaces.app, labelled);
  const labelBefore = await readFile(join(env.config, 'workspaces.json'), 'utf8');
  for (const label of ['x'.repeat(25), '\n', ' \t ']) {
    assert.equal(await refused(setup.editWorkspace('app', { ...edit, label }), 'workspace_invalid'), 'The label must be one line of at most 24 characters.');
  }
  assert.equal(await readFile(join(env.config, 'workspaces.json'), 'utf8'), labelBefore);
  // Spaces alone are no label: the same as "".
  assert.equal(Object.hasOwn(await setup.editWorkspace('app', { ...edit, label: '   ' }), 'label'), false);
  await setup.editWorkspace('app', { ...edit, label: 'exp' });
  assert.deepEqual(await setup.editWorkspace('app', { ...edit, label: '' }), row);
  assert.equal(Object.hasOwn((await loadRegistry(env.config)).workspaces.app!, 'label'), false);
  await setup.editWorkspace('app', { ...edit, description: '', app: '', handoff: 'checkout', color: 'green', digest: { track: false, my_work: false } });
  assert.deepEqual((await loadRegistry(env.config)).workspaces.app, { read_checkout: repo, work_checkout: repo, rules_skip: ['docs/**'], handoff: 'checkout', color: 'green' });
  // No temp file left beside workspaces.json.
  assert.deepEqual((await readdir(env.config)).filter((name) => name.startsWith('.')), []);

  // Refusals: a bad path, an unknown or invalid name; nothing written.
  const before = await readFile(join(env.config, 'workspaces.json'), 'utf8');
  assert.equal(await refused(setup.editWorkspace('app', { ...edit, path: join(temp, 'missing') }), 'workspace_invalid'), 'The path does not exist.');
  assert.equal(await refused(setup.editWorkspace('app', { ...edit, path: 'relative' }), 'workspace_invalid'), 'The path must be absolute.');
  await refused(setup.editWorkspace('nope', edit), 'workspace_not_found');
  await refused(setup.editWorkspace('Nope', edit), 'invalid_name');
  assert.equal(await readFile(join(env.config, 'workspaces.json'), 'utf8'), before);

  // A live job: the path cannot change, the other fields can.
  await jobs.write(jobOf('app', 'A-1', 'working'));
  assert.match(await refused(setup.editWorkspace('app', { ...edit, path: web }), 'workspace_busy'), /has a live job \(A-1 working\)/);
  assert.equal((await setup.editWorkspace('app', { ...edit, path: `${repo}/`, description: 'Still the backend.' })).description, 'Still the backend.');
  assert.equal((await loadRegistry(env.config)).workspaces.app!.read_checkout, repo);
  await jobs.write(jobOf('app', 'A-1', 'aborted'));
  assert.equal((await setup.editWorkspace('app', { ...edit, path: web })).path, web);
});

test('setup (SF-429): Edit switches auto_land on the eligible workspace with handoff off; absent keeps it, false removes it; an ineligible workspace or another handoff is workspace_invalid with nothing written', async () => {
  const env = await newEnv('setup-auto-land');
  const repo = await newRepo(env, 'setup-auto-land-repo', false);
  const setup = setupOf(env.config, new JobStore(env.state));
  const file = join(env.config, 'workspaces.json');
  await saveRegistry({ workspaces: { 'software-factory': { read_checkout: repo }, app: { read_checkout: repo } } }, env.config);
  // The row says which workspace may land on its own.
  assert.deepEqual((await setup.workspaces()).map((row) => [row.name, row.auto_land_eligible, 'auto_land' in row]), [['app', undefined, false], ['software-factory', true, false]]);
  const edit = { path: repo, description: '', app: '', handoff: 'off' as const, color: 'auto' as const, digest: { track: false, my_work: false } };
  const entry = async (name: string): Promise<unknown> => (await loadRegistry(env.config)).workspaces[name];

  // Enabling: auto_land true with handoff off.
  const on = await setup.editWorkspace('software-factory', { ...edit, auto_land: true });
  assert.deepEqual([on.auto_land, on.auto_land_eligible, on.handoff], [true, true, 'off']);
  assert.deepEqual(await entry('software-factory'), { read_checkout: repo, handoff: 'off', auto_land: true });
  // Another edit without the flag (an older page's body) keeps it, and an enabled result saves handoff off whatever the body says.
  assert.equal((await setup.editWorkspace('software-factory', { ...edit, description: 'The factory.' })).auto_land, true);
  assert.deepEqual(await entry('software-factory'), { read_checkout: repo, handoff: 'off', auto_land: true, description: 'The factory.' });
  await setup.editWorkspace('software-factory', { ...edit, handoff: 'checkout' });
  assert.deepEqual(await entry('software-factory'), { read_checkout: repo, handoff: 'off', auto_land: true });
  await setup.editWorkspace('software-factory', { ...edit, handoff: 'default' });
  assert.deepEqual(await entry('software-factory'), { read_checkout: repo, handoff: 'off', auto_land: true });

  // true with another handoff than off is refused, nothing written.
  const enabled = await readFile(file, 'utf8');
  for (const handoff of ['checkout', 'default'] as const) {
    assert.equal(await refused(setup.editWorkspace('software-factory', { ...edit, handoff, auto_land: true }), 'workspace_invalid'), 'Landing on its own needs "handoff": "off".');
  }
  assert.equal(await readFile(file, 'utf8'), enabled);

  // Clearing: false removes the key; the chosen handoff is saved.
  const off = await setup.editWorkspace('software-factory', { ...edit, handoff: 'checkout', auto_land: false });
  assert.deepEqual(['auto_land' in off, off.auto_land_eligible, off.handoff], [false, true, 'checkout']);
  assert.deepEqual(await entry('software-factory'), { read_checkout: repo, handoff: 'checkout' });
  // A stored false stays when the body has no flag.
  await saveRegistry({ workspaces: { 'software-factory': { read_checkout: repo, auto_land: false }, app: { read_checkout: repo } } }, env.config);
  await setup.editWorkspace('software-factory', { ...edit, handoff: 'default' });
  assert.deepEqual(await entry('software-factory'), { read_checkout: repo, auto_land: false });

  // Ineligible: another workspace, or the factory's own with product; nothing written. false is accepted there.
  await saveRegistry({ workspaces: { 'software-factory': { read_checkout: repo, product: true }, app: { read_checkout: repo } } }, env.config);
  assert.deepEqual((await setup.workspaces()).map((row) => [row.name, row.auto_land_eligible]), [['app', undefined], ['software-factory', undefined]]);
  const ineligible = await readFile(file, 'utf8');
  for (const name of ['app', 'software-factory']) {
    assert.equal(await refused(setup.editWorkspace(name, { ...edit, auto_land: true }), 'workspace_invalid'), 'Landing on its own is only for the workspace software-factory without product.');
  }
  assert.equal(await readFile(file, 'utf8'), ineligible);
  assert.equal('auto_land' in await setup.editWorkspace('app', { ...edit, auto_land: false }), false);
  assert.deepEqual(await entry('app'), { read_checkout: repo, handoff: 'off' });
});

test('setup (SF-429): an Edit of some fields keeps the others as stored: a colour equal to the name\'s, the checkout, the hand-over, auto_land, the label and the description; a field given still replaces or removes its key', async () => {
  const env = await newEnv('setup-partial-edit');
  const repo = await newRepo(env, 'setup-partial-edit-repo', false);
  const setup = setupOf(env.config, new JobStore(env.state));
  const own = workspaceColor('software-factory');
  const stored = { read_checkout: repo, handoff: 'off' as const, auto_land: true, color: own, label: 'exp', description: 'The factory.', app: 'factory', digest: { track: true, my_work: false } };
  await saveRegistry({ workspaces: { 'software-factory': stored } }, env.config);
  const entry = async (): Promise<unknown> => (await loadRegistry(env.config)).workspaces['software-factory'];

  // The Morning digest's Edit: App and the switches only; the colour equal to the name's stays stored.
  const row = await setup.editWorkspace('software-factory', { app: 'shop', digest: { track: false, my_work: true } });
  assert.deepEqual([row.path, row.color, row.handoff, row.auto_land, row.label, row.description], [repo, own, 'off', true, 'exp', 'The factory.']);
  assert.deepEqual(await entry(), { ...stored, app: 'shop', digest: { track: false, my_work: true } });
  // The Edit form's: the description only; App and the switches saved above stay.
  await setup.editWorkspace('software-factory', { description: 'The factory itself.' });
  assert.deepEqual(await entry(), { ...stored, description: 'The factory itself.', app: 'shop', digest: { track: false, my_work: true } });
  // Given fields still remove their keys: "" , 'auto', both switches off.
  await setup.editWorkspace('software-factory', { description: '', app: '', color: 'auto', digest: { track: false, my_work: false } });
  assert.deepEqual(await entry(), { read_checkout: repo, handoff: 'off', auto_land: true, label: 'exp' });
  // A path given is still checked.
  assert.equal(await refused(setup.editWorkspace('software-factory', { path: 'relative' }), 'workspace_invalid'), 'The path must be absolute.');
});

test('setup (SF-103): the payload\'s settings and saveDigestSettings: validated, the model kept', async () => {
  const env = await newEnv('setup-digest');
  await newRepo(env, 'setup-digest-repo', false);
  const jobs = new JobStore(env.state);
  const setup = new Setup({ configDir: env.config, jobs, exclusive: (work) => work(NO_RETIREMENT), handoffDefault: 'off' });
  assert.deepEqual(await setup.workspaceSettings(), { handoff_default: 'off', digest: { times: ['08:00'], weekdays_only: true, language: 'English' } });
  const registry = await loadRegistry(env.config);
  // A stored `at`: replaced by times when a save writes times.
  await saveRegistry({ ...registry, digest: { model: 'opus', at: '06:45' } }, env.config);
  assert.deepEqual((await setup.workspaceSettings()).digest, { times: ['06:45'], weekdays_only: true, language: 'English' });
  // A body without times keeps the stored at.
  assert.deepEqual(await setup.saveDigestSettings({ language: ' Deutsch ' }), { times: ['06:45'], weekdays_only: true, language: 'Deutsch' });
  assert.deepEqual((await loadRegistry(env.config)).digest, { model: 'opus', at: '06:45', language: 'Deutsch' });
  assert.deepEqual(await setup.saveDigestSettings({ times: ['12:00', '07:30'], weekdays_only: false, language: 'Deutsch' }), { times: ['07:30', '12:00'], weekdays_only: false, language: 'Deutsch' });
  assert.deepEqual((await loadRegistry(env.config)).digest, { model: 'opus', times: ['07:30', '12:00'], weekdays_only: false, language: 'Deutsch' });
  // Partial bodies change only their keys.
  assert.deepEqual(await setup.saveDigestSettings({ weekdays_only: true }), { times: ['07:30', '12:00'], weekdays_only: true, language: 'Deutsch' });
  assert.deepEqual(await setup.saveDigestSettings({ times: ['09:00'] }), { times: ['09:00'], weekdays_only: true, language: 'Deutsch' });
  for (const bad of [{ times: [] }, { times: ['08:00', '09:00', '10:00', '11:00', '12:00'] }, { times: ['08:00', '08:00'] }, { times: ['24:00'] }, { times: ['7:30'] }, { language: ' ' }, { language: 'x'.repeat(41) }]) {
    await refused(setup.saveDigestSettings(bad), 'invalid_digest_settings');
  }
  await assert.rejects(setup.saveDigestSettings({ times: ['08:00', '08:00'] }), /1 to 4 times, each HH:MM from 00:00 to 23:59, no time twice\./);
  assert.deepEqual((await setup.workspaceSettings()).digest, { times: ['09:00'], weekdays_only: true, language: 'Deutsch' });
  assert.deepEqual((await loadRegistry(env.config)).digest, { model: 'opus', times: ['09:00'], weekdays_only: true, language: 'Deutsch' });
});

test('setup: handoffOf answers the workspace\'s own handoff, else SF_HANDOFF (checkout when none was given), also for a name not registered', async () => {
  const env = await newEnv('setup-handoff');
  const jobs = new JobStore(env.state);
  await saveRegistry({ workspaces: { app: { read_checkout: join(temp, 'handoff-app'), handoff: 'checkout' }, web: { read_checkout: join(temp, 'handoff-web') } } }, env.config);
  const off = new Setup({ configDir: env.config, jobs, exclusive: (work) => work(NO_RETIREMENT), handoffDefault: 'off' });
  assert.deepEqual([await off.handoffOf('app'), await off.handoffOf('web'), await off.handoffOf('nope'), await off.handoffOf('constructor')], ['checkout', 'off', 'off', 'off']);
  const unset = new Setup({ configDir: env.config, jobs, exclusive: (work) => work(NO_RETIREMENT) });
  assert.equal(await unset.handoffOf('web'), 'checkout');
});

test('setup: tickets lists the Task files without a live job; createTicket writes the draft once', async () => {
  const env = await newEnv('setup-tickets');
  const repo = await newRepo(env, 'setup-tickets-repo', true);
  const jobs = new JobStore(env.state);
  const setup = setupOf(env.config, jobs);
  assert.deepEqual(await setup.tickets(), []);
  assert.equal(await defaultBranch(repo), 'main');

  const created = await setup.createTicket({ workspace: 'app', ticket: 'T-1', title: '  Add a thing  ', request: 'Please add\nthe thing.' });
  assert.deepEqual(created, { workspace: 'app', ticket: 'T-1', path: '.software-factory/T-1.md', base: 'main', planning_source: 'planner' });
  assert.equal(await readFile(join(repo, '.software-factory', 'T-1.md'), 'utf8'), draftContent('T-1', 'Add a thing', 'main'));
  // The user's words are kept for the conversation in the state directory, not in the repository.
  assert.equal(await readFile(join(env.state, 'requests', 'app', 'T-1.md'), 'utf8'), 'Please add\nthe thing.');
  // Without an owner in the input, ChatGPT plans it, saved next to the words.
  assert.equal(await readFile(join(env.state, 'requests', 'app', 'T-1.owner'), 'utf8'), 'chatgpt');
  // The Task directory is excluded from Git, as write_task does it.
  assert.match(await readFile(join(repo, '.git', 'info', 'exclude'), 'utf8'), /^\.software-factory\/$/m);
  assert.equal(git(repo, 'status', '--porcelain'), '');
  assert.deepEqual(await setup.tickets(), [{ workspace: 'app', ticket: 'T-1', title: 'Add a thing', base: 'main', draft: true, request: 'Please add\nthe thing.', owner: 'chatgpt', planning_chat: null, job: null, lands_after: [], attachments: [], workflow: null }]);

  // Refused: an existing ticket (never replaced), bad names, an empty or oversized title or request, an unknown workspace.
  assert.equal(await refused(setup.createTicket({ workspace: 'app', ticket: 'T-1', title: 'Again', request: 'x' }), 'ticket_exists'), 'T-1 exists: choose another key.');
  assert.equal(await readFile(join(repo, '.software-factory', 'T-1.md'), 'utf8'), draftContent('T-1', 'Add a thing', 'main'));
  await refused(setup.createTicket({ workspace: 'App', ticket: 'T-2', title: 't', request: 'r' }), 'invalid_name');
  await refused(setup.createTicket({ workspace: 'app', ticket: '.T-2', title: 't', request: 'r' }), 'invalid_ticket');
  await refused(setup.createTicket({ workspace: 'app', ticket: '../T-2', title: 't', request: 'r' }), 'invalid_ticket');
  for (const title of ['', '  ', 'two\nlines', 'x'.repeat(201)]) {
    assert.match(await refused(setup.createTicket({ workspace: 'app', ticket: 'T-2', title, request: 'r' }), 'invalid_content'), /title must be one line/);
  }
  for (const request of ['a\0b', 'x'.repeat(MAX_REQUEST_BYTES + 1), 'é'.repeat(MAX_REQUEST_BYTES / 2) + 'x', 'lone \uD800 high', 'lone \uDC00 low']) {
    assert.equal(await refused(setup.createTicket({ workspace: 'app', ticket: 'T-2', title: 't', request }), 'invalid_content'), 'The request must be at most 65536 UTF-8 bytes and contain no NUL or unpaired surrogate.');
  }
  await refused(setup.createTicket({ workspace: 'other', ticket: 'T-2', title: 't', request: 'r' }), 'workspace_not_found');
  assert.deepEqual((await setup.tickets()).map((row) => row.ticket), ['T-1']);

  // A ticket with a live job is not listed; one with a finished job is, with that state; the
  // Task file written by write_task is not a draft; files that are not Task files are skipped.
  await putTask(env, repo, 'T-2', 'Second');
  await putTask(env, repo, 'T-3', 'Third');
  await jobs.write(jobOf('app', 'T-2', 'awaiting_review'));
  await jobs.write(jobOf('app', 'T-3', 'pushed'));
  await writeFile(join(repo, '.software-factory', 'T-3.mr.md'), 'feat(T-3): x\n');
  await writeFile(join(repo, '.software-factory', 'notes.txt'), 'x\n');
  await writeFile(join(repo, '.software-factory', 'T-4.md'), 'no front matter\n');
  await writeFile(join(repo, '.software-factory', 'T-5.md'), '---\nticket: T-9\ntitle: Other\nbase: main\n---\n');
  await writeFile(join(repo, '.software-factory', '.T-6.md'), '---\nticket: .T-6\ntitle: Hidden\nbase: main\n---\n');
  assert.deepEqual(await setup.tickets(), [
    { workspace: 'app', ticket: 'T-1', title: 'Add a thing', base: 'main', draft: true, request: 'Please add\nthe thing.', owner: 'chatgpt', planning_chat: null, job: null, lands_after: [], attachments: [], workflow: null },
    { workspace: 'app', ticket: 'T-3', title: 'Third', base: 'main', draft: false, request: null, owner: 'chatgpt', planning_chat: null, job: 'pushed', lands_after: [], attachments: [], workflow: null },
  ]);
  await refused(setup.createTicket({ workspace: 'app', ticket: 'T-2', title: 't', request: 'r' }), 'ticket_exists');

  // The base follows origin/HEAD when the clone has one; a workspace whose checkout is gone is skipped.
  git(repo, 'remote', 'set-head', 'origin', '-a');
  git(repo, 'branch', '-q', 'develop');
  git(repo, 'push', '-q', 'origin', 'develop');
  git(repo, 'remote', 'set-head', 'origin', 'develop');
  assert.equal(await defaultBranch(repo), 'develop');
  assert.equal((await setup.createTicket({ workspace: 'app', ticket: 'T-7', title: 'Dev', request: 'r' })).base, 'develop');
  assert.match(await readFile(join(repo, '.software-factory', 'T-7.md'), 'utf8'), /^base: develop$/m);
  const gone = join(temp, 'setup-gone');
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo }, gone: { read_checkout: gone, work_checkout: gone } } }, env.config);
  assert.deepEqual((await setup.tickets()).map((row) => `${row.workspace}/${row.ticket}`), ['app/T-1', 'app/T-3', 'app/T-7']);
});

test('setup: New ticket\'s suggested key counts active and archived Task files and current, archived and unreadable job directories of one prefix; review keys and MR texts do not count; two prefixes or a folder that is not plain suggest none', async () => {
  const env = await newEnv('setup-suggest');
  const repo = await newRepo(env, 'setup-suggest-repo', true);
  const jobs = new JobStore(env.state);
  const setup = setupOf(env.config, jobs);
  const keyOf = async (): Promise<string | null> => (await setup.workspaces())[0]!.suggested_key;
  const dir = join(repo, '.software-factory');
  assert.equal(await keyOf(), null);
  await putTask(env, repo, 'SF-420', 'Active');
  await mkdir(join(dir, 'archive'), { recursive: true });
  await writeFile(join(dir, 'archive', 'SF-421.md'), '---\nticket: SF-421\ntitle: Archived\nbase: main\n---\n');
  await jobs.write(jobOf('app', 'SF-422', 'pushed'));
  await jobs.archive('app', 'SF-422');
  // A review job's key and an MR text are not numbered keys; another workspace's job does not count.
  await jobs.write(jobOf('app', 'MR-900-review-1', 'pushed'));
  await writeFile(join(dir, 'ABC-900.mr.md'), 'feat(ABC-900): x\n');
  await jobs.write(jobOf('other', 'SF-999', 'pushed'));
  assert.equal(await keyOf(), 'SF-423');
  // A job directory whose record cannot be read counts by its name, its archive suffix stripped.
  await mkdir(join(jobs.root, 'app', 'SF-430.20261201T100000Z'), { recursive: true });
  await writeFile(join(jobs.root, 'app', 'SF-430.20261201T100000Z', 'job.json'), '{ not json');
  assert.equal(await keyOf(), 'SF-431');
  // The largest numbers count exactly, with their width kept.
  await writeFile(join(dir, 'SF-99999999999999999999.md'), 'x\n');
  assert.equal(await keyOf(), 'SF-100000000000000000000');
  await rm(join(dir, 'SF-99999999999999999999.md'));
  await writeFile(join(dir, 'SF-0999.md'), 'x\n');
  assert.equal(await keyOf(), 'SF-1000');
  // A second prefix suggests nothing.
  await writeFile(join(dir, 'ABC-1.md'), 'x\n');
  assert.equal(await keyOf(), null);
  await rm(join(dir, 'ABC-1.md'));
  assert.equal(await keyOf(), 'SF-1000');
  // A key past the ticket name's 64 characters is no suggestion.
  const long = `A${'B'.repeat(60)}`;
  const other = await newRepo({ ...env, config: join(temp, 'setup-suggest-long-config') }, 'setup-suggest-long', false);
  await mkdir(join(other, '.software-factory'));
  await writeFile(join(other, '.software-factory', `${long}-99.md`), 'x\n');
  await setup.addWorkspace('long', other);
  assert.equal((await setup.workspaces()).find((row) => row.name === 'long')!.suggested_key, null);
  await writeFile(join(other, '.software-factory', `${long}-99.md`.replace('-99', '-9')), 'x\n');
  await rm(join(other, '.software-factory', `${long}-99.md`));
  assert.equal((await setup.workspaces()).find((row) => row.name === 'long')!.suggested_key, `${long}-10`);
  // A Task folder that is a link suggests nothing; the row stays without a problem.
  await rename(dir, `${dir}-real`);
  execFileSync('ln', ['-s', `${dir}-real`, dir]);
  const linked = (await setup.workspaces()).find((row) => row.name === 'app')!;
  assert.deepEqual([linked.suggested_key, linked.problem], [null, null]);
  await rm(dir);
  await rename(`${dir}-real`, dir);
  // jira_available follows issue_import's on, auto_planner the registry's switch.
  const registry = await loadRegistry(env.config);
  await saveRegistry({ ...registry, workspaces: { ...registry.workspaces, app: { ...registry.workspaces.app!, auto_planner: true, issue_import: { on: true, prefixes: ['ABC'], site: 'example.atlassian.net', hook: '/srv/hook' } } } }, env.config);
  const app = (await setup.workspaces()).find((row) => row.name === 'app')!;
  assert.deepEqual([app.jira_available, app.auto_planner, app.suggested_key], [true, true, 'SF-1000']);
  await saveRegistry({ ...registry, workspaces: { ...registry.workspaces, app: { ...registry.workspaces.app!, issue_import: { on: false, prefixes: ['ABC'], site: 'example.atlassian.net', hook: '/srv/hook' } } } }, env.config);
  const off = (await setup.workspaces()).find((row) => row.name === 'app')!;
  assert.deepEqual([off.jira_available, 'auto_planner' in off], [false, false]);
});

test('setup: Create accepts a blank request: the sidecar is empty and the first message has no words paragraph', async () => {
  const env = await newEnv('setup-blank');
  await newRepo(env, 'setup-blank-repo', true);
  const setup = setupOf(env.config, new JobStore(env.state));
  for (const [ticket, request] of [['B-1', ''], ['B-2', ' \n\t ']] as const) {
    await setup.createTicket({ workspace: 'app', ticket, title: 'Blank', request });
    assert.equal(await readFile(join(env.state, 'requests', 'app', `${ticket}.md`), 'utf8'), '');
  }
  const row = (await setup.tickets()).find((each) => each.ticket === 'B-1')!;
  assert.equal(row.request, '');
  const message = ticketConversation('app', 'B-1', row.request ?? undefined, [], 'chatgpt');
  assert.doesNotMatch(message, /Here is what I want/);
  assert.match(message, /^Use the Software Factory connector\. Call guide\. This conversation is for ticket B-1 in workspace app\.\n\nInvestigate it:/);
});

test('setup: Create refuses a key any record holds (Task file, archived Task file, current, archived or unreadable job, a link at the path) with ticket_exists, and leaves the Task, its images, its sidecars and its history as they were', async () => {
  const env = await newEnv('setup-taken');
  const repo = await newRepo(env, 'setup-taken-repo', true);
  const jobs = new JobStore(env.state);
  const history = new TicketHistory(env.state);
  const setup = setupOf(env.config, jobs, undefined, history);
  const dir = join(repo, '.software-factory');
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
  const create = (ticket: string): Promise<unknown> => setup.createTicket({ workspace: 'app', ticket, title: 'Again', request: 'new words', owner: 'claude_code' });
  const takenBy = async (ticket: string): Promise<void> => {
    assert.equal(await refused(create(ticket), 'ticket_exists'), `${ticket} exists: choose another key.`);
  };
  // An active Task with an image, its words, its owner and its history: all kept.
  await setup.createTicket({ workspace: 'app', ticket: 'T-1', title: 'One', request: 'my words' });
  await setup.addAttachment('app', 'T-1', PNG);
  const before = { task: await readFile(join(dir, 'T-1.md'), 'utf8'), history: await history.read('app', 'T-1') };
  await takenBy('T-1');
  assert.equal(await readFile(join(dir, 'T-1.md'), 'utf8'), before.task);
  assert.deepEqual(await readdir(join(dir, 'T-1')), ['1.png']);
  assert.equal(await readFile(join(env.state, 'requests', 'app', 'T-1.md'), 'utf8'), 'my words');
  assert.equal(await readFile(join(env.state, 'requests', 'app', 'T-1.owner'), 'utf8'), 'chatgpt');
  assert.deepEqual(await history.read('app', 'T-1'), before.history);
  // An archived Task file, with its images.
  await setup.archiveTicket('app', 'T-1');
  await takenBy('T-1');
  assert.deepEqual(await readdir(join(dir, 'archive', 'T-1')), ['1.png']);
  await assert.rejects(readFile(join(dir, 'T-1.md')), { code: 'ENOENT' });
  // A current job without a Task file, and the archived job of a deleted ticket.
  await jobs.write(jobOf('app', 'J-1', 'failed'));
  await takenBy('J-1');
  await setup.createTicket({ workspace: 'app', ticket: 'J-2', title: 'Two', request: 'r' });
  await jobs.write(jobOf('app', 'J-2', 'pushed'));
  await jobs.archive('app', 'J-2');
  await setup.deleteTicket('app', 'J-2');
  await takenBy('J-2');
  // A job directory whose record cannot be read, current or archived.
  await mkdir(join(jobs.root, 'app', 'U-1'), { recursive: true });
  await writeFile(join(jobs.root, 'app', 'U-1', 'job.json'), '{ broken');
  await takenBy('U-1');
  await mkdir(join(jobs.root, 'app', 'U-2.20261201T100000Z'), { recursive: true });
  await takenBy('U-2');
  // A link at the Task path, even a dangling one; a Task folder that is a link is forbidden_path.
  execFileSync('ln', ['-s', join(temp, 'setup-taken-nowhere'), join(dir, 'L-1.md')]);
  await takenBy('L-1');
  // Another workspace's job does not hold the key here.
  await jobs.write(jobOf('other', 'F-1', 'working'));
  await create('F-1');
  assert.equal(await readFile(join(env.state, 'requests', 'app', 'F-1.md'), 'utf8'), 'new words');
  await rename(dir, `${dir}-real`);
  execFileSync('ln', ['-s', `${dir}-real`, dir]);
  await refused(create('F-2'), 'forbidden_path');
});

test('setup: a key claimed while Create waits for the Task write lock is refused under the lock: ticket_exists, the claimant\'s Task and images kept', async () => {
  const env = await newEnv('setup-claim');
  const repo = await newRepo(env, 'setup-claim-repo', true);
  const jobs = new JobStore(env.state);
  const history = new TicketHistory(env.state);
  const setup = setupOf(env.config, jobs, undefined, history);
  await setup.createTicket({ workspace: 'app', ticket: 'C-1', title: 'First', request: 'r' });
  assert.equal((await setup.workspaces())[0]!.suggested_key, 'C-2');
  const claimant = '---\nticket: C-2\ntitle: Claimed\nbase: main\n---\n\n# C-2: Claimed\n';
  let outcome: Promise<unknown> | undefined;
  await withTaskWriteLock(env.state, 'app', 'C-2', async () => {
    // Create of the prefilled key starts and waits for the lock; the key is claimed meanwhile.
    outcome = setup.createTicket({ workspace: 'app', ticket: 'C-2', title: 'Mine', request: 'mine' }).then(() => 'created', (error: unknown) => error);
    await new Promise((resolve) => setTimeout(resolve, 300));
    await writeFile(join(repo, '.software-factory', 'C-2.md'), claimant);
    await mkdir(join(repo, '.software-factory', 'C-2'));
    await writeFile(join(repo, '.software-factory', 'C-2', '1.png'), 'png');
  });
  const error = await outcome;
  assert.ok(error instanceof FactoryError && error.code === 'ticket_exists', String(error));
  assert.equal(error.message, 'C-2 exists: choose another key.');
  assert.equal(await readFile(join(repo, '.software-factory', 'C-2.md'), 'utf8'), claimant);
  assert.deepEqual(await readdir(join(repo, '.software-factory', 'C-2')), ['1.png']);
  assert.deepEqual(await history.read('app', 'C-2'), []);
  await assert.rejects(readFile(join(env.state, 'requests', 'app', 'C-2.md')), { code: 'ENOENT' });
  // The claim moves the suggestion on.
  assert.equal((await setup.workspaces())[0]!.suggested_key, 'C-3');
});

test('setup: JobStore.list skips an archived job directory unread, its job.json broken; listAll reports it', async () => {
  const env = await newEnv('setup-list-archive');
  const jobs = new JobStore(env.state);
  await jobs.write(jobOf('app', 'T-1', 'working'));
  // Not JSON, and a folder where the file should be: both would make list() fail if it read them.
  for (const [name, broken] of [['T-1.20261101T100000Z', 'file'], ['T-1.20261102T100000Z', 'folder']] as const) {
    const dir = join(env.state, 'jobs', 'app', name);
    await mkdir(broken === 'folder' ? join(dir, 'job.json') : dir, { recursive: true });
    if (broken === 'file') {
      await writeFile(join(dir, 'job.json'), '{');
    }
  }
  assert.deepEqual((await jobs.list()).map((job) => `${job.workspace}/${job.ticket}/${job.state}`), ['app/T-1/working']);
  const dirs = await jobs.listAll();
  assert.deepEqual(dirs.map(({ name, archived, job }) => ({ name, archived, ticket: job?.ticket })), [
    { name: 'T-1', archived: false, ticket: 'T-1' },
    { name: 'T-1.20261101T100000Z', archived: true, ticket: undefined },
    { name: 'T-1.20261102T100000Z', archived: true, ticket: undefined },
  ]);
  assert.equal(dirs[0]!.error, undefined);
  assert.equal(dirs[1]!.error, 'job.json is not valid JSON');
  assert.match(dirs[2]!.error ?? '', /EISDIR/);
});

test('setup: the lists read a Task file again only when it changed (an edit, a same-size replacement, a move), and taskTitle falls back to the moved archive copy', async () => {
  const env = await newEnv('setup-display');
  const repo = await newRepo(env, 'setup-display-repo', true);
  const jobs = new JobStore(env.state);
  const setup = setupOf(env.config, jobs);
  const dir = join(repo, '.software-factory');
  await putPart(repo, 'T-1', '');
  await putPart(repo, 'T-2', '');
  await mkdir(join(dir, 'archive'), { recursive: true });
  await writeFile(join(dir, 'archive', 'T-1.md'), '---\nticket: T-1\ntitle: Old one\nbase: main\n---\n');
  const row = (ticket: string) => async () => (await setup.tickets()).find((each) => each.ticket === ticket);

  // Read once each, then from the cache: the tickets, the job page's list, the card's title.
  assert.deepEqual((await setup.tickets()).map((each) => [each.ticket, each.title, each.draft]), [['T-1', 'Title T-1', false], ['T-2', 'Title T-2', false]]);
  assert.equal(setup.display.reads, 2);
  await setup.tickets();
  await setup.jobDependencies();
  assert.equal(await setup.taskTitle('app', 'T-1'), 'Title T-1');
  assert.equal(setup.display.reads, 2);
  // The archive copy: read once by chains, then archivedTickets takes it from the cache.
  await setup.chains();
  assert.deepEqual(await setup.archivedTickets(), [{ workspace: 'app', ticket: 'T-1', title: 'Old one' }]);
  assert.equal(setup.display.reads, 3);

  // An edit in place: the draft marker and lands_after reach the next read.
  await writeFile(join(dir, 'T-1.md'), `---\nticket: T-1\ntitle: Title T-1\nbase: main\nlands_after: [T-2]\n---\n\n${DRAFT_MARKER}\n`);
  const edited = (await row('T-1')())!;
  assert.deepEqual([edited.draft, edited.lands_after], [true, [{ workspace: 'app', ticket: 'T-2', state: 'planned' }]]);
  assert.equal(setup.display.reads, 4);

  // A replacement of the same size (another file renamed over it).
  const before = await readFile(join(dir, 'T-2.md'), 'utf8');
  const after = before.replace('title: Title T-2', 'title: Title X-2');
  assert.equal(after.length, before.length);
  await writeFile(join(dir, 'T-2.tmp'), after);
  await rename(join(dir, 'T-2.tmp'), join(dir, 'T-2.md'));
  assert.equal((await row('T-2')())!.title, 'Title X-2');
  assert.equal(setup.display.reads, 5);

  // The active file moved over the archive copy: the title falls back to the archive, read anew.
  await rename(join(dir, 'T-1.md'), join(dir, 'archive', 'T-1.md'));
  assert.equal(await setup.taskTitle('app', 'T-1'), 'Title T-1');
  assert.equal(setup.display.reads, 6);
  assert.deepEqual(await setup.archivedTickets(), [{ workspace: 'app', ticket: 'T-1', title: 'Title T-1' }]);
  assert.deepEqual((await setup.tickets()).map((each) => each.ticket), ['T-2']);
  assert.equal(setup.display.reads, 6);
});

test('setup: a ticket row has the workflow that its header names, null without one, and nothing where the header is refused: a repeated or wrong line, or a fault of its overrides; it follows an edit and costs no read of its own', async () => {
  const env = await newEnv('setup-task-workflow');
  const repo = await newRepo(env, 'setup-task-workflow-repo', true);
  const setup = setupOf(env.config, new JobStore(env.state));
  await putPart(repo, 'T-1', 'workflow: symphony # with a melody\n');
  await putPart(repo, 'T-2', '');
  await putPart(repo, 'T-3', 'workflow: symphony\nworkflow: symphony\n');
  await putPart(repo, 'T-4', 'workflow: Symphony\n');
  await putPart(repo, 'T-5', 'workflow: symphony\noverrides: nope\n');
  await putPart(repo, 'T-6', 'overrides: implement:model=opus\n');
  await putPart(repo, 'T-7', 'workflow: symphony\n', true);
  const named = async (): Promise<unknown[]> => (await ticketsPayload(setup, undefined, undefined)).tickets.map((row) => [row.ticket, Object.hasOwn(row, 'workflow') ? row.workflow : 'nothing']);
  assert.deepEqual(await named(), [['T-1', 'symphony'], ['T-2', null], ['T-3', 'nothing'], ['T-4', 'nothing'], ['T-5', 'nothing'], ['T-6', null]]);
  assert.deepEqual(await setup.archivedTickets(), [{ workspace: 'app', ticket: 'T-7', title: 'Title T-7' }]);
  const { reads } = setup.display;
  await named();
  assert.equal(setup.display.reads, reads);
  await putPart(repo, 'T-1', 'workflow: classic\n');
  assert.deepEqual((await named())[0], ['T-1', 'classic']);
  assert.equal(setup.display.reads, reads + 1);
});

test('setup: a Task file over MAX_TASK_BYTES is measured before anything is parsed: the lists skip it active (a large body or a large front matter block) and title it archived', async () => {
  // A large body after a small front matter block, and a front matter block that fills the file.
  const bigBody = (ticket: string, title: string) => `---\nticket: ${ticket}\ntitle: ${title}\nbase: main\n---\n${DRAFT_MARKER}\n${'x\n'.repeat(MAX_TASK_BYTES / 2)}`;
  const bigFront = (ticket: string, title: string) => `---\nticket: ${ticket}\ntitle: ${title}\nbase: main\n${'k: v\n'.repeat(MAX_TASK_BYTES / 4)}---\n${DRAFT_MARKER}\n`;
  for (const text of [bigBody('T-1', 'Big one'), bigFront('T-1', 'Big one'), bigBody('T-1', 'Big one').replace(/\n/g, '\r\n')]) {
    assert.ok(Buffer.byteLength(text) > MAX_TASK_BYTES);
    assert.deepEqual(taskDisplay(text), { fields: undefined, draft: false, bytes: Buffer.byteLength(text) });
  }
  // Under the limit: the whole text, as before.
  const small = draftContent('T-2', 'Small', 'main');
  assert.deepEqual(taskDisplay(small), { fields: parseFrontMatter(small), draft: true, bytes: Buffer.byteLength(small), workflow: null });

  const env = await newEnv('setup-display-big');
  const repo = await newRepo(env, 'setup-display-big-repo', true);
  const setup = setupOf(env.config, new JobStore(env.state));
  const dir = join(repo, '.software-factory');
  await mkdir(join(dir, 'archive'), { recursive: true });
  await writeFile(join(dir, 'T-1.md'), bigBody('T-1', 'Big one'));
  await writeFile(join(dir, 'T-4.md'), bigFront('T-4', 'Big front'));
  await writeFile(join(dir, 'archive', 'T-2.md'), bigBody('T-2', 'Big archived'));
  await writeFile(join(dir, 'archive', 'T-3.md'), `no front matter\n${'x\n'.repeat(MAX_TASK_BYTES / 2)}`);
  await writeFile(join(dir, 'archive', 'T-5.md'), bigFront('T-5', 'Big archived front'));
  assert.deepEqual(await setup.tickets(), []);
  assert.deepEqual(await setup.jobDependencies(), []);
  assert.deepEqual(await setup.chains(), []);
  assert.equal(await setup.taskTitle('app', 'T-1'), null);
  assert.equal(await setup.taskTitle('app', 'T-4'), null);
  assert.deepEqual(await setup.archivedTickets(), [
    { workspace: 'app', ticket: 'T-2', title: 'Big archived' }, { workspace: 'app', ticket: 'T-3', title: 'T-3' }, { workspace: 'app', ticket: 'T-5', title: 'Big archived front' },
  ]);
});

test('setup: a ticket\'s Context owner: saved by createTicket in <state>/requests/<ws>/<ticket>.owner, read safely (missing or unknown is chatgpt), switched by setTicketOwner with the ticket actions\' checks, deleted with the ticket', async () => {
  const env = await newEnv('setup-owner');
  const repo = await newRepo(env, 'setup-owner-repo', true);
  const jobs = new JobStore(env.state);
  const setup = setupOf(env.config, jobs);
  const ownerFile = (ticket: string): string => join(env.state, 'requests', 'app', `${ticket}.owner`);
  const rowOwner = async (ticket: string): Promise<string | undefined> => (await setup.tickets()).find((row) => row.ticket === ticket)?.owner;
  await setup.createTicket({ workspace: 'app', ticket: 'T-1', title: 'One', request: 'r', owner: 'claude_code' });
  await setup.createTicket({ workspace: 'app', ticket: 'T-2', title: 'Two', request: 'r', owner: 'chatgpt' });
  assert.deepEqual([await readFile(ownerFile('T-1'), 'utf8'), await readFile(ownerFile('T-2'), 'utf8')], ['claude_code', 'chatgpt']);
  assert.deepEqual([await rowOwner('T-1'), await rowOwner('T-2')], ['claude_code', 'chatgpt']);

  // Read safely: no file (a Task file written without New ticket), unknown text or a directory is chatgpt.
  await putTask(env, repo, 'T-3', 'Three');
  assert.equal(await rowOwner('T-3'), 'chatgpt');
  for (const text of ['claude', 'CLAUDE_CODE', '', 'chatgpt\n', 'claude_code and more']) {
    await writeFile(ownerFile('T-2'), text);
    assert.equal(await rowOwner('T-2'), 'chatgpt', JSON.stringify(text));
  }
  await writeFile(ownerFile('T-2'), 'claude_code\n');
  assert.equal(await rowOwner('T-2'), 'claude_code');
  await mkdir(ownerFile('T-3'));
  assert.equal(await rowOwner('T-3'), 'chatgpt');
  await rm(ownerFile('T-3'), { recursive: true });

  // The switch: the file rewritten, the ticket's row answered with the new owner.
  const switched = await setup.setTicketOwner('app', 'T-3', 'claude_code');
  assert.deepEqual([switched.ticket, switched.title, switched.owner], ['T-3', 'Three', 'claude_code']);
  assert.deepEqual([await readFile(ownerFile('T-3'), 'utf8'), await rowOwner('T-3')], ['claude_code', 'claude_code']);
  assert.equal((await setup.setTicketOwner('app', 'T-1', 'chatgpt')).owner, 'chatgpt');
  assert.equal(await readFile(ownerFile('T-1'), 'utf8'), 'chatgpt');

  // Refused as the other ticket actions: bad names, no Task file, a live job; nothing written.
  await refused(setup.setTicketOwner('App', 'T-1', 'claude_code'), 'invalid_name');
  await refused(setup.setTicketOwner('app', '../T-1', 'claude_code'), 'invalid_ticket');
  await refused(setup.setTicketOwner('app', 'T-9', 'claude_code'), 'task_not_found');
  await assert.rejects(readFile(ownerFile('T-9')), { code: 'ENOENT' });
  await jobs.write(jobOf('app', 'T-1', 'working'));
  await refused(setup.setTicketOwner('app', 'T-1', 'claude_code'), 'job_active');
  assert.equal(await readFile(ownerFile('T-1'), 'utf8'), 'chatgpt');
  // A finished job keeps the switch.
  await jobs.write(jobOf('app', 'T-1', 'pushed'));
  assert.equal((await setup.setTicketOwner('app', 'T-1', 'claude_code')).owner, 'claude_code');

  // Delete takes the owner with the words.
  await setup.deleteTicket('app', 'T-2');
  await assert.rejects(readFile(ownerFile('T-2')), { code: 'ENOENT' });
  await assert.rejects(readFile(join(env.state, 'requests', 'app', 'T-2.md')), { code: 'ENOENT' });
});

test('setup: taskText reads the Task file or its archived copy through the reader; taskTitle is the title (active, else archived) or null', async () => {
  const env = await newEnv('setup-task-text');
  const repo = await newRepo(env, 'setup-task-text-repo', true);
  const jobs = new JobStore(env.state);
  const setup = setupOf(env.config, jobs);
  await putTask(env, repo, 'T-1', 'First <b>one</b>');
  const text = await setup.taskText('app', 'T-1');
  assert.equal(text, await readFile(join(repo, '.software-factory', 'T-1.md'), 'utf8'));
  assert.equal(await setup.taskTitle('app', 'T-1'), 'First <b>one</b>');
  // The archive only with archived; the active file is not read then.
  await refused(setup.taskText('app', 'T-1', true), 'task_not_found');
  await mkdir(join(repo, '.software-factory', 'archive'), { recursive: true });
  await writeFile(join(repo, '.software-factory', 'archive', 'T-0.md'), '---\nticket: T-0\ntitle: Zero\nbase: main\n---\n\nOld.\n');
  assert.equal(await setup.taskText('app', 'T-0', true), '---\nticket: T-0\ntitle: Zero\nbase: main\n---\n\nOld.\n');
  await refused(setup.taskText('app', 'T-0'), 'task_not_found');
  // The title of an archived Task file comes from the archive (SF-057); the active file wins.
  assert.equal(await setup.taskTitle('app', 'T-0'), 'Zero');
  await writeFile(join(repo, '.software-factory', 'archive', 'T-1.md'), '---\nticket: T-1\ntitle: Archived one\nbase: main\n---\n');
  assert.equal(await setup.taskTitle('app', 'T-1'), 'First <b>one</b>');
  // The reader's refusals: not a Task file of the ticket, bad names, an unknown workspace.
  await writeFile(join(repo, '.software-factory', 'T-2.md'), '---\nticket: T-9\ntitle: Wrong\nbase: main\n---\n');
  await refused(setup.taskText('app', 'T-2'), 'invalid_content');
  await refused(setup.taskText('App', 'T-1'), 'invalid_name');
  await refused(setup.taskText('app', '../T-1'), 'invalid_ticket');
  await refused(setup.taskText('other', 'T-1'), 'workspace_not_found');
  for (const [workspace, ticket] of [['App', 'T-1'], ['app', '../T-1'], ['other', 'T-1'], ['app', 'T-3']]) {
    assert.equal(await setup.taskTitle(workspace!, ticket!), null, `${workspace}/${ticket}`);
  }
});

test('setup (SF-081): createTicket records "created" by you; saveTask writes over the version read only, records "edited", and keeps the writer\'s refusals', async () => {
  const env = await newEnv('setup-save-task');
  const repo = await newRepo(env, 'setup-save-task-repo', true);
  const jobs = new JobStore(env.state);
  const history = new TicketHistory(env.state);
  const setup = setupOf(env.config, jobs, undefined, history);
  await setup.createTicket({ workspace: 'app', ticket: 'T-1', title: 'One', request: 'r' });
  const path = join(repo, '.software-factory', 'T-1.md');
  const skeleton = await readFile(path, 'utf8');
  assert.deepEqual((await history.read('app', 'T-1')).map((event) => [event.kind, event.by, event.sha256]), [['created', 'you', taskSha256(skeleton)]]);

  // taskFile: the text, its sha256 and the file's modification time.
  const file = await setup.taskFile('app', 'T-1');
  assert.deepEqual([file.text, file.sha256], [skeleton, taskSha256(skeleton)]);
  assert.ok(!Number.isNaN(Date.parse(file.mtime)));

  const plan = '---\nticket: T-1\ntitle: One\nbase: main\nscope: [src/**]\n---\n\n# T-1: One\n\nDo it.\n';
  const saved = await setup.saveTask('app', 'T-1', plan, file.sha256);
  assert.deepEqual(saved, { path: '.software-factory/T-1.md', status: 'replaced', bytes: Buffer.byteLength(plan), sha256: taskSha256(plan) });
  assert.equal(await readFile(path, 'utf8'), plan);
  assert.deepEqual((await history.read('app', 'T-1')).map((event) => [event.kind, event.by, event.sha256]), [['created', 'you', taskSha256(skeleton)], ['edited', 'you', taskSha256(plan)]]);

  // The page's version is not the file's any more (write_task wrote meanwhile): refused, unchanged.
  assert.match(await refused(setup.saveTask('app', 'T-1', `${plan}More.\n`, file.sha256), 'task_changed'), /changed since this version was read/);
  // The writer's own refusals: not a Task file of the ticket, a job running on it, bad names, an unknown workspace, a gone file.
  await refused(setup.saveTask('app', 'T-1', '---\nticket: T-2\ntitle: x\nbase: main\n---\n', taskSha256(plan)), 'invalid_content');
  await jobs.write(jobOf('app', 'T-1', 'working'));
  await refused(setup.saveTask('app', 'T-1', `${plan}More.\n`, taskSha256(plan)), 'job_active');
  await refused(setup.saveTask('App', 'T-1', plan, taskSha256(plan)), 'invalid_name');
  await refused(setup.saveTask('app', '../T-1', plan, taskSha256(plan)), 'invalid_ticket');
  await refused(setup.saveTask('other', 'T-1', plan, taskSha256(plan)), 'workspace_not_found');
  await refused(setup.saveTask('app', 'T-9', '---\nticket: T-9\ntitle: x\nbase: main\n---\n', taskSha256(plan)), 'task_not_found');
  assert.equal(await readFile(path, 'utf8'), plan);
  assert.equal((await history.read('app', 'T-1')).length, 2);

  // Without a history nothing is recorded.
  const plain = setupOf(env.config, jobs);
  await plain.createTicket({ workspace: 'app', ticket: 'T-2', title: 'Two', request: 'r' });
  assert.deepEqual(await history.read('app', 'T-2'), []);
});

// A Task file with lands_after, written as the Context owner would (raw, into .software-factory/).
async function putLanding(repo: string, ticket: string, landsAfter: string, archived = false): Promise<void> {
  const dir = join(repo, '.software-factory', ...(archived ? ['archive'] : []));
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${ticket}.md`), `---\nticket: ${ticket}\ntitle: Title ${ticket}\nbase: main\nlands_after: [${landsAfter}]\n---\n\n# ${ticket}\n`);
}

// A commit on a new branch of the checkout, back on main after; its sha.
function branchWithCommit(repo: string, branch: string): string {
  git(repo, 'checkout', '-q', '-b', branch);
  git(repo, 'commit', '-q', '--allow-empty', '-m', `work of ${branch}`);
  const sha = git(repo, 'rev-parse', 'HEAD').trim();
  git(repo, 'checkout', '-q', 'main');
  return sha;
}

test('setup (SF-084): lands_after with each dependency state from the jobs, the merge request and Git; another workspace; missing; a cycle; the Git answer cached 30 s', async () => {
  const env = await newEnv('setup-deps');
  const repo = await newRepo(env, 'setup-deps-app', true);
  const web = await newRepo({ ...env, config: join(temp, 'setup-deps-web-config') }, 'setup-deps-web', true);
  await saveRegistry({ workspaces: { app: { read_checkout: repo }, web: { read_checkout: web } } }, env.config);
  const jobs = new JobStore(env.state);
  let clock = 1_000_000;
  const setup = setupOf(env.config, jobs, () => clock);

  // MERGED: pushed, no merge request recorded, its branch merged into origin/main (Git decides).
  branchWithCommit(repo, 'MERGED-x');
  git(repo, 'push', '-q', 'origin', 'MERGED-x:main');
  git(repo, 'fetch', '-q', 'origin');
  git(repo, 'merge', '-q', '--ff-only', 'origin/main');
  await jobs.write({ ...jobOf('app', 'MERGED', 'pushed'), branch: 'MERGED-x' });
  // RECORDED: pushed, the merge request recorded merged; no branch anywhere.
  await jobs.write({ ...jobOf('app', 'RECORDED', 'pushed'), branch: 'gone-x', mr: { host: 'github', number: 7, url: 'https://example.test/7', state: 'merged' } });
  // PUSHED: pushed, no merge request recorded, its branch not in origin/main (Git decides).
  branchWithCommit(repo, 'PUSHED-x');
  await jobs.write({ ...jobOf('app', 'PUSHED', 'pushed'), branch: 'PUSHED-x' });
  // OPEN and CLOSED: pushed, the merge request recorded open or closed: a known state, not merged,
  // even with the branch in origin/main (Git is not asked).
  for (const [ticket, mrState, number] of [['OPEN', 'open', 8], ['CLOSED', 'closed', 9]] as const) {
    branchWithCommit(repo, `${ticket}-x`);
    git(repo, 'push', '-q', 'origin', `${ticket}-x:main`);
    git(repo, 'fetch', '-q', 'origin');
    git(repo, 'merge', '-q', '--ff-only', 'origin/main');
    await jobs.write({ ...jobOf('app', ticket, 'pushed'), branch: `${ticket}-x`, mr: { host: 'github', number, url: `https://example.test/${number}`, state: mrState } });
  }
  // MOVED: pushed, the commit it pushed not merged; the local branch since reset onto main does not count.
  const pushedTip = branchWithCommit(repo, 'MOVED-x');
  git(repo, 'branch', '-q', '-f', 'MOVED-x', 'main');
  await jobs.write({ ...jobOf('app', 'MOVED', 'pushed'), branch: 'MOVED-x', prepared_commit: pushedTip });
  // RUNNING: a live job (with a Task file that lands after LOOP-A).
  await putLanding(repo, 'RUNNING', 'LOOP-A');
  await jobs.write(jobOf('app', 'RUNNING', 'awaiting_review'));
  // PLANNED: a Task file, a failed job. OLD: only an archived Task file, its job archived aborted.
  await putLanding(repo, 'PLANNED', '');
  await jobs.write(jobOf('app', 'PLANNED', 'failed'));
  await putLanding(repo, 'OLD', '', true);
  await jobs.write(jobOf('app', 'OLD', 'aborted'));
  await jobs.archive('app', 'OLD');
  // ARCHIVED: no Task file; its last job, archived, pushed and recorded merged (an older archived one aborted).
  await jobs.write(jobOf('app', 'ARCHIVED', 'aborted'));
  await jobs.archive('app', 'ARCHIVED');
  await new Promise((done) => setTimeout(done, 1100));
  await jobs.write({ ...jobOf('app', 'ARCHIVED', 'pushed'), mr: { host: 'gitlab', number: 2, url: 'https://example.test/2', state: 'merged' } });
  await jobs.archive('app', 'ARCHIVED');
  // SHELVED: its Task file archived with its job, pushed and not merged (no merge request, the
  // branch not in origin/main): planned, as an archived Task file whose job was not merged.
  // ABANDONED: the same job without any Task file: pushed.
  for (const ticket of ['SHELVED', 'ABANDONED']) {
    await jobs.write({ ...jobOf('app', ticket, 'pushed'), branch: `${ticket}-x`, prepared_commit: branchWithCommit(repo, `${ticket}-x`) });
    await jobs.archive('app', ticket);
  }
  await putLanding(repo, 'SHELVED', '', true);
  // web/W-1: planned in the other workspace.
  await putLanding(web, 'W-1', '');

  await putLanding(repo, 'MAIN', 'MERGED, RECORDED, PUSHED, OPEN, CLOSED, MOVED, RUNNING, PLANNED, OLD, ARCHIVED, SHELVED, ABANDONED, web/W-1, NOWHERE, ghost/G-1, app/MERGED');
  // A cycle of two: listed with its states, no recursion.
  await putLanding(repo, 'LOOP-A', 'LOOP-B');
  await putLanding(repo, 'LOOP-B', 'LOOP-A');

  const rows = await setup.tickets();
  assert.deepEqual(rows.map((row) => `${row.workspace}/${row.ticket}`), ['app/LOOP-A', 'app/LOOP-B', 'app/MAIN', 'app/PLANNED', 'web/W-1']);
  const main = rows.find((row) => row.ticket === 'MAIN')!;
  assert.deepEqual(main.lands_after, [
    { workspace: 'app', ticket: 'MERGED', state: 'merged' },
    { workspace: 'app', ticket: 'RECORDED', state: 'merged' },
    { workspace: 'app', ticket: 'PUSHED', state: 'pushed' },
    { workspace: 'app', ticket: 'OPEN', state: 'pushed' },
    { workspace: 'app', ticket: 'CLOSED', state: 'pushed' },
    { workspace: 'app', ticket: 'MOVED', state: 'pushed' },
    { workspace: 'app', ticket: 'RUNNING', state: 'running' },
    { workspace: 'app', ticket: 'PLANNED', state: 'planned' },
    { workspace: 'app', ticket: 'OLD', state: 'planned' },
    { workspace: 'app', ticket: 'ARCHIVED', state: 'merged' },
    { workspace: 'app', ticket: 'SHELVED', state: 'planned' },
    { workspace: 'app', ticket: 'ABANDONED', state: 'pushed' },
    { workspace: 'web', ticket: 'W-1', state: 'planned' },
    { workspace: 'app', ticket: 'NOWHERE', state: 'missing' },
    { workspace: 'ghost', ticket: 'G-1', state: 'missing' },
  ]);
  assert.deepEqual(rows.find((row) => row.ticket === 'LOOP-A')!.lands_after, [{ workspace: 'app', ticket: 'LOOP-B', state: 'planned' }]);
  assert.deepEqual(rows.find((row) => row.ticket === 'LOOP-B')!.lands_after, [{ workspace: 'app', ticket: 'LOOP-A', state: 'planned' }]);
  assert.deepEqual(rows.find((row) => row.ticket === 'PLANNED')!.lands_after, []);
  // The live job's Task file: the job page's Waits for.
  assert.deepEqual(await setup.jobDependencies(), [{ workspace: 'app', ticket: 'RUNNING', lands_after: [{ workspace: 'app', ticket: 'LOOP-A', state: 'planned' }] }]);

  // PUSHED gets merged on the host: Git's answer is kept for 30 s per ticket, then asked again.
  git(repo, 'checkout', '-q', '-b', 'host-merge', 'origin/main');
  git(repo, 'merge', '-q', '--no-ff', '-m', 'Merge PUSHED-x', 'PUSHED-x');
  git(repo, 'push', '-q', 'origin', 'host-merge:main');
  git(repo, 'checkout', '-q', 'main');
  git(repo, 'fetch', '-q', 'origin');
  const stateOf = async (ticket: string) => (await setup.tickets()).find((row) => row.ticket === 'MAIN')!.lands_after.find((dep) => dep.ticket === ticket)!.state;
  clock += MERGE_CHECK_TTL_MS - 1;
  assert.equal(await stateOf('PUSHED'), 'pushed');
  clock += 1;
  assert.equal(await stateOf('PUSHED'), 'merged');
  // A job state change is seen at once (no cache beyond Git's answer): RUNNING pushed, not merged.
  await jobs.write({ ...jobOf('app', 'RUNNING', 'pushed'), branch: 'RUNNING-x', prepared_commit: branchWithCommit(repo, 'RUNNING-x') });
  git(repo, 'branch', '-q', '-D', 'RUNNING-x');
  assert.equal(await stateOf('RUNNING'), 'pushed');
  assert.deepEqual(await setup.jobDependencies(), []);

  // merged_on_target in OPEN's events.jsonl wins over its open merge request. The log is read once
  // while it stays; appended, replaced by a log of the same size, or removed, it is read anew.
  const log = jobs.eventsPath('app', 'OPEN');
  const marker = '{"ts":"2026-11-02T10:00:00.000Z","type":"merged_on_target"}\n';
  await writeFile(log, '{"ts":"2026-11-01T10:00:00.000Z","type":"state","state":{"from":"preparing_mr","to":"pushed"}}\n');
  const reads = targetMarks.reads;
  assert.equal(await stateOf('OPEN'), 'pushed');
  assert.equal(await stateOf('OPEN'), 'pushed');
  assert.equal(targetMarks.reads, reads + 1);
  await appendFile(log, marker);
  assert.equal(await stateOf('OPEN'), 'merged');
  assert.equal(await stateOf('OPEN'), 'merged');
  assert.equal(targetMarks.reads, reads + 2);
  const same = (await readFile(log, 'utf8')).replace('"merged_on_target"', '"merged_on_targex"');
  await writeFile(`${log}.new`, same);
  await rename(`${log}.new`, log);
  assert.equal(await stateOf('OPEN'), 'pushed');
  assert.equal(targetMarks.reads, reads + 3);
  await appendFile(log, marker);
  assert.equal(await stateOf('OPEN'), 'merged');
  await rm(log);
  assert.equal(await stateOf('OPEN'), 'pushed');
  assert.equal(targetMarks.reads, reads + 4);
});

test('setup: a run that completed without a change is passed over: the newest other one decides the state, the base for the fetch, the merge and the landing time; completed where that one was not pushed or there is none', async () => {
  const env = await newEnv('setup-completed');
  const repo = await newRepo(env, 'setup-completed-app', true);
  const jobs = new JobStore(env.state);
  const setup = setupOf(env.config, jobs);
  const at = '2026-11-20T09:00:00.000Z';
  const mr = (state: 'merged' | 'open') => ({ host: 'github' as const, number: 7, url: 'https://example.test/7', state, ...(state === 'merged' ? { merged_at: at } : {}) });
  // A landing that only Git knows: the branch is in origin/main, no merge request recorded.
  const tip = branchWithCommit(repo, 'BY-GIT-x');
  git(repo, 'push', '-q', 'origin', 'BY-GIT-x:main');
  git(repo, 'fetch', '-q', 'origin');
  const unmerged = branchWithCommit(repo, 'UNMERGED-x');

  // The runs, each on a base of its own, that tells which one was chosen.
  type Run = Partial<Job> & Pick<Job, 'state'>;
  const landed: Run = { state: 'pushed', base: 'landed', mr: mr('merged') };
  const pushed: Run = { state: 'pushed', base: 'pushed', mr: mr('open') };
  const failed: Run = { state: 'failed', base: 'failed' };
  const completed: Run = { state: 'completed', base: 'completed' };
  const unreadable = 'unreadable';
  // Oldest first; with current, the last one is the job's own record, else every run is archived.
  const histories: Array<{ ticket: string; runs: Array<Run | typeof unreadable>; current?: false; task?: 'active' | 'archived'; expected: [state: string, base: string | undefined, landedAt: string | undefined] }> = [
    { ticket: 'ALONE', runs: [completed], task: 'active', expected: ['completed', undefined, undefined] },
    { ticket: 'NO-TASK', runs: [completed], expected: ['completed', undefined, undefined] },
    { ticket: 'SHELVED', runs: [completed], current: false, task: 'archived', expected: ['completed', undefined, undefined] },
    { ticket: 'AFTER-LANDED', runs: [landed, completed], task: 'active', expected: ['merged', 'landed', at] },
    { ticket: 'BY-GIT', runs: [{ state: 'pushed', branch: 'BY-GIT-x', prepared_commit: tip }, completed], task: 'active', expected: ['merged', 'main', undefined] },
    { ticket: 'AFTER-PUSHED', runs: [pushed, completed], task: 'active', expected: ['pushed', 'pushed', undefined] },
    { ticket: 'UNMERGED', runs: [{ state: 'pushed', branch: 'UNMERGED-x', prepared_commit: unmerged }, completed], task: 'active', expected: ['pushed', 'main', undefined] },
    { ticket: 'PUSHED-SHELVED', runs: [pushed, completed], current: false, task: 'archived', expected: ['planned', 'pushed', undefined] },
    { ticket: 'AFTER-FAILED', runs: [failed, completed], task: 'active', expected: ['completed', 'failed', undefined] },
    { ticket: 'RUNNING', runs: [landed, completed, { state: 'running_step', base: 'running' }], task: 'active', expected: ['running', 'running', undefined] },
    // A run after the completed one decides.
    { ticket: 'FAILED-LAST', runs: [completed, failed], task: 'active', expected: ['planned', 'failed', undefined] },
    { ticket: 'LANDED-LAST', runs: [completed, landed], task: 'active', expected: ['merged', 'landed', at] },
    // Three runs: every completed one is passed over, but no run before the one that decides is asked.
    { ticket: 'TWICE', runs: [landed, completed, completed], task: 'active', expected: ['merged', 'landed', at] },
    { ticket: 'TWICE-SHELVED', runs: [landed, completed, completed], current: false, task: 'archived', expected: ['merged', 'landed', at] },
    { ticket: 'TWICE-GAP', runs: [landed, completed, unreadable, completed], task: 'active', expected: ['merged', 'landed', at] },
    { ticket: 'NOT-ASKED', runs: [landed, failed, completed], task: 'active', expected: ['completed', 'failed', undefined] },
  ];
  for (const { ticket, runs, current, task } of histories) {
    for (const [index, run] of runs.entries()) {
      await jobs.write({ ...jobOf('app', ticket, 'completed'), ...(run === unreadable ? {} : run) });
      if (current === false || index < runs.length - 1) {
        const archive = join(jobs.root, 'app', `${ticket}.2026110${index + 1}T100000Z`);
        await rename(jobs.dir('app', ticket), archive);
        await (run === unreadable ? writeFile(join(archive, 'job.json'), '{"state":"fai') : undefined);
      }
    }
    await (task === undefined ? undefined : putLanding(repo, ticket, '', task === 'archived'));
  }
  await putLanding(repo, 'MAIN', histories.map(({ ticket }) => ticket).join(', '));

  const refs = histories.map(({ ticket }) => ({ workspace: 'app', ticket }));
  const expected = histories.map(({ ticket, expected: [state] }) => `${ticket}: ${state}`);
  const said = (rows: Array<{ ticket: string; state: string }>): string[] => rows.map((row) => `${row.ticket}: ${row.state}`);
  assert.deepEqual(said((await setup.tickets()).find((row) => row.ticket === 'MAIN')!.lands_after), expected);
  assert.deepEqual(said(await setup.dependencyStates(refs, { fresh: true })), expected);
  for (const { ticket, expected: [state, base, landedAt] } of histories) {
    const ref = { workspace: 'app', ticket };
    assert.deepEqual([await setup.lastJobBase(ref), await ticketMerged(jobs, ref, repo), await ticketLandedAt(jobs, ref, async () => repo)], [base, state === 'merged', landedAt], ticket);
  }

  // A landing that only the log of the archived run dates counts too.
  const log = '{"ts":"2026-11-21T10:00:00.000Z","type":"merged_on_target","merged_at":"2026-11-21T09:00:00.000Z"}\n';
  await writeFile(join(jobs.root, 'app', 'BY-GIT.20261101T100000Z', 'events.jsonl'), log);
  assert.equal(await ticketLandedAt(jobs, { workspace: 'app', ticket: 'BY-GIT' }, async () => undefined), '2026-11-21T09:00:00.000Z');
});

test('setup: the tickets payload without a queue and Task checks verifies each workspace once per build and reads each Task file and events log once while they stay', async () => {
  const env = await newEnv('setup-payload');
  const repo = await newRepo(env, 'setup-payload-app', true);
  const plain = join(temp, 'setup-payload-plain');
  await mkdir(plain, { recursive: true });
  await saveRegistry({ workspaces: { app: { read_checkout: repo }, broken: { read_checkout: plain }, gone: { read_checkout: join(temp, 'setup-payload-gone') } } }, env.config);
  const jobs = new JobStore(env.state);
  const setup = setupOf(env.config, jobs);
  // P-1 and P-2: the parts of APP-1, P-2 after P-1; P-1 after M-1, pushed and found on its target.
  await putPart(repo, 'P-1', 'part_of: APP-1\nslice: 1/2\nlands_after: [M-1]\n');
  await putPart(repo, 'P-2', 'part_of: APP-1\nslice: 2/2\nlands_after: [P-1]\n');
  await writeFile(join(repo, '.software-factory', 'P-3.md'), draftContent('P-3', 'Draft', 'main'));
  await putLanding(repo, 'R-1', 'P-2');
  await jobs.write(jobOf('app', 'R-1', 'working'));
  await putPart(repo, 'A-1', '', true);
  await jobs.write(jobOf('app', 'M-1', 'pushed'));
  await jobs.appendEvent('app', 'M-1', { ts: '2026-11-02T10:00:00.000Z', iteration: 0, type: 'merged_on_target', commit: 'c'.repeat(40), target: 'main' });

  // A Git that logs where it was asked for the work tree root.
  const bin = join(temp, 'setup-payload-bin');
  const calls = join(temp, 'setup-payload-toplevel.log');
  await mkdir(bin, { recursive: true });
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  await writeFile(join(bin, 'git'), `#!/bin/sh\nfor arg in "$@"; do\n  if [ "$arg" = --show-toplevel ]; then pwd -P >> '${calls}'; fi\ndone\nexec '${real}' "$@"\n`, { mode: 0o755 });
  const toplevels = async () => (await readFile(calls, 'utf8').catch(() => '')).split('\n').filter((line) => line !== '');

  const ticket = (id: string, title: string, draft: boolean, landsAfter: Array<{ workspace: string; ticket: string; state: string }>) => {
    const message = ticketConversation('app', id, undefined, [], 'chatgpt');
    return {
      workspace: 'app', ticket: id, title, base: 'main', draft, request: null, owner: 'chatgpt', planning_chat: null, job: null, lands_after: landsAfter, attachments: [], workflow: null,
      conversation: { message, url: conversationUrl(message) }, queue_position: null, queue_error: null, queue_reason: null, queue_force: false, queue_retry: null, planner_waiting_since: null,
      queue_queued_at: null,
    };
  };
  const expected = {
    tickets: [
      ticket('P-1', 'Title P-1', false, [{ workspace: 'app', ticket: 'M-1', state: 'merged' }]),
      ticket('P-2', 'Title P-2', false, [{ workspace: 'app', ticket: 'P-1', state: 'planned' }]),
      ticket('P-3', 'Draft', true, []),
    ],
    archived: [{ workspace: 'app', ticket: 'A-1', title: 'Title A-1' }],
    job_lands_after: [{ workspace: 'app', ticket: 'R-1', lands_after: [{ workspace: 'app', ticket: 'P-2', state: 'planned' }] }],
    chains: [{ workspace: 'app', ticket: 'APP-1', count: 2, parts: [{ ticket: 'P-1', n: 1, base: 'main', state: 'planned' }, { ticket: 'P-2', n: 2, base: 'main', state: 'planned' }] }],
    queue: null,
  };
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try {
    const marks = targetMarks.reads;
    assert.deepEqual(await ticketsPayload(setup, undefined, undefined), expected);
    // app and broken are verified once each (gone has no path to verify); five Task files, one log.
    assert.deepEqual(await toplevels(), [repo, plain]);
    assert.equal(setup.display.reads, 5);
    assert.equal(targetMarks.reads, marks + 1);
    // The next build verifies again, and reads nothing that stayed.
    assert.deepEqual(await ticketsPayload(setup, undefined, undefined), expected);
    assert.deepEqual(await toplevels(), [repo, plain, repo, plain]);
    assert.equal(setup.display.reads, 5);
    assert.equal(targetMarks.reads, marks + 1);
  } finally {
    process.env.PATH = path;
  }
});

// A Task file with the front matter lines front, written raw into .software-factory/ (or its archive/).
async function putPart(repo: string, ticket: string, front: string, archived = false): Promise<void> {
  const dir = join(repo, '.software-factory', ...(archived ? ['archive'] : []));
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${ticket}.md`), `---\nticket: ${ticket}\ntitle: Title ${ticket}\nbase: main\n${front}---\n\n# ${ticket}\n`);
}

test('setup (SF-262): chains reads the active and archived Task files; the live job\'s state first, else the dependency rule\'s; an active copy wins; no slice, no part; a broken archived job record counts as none', async () => {
  const env = await newEnv('setup-chains');
  const repo = await newRepo(env, 'setup-chains-app', true);
  const jobs = new JobStore(env.state);
  const setup = setupOf(env.config, jobs);
  assert.deepEqual(await setup.chains(), []);

  // T-1: archived, its pushed job recorded merged archived with it.
  await putPart(repo, 'T-1', 'part_of: APP-12\nslice: 1/4\n', true);
  await jobs.write({ ...jobOf('app', 'T-1', 'pushed'), mr: { host: 'github', number: 1, url: 'https://example.test/1', state: 'merged' } });
  await jobs.archive('app', 'T-1');
  // T-2: active, waits for review still on the part before it.
  await putPart(repo, 'T-2', 'part_of: APP-12\nslice: 2/4\n');
  await jobs.write({ ...jobOf('app', 'T-2', 'ready_for_human_review'), builds_on: 'T-1', builds_on_commit: 'c'.repeat(40) });
  // T-3: active and archived (another slice in the archive), no job.
  await putPart(repo, 'T-3', 'part_of: APP-12\nslice: 3/4\n');
  await putPart(repo, 'T-3', 'part_of: APP-12\nslice: 4/5\n', true);
  // T-4: part_of without slice.
  await putPart(repo, 'T-4', 'part_of: APP-12\n');
  // T-6: archived, not a part, its job record broken.
  await putPart(repo, 'T-6', '', true);
  await mkdir(join(env.state, 'jobs', 'app', 'T-6'), { recursive: true });
  await writeFile(join(env.state, 'jobs', 'app', 'T-6', 'job.json'), '{');

  assert.deepEqual(await setup.chains(), [{
    workspace: 'app', ticket: 'APP-12', count: 4, parts: [
      { ticket: 'T-1', n: 1, base: 'main', state: 'merged' },
      { ticket: 'T-2', n: 2, base: 'main', state: 'on_part' },
      { ticket: 'T-3', n: 3, base: 'main', state: 'planned' },
    ],
  }]);
  // tickets and jobDependencies read the active Task files only, as before.
  assert.deepEqual((await setup.tickets()).map((row) => row.ticket), ['T-3', 'T-4']);
  assert.deepEqual(await setup.jobDependencies(), []);
  // An active Task file's broken job record still fails the reads.
  await putPart(repo, 'T-6', '');
  await refused(setup.chains(), 'job_invalid');
  await refused(setup.tickets(), 'job_invalid');
});

test('setup (SF-064): the images folder moves with archive and restore, goes with delete; restore over an existing folder is refused; a new ticket starts without images', async () => {
  const env = await newEnv('setup-images');
  const repo = await newRepo(env, 'setup-images-repo', false);
  const jobs = new JobStore(env.state);
  const setup = setupOf(env.config, jobs);
  const dir = join(repo, '.software-factory');
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
  await setup.createTicket({ workspace: 'app', ticket: 'T-1', title: 'One', request: 'r' });
  assert.deepEqual(await setup.addAttachment('app', 'T-1', PNG), { name: '1.png', bytes: PNG.length, type: 'image/png' });
  assert.deepEqual((await setup.tickets())[0]!.attachments, [{ name: '1.png', bytes: PNG.length, type: 'image/png' }]);
  assert.deepEqual((await setup.readAttachment('app', 'T-1', '1.png')).data, PNG);

  // Archive: the folder follows the Task file and replaces an older archived one; the reference resolves next to it.
  await mkdir(join(dir, 'archive', 'T-1'), { recursive: true });
  await writeFile(join(dir, 'archive', 'T-1', 'old.png'), PNG);
  await setup.archiveTicket('app', 'T-1');
  assert.deepEqual(await readdir(join(dir, 'archive', 'T-1')), ['1.png']);
  assert.equal(await readFile(join(dir, 'archive', 'T-1.md'), 'utf8').then(() => true), true);
  await assert.rejects(readdir(join(dir, 'T-1')), { code: 'ENOENT' });
  // An archived ticket's images cannot be changed.
  await refused(setup.addAttachment('app', 'T-1', PNG), 'task_not_found');

  // Restore: refused while .software-factory/T-1/ exists, before anything moves; then the folder comes back.
  await mkdir(join(dir, 'T-1'));
  assert.match(await refused(setup.restoreTicket('app', 'T-1'), 'ticket_exists'), /T-1\/ already exists/);
  assert.deepEqual([await readdir(join(dir, 'archive', 'T-1')), (await readdir(join(dir, 'archive'))).includes('T-1.md')], [['1.png'], true]);
  await rm(join(dir, 'T-1'), { recursive: true });
  await setup.restoreTicket('app', 'T-1');
  assert.deepEqual(await readdir(join(dir, 'T-1')), ['1.png']);
  assert.deepEqual((await readdir(join(dir, 'archive'))).sort(), []);

  // Archive again without images: the older archived images go with the older archived Task file.
  await rm(join(dir, 'T-1'), { recursive: true });
  await setup.archiveTicket('app', 'T-1');
  await assert.rejects(readdir(join(dir, 'archive', 'T-1')), { code: 'ENOENT' });
  await setup.restoreTicket('app', 'T-1');
  await setup.addAttachment('app', 'T-1', PNG);

  // Delete: the active folder and an archived one go with the Task files.
  await mkdir(join(dir, 'archive', 'T-1'), { recursive: true });
  await writeFile(join(dir, 'archive', 'T-1', '2.png'), PNG);
  const deleted = await setup.deleteTicket('app', 'T-1');
  assert.deepEqual(deleted.deleted, ['.software-factory/T-1.md', '.software-factory/T-1/', '.software-factory/archive/T-1/']);
  await assert.rejects(readdir(join(dir, 'T-1')), { code: 'ENOENT' });
  await assert.rejects(readdir(join(dir, 'archive', 'T-1')), { code: 'ENOENT' });

  // A new ticket with the key of a deleted one (or of a Task file removed by hand) starts without images.
  await mkdir(join(dir, 'T-1'));
  await writeFile(join(dir, 'T-1', '1.png'), PNG);
  await setup.createTicket({ workspace: 'app', ticket: 'T-1', title: 'Again', request: 'r' });
  assert.deepEqual((await setup.tickets())[0]!.attachments, []);
  await assert.rejects(readdir(join(dir, 'T-1')), { code: 'ENOENT' });

  // The ticket "archive" (a valid key, the archive folder's name) has no images: creating, archiving
  // and deleting it never touch the archive folder.
  await mkdir(join(dir, 'archive', 'KEEP'), { recursive: true });
  await setup.createTicket({ workspace: 'app', ticket: 'archive', title: 'A', request: 'r' });
  await refused(setup.addAttachment('app', 'archive', PNG), 'invalid_ticket');
  await setup.archiveTicket('app', 'archive');
  await setup.deleteTicket('app', 'archive');
  assert.deepEqual(await readdir(join(dir, 'archive')), ['KEEP']);

  // The guard holds through the setup.
  await jobs.write(jobOf('app', 'T-1', 'working'));
  await refused(setup.addAttachment('app', 'T-1', PNG), 'job_active');
  await refused(setup.removeAttachment('app', 'T-1', '1.png'), 'job_active');
  await refused(setup.addAttachment('App', 'T-1', PNG), 'invalid_name');
});
