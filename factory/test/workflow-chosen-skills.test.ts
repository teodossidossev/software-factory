// The skills a job's agents get (src/skills.ts's jobSkills, src/execution/start.ts's claim), with the
// real sf serve, runner and CLI, the fake Claude and the fake Codex. Without a settings file: a Start by
// hand and the run queue's record the template's lists once, never read the registry of skill sources or
// an earlier skill-roles.json, and the job goes through a Fix to ready_for_human_review with them, on
// both engines, also where one of the skills is not installed. Another template's lists at the
// simplification pass, the last review and a step of its own do the same there; a skill
// that is installed but cannot be read stops the last review. A step with a list in a settings file or the Task, an empty one included, uses that list on both engines, and every other step keeps the
// template's; the job keeps the lists it recorded until a Restart records those of its time.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { cp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { JobStore } from '../src/jobs.js';
import { NO_SKILL_REVIEW_LINE } from '../src/last-review.js';
import { saveRegistry } from '../src/registry.js';
import { SKILL_BLOCKS_LINE, type StepSkills } from '../src/skills.js';
import { writeTask } from '../src/task-file.js';
import { CHECKPOINT_FILE, type WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import { LIMIT_NAMES } from '../src/workflow-schema.js';
import { SNAPSHOT_FILE, type WorkflowSnapshotV1 } from '../src/workflow-snapshot.js';
import {
  bwrapLog, call, codexLog, codexScript, type Env, FAKE_SKILLS, fakeCodex, fakeLog, implementerRun, newEnv, newRepo, ownReviewMethod, readyCheck, reviewLog, reviewScript, runCli, script, serve, skillsSourceDir, stop, task, temp, turnsStarted, waitFor,
} from './support/harness.js';

const TIMEOUT = { timeout: 180_000 };
type Fields = Record<string, unknown>;
interface World { env: Env; repo: string; jobs: JobStore }

// The template's lists by step.
const IMPLEMENTER = ['implement', 'tdd', 'code-review', 'grilling'];
const TEMPLATE: StepSkills = { implement: IMPLEMENTER, fix: IMPLEMENTER, mr_text: IMPLEMENTER, claude_review: ['code-review'], codex_gate: ['code-review'] };
// An earlier choice by role that differs from the template's lists everywhere: nothing reads it.
const EARLIER = { version: 1, roles: { implementer: ['prototype'], claude_review: ['grilling'], codex_gate: [], task_check: ['tdd'], planner: ['tdd'] } };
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
// writes it), with an earlier choice in skill-roles.json and no workflow file of its own.
async function world(name: string, extra: Record<string, string> = {}, engine: 'workflow' | 'classic' = 'workflow'): Promise<World> {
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
  await writeFile(join(env.state, 'skill-roles.json'), JSON.stringify(EARLIER), { mode: 0o600 });
  return { env, repo, jobs: new JobStore(env.state) };
}

// The fake installation of the harness without some of its skills, as SF_SKILLS_DIR.
async function installationWithout(name: string, ...without: string[]): Promise<string> {
  const dir = join(temp, `agents-${name}`, 'skills');
  await cp(join(skillsSourceDir(), '..'), join(dir, '..'), { recursive: true });
  const lock = JSON.parse(await readFile(join(dir, '..', '.skill-lock.json'), 'utf8')) as { skills: Fields };
  for (const skill of without) {
    await rm(join(dir, skill), { recursive: true });
    delete lock.skills[skill];
  }
  await writeFile(join(dir, '..', '.skill-lock.json'), JSON.stringify(lock));
  return dir;
}

async function putTicket(w: World, ticket: string, ...lines: string[]): Promise<void> {
  const content = task(ticket, 'Greet the reader').replace('---\n', `---\n${lines.map((line) => `${line}\n`).join('')}`);
  await writeTask({ name: 'app', readCheckout: w.repo, workCheckout: w.repo }, ticket, content, w.jobs);
}

const snapshotOf = async (w: World, ticket: string): Promise<WorkflowSnapshotV1> =>
  (JSON.parse(await readFile(join(w.jobs.dir('app', ticket), SNAPSHOT_FILE), 'utf8')) as { payload: WorkflowSnapshotV1 }).payload;
const eventsOf = async (w: World, ticket: string): Promise<Fields[]> => (await readFile(w.jobs.eventsPath('app', ticket), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as Fields);
// The lists of each skills event of the job: the roles' (undefined: none), and the steps'.
const recorded = async (w: World, ticket: string): Promise<unknown[]> => (await eventsOf(w, ticket)).filter((event) => event.type === 'skills').map((event) => [event.roles, event.steps]);
// The first line of each prompt sent to the job's Implementer, a turn still held included.
const commands = async (w: World, ticket: string): Promise<unknown[]> => (await eventsOf(w, ticket)).flatMap(({ prompt }) => (typeof prompt === 'string' ? [prompt.split('\n')[0]] : []));
// A workflow job's record: no pins, and the steps' lists recorded once, without a role's.
async function onRecord(w: World, ticket: string, steps: StepSkills): Promise<void> {
  const snapshot = await snapshotOf(w, ticket);
  assert.deepEqual([snapshot.resolved_limits, Object.hasOwn(snapshot, 'skill_pins')], [LIMIT_NAMES, false], ticket);
  assert.deepEqual(await recorded(w, ticket), [[undefined, steps]], ticket);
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

for (const [name, how, engine, lacking] of [
  ['start', 'a Start by hand', 'workflow', undefined],
  ['queue', 'the run queue\'s start', 'workflow', undefined],
  ['classic', 'a Start by hand', 'classic', undefined],
  ['lacking', 'a Start by hand, one of the skills not installed', 'workflow', 'grilling'],
  ['lacking-classic', 'a Start by hand, one of the skills not installed', 'classic', 'grilling'],
] as const) {
  test(`no settings file, ${how}: the template's lists recorded and used through a Fix to ready_for_human_review, on the ${engine} engine; a registry of skill sources that is not JSON refuses nothing`, TIMEOUT, async () => {
    const w = await world(name, { ...reviewed(), ...(lacking === undefined ? {} : { SF_SKILLS_DIR: await installationWithout(name, lacking) }) }, engine);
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
      assert.deepEqual(await recorded(w, 'F-1'), [[undefined, TEMPLATE]]);
      // The snapshot holds the lists' skills alone; the one that is not installed is named as missing.
      const held = IMPLEMENTER.filter((skill) => skill !== lacking);
      const [event] = (await eventsOf(w, 'F-1')).filter(({ type }) => type === 'skills');
      assert.deepEqual([Object.keys(event!.versions as Fields), event!.missing], [held, lacking === undefined ? undefined : [lacking]]);
      const job = (await w.jobs.read('app', 'F-1'))!;
      assert.equal(job.engine ?? 'classic', engine);
      if (engine === 'workflow') {
        await onRecord(w, 'F-1', TEMPLATE);
        const checkpoint = JSON.parse(await readFile(join(w.jobs.dir('app', 'F-1'), CHECKPOINT_FILE), 'utf8')) as WorkflowCheckpointV1;
        assert.deepEqual([job.workflow_superseded, checkpoint.superseded], [undefined, undefined]);
      }
      const [first, fix] = (await fakeLog(w.env)).map((run) => run.prompt);
      assert.ok(first!.startsWith('/implement .software-factory/F-1.md\n'), first);
      assert.ok(fix!.startsWith('/implement .software-factory/F-1.md Fix 1\n'), fix);
      // Each of the Implementer's sessions has the installed skills of the list and no other.
      assert.deepEqual(await bound(w), [held, held, held]);
      // Both reviews: the review method alone.
      const method = await ownReviewMethod(w.env, 'F-1');
      for (const iteration of [1, 2]) {
        for (const file of ['review.json', 'gate.json'] as const) {
          assert.deepEqual(await reviewedWith(w, 'F-1', iteration, file), [method, undefined], `${file} of iteration ${iteration}`);
        }
      }
      for (const logged of [await reviewLog(w.env), await codexLog(w.env)]) {
        assert.ok(logged.length === 2 && logged.every(({ prompt }) => prompt.includes('<review_method>') && !prompt.includes('<skill name=')));
      }
    } finally {
      await stop(served);
    }
  });
}

// The template classic with these lists at simplify, last_review and, with own, a step of its own right
// after implement, for every process of an Env with the variables returned: its file is read as that text.
async function otherTemplate(name: string, lists: { simplify: string; last_review: string; own?: string }): Promise<Record<string, string>> {
  let text = await readFile(new URL('../../workflows/classic.yaml', import.meta.url), 'utf8');
  for (const [anchor, more] of [
    ['      action: simplify\n', `      skills: ${lists.simplify}\n`], ['          action: last_review\n', `          skills: ${lists.last_review}\n`],
    ...(lists.own === undefined ? [] : [['    - id: fix\n', `    - id: human_review\n      executor: claude\n      action: skill\n      skills: ${lists.own}\n`]]),
  ] as Array<[string, string]>) {
    assert.equal(text.split(anchor).length, 2, anchor);
    text = text.replace(anchor, () => (anchor.includes('- id: fix') ? `${more}${anchor}` : `${anchor}${more}`));
  }
  const preload = join(temp, `template-${name}.mjs`);
  await writeFile(preload, [
    'import fs from \'node:fs/promises\';', 'import { syncBuiltinESMExports } from \'node:module\';', 'const { readFile } = fs;', `const text = ${JSON.stringify(text)};`,
    'fs.readFile = async (path, ...rest) => (String(path).endsWith(\'/workflows/classic.yaml\') ? text : readFile(path, ...rest));', 'syncBuiltinESMExports();', '',
  ].join('\n'));
  return { NODE_OPTIONS: `--import=${preload}` };
}

// SF-566: a template's list at the launches that take their skills whole (the simplification pass, the
// last review and a step of its own, on the workflow engine alone), with prototype, grilling and
// constructor, a name every object inherits, not installed.
for (const [engine, how, listed, sent] of [
  ['workflow', 'one of two', '[prototype, tdd]', ['tdd']], ['classic', 'one of two', '[prototype, tdd]', ['tdd']],
  ['workflow', 'every one', '[constructor, prototype]', []], ['classic', 'every one', '[constructor, prototype]', []],
] as const) {
  test(`a template's lists at simplify, last_review and a step of its own, ${how} not installed: each session runs with the skills that are, and the record names the others: ${engine} engine`, TIMEOUT, async () => {
    const name = `whole-${engine}-${sent.length}`;
    const own = engine === 'workflow';
    const dir = await installationWithout(name, 'prototype', 'grilling');
    const w = await world(name, { SF_REVIEW: 'on', SF_SIMPLIFY: 'on', SF_SKILLS_DIR: dir, ...(await otherTemplate(name, { simplify: listed, last_review: listed, ...(own ? { own: listed } : {}) })) }, engine);
    await putTicket(w, 'W-1');
    await script(w.env, [FIRST, FIXED, prepared('W-1')]);
    const answer = { output: { summary: 'One note.', comments: [] } };
    await reviewScript(w.env, [...(own ? [answer] : []), FOUND, verdict(), { output: { summary: 'All needed.', suggestions: [] } }, answer]);
    const served = await serve(w.env);
    try {
      await call(served, 'start', { workspace: 'app', ticket: 'W-1' });
      await waitFor(served, 'W-1', 'ready_for_human_review', 2);
      const list = listed.slice(1, -1).split(', ');
      const [event] = (await eventsOf(w, 'W-1')).filter(({ type }) => type === 'skills');
      assert.deepEqual(event!.steps, { ...TEMPLATE, simplify: list, last_review: list, ...(own ? { human_review: list } : {}) });
      assert.deepEqual([...(event!.missing as string[])].sort(), [...(list.includes('constructor') ? ['constructor'] : []), 'grilling', 'prototype']);
      const blocks = sent.map((skill) => `<skill name="${skill}">\n${FAKE_SKILLS[skill]}\n</skill>`).join('\n\n');
      const prompts = (await reviewLog(w.env)).map(({ prompt }) => prompt);
      const [reading, simplify, last] = [prompts[0]!, prompts.at(-2)!, prompts.at(-1)!];
      assert.equal(prompts.length, own ? 5 : 4);
      assert.match(simplify, /^Simplification pass of ticket W-1/);
      assert.equal(simplify.includes(`${SKILL_BLOCKS_LINE}\n${blocks}\n\n<task_file `), sent.length > 0, simplify);
      assert.match(last, /^Last review of ticket W-1, iteration 2: /);
      for (const prompt of [last, ...(own ? [reading] : [])]) {
        assert.equal(prompt.includes(`<review_method>\n${blocks}\n</review_method>\n`), sent.length > 0, prompt);
        assert.equal(prompt.includes(NO_SKILL_REVIEW_LINE) && !prompt.includes('review_method') && !prompt.includes('method below'), sent.length === 0, prompt);
      }
      assert.ok(!own || reading.startsWith('Step human_review of ticket W-1, iteration 1: '), reading);
      assert.ok([simplify, last].every((prompt) => prompt.split('<skill name=').length === sent.length + 1));
      assert.ok('suggestions' in (await w.jobs.readSimplify('app', 'W-1', 2))! && 'comments' in (await w.jobs.readLastReview('app', 'W-1', 2))!);
    } finally {
      await stop(served);
    }
  });
}

const settings = (base: 'classic' | 'shared', ...steps: string[]): string => ['schema_version: 1', `extends: ${base}`, 'steps:', ...steps.map((step) => `  ${step}`), ''].join('\n');

// prototype installed, with a dangling link beside its SKILL.md, so that it cannot be copied; grilling not installed.
for (const [who, hashed, engine] of [['a settings file', false, 'workflow'], ['a settings file', true, 'classic'], ['the template', false, 'classic'], ['the template', true, 'workflow']] as const) {
  test(`an installed skill that cannot be read, ${hashed ? 'with a hash' : 'without a hash'} in the lock file, in the list of ${who} at last_review: the job stops on last_review_failed, and only a skill that is not installed is passed over: ${engine} engine`, TIMEOUT, async () => {
    const name = `unreadable-${who === 'the template' ? 'template' : 'file'}-${hashed}`;
    const dir = await installationWithout(name, 'grilling');
    await symlink(join(dir, 'nowhere.md'), join(dir, 'prototype', 'gone.md'));
    if (!hashed) {
      const path = join(dir, '..', '.skill-lock.json');
      const lock = JSON.parse(await readFile(path, 'utf8')) as { skills: Fields };
      await writeFile(path, JSON.stringify({ ...lock, skills: { ...lock.skills, prototype: {} } }));
    }
    const list = who === 'the template' ? ['grilling', 'prototype'] : ['prototype'];
    const w = await world(name, { SF_REVIEW: 'on', SF_SKILLS_DIR: dir, ...(who === 'the template' ? await otherTemplate(name, { simplify: '[]', last_review: '[grilling, prototype]' }) : {}) }, engine);
    if (who === 'a settings file') {
      await writeFile(join(w.env.config, 'workflows', 'app.yaml'), settings('classic', 'last_review: {skills: [prototype]}'));
    }
    await putTicket(w, 'U-1');
    await script(w.env, [FIRST, prepared('U-1')]);
    await reviewScript(w.env, [verdict()]);
    const served = await serve(w.env);
    try {
      await call(served, 'start', { workspace: 'app', ticket: 'U-1' });
      const stopped = await waitFor(served, 'U-1', 'needs_human', 1);
      assert.equal(stopped.error.code, 'last_review_failed', JSON.stringify(stopped.error));
      const [event] = (await eventsOf(w, 'U-1')).filter(({ type }) => type === 'skills');
      assert.deepEqual([(event!.steps as StepSkills).last_review, event!.missing, event!.unreadable], [list, ['grilling', 'prototype'], ['prototype']]);
      const record = await w.jobs.readLastReview('app', 'U-1', 1);
      assert.ok(record !== undefined && 'error' in record, JSON.stringify(record));
      assert.equal(record.error, 'The last review could not start: the job has no copy of the skill prototype');
      assert.deepEqual([(await reviewLog(w.env)).length, (await w.jobs.read('app', 'U-1'))!.prepared_commit], [1, null]);
    } finally {
      await stop(served);
    }
  });
}

for (const engine of ['workflow', 'classic'] as const) {
  test(`a step's own list, from the shared file, the workspace's or the Task, decides for that step alone, an empty one too; every other step keeps the template's: ${engine} engine`, TIMEOUT, async () => {
    const w = await world(`listed-${engine}`, reviewed(), engine);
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
          [['tdd'], IMPLEMENTER, ['prototype']], ['', '/implement '], ['none', ['tdd']], ['none', undefined]],
        ['L-2', { implement: ['implement', 'grilling'], fix: ['grilling'], mr_text: ['prototype'], claude_review: ['code-review'] },
          [['implement', 'grilling'], ['grilling'], ['prototype']], ['/implement ', ''], ['own', undefined], ['own', undefined]],
      ] as const) {
        await call(served, 'start', { workspace: 'app', ticket });
        await waitFor(served, ticket, 'ready_for_human_review', 2);
        assert.deepEqual(await recorded(w, ticket), [[undefined, { ...TEMPLATE, ...steps }]], ticket);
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
    const w = await world(`message-${engine}`, reviewed(), engine);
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

test('a job keeps the lists it recorded once they are gone from the workspace\'s file: at a Resume that opens a new session, in its review and its Fix; its Restart uses the template\'s', TIMEOUT, async () => {
  const w = await world('restart', reviewed());
  const file = join(w.env.config, 'workflows', 'app.yaml');
  const steps = { ...TEMPLATE, implement: [], fix: [], claude_review: [] };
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
    await onRecord(w, 'R-1', steps);
    await rm(file);
    // The first turn reported no session: the Resume runs the Task again in a new one.
    await cli(w, 'pause', 'app', 'R-1');
    await cli(w, 'resume', 'app', 'R-1');
    await begun(w, 'first-started');
    await writeFile(join(w.env.home, 'first-release'), '');
    await begun(w, 'fix-started');
    await onRecord(w, 'R-1', steps);
    assert.deepEqual(await reviewedWith(w, 'R-1', 1, 'review.json'), ['none', undefined]);
    assert.deepEqual(await commands(w, 'R-1'), ['.software-factory/R-1.md', '.software-factory/R-1.md', '.software-factory/R-1.md Fix 1']);
    assert.deepEqual(await bound(w), [[], [], []]);
    await cli(w, 'abort', 'app', 'R-1');
    await cli(w, 'restart', 'app', 'R-1');
    await begun(w, 'again-started');
    await onRecord(w, 'R-1', TEMPLATE);
    assert.equal((await w.jobs.read('app', 'R-1'))!.engine, 'workflow');
    assert.deepEqual(await commands(w, 'R-1'), ['/implement .software-factory/R-1.md']);
    await cli(w, 'abort', 'app', 'R-1');
  } finally {
    await stop(served);
  }
});
