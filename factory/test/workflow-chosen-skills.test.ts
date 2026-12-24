// The skills a job's agents get (src/skills.ts's jobSkills, src/execution/start.ts's claim), with the
// real sf serve, runner and CLI, the fake Claude and the fake Codex. A workflow without a skills list at
// any step: a Start by hand and the run queue's record the lists chosen in Settings (skill-roles.json)
// once, never read the registry of skill sources, and the job goes through a Fix to
// ready_for_human_review with them, on the workflow engine. A step with a list of its own, in any layer,
// an empty one included, uses that list on both engines, and every other step keeps its role's; the job
// keeps the lists it recorded until a Restart records those of its time.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { JobStore } from '../src/jobs.js';
import { saveRegistry } from '../src/registry.js';
import { type RoleSkills, writeRoles } from '../src/skill-roles.js';
import type { StepSkills } from '../src/skills.js';
import { writeTask } from '../src/task-file.js';
import { CHECKPOINT_FILE, type WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import { LIMIT_NAMES } from '../src/workflow-schema.js';
import { SNAPSHOT_FILE, type WorkflowSnapshotV1 } from '../src/workflow-snapshot.js';
import {
  bwrapLog, call, codexLog, codexScript, type Env, FAKE_SKILLS, fakeCodex, fakeLog, implementerRun, newEnv, newRepo, ownReviewMethod, readyCheck, reviewLog, reviewScript, runCli, script, serve, stop, task, turnsStarted, waitFor,
} from './support/harness.js';

const TIMEOUT = { timeout: 180_000 };
type Fields = Record<string, unknown>;
interface World { env: Env; repo: string; jobs: JobStore }

// A choice that differs from every role's default.
const CHOSEN: RoleSkills = { implementer: ['implement', 'tdd'], claude_review: ['code-review', 'grilling'], codex_gate: ['code-review', 'tdd'], task_check: ['tdd'], planner: ['grilling'] };
const WITHOUT_IMPLEMENT: RoleSkills = { ...CHOSEN, implementer: ['tdd'] };
// Both reviewers on; a function, as the harness's before hook sets the fake Codex's path.
const reviewed = (): Record<string, string> => ({ SF_REVIEW: 'on', SF_GATE: 'codex', SF_GATE_LEVEL: 'full', SF_CODEX: fakeCodex });

const verdict = (...items: Fields[]): Fields => ({ output: { verdict: items.length === 0 ? 'clean' : 'fix', summary: 'Read.', items, accepted_sensitive: [] } });
const FOUND = verdict({ path: 'README.md', problem: 'README.md greets anyone.', expected: 'Greet the reader.', severity: 'major' });
const FIRST = { write: { 'README.md': 'hello world\n' }, text: 'Report of iteration 1' };
const FIXED = { write: { 'README.md': 'hello reader\n' }, text: '| R1 | fixed | The reader is greeted. |' };
const prepared = (ticket: string): Fields => ({
  write: {
    [`.software-factory/${ticket}.mr.md`]: [
      `feat(${ticket}): Greet the reader`, '',
      '## What', 'x', '## Why', 'The ticket asks for it.', '## How', 'x', '## Why the change', 'x', '## Special things to note', '- None.',
      '## Change outline', 'x', '## Testing', 'x', '## Screenshots', 'N/A', '## Checklist', '- [x] Branch name', '',
    ].join('\n'),
  },
  text: 'prepared',
});

// A workspace "app", on the workflow engine unless classic (its settings file as a recorded switch
// writes it), with the choice in skill-roles.json and no workflow file of its own.
async function world(name: string, roles: RoleSkills, extra: Record<string, string> = {}, engine: 'workflow' | 'classic' = 'workflow'): Promise<World> {
  const env = await newEnv(`chosen-${name}`, extra);
  const repo = await newRepo(env, `chosen-${name}-repo`, false);
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: 'echo all tests passed' } } }, env.config);
  const at = '2026-12-14T10:00:00.000Z';
  await mkdir(join(env.state, 'workspace-engines'), { recursive: true, mode: 0o700 });
  if (engine === 'workflow') {
    await writeFile(join(env.state, 'workspace-engines', 'app.json'), JSON.stringify({
      schema_version: 1, workspace: 'app', mode: 'workflow', revision: 1,
      history: [{ mode: 'workflow', revision: 1, at, actor: 'user', via: 'cli', canaries: ['C-1@2026-12-12T10:00:00.000Z', 'C-2@2026-12-12T10:00:00.000Z'] }],
    }), { mode: 0o600 });
  }
  await mkdir(join(env.config, 'workflows'), { recursive: true });
  await writeRoles(env.state, roles);
  return { env, repo, jobs: new JobStore(env.state) };
}

async function putTicket(w: World, ticket: string, ...lines: string[]): Promise<void> {
  const content = task(ticket, 'Greet the reader').replace('---\n', `---\n${lines.map((line) => `${line}\n`).join('')}`);
  await writeTask({ name: 'app', readCheckout: w.repo, workCheckout: w.repo }, ticket, content, w.jobs);
}

const snapshotOf = async (w: World, ticket: string): Promise<WorkflowSnapshotV1> =>
  (JSON.parse(await readFile(join(w.jobs.dir('app', ticket), SNAPSHOT_FILE), 'utf8')) as { payload: WorkflowSnapshotV1 }).payload;
const eventsOf = async (w: World, ticket: string): Promise<Fields[]> => (await readFile(w.jobs.eventsPath('app', ticket), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as Fields);
// The lists of each skills event of the job: the roles', and the steps' own (undefined: none).
const recorded = async (w: World, ticket: string): Promise<unknown[]> => (await eventsOf(w, ticket)).filter((event) => event.type === 'skills').map((event) => [event.roles, event.steps]);
// The first line of each prompt sent to the job's Implementer, a turn still held included.
const commands = async (w: World, ticket: string): Promise<unknown[]> => (await eventsOf(w, ticket)).flatMap(({ prompt }) => (typeof prompt === 'string' ? [prompt.split('\n')[0]] : []));
// A workflow job's record: no pins, and the chosen lists recorded once with the steps' own.
async function onRecord(w: World, ticket: string, roles: RoleSkills, steps?: StepSkills): Promise<void> {
  const snapshot = await snapshotOf(w, ticket);
  assert.deepEqual([snapshot.resolved_limits, Object.hasOwn(snapshot, 'skill_pins')], [LIMIT_NAMES, false], ticket);
  assert.deepEqual(await recorded(w, ticket), [[roles, steps]], ticket);
}
// The skill folders each Implementer session was started with, in order: the runs with its scratch on
// the workflow engine, with ~/.claude/skills on the classic one.
const bound = async (w: World): Promise<string[][]> => (await bwrapLog(w.env, { implementer: true }))
  .filter((run) => implementerRun(run) && run.argv.some((arg) => arg.includes('/agent-scratch/implementer-') || arg.endsWith('/.claude/skills')))
  .map(({ argv }) => Object.keys(FAKE_SKILLS).filter((skill) => argv.some((arg) => arg.endsWith(`/skills/${skill}`))));
// The method and the other skills a reviewer's record of the iteration names (undefined: none).
async function reviewedWith(w: World, ticket: string, iteration: number, file: 'review.json' | 'gate.json'): Promise<unknown[]> {
  const record = JSON.parse(await readFile(join(w.jobs.iterationDir('app', ticket, iteration), file), 'utf8')) as Fields;
  return [record.review_method, record.skills];
}

async function cli(w: World, ...args: string[]): Promise<void> {
  const done = await runCli(w.env, args);
  assert.equal(done.code, 0, `${args.join(' ')}: ${done.stdout}${done.stderr}`);
}
// Waits (polling) until the condition holds; fails after 60 s.
async function until(what: string, holds: () => boolean | Promise<boolean>): Promise<void> {
  for (const deadline = Date.now() + 60_000; !(await holds());) {
    assert.ok(Date.now() < deadline, `timed out: ${what}`);
    await new Promise((done) => setTimeout(done, 50));
  }
}
const begun = (w: World, file: string): Promise<void> => until(`${file}: the turn starts`, () => existsSync(join(w.env.home, file)));

for (const [name, how, roles, command] of [
  ['start', 'a Start by hand', CHOSEN, '/implement '],
  ['queue', 'the run queue\'s start', CHOSEN, '/implement '],
  ['no-implement', 'a Start by hand, implement not chosen', WITHOUT_IMPLEMENT, ''],
] as const) {
  test(`no list at any step, ${how}: the chosen lists recorded and used through a Fix to ready_for_human_review, on the workflow engine; a registry of skill sources that is not JSON refuses nothing`, TIMEOUT, async () => {
    const w = await world(name, roles, reviewed());
    await writeFile(join(w.env.config, 'skill-sources.json'), 'not json', { mode: 0o600 });
    await putTicket(w, 'F-1');
    await script(w.env, [FIRST, FIXED, prepared('F-1')]);
    await reviewScript(w.env, [FOUND, verdict()]);
    await codexScript(w.env, [verdict(), verdict()]);
    const served = await serve(w.env);
    try {
      if (name === 'queue') {
        await readyCheck(w.env, w.repo, 'F-1');
        await cli(w, 'queue', 'add', 'app', 'F-1');
        await until('the queue claims F-1', async () => (await w.jobs.read('app', 'F-1')) !== undefined);
      } else {
        await call(served, 'start', { workspace: 'app', ticket: 'F-1' });
      }
      await waitFor(served, 'F-1', 'ready_for_human_review', 2);
      await onRecord(w, 'F-1', roles);
      const job = (await w.jobs.read('app', 'F-1'))!;
      const checkpoint = JSON.parse(await readFile(join(w.jobs.dir('app', 'F-1'), CHECKPOINT_FILE), 'utf8')) as WorkflowCheckpointV1;
      assert.deepEqual([job.engine, job.workflow_superseded, checkpoint.superseded], ['workflow', undefined, undefined]);
      const [first, fix] = (await fakeLog(w.env)).map((run) => run.prompt);
      assert.ok(first!.startsWith(`${command}.software-factory/F-1.md\n`), first);
      assert.ok(fix!.startsWith(`${command}.software-factory/F-1.md Fix 1\n`), fix);
      // The session has the chosen skills and no other.
      assert.deepEqual((await bound(w))[0], roles.implementer);
      // Both reviews: the review method, and the role's other skill.
      const method = await ownReviewMethod(w.env, 'F-1');
      for (const iteration of [1, 2]) {
        for (const [file, skill] of [['review.json', 'grilling'], ['gate.json', 'tdd']] as const) {
          assert.deepEqual(await reviewedWith(w, 'F-1', iteration, file), [method, [skill]], `${file} of iteration ${iteration}`);
        }
      }
      for (const [logged, skill] of [[await reviewLog(w.env), 'grilling'], [await codexLog(w.env), 'tdd']] as const) {
        assert.ok(logged.length === 2 && logged.every(({ prompt }) => prompt.includes('<review_method>') && prompt.includes(`<skill name="${skill}">`)));
      }
    } finally {
      await stop(served);
    }
  });
}

const settings = (base: 'classic' | 'shared', ...steps: string[]): string => ['schema_version: 1', `extends: ${base}`, 'steps:', ...steps.map((step) => `  ${step}`), ''].join('\n');

for (const engine of ['workflow', 'classic'] as const) {
  test(`a step's own list, from the shared file, the workspace's or the Task, decides for that step alone, an empty one too; every other step keeps its role's: ${engine} engine`, TIMEOUT, async () => {
    const w = await world(`listed-${engine}`, CHOSEN, reviewed(), engine);
    await writeFile(join(w.env.config, 'workflows', '_shared.yaml'), settings('classic', 'implement: {skills: [tdd]}', 'mr_text: {skills: [implement]}'));
    await writeFile(join(w.env.config, 'workflows', 'app.yaml'), settings('shared', 'mr_text: {skills: [prototype]}', 'claude_review: {skills: [tdd]}'));
    await putTicket(w, 'L-1', 'overrides: codex_gate:skills=[]');
    await putTicket(w, 'L-2', 'overrides: implement:skills=implement+grilling, fix:skills=grilling, claude_review:skills=code-review');
    await script(w.env, [FIRST, FIXED, prepared('L-1'), FIRST, FIXED, prepared('L-2')]);
    await reviewScript(w.env, [FOUND, verdict(), FOUND, verdict()]);
    await codexScript(w.env, [verdict(), verdict(), verdict(), verdict()]);
    const served = await serve(w.env);
    try {
      for (const [ticket, steps, folders, commands, review, gate] of [
        ['L-1', { implement: ['tdd'], mr_text: ['prototype'], claude_review: ['tdd'], codex_gate: [] },
          [['tdd'], CHOSEN.implementer, ['prototype']], ['', '/implement '], ['none', ['tdd']], ['none', undefined]],
        ['L-2', { implement: ['implement', 'grilling'], fix: ['grilling'], mr_text: ['prototype'], claude_review: ['code-review'] },
          [['implement', 'grilling'], ['grilling'], ['prototype']], ['/implement ', ''], ['own', undefined], ['own', ['tdd']]],
      ] as const) {
        await call(served, 'start', { workspace: 'app', ticket });
        await waitFor(served, ticket, 'ready_for_human_review', 2);
        assert.deepEqual(await recorded(w, ticket), [[CHOSEN, steps]], ticket);
        assert.equal((await w.jobs.read('app', ticket))!.engine ?? 'classic', engine);
        assert.deepEqual((await bound(w)).slice(-3), folders, ticket);
        const [first, fix] = (await fakeLog(w.env)).slice(-3).map((run) => run.prompt);
        assert.ok(first!.startsWith(`${commands[0]}.software-factory/${ticket}.md\n`), first);
        assert.ok(fix!.startsWith(`${commands[1]}.software-factory/${ticket}.md Fix 1\n`), fix);
        const method = await ownReviewMethod(w.env, ticket);
        for (const iteration of [1, 2]) {
          for (const [file, [own, skills]] of [['review.json', review], ['gate.json', gate]] as const) {
            assert.deepEqual(await reviewedWith(w, ticket, iteration, file), [own === 'own' ? method : 'none', skills], `${ticket}: ${file} of iteration ${iteration}`);
          }
        }
      }
    } finally {
      await stop(served);
    }
  });
}

for (const engine of ['workflow', 'classic'] as const) {
  test(`a message goes on with the skills of the step that wrote last: Implement's at a stop before any Fix, Fix's at one after it: ${engine} engine`, TIMEOUT, async () => {
    const w = await world(`message-${engine}`, CHOSEN, reviewed(), engine);
    await writeFile(join(w.env.config, 'workflows', 'app.yaml'), settings('classic', 'implement: {skills: [tdd]}', 'fix: {skills: [implement, grilling]}'));
    await putTicket(w, 'M-1');
    await script(w.env, [FIRST, FIRST, FIXED, { ...FIXED, startFile: 'last-started', waitFile: 'never' }]);
    await reviewScript(w.env, [verdict(), FOUND, verdict()]);
    // The gate gives no verdict on the first iteration and on the Fix's: each stops the job, and a message goes on.
    await codexScript(w.env, [{ exitCode: 3 }, verdict(), { exitCode: 3 }]);
    const served = await serve(w.env);
    try {
      await call(served, 'start', { workspace: 'app', ticket: 'M-1' });
      await waitFor(served, 'M-1', 'needs_human', 1);
      await cli(w, 'say', 'app', 'M-1', 'Greet the reader by name.');
      await waitFor(served, 'M-1', 'needs_human', 3);
      await cli(w, 'say', 'app', 'M-1', 'Keep it short.');
      await begun(w, 'last-started');
      assert.deepEqual(await bound(w), [['tdd'], ['tdd'], ['implement', 'grilling'], ['implement', 'grilling']]);
      // Implement's list does not hold the implement skill: no turn of that step misses it.
      assert.deepEqual((await eventsOf(w, 'M-1')).filter((event) => event.type === 'skill_missing'), []);
      assert.equal((await w.jobs.read('app', 'M-1'))!.workflow_superseded, undefined);
      await cli(w, 'abort', 'app', 'M-1');
    } finally {
      await stop(served);
    }
  });
}

test('a job keeps the lists it recorded once they are gone from the workspace\'s file: at a Resume that opens a new session, in its review and its Fix; its Restart uses the chosen lists', TIMEOUT, async () => {
  const w = await world('restart', CHOSEN, reviewed());
  const file = join(w.env.config, 'workflows', 'app.yaml');
  const steps = { implement: [], fix: [], claude_review: [] };
  await writeFile(file, settings('classic', 'implement: {skills: []}', 'fix: {skills: []}', 'claude_review: {skills: []}'));
  await putTicket(w, 'R-1');
  await script(w.env, [
    { delayMs: 600_000 }, { ...FIRST, startFile: 'first-started', waitFile: 'first-release' }, { ...FIXED, startFile: 'fix-started', waitFile: 'never' },
    { ...FIRST, startFile: 'again-started', waitFile: 'never' },
  ]);
  await reviewScript(w.env, [FOUND]);
  await codexScript(w.env, [verdict()]);
  const served = await serve(w.env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'R-1' });
    await turnsStarted(w.env, 1);
    await onRecord(w, 'R-1', CHOSEN, steps);
    await rm(file);
    // The first turn reported no session: the Resume runs the Task again in a new one.
    await cli(w, 'pause', 'app', 'R-1');
    await cli(w, 'resume', 'app', 'R-1');
    await begun(w, 'first-started');
    await writeFile(join(w.env.home, 'first-release'), '');
    await begun(w, 'fix-started');
    await onRecord(w, 'R-1', CHOSEN, steps);
    assert.deepEqual(await reviewedWith(w, 'R-1', 1, 'review.json'), ['none', undefined]);
    assert.deepEqual(await commands(w, 'R-1'), ['.software-factory/R-1.md', '.software-factory/R-1.md', '.software-factory/R-1.md Fix 1']);
    assert.deepEqual(await bound(w), [[], [], []]);
    await cli(w, 'abort', 'app', 'R-1');
    await cli(w, 'restart', 'app', 'R-1');
    await begun(w, 'again-started');
    await onRecord(w, 'R-1', CHOSEN);
    assert.equal((await w.jobs.read('app', 'R-1'))!.engine, 'workflow');
    assert.deepEqual(await commands(w, 'R-1'), ['/implement .software-factory/R-1.md']);
    await cli(w, 'abort', 'app', 'R-1');
  } finally {
    await stop(served);
  }
});
