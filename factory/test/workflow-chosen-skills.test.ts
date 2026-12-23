// The skills chosen in Settings (skill-roles.json) on the workflow engine (src/workflow-snapshot.ts's
// prepareWorkflowSnapshot, src/execution/start.ts's claim), with the real sf serve, runner and CLI, the
// fake Claude and the fake Codex. A workflow without a skills list at any step: a Start by hand and the
// run queue's claim a pinless snapshot, record the chosen lists once, never read the registry of skill
// sources, and the job goes through a Fix to ready_for_human_review with them, on the workflow engine.
// One list at any step, in any layer, an empty one included: the run is pinned, records nothing and its
// prompts carry no /implement, until a Restart decides again from the workflow of its time.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { JobStore } from '../src/jobs.js';
import { saveRegistry } from '../src/registry.js';
import { type RoleSkills, writeRoles } from '../src/skill-roles.js';
import { contentDigest, materializeSkillSource, openMirror, readSkillFiles } from '../src/skill-source-store.js';
import { writeTask } from '../src/task-file.js';
import { CHECKPOINT_FILE, type WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import { LIMIT_NAMES } from '../src/workflow-schema.js';
import { SNAPSHOT_FILE, type WorkflowSnapshotV1 } from '../src/workflow-snapshot.js';
import {
  bwrapLog, call, codexLog, codexScript, type Env, fakeCodex, fakeLog, git, implementerRun, newEnv, newRepo, ownReviewMethod, readyCheck, reviewLog, reviewScript, runCli, script, serve, stop, task, waitFor,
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

// A workspace "app" on the workflow engine (its settings file as a recorded switch writes it), with
// the choice in skill-roles.json and no workflow file of its own.
async function world(name: string, roles: RoleSkills, extra: Record<string, string> = {}): Promise<World> {
  const env = await newEnv(`chosen-${name}`, extra);
  const repo = await newRepo(env, `chosen-${name}-repo`, false);
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: 'echo all tests passed' } } }, env.config);
  const at = '2026-12-14T10:00:00.000Z';
  await mkdir(join(env.state, 'workspace-engines'), { recursive: true, mode: 0o700 });
  await writeFile(join(env.state, 'workspace-engines', 'app.json'), JSON.stringify({
    schema_version: 1, workspace: 'app', mode: 'workflow', revision: 1,
    history: [{ mode: 'workflow', revision: 1, at, actor: 'user', via: 'cli', canaries: ['C-1@2026-12-12T10:00:00.000Z', 'C-2@2026-12-12T10:00:00.000Z'] }],
  }), { mode: 0o600 });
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
// The lists of each skills event of the job.
const recordedRoles = async (w: World, ticket: string): Promise<unknown[]> => (await eventsOf(w, ticket)).filter((event) => event.type === 'skills').map((event) => event.roles);
// The first line of each prompt sent to the job's Implementer, a turn still held included.
const commands = async (w: World, ticket: string): Promise<unknown[]> => (await eventsOf(w, ticket)).flatMap(({ prompt }) => (typeof prompt === 'string' ? [prompt.split('\n')[0]] : []));
// A job on the chosen lists: no pins, and the lists recorded once.
async function onChosen(w: World, ticket: string, roles: RoleSkills): Promise<void> {
  const snapshot = await snapshotOf(w, ticket);
  assert.deepEqual([snapshot.resolved_limits, Object.hasOwn(snapshot, 'skill_pins')], [LIMIT_NAMES, false], ticket);
  assert.deepEqual(await recordedRoles(w, ticket), [roles], ticket);
}
// A pinned job: its pins' sources, and no list recorded.
async function onPins(w: World, ticket: string, sources: string[]): Promise<void> {
  const { skill_pins: pins } = await snapshotOf(w, ticket);
  assert.deepEqual([pins === undefined ? undefined : Object.keys(pins), await recordedRoles(w, ticket)], [sources, []], ticket);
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
      await onChosen(w, 'F-1', roles);
      const job = (await w.jobs.read('app', 'F-1'))!;
      const checkpoint = JSON.parse(await readFile(join(w.jobs.dir('app', 'F-1'), CHECKPOINT_FILE), 'utf8')) as WorkflowCheckpointV1;
      assert.deepEqual([job.engine, job.workflow_superseded, checkpoint.superseded], ['workflow', undefined, undefined]);
      const [first, fix] = (await fakeLog(w.env)).map((run) => run.prompt);
      assert.ok(first!.startsWith(`${command}.software-factory/F-1.md\n`), first);
      assert.ok(fix!.startsWith(`${command}.software-factory/F-1.md Fix 1\n`), fix);
      // The session has the chosen skills and no other.
      const { argv } = (await bwrapLog(w.env, { implementer: true })).find(implementerRun)!;
      const bound = Object.values(CHOSEN).flat().concat('prototype').filter((skill, index, all) => all.indexOf(skill) === index && argv.some((arg) => arg.endsWith(`/skills/${skill}`)));
      assert.deepEqual(bound, roles.implementer);
      // Both reviews: the review method, and the role's other skill.
      const method = await ownReviewMethod(w.env, 'F-1');
      for (const iteration of [1, 2]) {
        for (const [file, skill] of [['review.json', 'grilling'], ['gate.json', 'tdd']] as const) {
          const record = JSON.parse(await readFile(join(w.jobs.iterationDir('app', 'F-1', iteration), file), 'utf8')) as Fields;
          assert.deepEqual([record.review_method, record.skills], [method, [skill]], `${file} of iteration ${iteration}`);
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

// The source "pstack" of the registry, serving tdd: a local mirror of one commit, its pin and its
// sealed bundle.
async function registerSkillSource(w: World): Promise<void> {
  const root = join(w.env.state, '..');
  const work = join(root, 'pstack-work');
  await mkdir(join(work, 'skills', 'tdd'), { recursive: true });
  await writeFile(join(work, 'skills', 'tdd', 'SKILL.md'), '---\nname: tdd\n---\nRed, green.\n');
  git(work, 'init', '-q');
  git(work, 'add', '-A');
  git(work, 'commit', '-qm', 'skills');
  const origin = 'https://example.com/skills';
  const mirror = join(w.env.config, 'skill-repositories', 'pstack');
  await mkdir(join(w.env.config, 'skill-repositories'), { recursive: true });
  git(root, 'clone', '-q', '--bare', work, mirror);
  git(mirror, 'config', 'remote.origin.url', origin);
  const skills = { tdd: 'skills/tdd' };
  const commit = git(work, 'rev-parse', 'HEAD').trim();
  const pin = { id: 'pstack', origin, commit, content_sha256: contentDigest(await readSkillFiles(await openMirror(w.env.config, 'pstack'), commit, skills)), skills };
  await materializeSkillSource(pin, { configRoot: w.env.config, stateRoot: w.env.state });
  await writeFile(join(w.env.config, 'skill-sources.json'), JSON.stringify({ schema_version: 1, revision: 1, sources: [pin] }), { mode: 0o600 });
}

const settings = (...steps: string[]): string => ['schema_version: 1', 'extends: classic', 'steps:', ...steps.map((step) => `  ${step}`), ''].join('\n');

test('a list at one step decides for the whole run, whatever its layer, an empty one, a disabled step\'s and one of an e2e step the claim leaves out included: pins, no recorded list, no /implement', TIMEOUT, async () => {
  const w = await world('listed', CHOSEN);
  await registerSkillSource(w);
  const cases: Array<{ ticket: string; file?: 'app' | '_shared'; step?: string; override?: string; pins: string[] }> = [
    { ticket: 'L-1', file: 'app', step: 'claude_review: {skills: [tdd]}', pins: ['pstack'] },
    { ticket: 'L-2', file: '_shared', step: 'implement: {skills: [tdd]}', pins: ['pstack'] },
    { ticket: 'L-3', override: 'fix:skills=tdd', pins: ['pstack'] },
    { ticket: 'L-4', file: 'app', step: 'claude_review: {skills: []}', pins: [] },
    { ticket: 'L-5', file: '_shared', step: 'fix: {skills: []}', pins: [] },
    { ticket: 'L-6', override: 'implement:skills=[]', pins: [] },
    { ticket: 'L-7', file: 'app', step: 'simplify: {enabled: false, skills: []}', pins: [] },
    { ticket: 'L-8', file: 'app', step: 'e2e: {skills: []}', pins: [] },
  ];
  await script(w.env, cases.map(() => FIRST));
  const served = await serve(w.env);
  try {
    for (const { ticket, file, step, override, pins } of cases) {
      const path = join(w.env.config, 'workflows', `${file ?? 'app'}.yaml`);
      await (step === undefined ? undefined : writeFile(path, settings(step)));
      await putTicket(w, ticket, ...(override === undefined ? [] : [`overrides: ${override}`]));
      await call(served, 'start', { workspace: 'app', ticket });
      await waitFor(served, ticket, 'awaiting_review', 1);
      await onPins(w, ticket, pins);
      const { prompt } = (await fakeLog(w.env)).at(-1)!;
      assert.ok(prompt.includes(`.software-factory/${ticket}.md\n`) && !prompt.includes('/implement .software-factory/'), prompt);
      await rm(path, { force: true });
    }
  } finally {
    await stop(served);
    // The sealed bundle's folders are read-only: writable again, so the run's folder can be removed.
    spawnSync('chmod', ['-R', 'u+w', join(w.env.state, 'skill-sources')]);
  }
});

test('a job claimed with one skills: [] goes on without skills once the list is gone from the workspace\'s file, its Fix included; its Restart uses the chosen lists', TIMEOUT, async () => {
  const w = await world('restart', CHOSEN, reviewed());
  const file = join(w.env.config, 'workflows', 'app.yaml');
  await writeFile(file, settings('implement: {skills: []}'));
  await putTicket(w, 'R-1');
  await script(w.env, [{ ...FIRST, startFile: 'first-started', waitFile: 'first-release' }, { ...FIXED, startFile: 'fix-started', waitFile: 'never' }, { ...FIRST, startFile: 'again-started', waitFile: 'never' }]);
  await reviewScript(w.env, [FOUND]);
  await codexScript(w.env, [verdict()]);
  const served = await serve(w.env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'R-1' });
    await begun(w, 'first-started');
    await onPins(w, 'R-1', []);
    await rm(file);
    await writeFile(join(w.env.home, 'first-release'), '');
    await begun(w, 'fix-started');
    await onPins(w, 'R-1', []);
    const review = JSON.parse(await readFile(join(w.jobs.iterationDir('app', 'R-1', 1), 'review.json'), 'utf8')) as Fields;
    assert.equal(review.review_method, 'none');
    assert.deepEqual(await commands(w, 'R-1'), ['.software-factory/R-1.md', '.software-factory/R-1.md Fix 1']);
    await cli(w, 'abort', 'app', 'R-1');
    await cli(w, 'restart', 'app', 'R-1');
    await begun(w, 'again-started');
    await onChosen(w, 'R-1', CHOSEN);
    assert.equal((await w.jobs.read('app', 'R-1'))!.engine, 'workflow');
    assert.deepEqual(await commands(w, 'R-1'), ['/implement .software-factory/R-1.md']);
    await cli(w, 'abort', 'app', 'R-1');
  } finally {
    await stop(served);
  }
});
