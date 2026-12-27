// A workflow of read-only steps that the workspace has written by hand in one file, from Start to
// its end, with the real detached runner and a fake Claude. The Task names it. One run takes a
// template, for what such a file may not hold. That template exists for the loader alone: other
// tests list the folder workflows/ at the same time, so nothing is written there.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import fs, { appendFile, chmod, link, mkdir, readdir, readFile, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { delimiter, dirname, join } from 'node:path';
import { mock, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { scratchKey, scratchRoot } from '../src/agent-scratch.js';
import { loadConfig } from '../src/config.js';
import { Execution } from '../src/execution.js';
import { STEP_AUTH_INSTRUCTION } from '../src/execution/workflow-agent-launch.js';
import { workflowStop } from '../src/execution/workflow-dispatch.js';
import { STEP_CONTROLS } from '../src/execution/workflow-step-control.js';
import type { Job } from '../src/jobs.js';
import { liveOwner } from '../src/pid-lock.js';
import { QueueStore, RunQueue } from '../src/queue.js';
import { resolveWorkspace } from '../src/registry.js';
import { lockPath, runnerLauncher, type RunnerRequest, Runners } from '../src/runner.js';
import { Setup } from '../src/setup.js';
import { jobActions, NO_FACTS } from '../src/stops.js';
import { waitCommand } from '../src/wait-command.js';
import { buildWorkflow, loadWorkflow } from '../src/workflow.js';
import { CHECKPOINT_FILE, parseCheckpoint, type WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import { SNAPSHOT_FILE } from '../src/workflow-snapshot.js';
import { cleanCompletedWorktree } from '../src/worktree.js';
import { type Env, FAKE, git, newEnv, newRepo, processEnv, putTask, reviewLog, reviewScript } from './support/harness.js';

const APP = 'app';
const TICKET = 'S-1';
const TIMEOUT = { timeout: 60_000 };
const SUMMARY = 'The files are consistent.';
const ANSWER = { output: { summary: SUMMARY, comments: [{ path: 'README.md', line: 1, text: 'Clarify the introduction.', kind: 'change' }] }, costTotal: 0.02 };
const FAIL = { subtype: 'error_during_execution', errors: ['The reader broke.'], costTotal: 0.02 };
const LIMIT = { ...FAIL, errors: ["You've hit your limit · try again in 3s"] };
const SIGN_IN = { ...FAIL, errors: ['The sign-in failed.'] };
// The session writes the file "reading" and answers when the test writes "release".
const waiting = (answer: object): object => ({ ...answer, startFile: 'reading', waitFile: 'release' });
const NO_SPACE = 'The workflow step could not finish: no space left';
const NOT_FAILED = /Retry needs a workflow step that failed/;

// Where a runner is held until the test kills it, or where one of its writes fails: the write, the
// side of it, and what it brings. The functions run in the runner, so they use nothing from here.
type Write = WorkflowCheckpointV1 & Job;
type Point = readonly [kind: 'checkpoint' | 'job' | 'event', side: 'before' | 'after', matches: (next: Write, old: Write | undefined) => boolean];
const POINTS = {
  entry: ['checkpoint', 'before', (_next, old) => old === undefined],
  opened: ['checkpoint', 'after', (_next, old) => old === undefined],
  staged: ['checkpoint', 'after', (next) => next.decisions.last === null && next.decisions.pending !== null],
  entered: ['checkpoint', 'after', (next) => next.decisions.last?.id === 'entry:start' && next.position.attempt === null],
  saved: ['event', 'before', () => true],
  told: ['event', 'after', () => true],
  bound: ['checkpoint', 'after', (next) => next.attempts[next.position.attempt ?? '']?.resultRef !== undefined],
  settled: ['checkpoint', 'after', (next) => next.attempts[next.position.attempt ?? '']?.disposition === 'completed' && next.decisions.pending === null && !next.decisions.applied.includes(`result:${next.position.attempt}`)],
  between: ['checkpoint', 'after', (next) => next.decisions.last?.decision.source.stepId === 'first' && next.position.stepId === 'second' && next.position.attempt === null],
  over: ['checkpoint', 'after', (next) => next.decisions.last?.decision.kind === 'advance' && next.decisions.last.decision.to === null],
  removed: ['job', 'before', (next) => next.state === 'completed'],
  stopping: ['checkpoint', 'after', (next) => next.decisions.last?.decision.kind === 'needs_human'],
  cleared: ['checkpoint', 'after', (next) => next.decisions.last?.decision.kind === 'needs_human' && next.position.attempt === null],
  retried: ['job', 'after', (next, old) => old?.state === 'needs_human' && next.state === 'running_step'],
  write: ['checkpoint', 'before', () => true],
  binding: ['checkpoint', 'before', (next) => next.attempts[next.position.attempt ?? '']?.resultRef !== undefined],
} satisfies Record<string, Point>;
type Cut = keyof typeof POINTS;

interface Options {
  cut?: Cut; fails?: Cut; // Hold the runner there, or let that write fail, once.
  condition?: 'pass' | 'fail'; // Of the second step, on the first one's result.
  none?: 'skipped' | 'off'; // For both steps.
  edge?: string; // The one transition. The template's run gives two, with a comma between them.
  cost?: number; loops?: number;
  settings?: string; // The workspace's settings file extends the workflow, with these lines. The Task names none.
  template?: true; // The Task names a template of the factory. The workspace runs classic.
  review?: 'claude' | 'codex';
  signIn?: true;
}

const backEdge = (id: string, on: 'fail' | 'pass', cap: number): string => `{id: ${id}, from: {node: second, status: ${on}}, to: first, cap: ${cap}}`;

// The file of the workspace, and with template: true the whole form that the factory's own have.
function template(id: string, { condition = 'pass', none, edge, cost, loops, template: whole }: Options): string {
  const never = none === undefined ? undefined : none === 'off' ? ', optional: true, enabled: false' : ', when: {any: []}';
  return `schema_version: 1
id: ${id}
${whole === undefined ? '' : 'facts: [command_retry]\n'}bindings:
${whole === undefined ? '' : `  executors:
    claude: {kind: agent, handler: claude}
  actions:
    skill: {executor: claude, handler: skill}
`}  decisions:
    cap_reached: {category_handler: cap_reached, mode: human, rule_version: v1, actions: {stop: stop, accept: accept}}
limits: {iterations: ${loops ?? null}, cost_usd: ${cost ?? null}${whole === undefined ? '' : ', codex_tokens: null'}}
flow:
  id: readers
  kind: sequential
  children:
    - {id: first, ${whole === undefined ? '' : 'executor: claude, findings: fix, '}action: skill, skills: [code-review]${never ?? ''}}
    - {id: second, ${whole === undefined ? '' : 'executor: claude, '}action: skill, skills: [tdd]${never ?? `, when: {result: first, status: ${condition}}`}}
${edge === undefined ? '' : `transitions: [${edge}]\n`}`;
}

// The loader finds this template in the factory's folder until the function that comes back is called.
function plantTemplate(id: string, text: string): () => void {
  const path = fileURLToPath(new URL(`../../workflows/${id}.yaml`, import.meta.url));
  const read = fs.readFile;
  fs.readFile = (async (...args: Parameters<typeof read>) => (String(args[0]) === path ? text : read(...args))) as typeof read;
  syncBuiltinESMExports();
  return () => {
    fs.readFile = read;
    syncBuiltinESMExports();
  };
}

// The runner loads this module first. "armed" names the point. Reaching it takes the file away.
async function armRunner(env: Env, settings: NodeJS.ProcessEnv): Promise<{ arm(at: Cut, how: 'hold' | 'fail'): Promise<void>; reached(): boolean }> {
  const armed = join(env.home, 'armed.json');
  const reached = join(env.home, 'reached');
  const module = join(env.home, 'points.mjs');
  await writeFile(module, `
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { basename } from 'node:path';
const { appendFile, readFile, rename, unlink, writeFile } = fs;
const points = {${Object.entries(POINTS).map(([name, [kind, side, matches]]) => `${name}: [${JSON.stringify(kind)}, ${JSON.stringify(side)}, ${matches.toString()}]`).join(',\n')}};
const parsed = (path) => readFile(path, 'utf8').then(JSON.parse, () => undefined);
async function through(kind, next, old, write) {
  const { at, how } = (await parsed(${JSON.stringify(armed)})) ?? {};
  const [wanted, side, matches] = points[at] ?? [];
  const hit = wanted === kind && matches(next, old);
  if (hit) await unlink(${JSON.stringify(armed)});
  if (hit && how === 'fail') throw new Error('no space left');
  if (!hit || side === 'after') await write();
  if (hit) {
    await writeFile(${JSON.stringify(reached)}, String(process.pid));
    await new Promise((resolve) => setTimeout(resolve, 120_000));
  }
}
fs.appendFile = (path, data, ...rest) => String(data).includes('"type":"own_step"')
  ? through('event', {}, undefined, () => appendFile(path, data, ...rest)) : appendFile(path, data, ...rest);
fs.rename = async (from, to) => {
  const kind = { [${JSON.stringify(CHECKPOINT_FILE)}]: 'checkpoint', 'job.json': 'job' }[basename(String(to))];
  return kind === undefined ? rename(from, to) : through(kind, await parsed(from), await parsed(to), () => rename(from, to));
};
syncBuiltinESMExports();
`);
  settings.NODE_OPTIONS = `--import=${module}`;
  return {
    arm: async (at, how) => { await rm(reached, { force: true }); await writeFile(armed, JSON.stringify({ at, how })); },
    reached: () => existsSync(reached),
  };
}

// Claude reports an expired sign-in as an assistant message with an error of its own.
async function expiredSignIn(env: Env): Promise<string> {
  const path = join(env.home, 'sign-in-claude.mjs');
  await writeFile(path, `#!/usr/bin/env node
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = (chunk, ...rest) => {
  const line = String(chunk);
  if (line.includes('"type":"result"') && line.includes('The sign-in failed.')) {
    const { session_id } = JSON.parse(line);
    write(JSON.stringify({ type: 'assistant', session_id, uuid: crypto.randomUUID(), parent_tool_use_id: null, error: 'authentication_failed', message: { role: 'assistant', content: [{ type: 'text', text: 'Please sign in.' }] } }) + '\\n');
  }
  return write(chunk, ...rest);
};
await import(${JSON.stringify(pathToFileURL(FAKE).href)});
`, { mode: 0o755 });
  return path;
}

async function eventually<T>(read: () => Promise<T> | T, matches: (value: T) => boolean): Promise<T> {
  const until = Date.now() + 15_000;
  for (;;) {
    const value = await read();
    if (matches(value)) {
      return value;
    }
    assert.ok(Date.now() < until, JSON.stringify(value));
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
}

const taskPath = (repo: string): string => join(repo, '.software-factory', `${TICKET}.md`);

// The Task names the workflow, when one is given.
async function putPlan(env: Env, repo: string, title: string, image: string, workflow?: string): Promise<void> {
  await putTask(env, repo, TICKET, title);
  await (workflow === undefined ? undefined : editTask(repo, '\nbase: ', `\nworkflow: ${workflow}\nbase: `));
  await mkdir(join(repo, '.software-factory', TICKET), { recursive: true });
  await writeFile(join(repo, '.software-factory', TICKET, image), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  await appendFile(taskPath(repo), `\n![The plan](${TICKET}/${image})\n`);
}

const FIRST_TITLE = 'Read this repository';
const NEW_TITLE = 'Read the changed plan';
const editTask = async (repo: string, from: string, to: string): Promise<void> => writeFile(taskPath(repo), (await readFile(taskPath(repo), 'utf8')).replaceAll(from, to));

let count = 0;

async function world(answers: unknown[], options: Options) {
  count += 1;
  const name = `skill-workflow-${count}`;
  const env = await newEnv(name);
  const repo = await newRepo(env, name, false);
  const id = options.template === undefined ? 'readers' : `${name}-${process.pid}`;
  const named = options.settings === undefined ? id : undefined;
  const file = join(env.config, 'workflows', APP, `${id}.yaml`);
  const uproot = options.template === undefined ? undefined : plantTemplate(id, template(id, options));
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await (uproot === undefined ? writeFile(file, template(id, options)) : undefined);
  await (options.settings === undefined ? undefined : writeFile(join(env.config, 'workflows', `${APP}.yaml`), `schema_version: 1\nextends: ${id}\n${options.settings}`));
  await putPlan(env, repo, FIRST_TITLE, '1.png', named);
  await (options.review === undefined ? undefined : editTask(repo, '\nbase: ', `\nreview: ${options.review}\nbase: `));
  await reviewScript(env, answers);
  const settings = processEnv(env);
  if (options.signIn === true) {
    settings.SF_CLAUDE = await expiredSignIn(env);
  }
  const points = await armRunner(env, settings);
  const at = options.cut ?? options.fails;
  await (at === undefined ? undefined : points.arm(at, options.cut === undefined ? 'fail' : 'hold'));
  const before = process.env.SF_CONFIG_DIR;
  process.env.SF_CONFIG_DIR = env.config;
  const serve = (): Execution => new Execution(loadConfig(settings), (workspace) => resolveWorkspace(workspace, env.config), undefined, '', { launch: runnerLauncher(settings), lockProc: env.proc });
  let execution = serve();
  const { jobs } = execution;
  const dir = jobs.dir(APP, TICKET);
  const owner = () => liveOwner(lockPath(dir));
  const ended = async (pid: number, signal: NodeJS.Signals): Promise<void> => {
    process.kill(pid, signal);
    await eventually(owner, (found) => found !== pid);
  };
  const run = {
    env, repo, dir, jobs, points, owner, file,
    get execution() { return execution; },
    start: () => execution.start(APP, TICKET),
    job: async (): Promise<Job> => (await jobs.read(APP, TICKET))!,
    checkpoint: async (): Promise<WorkflowCheckpointV1> => parseCheckpoint(JSON.parse(await readFile(join(dir, CHECKPOINT_FILE), 'utf8'))),
    state: async (state: Job['state']): Promise<Job> => (await eventually(() => jobs.read(APP, TICKET), (job) => job?.state === state))!,
    stop: async (): Promise<NonNullable<Job['error']>> => (await run.state('needs_human')).error!,
    retry: () => execution.retryMr(APP, TICKET),
    resume: () => execution.resumePaused(APP, TICKET),
    pause: () => execution.pause(APP, TICKET),
    // Hand the job's runner a request that nobody checked when it came in.
    async send(request: RunnerRequest): Promise<unknown> {
      const runners = new Runners(jobs, runnerLauncher(settings));
      return runners.reply(APP, TICKET, await runners.queue(APP, TICKET, request));
    },
    retitle: () => editTask(repo, FIRST_TITLE, NEW_TITLE),
    // Another plan with another image, which names the same workflow.
    replan: () => putPlan(env, repo, NEW_TITLE, '2.png', named),
    // The prompts of the sessions so far, in order.
    prompts: async (): Promise<string[]> => (existsSync(join(env.home, 'fake-review.log')) ? (await reviewLog(env)).map(({ prompt }) => prompt) : []),
    // The events that can be read. A line that a dead runner tore stays in the log and is none.
    events: async (type: string): Promise<Array<Record<string, unknown>>> => (await readFile(join(dir, 'events.jsonl'), 'utf8')).split('\n').filter((line) => line.includes(`"type":"${type}"`)).flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    }),
    cut: () => eventually(points.reached, Boolean),
    async kill(): Promise<void> {
      const pid = await owner();
      assert.ok(pid !== undefined, 'the job has a live runner');
      await ended(pid, 'SIGKILL');
    },
    // A new sf serve picks the job up.
    async pickUp(): Promise<void> {
      execution = serve();
      await execution.recover();
    },
    // Change something while the first session of the script that waits is reading.
    async whileReading(change: () => unknown): Promise<void> {
      await eventually(() => existsSync(join(env.home, 'reading')), Boolean);
      await change();
      await writeFile(join(env.home, 'release'), '');
    },
    async cleanup(): Promise<void> {
      const pid = await owner();
      await (pid === undefined ? undefined : ended(pid, 'SIGTERM'));
      if (before === undefined) {
        delete process.env.SF_CONFIG_DIR;
      } else {
        process.env.SF_CONFIG_DIR = before;
      }
      uproot?.();
    },
  };
  return run;
}

type World = Awaited<ReturnType<typeof world>>;
type Started = Awaited<ReturnType<World['start']>>;

function readers(name: string, answers: unknown[], options: Options, check: (run: World, started: Started) => Promise<void>): void {
  test(name, TIMEOUT, async () => {
    const run = await world(answers, options);
    try {
      await check(run, await run.start());
    } catch (error) {
      console.error((await readFile(join(run.dir, 'runner.log'), 'utf8').catch(() => 'no runner.log')).slice(-6000));
      throw error;
    } finally {
      await run.cleanup();
    }
  });
}

const branchOf = (run: World, { branch }: Pick<Started, 'branch'>): string => git(run.repo, 'branch', '--list', branch).trim();
const nothingLeft = (run: World, started: Started): void => assert.deepEqual([existsSync(started.worktree), branchOf(run, started)], [false, '']);

// The job is over, and each attempt of the checkpoint is one of these steps, in order.
async function completed(run: World, steps = ['first', 'second']): Promise<Job> {
  const job = await run.state('completed');
  assert.deepEqual([job.iteration, job.prepared_commit, job.error, job.mr], [0, null, undefined, null]);
  const { attempts, decisions } = await run.checkpoint();
  assert.deepEqual(Object.values(attempts).map(({ stepId }) => stepId), steps);
  assert.equal(job.workflow_decision, decisions.last?.id);
  assert.deepEqual([existsSync(join(run.dir, 'iterations', '001')), existsSync(join(run.env.home, 'fake-claude.log'))], [false, false], 'no Implementer ran');
  return job;
}

const toldOf = async (run: World): Promise<unknown[]> => (await run.events('own_step')).map(({ step }) => step);

readers('two skills run one after the other and complete the job', [ANSWER, ANSWER], {}, async (run, started) => {
  assert.equal(started.state, 'running_step');
  const job = await completed(run);
  assert.deepEqual([job.worktree, job.completion_note], [null, undefined]);
  nothingLeft(run, started);
  const { attempts } = await run.checkpoint();
  assert.ok(Object.values(attempts).every(({ resultRef }) => resultRef?.path.startsWith('iterations/000/skill.result-')));
  // The comment stays on the job's page and asks for no Fix.
  assert.deepEqual((await run.events('own_step')).map(({ step, summary, comments, to_fix }) => [step, summary, comments, to_fix]), [['first', SUMMARY, 1, 0], ['second', SUMMARY, 1, 0]]);
  const prompts = await run.prompts();
  assert.deepEqual(prompts.map((prompt) => /Step (first|second) of ticket/.exec(prompt)?.[1]), ['first', 'second']);
  assert.deepEqual(prompts.map((prompt) => [`# S-1: ${FIRST_TITLE}`, '<skill name="code-review">', '<skill name="tdd">'].map((text) => prompt.includes(text))), [[true, true, false], [true, false, true]]);
  for (const prompt of prompts) {
    assert.doesNotMatch(prompt, /<patch>|<user_messages>|the Implementer|The files are consistent|Clarify the introduction/);
  }
  const said: string[] = [];
  assert.equal(await waitCommand(['completed', `${APP}/${TICKET}`], { stateDir: run.env.state, configDir: run.env.config, out: (line) => said.push(line) }), 0);
  assert.match(said.join(''), /\tapp\/S-1\tcompleted\t/);
  await assert.rejects(run.execution.restart(APP, TICKET), { code: 'invalid_state', message: /the job is completed/ });
  await reviewScript(run.env, [ANSWER, ANSWER]);
  await run.start();
  await completed(run);
  const { completed: over, completion_note: note } = await run.execution.reset(APP, TICKET);
  assert.deepEqual([over, note, await run.jobs.read(APP, TICKET)], [true, undefined, undefined]);
});

readers('a workspace whose settings extend its own file runs it, with their changes, for a Task that names no workflow', [ANSWER, ANSWER, ANSWER], {
  settings: 'insert_after:\n  - {after: first, step: {id: between, executor: claude, action: skill, skills: [grilling], findings: comments}}\nsteps:\n  second: {skills: [code-review]}\n',
}, async (run, started) => {
  assert.doesNotMatch(await readFile(taskPath(run.repo), 'utf8'), /^workflow:/m);
  await completed(run, ['first', 'between', 'second']);
  nothingLeft(run, started);
  assert.deepEqual((await run.prompts()).map((prompt) => /<skill name="([a-z-]+)">/.exec(prompt)?.[1]), ['code-review', 'grilling', 'code-review']);
});

// What a file of the workspace may not hold. A comment of a step with findings: fix starts no Fix,
// an edge that waits for a command is not asked, not even at Retry, and one that leads back after a
// pass is passed over.
readers('a Task runs a template that it names in a workspace that runs classic', [ANSWER, FAIL, ANSWER], {
  template: true, edge: `${backEdge('again', 'pass', 1)}, {id: asked, from: {node: second, status: fail}, to: first, when: {fact: command_retry, equals: true}, cap: null}`,
}, async (run, started) => {
  assert.deepEqual([existsSync(run.file), (await loadWorkflow(APP, run.env.config)).workflow.id], [false, 'classic']);
  assert.equal((await run.stop()).code, 'own_step_failed');
  await run.retry();
  await completed(run, ['first', 'second', 'second']);
  nothingLeft(run, started);
  assert.deepEqual((await run.checkpoint()).counters.edgeUses, {});
  assert.deepEqual((await run.events('own_step')).map(({ step, comments, to_fix }) => [step, comments, to_fix]), [['first', 1, 0], ['second', 0, 0], ['second', 1, 0]]);
});

readers('the job keeps the workflow that it started with while its file is removed and changed, and Restart reads the file again', [waiting(FAIL), ANSWER, FAIL, ANSWER, ANSWER], {}, async (run) => {
  const text = await readFile(run.file, 'utf8');
  await run.whileReading(() => unlink(run.file));
  assert.match((await run.stop()).message, /^The step first failed\./);
  // Without the file there is nothing to start again, and the job and its worktree stay as they are.
  const held = await run.job();
  await assert.rejects(run.execution.restart(APP, TICKET), { code: 'invalid_content', message: `.software-factory/${TICKET}.md: workflow: No workflow of this workspace and no template has this name.` });
  assert.deepEqual([await run.job(), existsSync(held.worktree!)], [held, true]);
  await writeFile(run.file, text.replace('id: second', 'id: third').replace('[tdd]', '[grilling]'));
  await run.pickUp();
  await run.retry();
  assert.match((await eventually(run.job, ({ error }) => error?.message.startsWith('The step second failed.') === true)).state, /needs_human/);
  await run.execution.restart(APP, TICKET);
  await completed(run, ['first', 'third']);
  assert.deepEqual((await run.prompts()).map((prompt) => /<skill name="([a-z-]+)">/.exec(prompt)?.[1]), ['code-review', 'code-review', 'tdd', 'code-review', 'grilling']);
});

readers('a condition skips the second skill', [ANSWER], { condition: 'fail' }, async (run) => {
  await completed(run, ['first']);
  assert.equal((await run.prompts()).length, 1);
});

for (const none of ['skipped', 'off'] as const) {
  readers(`a workflow whose steps are all ${none} completes without a session`, [], { none }, async (run, started) => {
    assert.equal(started.state, 'running_step');
    await completed(run, []);
    nothingLeft(run, started);
    assert.deepEqual(await run.prompts(), []);
  });
}

for (const review of ['claude', 'codex'] as const) {
  readers(`a Task with review: ${review} starts no review`, [ANSWER, ANSWER], { review }, async (run) => {
    await completed(run);
    assert.equal((await run.prompts()).length, 2);
  });
}

// The edges of a step

// The edge has the name of a Fix edge of the factory, whose cap speaks of reviews after Implement.
// The file binds a decision to a reached cap, and nothing is asked.
readers('an edge named review_fix leads back until its cap, which asks nothing', [ANSWER, FAIL, ANSWER, FAIL], { edge: backEdge('review_fix', 'fail', 1) }, async (run) => {
  assert.deepEqual(await run.stop(), { code: 'workflow_edge_cap', message: 'Workflow edge review_fix reached limit 1.' });
  const { attempts, counters, decision_requests: asked } = await run.checkpoint();
  assert.deepEqual([Object.values(attempts).map(({ stepId }) => stepId), counters.edgeUses[0], asked], [['first', 'second', 'first', 'second'], 1, undefined]);
  await assert.rejects(run.retry(), NOT_FAILED);
});

test('before the first change the cap of each Fix edge of the factory is an edge cap', () => {
  for (const edgeId of ['review_fix', 'tests_fix', 'e2e_fix']) {
    const stops = [true, false].map((early) => workflowStop({ code: 'edge_cap', edgeId, edgeIndex: 0, cap: 1 }, 'second', undefined, undefined, early));
    assert.deepEqual(stops.map((stop) => (stop.kind === 'stop' ? stop.error.code === 'workflow_edge_cap' : undefined)), [true, false], edgeId);
  }
});

readers('the limit of loops says only its general sentence', [ANSWER, FAIL, ANSWER, FAIL], { edge: backEdge('review_fix', 'fail', 3), loops: 1 }, async (run) => {
  assert.deepEqual(await run.stop(), { code: 'iteration_limit', message: 'This job reached its limit of 1 round.' });
  await assert.rejects(run.retry(), NOT_FAILED);
});

readers('an answer that cannot be saved is a failure and follows its edge', [ANSWER, waiting(ANSWER), { ...ANSWER, startFile: 'again', waitFile: 'go' }, ANSWER], { edge: backEdge('again', 'fail', 1) }, async (run) => {
  // No result is written through a folder that is a link.
  const folder = join(run.dir, 'iterations', '000');
  await run.whileReading(async () => {
    await rename(folder, `${folder}.real`);
    await symlink(`${folder}.real`, folder);
  });
  await eventually(() => existsSync(join(run.env.home, 'again')), Boolean);
  await unlink(folder);
  await rename(`${folder}.real`, folder);
  await writeFile(join(run.env.home, 'go'), '');
  await completed(run, ['first', 'second', 'first', 'second']);
  assert.deepEqual(Object.values((await run.checkpoint()).attempts).map(({ resultRef }) => resultRef !== undefined), [true, false, true, true]);
});

readers('a used-up budget stops before the next step, names no decision and takes no Retry', [ANSWER], { cost: 0.01 }, async (run) => {
  assert.equal((await run.stop()).code, 'workflow_cost_cap');
  assert.deepEqual([(await run.prompts()).length, (await run.job()).workflow_decision], [1, undefined]);
  await assert.rejects(run.retry(), NOT_FAILED);
});

// Failures and Retry

readers('a failed step stops the job, refuses what needs an Implementer, and Retry runs it again with the job\'s own Task', [FAIL, ANSWER, ANSWER], {}, async (run) => {
  assert.deepEqual(await run.stop(), { code: 'own_step_failed', message: 'The step first failed. The own step ended with error_during_execution: The reader broke. Run sf retry to run it again.' });
  const { execution } = run;
  const held = await run.job();
  assert.deepEqual(jobActions(held, { ...NO_FACTS, earlyStep: true }, new Date()).actions.map(({ action }) => action), ['retry', 'abort']);
  const refusal = { code: 'invalid_state', message: STEP_CONTROLS };
  const commands: Record<string, () => Promise<unknown>> = {
    say: () => execution.say(APP, TICKET, 'Go on.'),
    quick_fix: () => execution.quickFix(APP, TICKET, 'Change it.'),
    fix: () => execution.requestFix(APP, TICKET, 'Change it.'),
    review: () => execution.retryReview(APP, TICKET),
    settle: () => execution.settle(APP, TICKET, 'F1', 'accept'),
    'settle with a fix': () => execution.settle(APP, TICKET, 'F1', 'fix'),
    accept: () => execution.acceptGate(APP, TICKET),
    simplify: () => execution.simplify(APP, TICKET),
    clean: () => execution.markClean(APP, TICKET),
  };
  for (const [name, command] of Object.entries(commands)) {
    await assert.rejects(command(), refusal, name);
  }
  // The runner asks the same when it takes a request. The last four go on to their own checks.
  const refused: RunnerRequest[] = [
    { kind: 'say', message: 'Go on.' }, { kind: 'quick_fix', message: 'Change it.' }, { kind: 'fix', content: 'Change it.' }, { kind: 'review' },
    { kind: 'settle', id: 'F1', decision: 'accept', note: '' }, { kind: 'accept' }, { kind: 'simplify' }, { kind: 'clean', sensitive: [] }, { kind: 'move' },
  ];
  for (const request of refused) {
    await assert.rejects(run.send(request), refusal, request.kind);
  }
  await assert.rejects(run.send({ kind: 'resolve_decision', request: 'none', head: null, action: 'none', payload: {}, reason: 'None.', actor: 'user' }), { code: 'decision_request_unknown' });
  await assert.rejects(run.send({ kind: 'confirm_decision_batch', batch: 'none', answer: 'yes', actor: 'user' }), { code: 'decision_batch_stale' });
  assert.equal(await run.send({ kind: 'limit_reset', parkedAt: held.updated_at, resume: true }), 'skipped');
  await assert.rejects(run.send({ kind: 'recover_landing', landing_id: 'none', fix: 'None.' }), { code: 'invalid_state', message: /needs a pushed job/ });
  assert.deepEqual((await run.job()).error, held.error);
  await run.retitle();
  await run.retry();
  await completed(run, ['first', 'first', 'second']);
  assert.deepEqual((await run.prompts()).map((prompt) => prompt.includes(FIRST_TITLE)), [true, true, true]);
  // The ended attempt stays with its answer.
  assert.deepEqual(Object.values((await run.checkpoint()).attempts).map(({ resultRef }) => resultRef !== undefined), [true, true, true]);
});

readers('a saved answer that could not be followed is followed by Retry', [ANSWER, ANSWER], { fails: 'binding' }, async (run) => {
  assert.deepEqual(await run.stop(), { code: 'own_step_failed', message: NO_SPACE });
  assert.equal((await run.job()).workflow_decision, undefined, 'no decision made this stop');
  await run.retry();
  await completed(run);
  assert.deepEqual([(await run.prompts()).length, await toldOf(run)], [2, ['first', 'second']]);
});

readers('a saved failure that could not be followed is said by the first Retry and run again by the second', [FAIL, ANSWER, ANSWER], { fails: 'binding' }, async (run) => {
  assert.equal((await run.stop()).message, NO_SPACE);
  await run.retry();
  const { error } = await eventually(run.job, (job) => job.error?.message.startsWith('The step first failed.') === true);
  assert.deepEqual([error?.code, (await run.prompts()).length], ['own_step_failed', 1]);
  await run.retry();
  await completed(run, ['first', 'first', 'second']);
});

readers('a runner killed before the stop of a failed step was saved', [FAIL, ANSWER, ANSWER], { cut: 'stopping' }, async (run) => {
  await run.cut();
  assert.equal((await run.job()).state, 'running_step');
  await run.kill();
  await run.pickUp();
  assert.match((await run.stop()).message, /^The step first failed\. .*The reader broke\. Run sf retry/);
  assert.equal((await run.prompts()).length, 1);
  await run.retry();
  await completed(run, ['first', 'first', 'second']);
});

// Retry takes the ended visit out of the checkpoint, and then changes the job's state.
for (const cut of ['cleared', 'retried'] as const) {
  readers(`a runner killed during Retry when it had ${cut}`, [FAIL, ANSWER, ANSWER], {}, async (run) => {
    await run.stop();
    await run.points.arm(cut, 'hold');
    const asked = run.retry().catch(() => undefined);
    await run.cut();
    assert.equal((await run.job()).state, cut === 'cleared' ? 'needs_human' : 'running_step');
    await run.kill();
    // Without its runner the request is served by the next one, where it is still in the queue.
    await run.pickUp();
    await asked;
    if ((await run.job()).state === 'needs_human') {
      await run.retry();
    }
    await completed(run, ['first', 'first', 'second']);
    assert.equal((await run.prompts()).length, 3);
  });
}

// A dead runner. The walk goes on from the same place at a pickup and at Pause and Resume.

for (const cut of ['entry', 'opened', 'staged', 'entered', 'saved', 'told', 'bound', 'settled', 'between', 'over', 'removed'] as const) {
  for (const paused of [false, true]) {
    readers(`a runner killed at the point ${cut}${paused ? ', then Pause and Resume' : ''}`, [ANSWER, ANSWER], { cut }, async (run, started) => {
      await run.cut();
      assert.equal((await run.job()).state, 'running_step');
      await run.kill();
      if (paused) {
        assert.deepEqual(await run.pause(), { state: 'paused', branch: started.branch, step: 'workflow_step' });
        assert.equal((await run.job()).workflow_decision, undefined);
        if (cut === 'over' || cut === 'removed') {
          await rm(taskPath(run.repo)); // Only the end is left, which does not read it.
        }
        assert.deepEqual(await run.resume(), { state: cut === 'over' || cut === 'removed' ? 'completed' : 'running_step', iteration: 0, step: 'workflow_step', task_changed: false });
      } else {
        await run.pickUp();
      }
      const job = await completed(run);
      assert.deepEqual([(await run.prompts()).length, job.completion_note, job.worktree], [2, undefined, null]);
      nothingLeft(run, started);
      assert.deepEqual((await run.events('own_step')).map(({ step, summary, comments, to_fix }) => [step, summary, comments, to_fix]), ['first', 'second'].map((step) => [step, SUMMARY, 1, 0]));
      assert.deepEqual((await run.events('interrupted')).map(({ step }) => step), paused ? ['workflow_step'] : []);
    });
  }
}

// The runner died partway through the write of an event: within the line, or right before its
// newline, where the event can still be read until another one is joined to it. It was the event of
// an answer, or that of the state before the first session, where no answer waits for its event.
for (const [torn, cut, last, lost] of [
  ['within the event of an answer', 'told', /"type":"own_step"/, 60],
  ['before the newline of an answer', 'told', /"type":"own_step"/, 1],
  ['within the event of the first state', 'entry', /"to":"running_step"/, 20],
] as const) {
  for (const paused of [false, true]) {
    readers(`an event log cut off ${torn}${paused ? ', then Pause and Resume' : ''}`, [ANSWER, ANSWER], { cut }, async (run) => {
      await run.cut();
      await run.kill();
      const path = join(run.dir, 'events.jsonl');
      const log = await readFile(path);
      assert.match(log.toString('utf8').split('\n').at(-2) ?? '', last);
      await writeFile(path, log.subarray(0, -lost));
      if (paused) {
        await run.pause();
        await run.resume();
      } else {
        await run.pickUp();
      }
      await completed(run);
      const answers = Object.values((await run.checkpoint()).attempts).map(({ stepId, adapterAttempt }) => [stepId, adapterAttempt, SUMMARY]);
      assert.deepEqual((await run.events('own_step')).map(({ step, attempt, summary }) => [step, attempt, summary]), answers);
      assert.deepEqual([(await run.prompts()).length, (await run.events('interrupted')).length], [2, paused ? 1 : 0]);
    });
  }
}

readers('a runner killed during a session runs the step again',[waiting(ANSWER), ANSWER, ANSWER], {}, async (run) => {
  await eventually(() => existsSync(join(run.env.home, 'reading')), Boolean);
  const { position, attempts } = await run.checkpoint();
  await run.kill();
  await run.pickUp();
  await completed(run);
  assert.notEqual((await run.checkpoint()).attempts[position.attempt!]!.own_launch?.session, attempts[position.attempt!]!.own_launch!.session);
});

readers('after a dead runner a used-up budget lets the job end', [ANSWER, ANSWER], { cut: 'over', cost: 0.03 }, async (run) => {
  await run.cut();
  await run.kill();
  await run.pause();
  assert.equal((await run.resume()).state, 'completed');
  await completed(run);
});

readers('after a dead runner a used-up budget stops before the step that is left', [ANSWER], { cut: 'saved', cost: 0.01 }, async (run) => {
  await run.cut();
  await run.kill();
  await run.pause();
  assert.equal((await run.resume()).state, 'needs_human');
  assert.equal((await run.stop()).code, 'workflow_cost_cap');
  assert.deepEqual([(await run.prompts()).length, await toldOf(run)], [1, ['first']]);
});

readers('a workflow without a step to run ends after Pause, also without its worktree and its Task', [], { cut: 'over', none: 'skipped' }, async (run, started) => {
  await run.cut();
  await run.kill();
  await run.pause();
  git(run.repo, 'worktree', 'remove', started.worktree);
  await rm(taskPath(run.repo));
  assert.equal((await run.resume()).state, 'completed');
  assert.equal((await completed(run, [])).completion_note, undefined);
  nothingLeft(run, started);
});

// The change of the worktree while the job is paused. The real one is aside, and comes back.
for (const [what, replace] of [
  ['is gone', () => undefined],
  ['is a regular file', (path) => writeFile(path, 'Not a folder.')],
  ['is a folder that cannot be opened', (path) => mkdir(path, { mode: 0 })],
] as Array<[string, (path: string) => unknown]>) {
  readers(`with a step left Resume is refused while the worktree ${what}`, [ANSWER, ANSWER], { cut: 'between' }, async (run, started) => {
    await run.cut();
    await run.kill();
    await run.pause();
    const held = await run.job();
    const aside = `${started.worktree}.aside`;
    await rename(started.worktree, aside);
    await replace(started.worktree);
    await run.replan();
    await assert.rejects(run.resume(), { code: 'worktree_missing' });
    // The pause stands, and nothing of the changed Task was taken.
    assert.deepEqual([await run.job(), await readdir(run.jobs.attachmentsDir(APP, TICKET)), await run.events('task_changed')], [held, ['1.png'], []]);
    assert.match(await readFile(join(run.dir, 'review-task.md'), 'utf8'), new RegExp(FIRST_TITLE));
    assert.equal((await run.prompts()).length, 1);
    await rm(started.worktree, { recursive: true, force: true });
    await rename(aside, started.worktree);
    assert.equal((await run.resume()).task_changed, true);
    await completed(run);
    nothingLeft(run, started);
  });
}

readers('a cut after the worktree alone was removed ends without a note', [ANSWER, ANSWER], { cut: 'over' }, async (run, started) => {
  await run.cut();
  git(run.repo, 'worktree', 'remove', started.worktree);
  await run.kill();
  await run.pickUp();
  assert.equal((await completed(run)).completion_note, undefined);
  nothingLeft(run, started);
});

for (const records of ['unreadable', 'lost'] as const) {
  readers(`pickup with ${records} records after a saved decision stops, and Restart begins anew`, [FAIL, waiting(ANSWER), ANSWER, ANSWER], {}, async (run) => {
    await run.stop();
    const named = (await run.job()).workflow_decision;
    assert.ok(named, 'the stop of a decision names it');
    await run.retry();
    await eventually(() => existsSync(join(run.env.home, 'reading')), Boolean);
    assert.equal((await run.job()).workflow_decision, named, 'Retry keeps the name');
    const path = join(run.dir, CHECKPOINT_FILE);
    await (records === 'lost' ? unlink(path) : writeFile(path, '{'));
    await run.kill();
    await run.pickUp();
    assert.equal((await run.stop()).code, 'workflow_recovery_invalid');
    await assert.rejects(run.retry(), NOT_FAILED);
    await run.execution.restart(APP, TICKET);
    await completed(run);
  });
}

// A write that fails

readers('an answer whose event cannot be written right after its session is followed all the same', [ANSWER, ANSWER], { fails: 'saved' }, async (run) => {
  await completed(run);
  assert.deepEqual(await toldOf(run), ['second']);
});

for (const [cut, fails, told] of [['entry', 'write', []], ['saved', 'saved', []], ['bound', 'write', ['first']]] as const) {
  readers(`a pickup at the point ${cut} whose next write fails stops, and Retry goes on`, [ANSWER, ANSWER], { cut }, async (run) => {
    await run.cut();
    await run.kill();
    await run.points.arm(fails, 'fail');
    await run.pickUp();
    assert.deepEqual(await run.stop(), { code: 'own_step_failed', message: NO_SPACE });
    assert.deepEqual([await toldOf(run), (await run.job()).workflow_decision], [told, undefined]);
    await run.retry();
    await completed(run);
    assert.deepEqual([await toldOf(run), (await run.prompts()).length], [['first', 'second'], 2]);
  });
}

// Pause, Resume, a usage limit, the sign-in, the sandbox and Abort

readers('Pause cuts the session, and Resume reads the Task and its images as they are then', [waiting(ANSWER), ANSWER, ANSWER], {}, async (run, started) => {
  await eventually(() => existsSync(join(run.env.home, 'reading')), Boolean);
  const images = run.jobs.attachmentsDir(APP, TICKET);
  assert.deepEqual([git(started.worktree, 'status', '--porcelain', '--ignored'), await readdir(images)], ['', ['1.png']]);
  assert.match(await readFile(join(run.dir, 'review-task.md'), 'utf8'), /1\.png/);
  await assert.rejects(run.execution.say(APP, TICKET, 'Look at the tests too.'), { code: 'invalid_state', message: STEP_CONTROLS });
  await writeFile(join(started.worktree, '.zshrc'), '', { mode: 0o444 }); // As the sandbox leaves one.
  assert.deepEqual(await run.pause(), { state: 'paused', branch: started.branch, step: 'workflow_step' });
  assert.equal((await run.job()).workflow_decision, undefined, 'a Pause names no decision');
  assert.equal(existsSync(join(started.worktree, '.zshrc')), false);
  await assert.rejects(run.execution.resumePaused(APP, TICKET, 'Look at the tests too.'), { code: 'invalid_content', message: 'Resume this step without a message.' });
  await run.replan();
  await run.points.arm('between', 'hold');
  assert.equal((await run.resume()).step, 'workflow_step');
  await run.cut();
  assert.deepEqual([git(started.worktree, 'status', '--porcelain', '--ignored'), await readdir(images)], ['', ['2.png']]);
  await run.kill();
  await run.pickUp();
  await completed(run);
  assert.deepEqual((await run.prompts()).slice(-2).map((prompt) => [FIRST_TITLE, NEW_TITLE, '1.png', '2.png'].map((text) => prompt.includes(text))), [[false, true, false, true], [false, true, false, true]]);
  assert.deepEqual((await run.events('interrupted')).map(({ step }) => step), ['workflow_step']);
});

readers('a Pause between two steps names no decision', [ANSWER, waiting(ANSWER), ANSWER], {}, async (run) => {
  await eventually(() => existsSync(join(run.env.home, 'reading')), Boolean);
  await run.pause();
  assert.equal((await run.job()).workflow_decision, undefined);
  await run.resume();
  await completed(run);
});

readers('a usage limit parks the step, and Resume takes the changed Task', [LIMIT, ANSWER, ANSWER], {}, async (run) => {
  const { limit, paused } = await run.state('waiting_limit');
  assert.deepEqual([limit?.provider, paused?.from, paused?.step], ['claude', 'running_step', 'workflow_step']);
  await run.retitle();
  await run.resume();
  await completed(run);
  assert.deepEqual((await run.prompts()).map((prompt) => prompt.includes(NEW_TITLE)), [false, true, true]);
});

readers('the end of a usage limit goes on with the step, and takes the changed Task too', [LIMIT, ANSWER, ANSWER], {}, async (run) => {
  const { paused } = await run.state('waiting_limit');
  await run.retitle();
  assert.equal(await eventually(() => run.execution.limitReset(APP, TICKET, paused!.at, true), (answer) => answer !== 'waiting'), 'resumed');
  await completed(run);
  assert.deepEqual((await run.prompts()).map((prompt) => prompt.includes(NEW_TITLE)), [false, true, true]);
});

readers('an expired sign-in stops the step, and Retry runs it', [SIGN_IN, ANSWER, ANSWER], { signIn: true }, async (run) => {
  assert.deepEqual(await run.stop(), { code: 'workflow_auth_refresh_required', message: STEP_AUTH_INSTRUCTION });
  await assert.rejects(run.execution.say(APP, TICKET, 'Go on.'), { code: 'invalid_state', message: STEP_CONTROLS });
  await run.retry();
  await completed(run);
});

readers('a lost checkpoint at a stop that names no decision lets Retry enter the workflow anew', [ANSWER, SIGN_IN, ANSWER, ANSWER], { signIn: true }, async (run) => {
  assert.equal((await run.stop()).code, 'workflow_auth_refresh_required');
  await unlink(join(run.dir, CHECKPOINT_FILE));
  await run.retry();
  await completed(run);
  assert.equal((await run.prompts()).length, 4);
});

readers('a Retry whose records cannot be read is refused and keeps the stop', [SIGN_IN], { signIn: true }, async (run) => {
  const stop = await run.stop();
  const early = { code: 'invalid_state', message: STEP_CONTROLS };
  const say = (): Promise<unknown> => run.execution.say(APP, TICKET, 'Go on.');
  await writeFile(join(run.dir, CHECKPOINT_FILE), '{');
  await assert.rejects(run.retry(), { code: 'workflow_recovery_invalid' });
  await assert.rejects(say(), early);
  await writeFile(join(run.dir, SNAPSHOT_FILE), '{');
  await assert.rejects(run.retry());
  await assert.rejects(say(), { code: 'workflow_recovery_invalid' });
  assert.deepEqual([(await run.job()).state, (await run.job()).error], ['needs_human', stop]);
});

readers('a sandbox that refuses the second step stops the job, and Retry runs it', [waiting(ANSWER), ANSWER], {}, async (run) => {
  const config = join(scratchRoot(run.dir), scratchKey('last_review', 'second'), 'config');
  const second = join(run.env.home, 'second-link');
  await run.whileReading(async () => {
    await mkdir(config, { recursive: true, mode: 0o700 });
    await writeFile(join(config, '.claude.json'), '{}', { mode: 0o600 });
    await link(join(config, '.claude.json'), second);
  });
  assert.equal((await run.stop()).code, 'sandbox_unavailable');
  assert.deepEqual([(await run.prompts()).length, await toldOf(run)], [1, ['first']], 'no session is recorded');
  await unlink(second);
  await run.retry();
  await completed(run);
});

readers('Abort ends the job during a step', [waiting(ANSWER)], {}, async (run, started) => {
  await eventually(() => existsSync(join(run.env.home, 'reading')), Boolean);
  const { state, discarded } = await run.execution.abort(APP, TICKET, true);
  assert.deepEqual([state, discarded], ['aborted', true]);
  await eventually(run.owner, (pid) => pid === undefined);
  assert.equal((await run.job()).state, 'aborted');
  assert.deepEqual(Object.values((await run.checkpoint()).attempts).map(({ stepId }) => stepId), ['first']);
  nothingLeft(run, started);
});

// The end, and Start, Reset and Restart around it

// The archive names a run by the second, so two archives of one ticket need two of them.
const nextSecond = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 1_001 - (Date.now() % 1_000)));

readers('a file left in the worktree keeps it, and the note says so to the queue and the archive', [waiting(ANSWER), ANSWER], {}, async (run, started) => {
  const mine = join(started.worktree, 'mine.txt');
  await run.whileReading(() => writeFile(mine, 'Mine.'));
  const { worktree, completion_note: note } = await completed(run);
  assert.equal(note, `The worktree ${started.worktree} and the branch ${started.branch} stay: the worktree has local files or changes.`);
  assert.equal(worktree, started.worktree);
  const { execution } = run;
  const setup = new Setup({ configDir: run.env.config, jobs: run.jobs, exclusive: (work) => execution.exclusive(work) });
  const store = new QueueStore(run.env.state, 1);
  const queue = new RunQueue(store, { start: (...args) => execution.start(...args), fetchBase: async () => undefined, limitReset: async () => 'skipped' as const }, setup, run.jobs);
  await queue.add(APP, TICKET);
  await queue.schedule();
  const { entries, errors } = await store.read();
  assert.deepEqual([entries, errors.map(({ ticket, code, message }) => [ticket, code, message])], [[], [[TICKET, 'worktree_exists', `${note} Run sf reset to archive the completed workflow before starting again.`]]]);
  const { retired } = await setup.archiveTicket(APP, TICKET);
  assert.deepEqual([retired?.completed, retired?.completion_note], [true, note]);
  assert.equal(await readFile(mine, 'utf8'), 'Mine.');
});

readers('a commit on the branch keeps both, and no refused start or Reset takes them away', [waiting(ANSWER), ANSWER], {}, async (run, started) => {
  await run.whileReading(() => git(started.worktree, 'commit', '--allow-empty', '-m', 'Mine'));
  const { completion_note: note } = await completed(run);
  assert.match(note ?? '', /stay: the branch is not at the commit that the job started from\.$/);
  const tip = git(run.repo, 'rev-parse', started.branch);
  const bothStay = (): void => assert.deepEqual([existsSync(started.worktree), git(run.repo, 'rev-parse', started.branch)], [true, tip]);
  await assert.rejects(run.start(), { code: 'worktree_exists', message: `${note} Run sf reset to archive the completed workflow before starting again.` });
  await assert.rejects(run.execution.restart(APP, TICKET), { code: 'invalid_state' });
  // The runner completes the workflow while an abort or a reset waits for its end: their first look finds it running.
  const running: Job = { ...(await run.job()), state: 'running_step' };
  mock.method(run.jobs, 'read', async () => running, { times: 1 });
  await assert.rejects(run.execution.abort(APP, TICKET, true), { code: 'invalid_state', message: 'The job is already completed.' });
  bothStay();
  assert.equal((await run.job()).state, 'completed');
  mock.method(run.jobs, 'read', async () => running, { times: 1 });
  const retired = await run.execution.reset(APP, TICKET);
  assert.deepEqual([retired.completed, retired.completion_note], [true, note]);
  bothStay();
  await assert.rejects(run.start(), { code: 'branch_exists' });
  await nextSecond();
  await run.execution.reset(APP, TICKET);
  bothStay();
});

readers('a worktree that Git cannot read stays', [waiting(ANSWER), ANSWER], {}, async (run, started) => {
  await run.whileReading(() => writeFile(join(started.worktree, '.git'), 'gitdir: /nowhere'));
  assert.ok((await completed(run)).completion_note?.startsWith(`The worktree ${started.worktree} and the branch ${started.branch} stay: git `));
  assert.deepEqual([existsSync(started.worktree), branchOf(run, started) !== ''], [true, true]);
});

readers('Restart with kept files carries them over, and the end leaves them', [waiting(FAIL), ANSWER, ANSWER], {}, async (run, started) => {
  await run.whileReading(() => writeFile(join(started.worktree, 'notes.txt'), 'Mine.'));
  await run.stop();
  const again = await run.execution.restart(APP, TICKET, true);
  assert.deepEqual([again.state, again.kept], ['running_step', ['notes.txt']]);
  assert.match((await completed(run)).completion_note ?? '', /local files or changes/);
  assert.equal(await readFile(join(again.worktree, 'notes.txt'), 'utf8'), 'Mine.');
});

readers('a kept file that the new base has otherwise stays aside, and the end is clean', [waiting(FAIL), ANSWER, ANSWER], {}, async (run, started) => {
  await run.whileReading(() => writeFile(join(started.worktree, 'notes.txt'), 'Mine.'));
  await run.stop();
  await writeFile(join(run.repo, 'notes.txt'), 'The base has its own.');
  git(run.repo, 'add', 'notes.txt');
  git(run.repo, 'commit', '-q', '-m', 'Other notes');
  const again = await run.execution.restart(APP, TICKET, true);
  assert.deepEqual(again.kept, []);
  assert.equal((await completed(run)).completion_note, undefined);
  nothingLeft(run, again);
  const aside = (await readdir(join(run.env.state, 'tmp'), { recursive: true })).filter((path) => path.endsWith('/notes.txt'));
  assert.equal(await readFile(join(run.env.state, 'tmp', aside[0]!), 'utf8'), 'Mine.');
});

test('the end removes a worktree and its branch only when nothing of the user can be in them', TIMEOUT, async () => {
  const env = await newEnv('clean-end');
  const repo = await newRepo(env, 'clean-end', false);
  const base = git(repo, 'rev-parse', 'HEAD').trim();
  await writeFile(join(repo, '.git', 'info', 'exclude'), 'ignored.txt\n');
  const place = (name: string): { path: string; branch: string } => ({ path: join(env.home, `tree-${name}`), branch: `S-1-${name.replace('.', '-')}` });
  const silent = (path: string): void => assert.equal(git(path, 'status', '--porcelain', '--ignored'), '');
  // A file in the worktree's own Git folder, with the folders above it.
  const ownFile = async (path: string, name: string): Promise<string> => {
    const file = join(git(path, 'rev-parse', '--absolute-git-dir').trim(), name);
    await mkdir(dirname(file), { recursive: true });
    return file;
  };
  const plant = async (path: string, name: string): Promise<string> => {
    const file = await ownFile(path, name);
    await writeFile(file, '');
    return file;
  };
  const LOCAL = /local files or changes/;
  const AT_WORK = /Git is at work in the worktree/;
  type Case = [name: string, change: (path: string, branch: string) => unknown, why: RegExp | undefined, left?: { path?: false; branch?: false }];
  const cases: Case[] = [
    ['clean', () => undefined, undefined],
    ['only-the-branch', (path) => git(repo, 'worktree', 'remove', path), undefined],
    ['nothing', (path, branch) => { git(repo, 'worktree', 'remove', path); git(repo, 'branch', '-D', branch); git(repo, 'config', `branch.${branch}.description`, 'Old.'); }, undefined],
    ['untracked', (path) => writeFile(join(path, 'new.txt'), 'Mine.'), LOCAL],
    ['ignored', (path) => writeFile(join(path, 'ignored.txt'), 'Mine.'), LOCAL],
    ['staged', async (path) => { await writeFile(join(path, 'new.txt'), 'Mine.'); git(path, 'add', 'new.txt'); }, LOCAL],
    ['changed', (path) => writeFile(join(path, 'README.md'), 'Mine.'), LOCAL],
    ['deleted', (path) => rm(join(path, 'README.md')), LOCAL],
    ...(['assume-unchanged', 'skip-worktree'] as const).map((flag): Case => [flag, async (path) => {
      git(path, 'update-index', `--${flag}`, 'README.md');
      await writeFile(join(path, 'README.md'), 'Mine.');
      silent(path);
    }, /told to overlook/]),
    ['merge', (path) => { git(path, 'merge', '--no-ff', '--no-commit', git(repo, 'commit-tree', `${base}^{tree}`, '-p', base, '-m', 'Same.').trim()); silent(path); }, AT_WORK],
    ...['rebase-merge', 'rebase-apply', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'sequencer', 'BISECT_LOG', 'index.lock', 'HEAD.lock']
      .map((sign): Case => [sign, (path) => plant(path, sign), AT_WORK]),
    // Refs and logs of the worktree's own have their locks further down. Git's status is silent there.
    ...['refs/worktree/example.lock', 'logs/refs/worktree/deep/example.lock'].map((sign): Case => [`nested ${dirname(sign)}`.replaceAll(/[ /]/g, '-'), async (path) => {
      await plant(path, sign);
      silent(path);
    }, AT_WORK]),
    ['closed-own-folder', async (path) => { await chmod(dirname(await plant(path, 'refs/worktree/closed/example.lock')), 0); silent(path); }, /EACCES/],
    // A link in Git's folder leads elsewhere, and what is behind it is not the worktree's.
    ['linked-own-folder', async (path) => { await mkdir(join(env.home, 'behind')); await writeFile(join(env.home, 'behind', 'example.lock'), ''); await symlink(join(env.home, 'behind'), await ownFile(path, 'behind')); }, undefined],
    // Git ends well here, with a warning alone.
    ['closed', async (path) => { await mkdir(join(path, 'closed')); await writeFile(join(path, 'closed', 'mine.txt'), 'Mine.'); await chmod(join(path, 'closed'), 0); }, /git .*status.* failed: .*closed/],
    ['locked', (path) => git(repo, 'worktree', 'lock', path), /the worktree is locked/],
    ['switched', (path) => git(path, 'switch', '-c', 'mine'), /another branch checked out/],
    ['branchless', (_path, branch) => git(repo, 'update-ref', '-d', `refs/heads/${branch}`), /the branch is gone/, { branch: false }],
    ['folderless', (path) => rm(path, { recursive: true }), /no folder stands in its place/, { path: false }],
    ['unlisted', async (path) => { git(repo, 'worktree', 'remove', path); await mkdir(path); }, /does not list a worktree there/],
    ['configured', (_path, branch) => git(repo, 'config', `branch.${branch}.description`, 'Mine.'), /settings of its own/],
    // Git would delete the branch that such a name stands for.
    ['symbolic', (path, branch) => { git(repo, 'worktree', 'remove', path); git(repo, 'symbolic-ref', `refs/heads/${branch}`, 'refs/heads/main'); }, /symbolic ref to another branch/, { path: false }],
    // Another repository's checkout of the same commit and branch. Git asks whether it points back.
    ['replaced', async (path, branch) => { await rm(path, { recursive: true }); git(repo, 'clone', '--quiet', '--branch', branch, repo, path); }, /git worktree remove .* failed/],
    ['elsewhere', (_path, branch) => git(repo, 'worktree', 'add', '--force', join(env.home, 'elsewhere'), branch), /checked out in another worktree/],
    // The proof holds, and then the branch cannot be deleted.
    ['undeletable', (_path, branch) => writeFile(join(repo, '.git', 'refs', 'heads', `${branch}.lock`), ''), /git update-ref .* failed/, { path: false }],
    // Git's list of branches leaves these two out, as if they were gone. Nothing can clone the
    // repository after the last one.
    ['dangling', (path, branch) => { git(repo, 'worktree', 'remove', path); git(repo, 'symbolic-ref', `refs/heads/${branch}`, 'refs/heads/none'); }, /symbolic ref to another branch/, { path: false, branch: false }],
    ['unreadable', (path, branch) => { git(repo, 'worktree', 'remove', path); return writeFile(join(repo, '.git', 'refs', 'heads', branch), 'Mine.'); }, /git symbolic-ref .* failed/, { path: false, branch: false }],
  ];
  for (const [name, change, why, left = {}] of cases) {
    const { path, branch } = place(name);
    git(repo, 'worktree', 'add', '--quiet', '-b', branch, path);
    await change(path, branch);
    const note = await cleanCompletedWorktree(repo, path, branch, base);
    const stays = why !== undefined;
    assert.ok(stays ? note !== undefined && note.includes(path) && note.includes(branch) && why.test(note) : note === undefined, `${name}: ${note}`);
    assert.deepEqual([existsSync(path), git(repo, 'branch', '--list', branch) !== ''], [stays && left.path !== false, stays && left.branch !== false], name);
  }
  await chmod(join(place('closed').path, 'closed'), 0o755);
  await chmod(await ownFile(place('closed-own-folder').path, 'refs/worktree/closed'), 0o755);
  assert.ok(existsSync(join(env.home, 'behind', 'example.lock')));
  assert.equal(git(repo, 'rev-parse', 'refs/heads/main').trim(), base);

  // Somebody commits to the branch after it was looked at. It stays, with the new commit.
  const moved = place('moved');
  git(repo, 'worktree', 'add', '--quiet', '-b', moved.branch, moved.path);
  const newer = git(repo, 'commit-tree', `${base}^{tree}`, '-p', base, '-m', 'Mine.').trim();
  const path = process.env.PATH ?? '';
  const real = path.split(delimiter).map((dir) => join(dir, 'git')).find((file) => existsSync(file))!;
  const trap = join(env.home, 'moving-git');
  await mkdir(trap);
  await writeFile(join(trap, 'git'), `#!/bin/sh\ncase "$*" in *'update-ref --no-deref -d'*) "${real}" -C "${repo}" update-ref refs/heads/${moved.branch} ${newer};; esac\nexec "${real}" "$@"\n`, { mode: 0o755 });
  process.env.PATH = `${trap}${delimiter}${path}`;
  try {
    assert.match(await cleanCompletedWorktree(repo, moved.path, moved.branch, base) ?? '', /^The worktree .* is gone, and the branch S-1-moved stays: git update-ref/);
  } finally {
    process.env.PATH = path;
  }
  assert.deepEqual([existsSync(moved.path), git(repo, 'rev-parse', `refs/heads/${moved.branch}`).trim()], [false, newer]);

  // Git's status does not name the files of a submodule, initialized or not.
  const inner = await newRepo(env, 'inner', false);
  const submodule = ['-c', 'protocol.file.allow=always', 'submodule'];
  git(repo, ...submodule, 'add', '--quiet', inner, 'inner');
  git(repo, 'commit', '--quiet', '-m', 'Add a submodule');
  const holding = place('submodule');
  git(repo, 'worktree', 'add', '--quiet', '-b', holding.branch, holding.path);
  const mine = join(holding.path, 'inner', 'mine.txt');
  for (const prepare of [() => writeFile(mine, 'Mine.'), async () => { await rm(mine); git(holding.path, ...submodule, 'update', '--quiet', '--init'); }]) {
    await prepare();
    silent(holding.path);
    assert.match(await cleanCompletedWorktree(repo, holding.path, holding.branch, git(repo, 'rev-parse', 'HEAD').trim()) ?? '', /has a submodule/);
    assert.deepEqual([existsSync(join(holding.path, 'inner')), git(repo, 'branch', '--list', holding.branch) !== ''], [true, true]);
  }
});

test('the loader takes a sequence of own steps alone, and each step keeps its rules', () => {
  const skill = { id: 'read', executor: 'claude', action: 'skill', skills: ['tdd'] };
  const next = { ...skill, id: 'next' };
  const implement = { id: 'work', executor: 'claude', action: 'implement' };
  const handlers = { skill: 'skill', study: 'skill', implement: 'implement' };
  const built = (children: unknown[], names: Record<string, string> = handlers) => buildWorkflow('own', JSON.stringify({
    schema_version: 1, id: 'own', facts: [], limits: { iterations: null, cost_usd: null, codex_tokens: null },
    bindings: { executors: { claude: { kind: 'agent', handler: 'claude' } }, actions: Object.fromEntries(Object.entries(names).map(([name, handler]) => [name, { executor: 'claude', handler }])) },
    flow: { id: 'all', kind: 'sequential', children },
  })).workflow;
  const group = (id: string, ...children: unknown[]): unknown => ({ id, kind: 'sequential', children });
  assert.equal(built([skill, group('more', next)]).flow.id, 'all');
  assert.equal(built([{ ...skill, action: 'study' }, next]).flow.id, 'all', 'the handler counts, not the name of the action');
  const place = /stands right after implement/;
  assert.throws(() => built([{ ...skill, action: 'study' }, next], { ...handlers, skill: 'implement' }), place);
  const refused: Array<[children: unknown[], why: RegExp]> = [
    [[{ id: 'both', kind: 'parallel', join: 'all_pass', children: [skill, next] }], place],
    [[skill, group('empty')], place],
    [[skill, implement], place],
    [[skill, { ...implement, enabled: false }], place],
    [[implement, skill, next], /Only one step with the action skill can stand after implement/],
    [[{ ...skill, skills: [] }, next], /needs at least one skill/],
    [[{ ...skill, session: 'fresh' }, next], /takes no session/],
    [[{ ...skill, budget: { cost_usd: 1 } }, next], /takes no budget/],
    ...['implement', 'fix', 'mr_text', 'claude_review', 'codex_gate', 'simplify', 'last_review', 'design_review']
      .map((id): [unknown[], RegExp] => [[skill, { ...next, id, enabled: false }], new RegExp(`The factory has a step of its own with the ID ${id}\\. Give this step another ID\\.`)]),
  ];
  for (const [children, why] of refused) {
    assert.throws(() => built(children), why);
  }
});
