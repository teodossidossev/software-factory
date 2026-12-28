// A workflow of read-only steps and of commands that the workspace has written by hand in one file,
// from Start to its end, with the real detached runner, a fake Claude and a fake or the real
// bubblewrap. The Task names it. Two runs take a template, one of them for what such a file may not
// hold. That template exists for the loader alone: other tests list the folder workflows/ at the same
// time, so nothing is written there.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { accessSync, constants, existsSync } from 'node:fs';
import fs, { appendFile, chmod, link, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { mock, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { scratchKey, scratchRoot } from '../src/agent-scratch.js';
import { checkArgs, COMMANDS, type Serve } from '../src/commands.js';
import { loadConfig } from '../src/config.js';
import { Execution } from '../src/execution.js';
import { sandboxStopMessage } from '../src/execution/agent-holds.js';
import { frozenCodexConfig } from '../src/execution/agent-runs.js';
import { earlierSteps, MAX_STEP_RESULTS_BYTES, stepResultsText } from '../src/execution/earlier-results.js';
import { commandLimit } from '../src/execution/own-command.js';
import { STEP_AUTH_INSTRUCTION } from '../src/execution/workflow-agent-launch.js';
import { failedAttempts } from '../src/execution/workflow-agent-session.js';
import { workflowStop } from '../src/execution/workflow-dispatch.js';
import { STEP_CONTROLS } from '../src/execution/workflow-step-control.js';
import type { Job } from '../src/jobs.js';
import { jobNotification } from '../src/notify.js';
import { liveOwner } from '../src/pid-lock.js';
import { QueueStore, RunQueue } from '../src/queue.js';
import { resolveWorkspace, saveRegistry } from '../src/registry.js';
import { canonicalResultPath } from '../src/review-result-store.js';
import { type OwnResultDetails, parseResult, type ReviewResult } from '../src/review-results.js';
import { lockPath, runnerLauncher, type RunnerRequest, Runners } from '../src/runner.js';
import { Setup } from '../src/setup.js';
import { STATE_VERSION, STATE_VERSION_FILE } from '../src/state-version.js';
import { jobActions, NO_FACTS } from '../src/stops.js';
import { RETRY_AFTER_MS, retriedNotifier, retryCommand, technicalRetryLook } from '../src/technical-retry.js';
import { waitCommand } from '../src/wait-command.js';
import { buildWorkflow, loadWorkflow, validateEffectiveWorkflow } from '../src/workflow.js';
import { CHECKPOINT_FILE, parseCheckpoint, type WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import { readVerifiedSnapshot, SNAPSHOT_FILE } from '../src/workflow-snapshot.js';
import { cleanCompletedWorktree } from '../src/worktree.js';
import {
  bubblewrapStarts, BWRAP_CANNOT_START, bwrapLog, codexLog, codexScript, type Env, FAKE, FAKE_SKILLS, fakeCodex, git, newEnv, newRepo, probeLog, processEnv, putTask, reviewLog, reviewScript, runCli, script, skillsSourceDir,
} from './support/harness.js';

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

// Where a runner is held until the test kills it or lets it go on, or where one of its writes, or its
// read of a saved result, fails: the write, the side of it, and what it brings. A result gets its name
// with a link, and then the file beside it goes. The files of a command get the name of their folder
// before that. The scratch folder of a command goes after its end. The functions run in the runner, so
// they use nothing from here.
type Write = WorkflowCheckpointV1 & Job & { changes_requested?: number; own?: { answer?: string } };
type Point = readonly [kind: 'checkpoint' | 'job' | 'event' | 'result' | 'beside' | 'scratch' | 'read' | 'files', side: 'before' | 'after', matches: (next: Write, old: Write | undefined) => boolean];
const POINTS = {
  entry: ['checkpoint', 'before', (_next, old) => old === undefined],
  opened: ['checkpoint', 'after', (_next, old) => old === undefined],
  staged: ['checkpoint', 'after', (next) => next.decisions.last === null && next.decisions.pending !== null],
  judgeStaged: ['checkpoint', 'after', (next) => next.decisions.pending?.decision.source.stepId === 'first' && next.position.attempt !== null],
  // The decision on the answer of the visit in place is saved, and its edge is not taken.
  decided: ['checkpoint', 'after', (next) => next.position.attempt !== null && next.decisions.pending?.id === `result:${next.position.attempt}`],
  entered: ['checkpoint', 'after', (next) => next.decisions.last?.id === 'entry:start' && next.position.attempt === null],
  filesKept: ['files', 'after', () => true],
  saved: ['event', 'before', () => true],
  // The event of a judgement.
  judged: ['event', 'before', (next) => next.changes_requested !== undefined],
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
  launched: ['checkpoint', 'after', (next) => next.attempts[next.position.attempt ?? '']?.own_launch !== undefined],
  unmarked: ['checkpoint', 'after', (next, old) => next.position.attempt !== null && next.attempts[next.position.attempt]?.own_launch === undefined && old?.attempts[next.position.attempt]?.own_launch !== undefined],
  // The mark of an answer in the place of the one of its command.
  marked: ['checkpoint', 'after', (next, old) => ![undefined, next.attempts[next.position.attempt ?? '']?.own_launch?.session].includes(old?.attempts[next.position.attempt ?? '']?.own_launch?.session)
    && next.attempts[next.position.attempt ?? '']?.own_launch !== undefined],
  // The first mark of an answer to the question go, which has none of a launch.
  questionMarked: ['checkpoint', 'after', (next, old) => next.position.stepId === 'go' && next.attempts[next.position.attempt ?? '']?.own_launch !== undefined
    && next.attempts[next.position.attempt ?? '']?.own_launch?.session !== old?.attempts[next.position.attempt ?? '']?.own_launch?.session],
  named: ['job', 'after', (next, old) => next.state === 'running_step' && next.workflow_decision !== undefined && old?.workflow_decision === undefined],
  unstopped: ['job', 'before', (next) => next.state === 'needs_human'],
  ended: ['scratch', 'before', () => true],
  writing: ['result', 'before', () => true],
  linked: ['beside', 'before', () => true],
  // The write of an answer at a used-up edge with the route that it chose, and the end of that route.
  capSaving: ['checkpoint', 'before', (next) => next.decisions.pending?.id.startsWith('cap:') === true],
  capSaved: ['checkpoint', 'after', (next) => next.decisions.pending?.id.startsWith('cap:') === true],
  capApplied: ['checkpoint', 'after', (next) => next.decisions.last?.id.startsWith('cap:') === true],
  // A read of the saved result of an answer.
  reading: ['read', 'before', (next) => next?.own?.answer !== undefined],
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
  reviewed?: true; // The Claude review reads each iteration of a change.
  signIn?: true;
  steps?: string[]; // These in the place of the two skills. edge is their transitions then.
  whole?: string; // With template: true, its bindings and its flow.
  refusing?: string; // The sandbox does not start while the file "refuse" stands in the home, after these shell commands.
  real?: true; // The commands run in the real bubblewrap, with a secret in the runner's environment.
  outer?: 'tmp' | 'state'; // The runner's temporary folder, or the state folder, lies outside /tmp.
  judge?: 'first' | 'second'; // This step has findings: fail, and the factory may retry a stop once by itself.
  codex?: unknown[]; // The fake Codex is there, and answers its sessions with these.
  servers?: string; // It lists its MCP servers with this shell command, in the place of none.
  config?: string; // Codex's own config.
  extra?: Record<string, string>; // More settings of the factory.
  tokens?: number; // With steps: the most Codex tokens of the workflow.
  quote?: string; // A line at the end of the Task and of the skill grilling.
}

// Where a test may write outside /tmp. A sandbox that runs the tests leaves only this checkout.
const OUTER = ['/var/tmp', fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '')].find((path) => {
  try {
    accessSync(path, constants.W_OK);
    return !path.startsWith('/tmp/');
  } catch { // Not there, or not writable here.
    return false;
  }
});
const OUTER_NAME = 'sf-skill-workflow-';
const SECRET = 'fake-secret-value-0123456789';

const backEdge = (id: string, on: 'fail' | 'pass', cap: number): string => `{id: ${id}, from: {node: second, status: ${on}}, to: first, cap: ${cap}}`;

// The file of the workspace, and with template: true the whole form that the factory's own have.
function template(id: string, { condition = 'pass', none, edge, cost, tokens, loops, judge, template: whole, steps, whole: written }: Options): string {
  if (written !== undefined) {
    return `schema_version: 1\nid: ${id}\nfacts: []\nlimits: {iterations: null, cost_usd: null, codex_tokens: null}\n${written}\n`;
  }
  if (steps !== undefined) {
    return `schema_version: 1\nid: ${id}\nlimits: {cost_usd: ${cost ?? null}, codex_tokens: ${tokens ?? null}}\nflow: {id: mission, kind: sequential, children: [${steps.join(', ')}]}\n${edge === undefined ? '' : `transitions: [${edge}]\n`}`;
  }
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
limits: {iterations: ${loops ?? null}, cost_usd: ${cost ?? null}${judge === undefined ? '' : ', technical_failure_retries: 1'}${whole === undefined ? '' : ', codex_tokens: null'}}
flow:
  id: readers
  kind: sequential
  children:
    - {id: first, ${whole === undefined ? '' : 'executor: claude, findings: fix, '}action: skill, skills: [code-review]${judge === 'first' ? ', findings: fail' : ''}${never ?? ''}}
    - {id: second, ${whole === undefined ? '' : 'executor: claude, '}action: skill, skills: [tdd]${judge === 'second' ? ', findings: fail' : ''}${never ?? `, when: {result: first, status: ${condition}}`}}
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
async function armRunner(env: Env, settings: NodeJS.ProcessEnv): Promise<{ arm(at: Cut, how: 'hold' | 'fail'): Promise<void>; reached(): boolean; asked(): boolean; letGo(): Promise<void> }> {
  const armed = join(env.home, 'armed.json');
  const reached = join(env.home, 'reached');
  const asked = join(env.home, 'asked');
  const letGo = join(env.home, 'let-go');
  const module = join(env.home, 'points.mjs');
  await writeFile(module, `
import { existsSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { basename } from 'node:path';
const { appendFile, link, open, readFile, rename, rm, unlink, writeFile } = fs;
process.once('SIGTERM', () => {
  writeFileSync(${JSON.stringify(asked)}, '');
  if (process.listenerCount('SIGTERM') === 0) process.kill(process.pid, 'SIGTERM');
});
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
    for (let tries = 0; tries < 6_000 && !existsSync(${JSON.stringify(letGo)}); tries += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    if (side === 'before') await write();
  }
}
fs.link = (from, to) => (String(to).includes('/iterations/') ? through('result', {}, undefined, () => link(from, to)) : link(from, to));
fs.rm = (path, ...rest) => {
  const kind = String(path).includes('/iterations/') ? 'beside' : basename(String(path)).startsWith('sf-command-') ? 'scratch' : undefined;
  return kind === undefined ? rm(path, ...rest) : through(kind, {}, undefined, () => rm(path, ...rest));
};
fs.appendFile = (path, data, ...rest) => String(data).includes('"type":"own_step"')
  ? through('event', JSON.parse(String(data)), undefined, () => appendFile(path, data, ...rest)) : appendFile(path, data, ...rest);
fs.open = async (path, ...rest) => {
  let handle;
  const read = async () => { handle = await open(path, ...rest); };
  await (basename(String(path)).startsWith('skill.result-') ? through('read', await parsed(path), undefined, read) : read());
  return handle;
};
fs.rename = async (from, to) => {
  if (basename(String(to)).startsWith('own-files-')) return through('files', {}, undefined, () => rename(from, to));
  const kind = { [${JSON.stringify(CHECKPOINT_FILE)}]: 'checkpoint', 'job.json': 'job' }[basename(String(to))];
  return kind === undefined ? rename(from, to) : through(kind, await parsed(from), await parsed(to), () => rename(from, to));
};
syncBuiltinESMExports();
`);
  settings.NODE_OPTIONS = `--import=${module}`;
  return {
    arm: async (at, how) => { await rm(reached, { force: true }); await writeFile(armed, JSON.stringify({ at, how })); },
    reached: () => existsSync(reached),
    asked: () => existsSync(asked),
    letGo: () => writeFile(letGo, ''),
  };
}

async function refusingSandbox(env: Env, path: string, first: string): Promise<string> {
  const dir = join(env.home, 'refusing');
  await mkdir(dir);
  await writeFile(join(dir, 'bwrap'), `#!/bin/sh\nif [ -e "$HOME/refuse" ]; then ${first}exit 1; fi\nPATH=${JSON.stringify(path)} exec bwrap "$@"\n`, { mode: 0o755 });
  await writeFile(join(env.home, 'refuse'), '');
  return `${dir}${delimiter}${path}`;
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

// The fake Codex that also lists its MCP servers, with this shell command. It logs each such call. The
// file seen-mcp or seen-exec gets what a call finds as its config, which the last mount there decides,
// and as the instructions of the project.
async function codexWithServers(env: Env, says: string): Promise<string> {
  const path = join(env.home, 'codex-with-servers');
  await writeFile(path, `#!/bin/sh
config=$(tail -n 1 "$HOME/fake-bwrap.log" | grep -o '"[^"]*","[^"]*/config/config.toml"' | tail -n 1 | cut -d '"' -f 2)
{ readlink "$CODEX_HOME/AGENTS.override.md" "$CODEX_HOME/AGENTS.md"; cat "$config"; } > "$HOME/seen-$1"
if [ "$1" = mcp ]; then echo "$*" >> "$HOME/mcp.log"; ${says}; exit; fi
exec ${JSON.stringify(fakeCodex)} "$@"
`, { mode: 0o755 });
  return path;
}

async function setUpCodex(env: Env, { codex, servers = "echo '[]'", config, extra, quote }: Options): Promise<void> {
  if (codex !== undefined) {
    env.extra = { SF_GATE: 'codex', SF_CODEX: await codexWithServers(env, servers) };
    await codexScript(env, codex);
  }
  env.extra = { ...env.extra, ...extra };
  if (config !== undefined) {
    await mkdir(join(env.home, '.codex'));
    await writeFile(join(env.home, '.codex', 'config.toml'), config);
  }
  if (quote !== undefined) {
    await writeFile(join(skillsSourceDir(), 'grilling', 'SKILL.md'), `---\nname: grilling\ndescription: The fake grilling skill\n---\n\n${FAKE_SKILLS.grilling}\n${quote}\n`);
  }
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
  const env = await newEnv(name, options.reviewed === true ? { SF_REVIEW: 'on' } : {}, { realBwrap: options.real === true });
  const outer = options.outer === undefined ? undefined : await realpath(await mkdtemp(join(OUTER!, OUTER_NAME)));
  if (options.outer === 'state') {
    env.state = join(outer!, 'state');
  }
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
  await (options.quote === undefined ? undefined : appendFile(taskPath(repo), `\n${options.quote}\n`));
  await reviewScript(env, answers);
  await setUpCodex(env, options);
  const settings = processEnv(env);
  if (options.signIn === true) {
    settings.SF_CLAUDE = await expiredSignIn(env);
  }
  if (options.refusing !== undefined) {
    settings.PATH = await refusingSandbox(env, settings.PATH!, options.refusing);
  }
  if (options.outer === 'tmp') {
    settings.TMPDIR = outer;
    await writeFile(join(outer!, 'left.txt'), 'left');
    // A folder that is hidden for itself too, inside the hidden one.
    settings.CLAUDE_CONFIG_DIR = join(outer!, 'claude');
    await mkdir(settings.CLAUDE_CONFIG_DIR);
  }
  if (options.real === true) {
    settings.ANTHROPIC_FAKE_SECRET = SECRET;
    await mkdir(join(env.home, '.ssh'), { recursive: true });
    await writeFile(join(env.home, '.ssh', 'key'), 'key');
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
    env, repo, dir, jobs, points, owner, file, outer, settings,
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
    // Pause while the runner is held. It goes on when it was told to end and has cut its work.
    async pauseHeld(): Promise<Job['state']> {
      const paused = run.pause();
      await eventually(points.asked, Boolean);
      await new Promise((resolve) => setTimeout(resolve, 300));
      await points.letGo();
      return (await paused).state;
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
      await (outer === undefined ? undefined : rm(outer, { recursive: true, force: true }));
    },
  };
  return run;
}

type World = Awaited<ReturnType<typeof world>>;
type Started = Awaited<ReturnType<World['start']>>;

function readers(name: string, answers: unknown[], options: Options, check: (run: World, started: Started) => Promise<void>): void {
  const skip = options.real === true && !bubblewrapStarts() ? BWRAP_CANNOT_START : options.outer !== undefined && OUTER === undefined ? 'no writable folder outside /tmp' : false;
  test(name, { ...TIMEOUT, skip }, async () => {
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

// What a used-up failure edge asks. cap is its limit, whatever a person's No added to its uses.
const capped = (step: string, to: string, cap = 1): string => `The step ${step} sent the work back to ${to} ${cap} ${cap === 1 ? 'time' : 'times'}, the most this workflow allows. Is its result good enough to go on?`;

// The job asks that, and takes an answer, a new run or its end, and no Retry. The visit in place has ended and has no answer.
async function heldCap(run: World, asks: string, last?: string): Promise<Job> {
  const message = last === undefined ? asks : `${asks}\n${last}`;
  const job = await eventually(run.job, ({ state, error }) => state === 'needs_human' && error?.message === message);
  assert.equal(job.error?.code, 'workflow_edge_question');
  assert.equal(retryCommand(job, new Date()), undefined);
  assert.deepEqual(jobActions(job, { ...NO_FACTS, earlyStep: true }, new Date()).actions.map(({ action, label }) => [action, label]), [
    ['answer-yes', 'Yes'], ['answer-no', 'No'], ['restart', 'Restart…'], ['abort', 'Abort…'],
  ]);
  const { attempts, decisions, position } = await run.checkpoint();
  const visit = attempts[position.attempt!];
  assert.deepEqual([job.workflow_decision, decisions.pending, visit?.disposition, visit?.cap_answer], [decisions.last?.id, null, 'completed', undefined]);
  return job;
}

// The answers at used-up edges in the order of their visits, the uses of the first edge with the rounds,
// and the decisions that these answers brought.
const capAnswers = async (run: World): Promise<unknown[]> => Object.values((await run.checkpoint()).attempts).flatMap(({ stepId, cap_answer: said }) => (said === undefined ? [] : [[stepId, said.answer, said.text]]));
const charged = async (run: World): Promise<number[]> => { const { counters } = await run.checkpoint(); return [counters.edgeUses[0] ?? 0, counters.iterations]; };
const capRoutes = async (run: World): Promise<string[]> => (await run.checkpoint()).decisions.applied.filter((id) => id.startsWith('cap:'));

// A step that judges

const GOOD = { ...ANSWER, output: { summary: 'The draft is ready.', comments: [{ path: 'README.md', line: 1, text: 'Who is the audience?', kind: 'question' }] } };
const JUDGED = { ...ANSWER, output: { ...ANSWER.output, summary: 'The draft needs an edit.' } };
const REVISE: Options = { judge: 'second', edge: backEdge('revise', 'fail', 1) };
const ASKS = 'The step first asks for 1 change. The comments are in Review results. Run sf retry to let it judge again.';
const judgementsOf = async (run: World): Promise<Array<Record<string, unknown>>> => (await run.events('own_step')).filter((event) => event.changes_requested !== undefined);
const marksOf = async (run: World): Promise<boolean[]> => Object.values((await run.checkpoint()).attempts).map(({ judged }) => judged === true);

for (const cut of [undefined, 'judged'] as const) {
  readers(cut === undefined ? 'a judge sends the writer back with its comments' : 'a pickup follows and charges a saved judgement once',
    [ANSWER, JUDGED, waiting(ANSWER), GOOD], { ...REVISE, ...(cut === undefined ? {} : { cut }) }, async (run) => {
      if (cut !== undefined) {
        await run.cut();
        assert.equal((await run.prompts()).length, 2);
        await run.kill();
        await run.pickUp();
      }
      await run.whileReading(async () => {
        const checkpoint = await run.checkpoint();
        assert.equal(checkpoint.results.second?.status, 'fail');
        assert.equal(failedAttempts(checkpoint, 'second'), 0);
        const judged = checkpoint.attempts[checkpoint.results.second!.attempt]!;
        assert.equal(judged.judged, true);
        assert.deepEqual(judged.settled_sessions, [judged.own_launch?.session]);
        assert.deepEqual(checkpoint.usage.claude_usd, { total: 0.04, complete: true });
        const saved = parseResult(JSON.parse(await readFile(join(run.dir, judged.resultRef!.path), 'utf8')));
        assert.deepEqual([saved?.status, saved?.own?.error, saved?.own?.changes_requested, saved?.own?.routable], ['fail', 'It asks for 1 change.', 1, true]);
        assert.deepEqual(await toldOf(run), ['first', 'second']);
      });
      await completed(run, ['first', 'second', 'first', 'second']);
      const [write, judge, rewrite] = await run.prompts();
      assert.doesNotMatch(write!, /fails this step/);
      assert.match(judge!, /A comment of the kind change fails this step/);
      const earlier = JSON.parse(/<earlier_steps>\n(.*)\n<\/earlier_steps>/.exec(rewrite!)![1]!);
      assert.deepEqual(earlier.at(-1), {
        step: 'second', status: 'fail', error: 'It asks for 1 change.', summary: JUDGED.output.summary,
        comments: JUDGED.output.comments.map(({ path, line, text }) => ({ path, line, text: `[change] ${text}` })),
      });
      const checkpoint = await run.checkpoint();
      assert.equal(checkpoint.results.second?.status, 'pass');
      assert.equal(checkpoint.counters.edgeUses[0], 1);
      assert.deepEqual(checkpoint.usage.claude_usd, { total: 0.08, complete: true });
      assert.deepEqual((await judgementsOf(run)).map(({ step, summary, comments, to_fix, changes_requested }) =>
        [step, summary, comments, to_fix, changes_requested]), [['second', JUDGED.output.summary, 1, 0, 1]]);
    });
}

// What the factory does by itself with the stop: the notifier plans a Retry, and the look gives it.
async function scanTechnicalRetries(run: World, job: Job): Promise<void> {
  const config = loadConfig(processEnv(run.env));
  const notify = async (): Promise<void> => {};
  const { jobs, execution } = run;
  const retries = retriedNotifier(notify, jobs, config);
  await eventually(async () => readFile(join(run.dir, 'events.jsonl'), 'utf8'), (log) => log.includes('"to":"needs_human"'));
  await retries.notify(job, 'running_step');
  const look = technicalRetryLook({ jobs, config, execution, notify, refresh: () => undefined, clock: () => new Date(Date.now() + RETRY_AFTER_MS + 1000) });
  try {
    await look.look();
  } finally {
    await look.close();
  }
}

// The factory looked at the technical stop for the last time and wrote that it tries again. Before its
// request comes in, a person's Retry brings another stop. Gives the refusal of the factory's
// request, or nothing when it was let in.
async function lateFactoryRetry(run: World, stopped: (job: Job) => boolean): Promise<unknown[]> {
  assert.equal((await run.stop()).code, 'own_step_failed');
  const outcomes = async (): Promise<unknown[]> => (await run.events('technical_retry')).map(({ outcome }) => outcome);
  await eventually(outcomes, (found) => found.length === 1); // The runner plans the attempt.
  const refused: unknown[] = [];
  const told: unknown[] = [];
  const never = (): never => assert.fail('the factory gives another command');
  const { look } = technicalRetryLook({
    jobs: run.jobs, config: loadConfig(processEnv(run.env)), refresh: () => undefined, clock: () => new Date(Date.now() + 10 * 60_000),
    notify: async (job) => void told.push(job.error?.code),
    execution: {
      say: never, retryReview: never,
      retryMr: async (...asked) => {
        assert.deepEqual(await outcomes(), ['planned', 'started']);
        await run.retry();
        await eventually(run.job, stopped);
        return run.execution.retryMr(...asked).catch((error: unknown) => {
          refused.push(error);
          throw error;
        });
      },
    },
  });
  await look();
  assert.deepEqual([told, await outcomes()], [[], ['planned', 'started']]);
  return refused;
}

// The factory plans no Retry of this stop and starts no session.
async function leftToAPerson(run: World, job: Job, sessions: number): Promise<void> {
  await scanTechnicalRetries(run, job);
  assert.deepEqual([await run.events('technical_retry'), (await run.prompts()).length, (await run.job()).state], [[], sessions, 'needs_human']);
}

readers('a judgement that no edge leads on waits for a person, whose Retry lets the step judge again', [JUDGED, GOOD, ANSWER], { judge: 'first' }, async (run) => {
  const job = await run.state('needs_human');
  assert.deepEqual(job.error, { code: 'own_step_failed', message: ASKS });
  assert.equal(failedAttempts(await run.checkpoint(), 'first'), 0);
  await leftToAPerson(run, job, 1);
  await run.retry();
  await completed(run, ['first', 'first', 'second']);
  const reviews = await reviewLog(run.env);
  const effort = (index: number) => reviews[index]!.argv.filter((arg, position, argv) => arg.startsWith('--effort=') || arg === '--effort' || argv[position - 1] === '--effort');
  assert.ok(effort(0).length > 0);
  assert.deepEqual(effort(0), effort(1));
});

// The checkpoint alone still tells a judgement from a failed session.
for (const [lost, says] of [
  [['event'], '1 change. The comments are in Review results'], [['result'], '1 change, but the comments cannot be read'], [['result', 'event'], 'changes, but the comments cannot be read'],
] as const) {
  readers(['a runner killed before the stop of a judgement was saved', ...lost.map((record) => `its ${record} gone`)].join(', '), [JUDGED], { judge: 'first', cut: 'stopping' }, async (run) => {
    await run.cut();
    await run.kill();
    const { attempts, results } = await run.checkpoint();
    const [result, events] = [join(run.dir, attempts[results.first!.attempt]!.resultRef!.path), join(run.dir, 'events.jsonl')];
    if (lost.some((record) => record === 'result')) {
      await rm(result);
    }
    if (lost.some((record) => record === 'event')) {
      await writeFile(events, (await readFile(events, 'utf8')).split('\n').filter((line) => !line.includes('"own_step"')).join('\n'));
    }
    await run.pickUp();
    const job = await run.state('needs_human');
    assert.deepEqual(job.error, { code: 'own_step_failed', message: `The step first asks for ${says}. Run sf retry to let it judge again.` });
    await leftToAPerson(run, job, 1);
  });
}

for (const cut of ['told', 'judgeStaged'] as const) {
  readers(`a pickup at ${cut} cannot follow a pending judgement whose result is gone`, [JUDGED], { judge: 'first', cut }, async (run) => {
    await run.cut();
    await run.kill();
    const { attempts, position } = await run.checkpoint();
    const { iteration, session } = attempts[position.attempt!]!.own_launch!;
    await rm(join(run.dir, canonicalResultPath('skill', iteration, session)!));
    await run.pickUp();
    assert.deepEqual(await run.stop(), { code: 'workflow_recovery_invalid', message: 'Workflow recovery data is missing or invalid.' });
    assert.equal((await run.prompts()).length, 1);
  });
}

readers('a judgement that cannot be saved is a failure without a judgement, and Retry lets the step judge again', [JUDGED, GOOD, ANSWER], { judge: 'first', fails: 'writing' }, async (run) => {
  assert.deepEqual(await run.stop(), { code: 'own_step_failed', message: 'The step first failed. Its result could not be recorded. Run sf retry to run it again.' });
  assert.deepEqual([await marksOf(run), await judgementsOf(run), (await run.events('own_step')).map(({ attempt }) => attempt)], [[false], [], [null]]);
  await run.retry();
  await completed(run, ['first', 'first', 'second']);
});

readers('a judgement that cannot be saved follows the failure edge as every result that cannot', [ANSWER, waiting(JUDGED), { ...ANSWER, startFile: 'again', waitFile: 'go' }, GOOD], REVISE, async (run) => {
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
  const { attempts, counters } = await run.checkpoint();
  assert.deepEqual([Object.values(attempts).map(({ resultRef }) => resultRef !== undefined), counters.edgeUses[0]], [[true, false, true, true], 1]);
  assert.deepEqual([await marksOf(run), await judgementsOf(run)], [[false, false, false, false], []]);
  assert.deepEqual((await run.events('own_step')).map(({ attempt }) => attempt === null), [false, true, false, false]);
  // The writer is not told of comments that nobody can read.
  assert.doesNotMatch((await run.prompts())[2]!, /asks for 1 change/);
});

readers('a judge at its used-up edge asks a person in the same words in sf status, sf watch and the notice; Yes goes on and leaves the judgement, its file, its comments and its entry as they were', [ANSWER, JUDGED, ANSWER, JUDGED], REVISE, async (run) => {
  const asks = capped('second', 'first');
  const job = await heldCap(run, asks);
  const before = await run.checkpoint();
  assert.deepEqual([await charged(run), failedAttempts(before, 'second'), before.results.second?.status], [[1, 1], 0, 'fail']);
  assert.deepEqual(await toldOf(run), ['first', 'second', 'first', 'second']);
  const said = `workflow_edge_question: ${asks}`;
  const [status, watched] = [await runCli(run.env, ['status', APP, TICKET]), await runCli(run.env, ['watch', APP, TICKET, '--once'])];
  assert.ok(status.stdout.split('\n').includes(said), status.stdout);
  assert.ok(watched.stdout.includes(`state running_step -> needs_human (${said})`), watched.stdout);
  const notice = jobNotification(job);
  assert.deepEqual([notice.title, notice.body.split('\n')[1]], ['S-1: needs_human', said]);
  // Nobody but the person who answers takes it on, and nothing of it is a failure to try again.
  await leftToAPerson(run, job, 4);
  await assert.rejects(run.retry(), NOT_FAILED);
  await assert.rejects(run.pause(), { code: 'invalid_state' });
  await assert.rejects(run.execution.say(APP, TICKET, 'Go on.'), { code: 'invalid_state' });
  const [events, files] = [await run.events('own_step'), await savedEnds(run)];
  await answered(run, 'yes', 'Good', 'enough.');
  await completed(run, ['first', 'second', 'first', 'second']);
  const after = await run.checkpoint();
  const { cap_answer: answer, ...visit } = after.attempts[after.results.second!.attempt]!;
  assert.deepEqual([after.results, visit, answer], [before.results, before.attempts[before.results.second!.attempt], { answer: 'yes', text: 'Good enough.' }]);
  assert.deepEqual([await run.events('own_step'), await savedEnds(run), (await run.prompts()).length], [events, files, 4]);
  assert.deepEqual([await charged(run), await capRoutes(run)], [[1, 1], [`cap:${after.results.second!.attempt}`]]);
  const decided = (await readFile(join(run.dir, 'decisions.jsonl'), 'utf8')).split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.deepEqual(decided.filter(({ action }) => action === 'answer_step').map(({ from, to }) => [from, to]), [['needs_human', 'running_step']]);
});

readers('a judgement whose event cannot be written right after its session is followed all the same', [ANSWER, JUDGED, ANSWER, GOOD], { ...REVISE, fails: 'judged' }, async (run) => {
  await completed(run, ['first', 'second', 'first', 'second']);
  assert.deepEqual([(await run.checkpoint()).counters.edgeUses[0], await toldOf(run)], [1, ['first', 'first', 'second']]);
});

readers('without an edge, a judgement whose event cannot be written right after its session stops with its own words', [JUDGED, GOOD, ANSWER], { judge: 'first', fails: 'judged' }, async (run) => {
  const job = await run.state('needs_human');
  assert.deepEqual([job.error, await toldOf(run), await marksOf(run)], [{ code: 'own_step_failed', message: ASKS }, [], [true]]);
  await leftToAPerson(run, job, 1);
  await run.retry();
  await completed(run, ['first', 'first', 'second']);
});

// Only the checkpoint knows this stop: its words are those of a technical failure.
readers('a judgement whose stop cannot be saved gets no automatic Retry', [JUDGED, GOOD, ANSWER], { judge: 'first', fails: 'unstopped' }, async (run) => {
  const job = await run.state('needs_human');
  assert.deepEqual([job.error, retryCommand(job, new Date()), await marksOf(run)], [{ code: 'own_step_failed', message: NO_SPACE }, 'retry', [true]]);
  await leftToAPerson(run, job, 1);
  await run.retry();
  await completed(run, ['first', 'first', 'second']);
});

// With other words only the checkpoint says that the stop is a judgement.
for (const [words, message] of [['its own words', ASKS], ['other words', NO_SPACE]] as const) {
  readers(`the factory's own Retry that comes in after a person's brought a judgement with ${words} is refused`, [FAIL, JUDGED, GOOD, ANSWER], { judge: 'first' }, async (run) => {
    await run.stop();
    await (message === NO_SPACE ? run.points.arm('unstopped', 'fail') : undefined);
    const refused = await lateFactoryRetry(run, ({ state, error }) => state === 'needs_human' && error?.message === message);
    assert.deepEqual(refused.map((error) => (error as { code?: string }).code), ['invalid_state']);
    assert.match(String(refused[0]), /The factory does not let a step judge again by itself/);
    // One that was let in at the technical stop and waited until now.
    const waited = { kind: 'retry', by_factory: true } as const;
    await assert.rejects(run.send(waited), { code: 'invalid_state', message: /The factory does not let a step judge again by itself/ });
    assert.deepEqual([(await run.job()).error?.message, (await run.prompts()).length, await marksOf(run)], [message, 2, [false, true]]);
    await run.retry();
    await completed(run, ['first', 'first', 'first', 'second']);
  });
}

readers('a technical failure after a person let the step judge again gets the automatic Retry', [JUDGED, GOOD, ANSWER], { judge: 'first' }, async (run) => {
  assert.equal((await run.stop()).message, ASKS);
  await run.points.arm('binding', 'fail');
  await run.retry();
  const job = await eventually(run.job, ({ state, error }) => state === 'needs_human' && error?.message === NO_SPACE);
  assert.deepEqual(await marksOf(run), [true, false]);
  await scanTechnicalRetries(run, job);
  // The saved answer of the second visit is followed, and the step does not judge a third time.
  await completed(run, ['first', 'first', 'second']);
  assert.equal((await run.prompts()).length, 3);
});

readers('a pickup of a judgement whose event cannot be written stops, and Retry follows the judgement once', [ANSWER, JUDGED, ANSWER, GOOD], { ...REVISE, cut: 'judged' }, async (run) => {
  await run.cut();
  await run.kill();
  await run.points.arm('saved', 'fail');
  await run.pickUp();
  assert.deepEqual(await run.stop(), { code: 'own_step_failed', message: NO_SPACE });
  await run.retry();
  await completed(run, ['first', 'second', 'first', 'second']);
  assert.deepEqual([(await run.checkpoint()).counters.edgeUses[0], await toldOf(run)], [1, ['first', 'second', 'first', 'second']]);
});

for (const end of ['Pause', 'Abort'] as const) {
  readers(`${end} cuts a judge without a judgement`, [ANSWER, waiting(JUDGED), GOOD], REVISE, async (run) => {
    await eventually(() => existsSync(join(run.env.home, 'reading')), Boolean);
    await (end === 'Pause' ? run.pause() : run.execution.abort(APP, TICKET, true));
    const { counters, results } = await run.checkpoint();
    assert.deepEqual([results.second, counters.edgeUses[0] ?? 0, (await marksOf(run)).includes(true), await judgementsOf(run)], [undefined, 0, false, []]);
    if (end === 'Pause') {
      await run.resume();
      const job = await run.state('completed');
      assert.deepEqual([job.error, (await run.checkpoint()).results.second?.status], [undefined, 'pass']);
    }
  });
}

readers('a failed session of a judge is retried automatically', [FAIL, GOOD, ANSWER], { judge: 'first' }, async (run) => {
  const job = await run.state('needs_human');
  assert.match(job.error?.message ?? '', /^The step first failed\./);
  assert.equal(failedAttempts(await run.checkpoint(), 'first'), 1);
  await scanTechnicalRetries(run, job);
  await completed(run, ['first', 'first', 'second']);
  // The runner plans the retry too, and the two plans can meet.
  assert.deepEqual([...new Set((await run.events('technical_retry')).map(({ outcome }) => outcome))], ['planned', 'started']);
});

// From Start to the end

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
    assert.doesNotMatch(prompt, /<patch>|<user_messages>|the Implementer/);
  }
  // Only the second step has one before it.
  assert.deepEqual(prompts.map((prompt) => /<earlier_steps>.*The files are consistent.*Clarify the introduction/s.test(prompt)), [false, true]);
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

readers('a skill before the first change receives the screenshot referenced in the Task', [ANSWER], { condition: 'fail' }, async (run) => {
  await completed(run, ['first']);
  const [session] = await reviewLog(run.env);
  assert.ok(session?.blocks);
  assert.ok(session.blocks.some((block) => block.type === 'text' && block.text.includes('Image S-1/1.png ("The plan")')));
  assert.deepEqual(session.blocks.filter((block) => block.type === 'image').map(({ media_type, bytes }) => [media_type, bytes]), [['image/png', 8]]);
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
// The file binds a decision to a reached cap, and that decision is not the one that is asked.
readers('an edge named review_fix leads back until its cap, which asks as any other does, and No leads back once more', [ANSWER, FAIL, ANSWER, FAIL, ANSWER, ANSWER], { edge: backEdge('review_fix', 'fail', 1) }, async (run) => {
  await heldCap(run, capped('second', 'first'));
  const { attempts, decision_requests: asked } = await run.checkpoint();
  assert.deepEqual([Object.values(attempts).map(({ stepId }) => stepId), await charged(run), asked], [['first', 'second', 'first', 'second'], [1, 1], undefined]);
  await assert.rejects(run.retry(), NOT_FAILED);
  await answered(run, 'no');
  await completed(run, ['first', 'second', 'first', 'second', 'first', 'second']);
  assert.deepEqual([await charged(run), (await run.checkpoint()).results.second?.status], [[2, 2], 'pass']);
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

// Commands: the action run

const command = (id: string, shell: string, more = ''): string => `{id: ${id}, action: run, shell: ${JSON.stringify(shell)}${more}}`;
const TELL = command('tell', 'true');
const COUNTED = 'echo run >> "$HOME/runs"';
// Runs until the test writes "release".
const HELD = `${COUNTED}; until [ -e "$HOME/release" ]; do sleep 0.05; done`;
const release = (run: World): Promise<void> => writeFile(join(run.env.home, 'release'), '');
const runsOf = async (run: World): Promise<number> => (await readFile(join(run.env.home, 'runs'), 'utf8').catch(() => '')).split('\n').length - 1;
const runs = (run: World): Promise<number> => eventually(() => runsOf(run), (found) => found === 1);
const codesOf = async (run: World): Promise<unknown[]> => (await run.events('own_step')).map(({ step, exit_code: code }) => [step, code]);
const CUT_OFF = /^The step launch has no result\. Its command was cut off while it ran\. What its command did is not known\. Check that first, because sf retry runs it again\.$/;
const failEdge = (id: string, from: string, to: string, more = ''): string => `{id: ${id}, from: {node: ${from}, status: fail}, to: ${to}${more}}`;

// The step file that stands in the folder of the job's results.
async function savedEnds(run: World): Promise<Array<{ path: string; result: Record<string, unknown> & { own: Record<string, unknown> } }>> {
  const folder = join(run.dir, 'iterations', '000');
  const names = (await readdir(folder).catch(() => [])).filter((name) => name.startsWith('skill.result-')).toSorted();
  return Promise.all(names.map(async (name) => ({ path: join(folder, name), result: JSON.parse(await readFile(join(folder, name), 'utf8')) })));
}

// A stop of a command. The factory never runs one again by itself, and a person does with Retry. Where
// nobody knows how it ended, a person can say so.
async function heldCommand(run: World, message: RegExp): Promise<void> {
  const held = await run.state('needs_human');
  assert.match(held.error!.message, message);
  assert.equal(held.error!.code, held.error!.message.includes(' has no result. ') ? 'own_command_unknown' : 'own_command_failed');
  assert.equal(retryCommand(held, new Date()), undefined);
  const choices = held.error!.code === 'own_command_unknown' ? ['retry', 'answer-yes', 'answer-no', 'abort'] : ['retry', 'abort'];
  assert.deepEqual(jobActions(held, { ...NO_FACTS, earlyStep: true }, new Date()).actions.map(({ action }) => action), choices);
}

// The stop of a session whose sandbox does not start. The command never ran, and nothing of it stays.
async function heldSandbox(run: World): Promise<void> {
  const held = await run.state('needs_human');
  assert.deepEqual(held.error, { code: 'sandbox_unavailable', message: sandboxStopMessage('startup_failed') });
  assert.deepEqual(jobActions(held, { ...NO_FACTS, earlyStep: true }, new Date()).actions.map(({ action }) => action), ['retry', 'abort']);
  const { attempts, position } = await run.checkpoint();
  assert.deepEqual([await runsOf(run), attempts[position.attempt!]?.own_launch, await savedEnds(run), await run.events('own_step')], [0, undefined, [], []]);
  assert.equal(existsSync(join(run.dir, 'guarded-refusals')), false);
}

readers('a command that ends with exit code 0 passes, and the next step runs', [ANSWER], { steps: [command('launch', `${COUNTED}; echo "pad A"; echo clear >&2`), '{id: tell, action: skill, skills: [tdd]}'] }, async (run) => {
  await completed(run, ['launch', 'tell']);
  const [launched, told] = await run.events('own_step');
  assert.deepEqual([launched!.step, launched!.exit_code, launched!.summary, launched!.comments, 'error' in launched!, 'exit_code' in told!], ['launch', 0, 'pad A\nclear', 0, false, false]);
  const { resultRef, usageKeys } = Object.values((await run.checkpoint()).attempts)[0]!;
  const result = parseResult(JSON.parse(await readFile(join(run.dir, resultRef!.path), 'utf8')));
  assert.deepEqual([result?.status, result?.own?.exit_code, result?.own?.summary, result?.metrics.model, result?.metrics.cost_usd, usageKeys], ['pass', 0, 'pad A\nclear', null, 0, []]);
  assert.equal(await runsOf(run), 1);
});

readers('a workflow of commands alone starts at its first step, without an Implementer', [], { steps: [command('launch', COUNTED), TELL] }, async (run, started) => {
  assert.equal(started.state, 'running_step');
  await completed(run, ['launch', 'tell']);
  nothingLeft(run, started);
  assert.deepEqual([await run.prompts(), await runsOf(run)], [[], 1]);
});

// Of an end with an exit code

readers('a failed command follows its edge', [], {
  steps: [command('clear', 'true'), command('launch', `${COUNTED}; [ "$(wc -l < "$HOME/runs")" -gt 1 ] || exit 3`)], edge: failEdge('again', 'launch', 'clear', ', cap: 1'),
}, async (run) => {
  await completed(run, ['clear', 'launch', 'clear', 'launch']);
  assert.deepEqual((await run.events('own_step')).map(({ step, exit_code: code, error }) => [step, code, error]),
    [['clear', 0, undefined], ['launch', 3, 'It ended with exit code 3.'], ['clear', 0, undefined], ['launch', 0, undefined]]);
});

readers('a command that fails each time asks at the used-up edge to itself: each No runs it once more, the first of two answers counts, and Yes goes on', [], {
  steps: [command('launch', `${COUNTED}; exit 3`), TELL], edge: failEdge('again', 'launch', 'launch', ', cap: 1'),
}, async (run) => {
  const asks = capped('launch', 'launch');
  await heldCap(run, asks);
  assert.deepEqual([await runsOf(run), await charged(run)], [2, [1, 1]]);
  await answered(run, 'no');
  await heldCap(run, asks);
  assert.deepEqual([await runsOf(run), await charged(run), await capAnswers(run)], [3, [2, 2], [['launch', 'no', '']]]);
  const sent = await Promise.allSettled([answered(run, 'no'), answered(run, 'no')]);
  assert.deepEqual(sent.flatMap((one) => (one.status === 'rejected' ? [(one.reason as { code?: string }).code] : [])), ['invalid_state']);
  await heldCap(run, asks);
  assert.deepEqual([await runsOf(run), await charged(run)], [4, [3, 3]]);
  await answered(run, 'yes');
  await completed(run, ['launch', 'launch', 'launch', 'launch', 'tell']);
  assert.deepEqual([await runsOf(run), await charged(run), await codesOf(run)], [4, [3, 3], [['launch', 3], ['launch', 3], ['launch', 3], ['launch', 3], ['tell', 0]]]);
  assert.deepEqual([(await capAnswers(run)).map((said) => (said as string[])[1]), new Set(await capRoutes(run)).size], [['no', 'no', 'yes'], 3]);
});

// A test command with 126 or 127 is called unavailable, and 255 is above what a signal gives.
readers('the exit codes 126, 127 and 255 are failures like any other', [], {
  steps: [command('launch', 'exit 126'), command('mend', 'exit 127'), command('steer', 'exit 255'), command('land', 'true')],
  edge: [failEdge('one', 'launch', 'mend'), failEdge('two', 'mend', 'steer'), failEdge('three', 'steer', 'land')].join(', '),
}, async (run) => {
  await completed(run, ['launch', 'mend', 'steer', 'land']);
  assert.deepEqual(await codesOf(run), [['launch', 126], ['mend', 127], ['steer', 255], ['land', 0]]);
});

readers('a failed command without an edge stops, and Retry runs it again in a new visit', [], { steps: [command('launch', `${COUNTED}; [ -e "$HOME/release" ] || { echo "pad A"; echo "is not clear"; exit 3; }`)] }, async (run) => {
  await heldCommand(run, /^The step launch failed\. It ended with exit code 3\. Its last lines: “pad A is not clear”\. Run sf retry to run its command again\.$/);
  await release(run);
  await run.retry();
  await completed(run, ['launch', 'launch']);
  assert.deepEqual([await runsOf(run), (await savedEnds(run)).length], [2, 2], 'the earlier result stays');
});

readers('a used-up budget starts no command', [ANSWER], { cost: 0.01, steps: ['{id: look, action: skill, skills: [tdd]}', command('launch', COUNTED)] }, async (run) => {
  assert.equal((await run.stop()).code, 'workflow_cost_cap');
  assert.equal(await runsOf(run), 0);
});

// Of an end without one. No edge is followed.

readers('a command that a signal ended has no result, whatever edge it has', [], { steps: [command('launch', `${COUNTED}; exit 143`), command('mend', 'true')], edge: failEdge('one', 'launch', 'mend') }, async (run) => {
  await heldCommand(run, /^The step launch has no result\. It ended with exit code 143, as a killed command does\. What its command did is not known\. Check that first, because sf retry runs it again\.$/);
  assert.deepEqual([await codesOf(run), await runsOf(run)], [[['launch', null]], 1]);
});

readers('a command that reaches its time limit has no result, and Retry runs it again in the same visit', [], { steps: [command('launch', `echo "pad A"; ${HELD}`, ', timeout_ms: 4000'), TELL], edge: failEdge('one', 'launch', 'tell') }, async (run) => {
  await heldCommand(run, /^The step launch has no result\. It reached its time limit of 4 seconds\. What its command did is not known\./);
  await release(run);
  await run.retry();
  await completed(run, ['launch', 'tell']);
  assert.deepEqual((await savedEnds(run)).map(({ result: { step_id: step, own } }) => [step, own.exit_code, own.summary, own.routable]).toSorted(), [['launch', null, 'pad A', false], ['launch', 0, 'pad A', true], ['tell', 0, '', true]]);
});

test('a command without a time limit, or with the limit null, has ten minutes', () => {
  assert.deepEqual([undefined, null, 4000].map((limit) => commandLimit({ timeout_ms: limit })), [600_000, 600_000, 4000]);
});

// The fake sandbox lets the command change the file.
readers('a command while which a protected file changed has no result, whatever its exit code and its edges', [], {
  steps: [command('launch', `${COUNTED}; echo "pad A"; echo {} > .mcp.json`), command('mend', 'true')], edge: failEdge('again', 'launch', 'launch', ', cap: 1'),
}, async (run) => {
  await heldCommand(run, /^The step launch has no result\. A file that the sandbox protects changed while its command ran\. What its command did is not known\./);
  assert.deepEqual((await run.events('own_step')).map(({ exit_code: code, summary }) => [code, summary]), [[null, 'pad A']]);
  assert.equal(await runsOf(run), 1);
});

// No result is written through a folder that is a link. What comes back undoes that.
async function unsavable(run: World): Promise<() => Promise<void>> {
  const folder = join(run.dir, 'iterations', '000');
  await mkdir(`${folder}.real`, { recursive: true });
  await rm(folder, { recursive: true, force: true });
  await symlink(`${folder}.real`, folder);
  return () => unlink(folder);
}

for (const [end, code] of [['0', 0], ['3', 3]] as const) {
  readers(`a command with exit code ${end} whose result cannot be saved has no result, whatever its edges`, [], { steps: [command('launch', `${HELD}; exit ${end}`), command('mend', 'true')], edge: failEdge('again', 'launch', 'mend') }, async (run) => {
    await runs(run);
    const undo = await unsavable(run);
    await release(run);
    await heldCommand(run, /^The step launch has no result\. Its result could not be saved\. What its command did is not known\./);
    await undo();
    assert.deepEqual((await run.events('own_step')).map(({ exit_code: said, attempt }) => [said, attempt]), [[code, null]]);
    await run.retry();
    await completed(run, ['launch', 'mend']);
    assert.equal(await runsOf(run), 2);
  });
}

readers('a runner killed after the event of a result that could not be saved: that event stays alone, and the stop says that the command was cut off', [], { cut: 'told', steps: [command('launch', HELD)] }, async (run) => {
  await runs(run);
  const undo = await unsavable(run);
  await release(run);
  await run.cut();
  await undo();
  await run.kill();
  await run.pickUp();
  await heldCommand(run, CUT_OFF);
  assert.deepEqual([await runsOf(run), await codesOf(run)], [1, [['launch', 0]]]);
});

readers('a result under its name is saved, also when the file beside it cannot be removed', [], { fails: 'linked', steps: [command('launch', COUNTED)] }, async (run) => {
  await completed(run, ['launch']);
  assert.deepEqual([await codesOf(run), await runsOf(run)], [[['launch', 0]], 1]);
  assert.equal((await readdir(join(run.dir, 'iterations', '000'))).length, 2, 'the other file is left');
});

// The sandbox does not start

readers('a command whose sandbox does not start never ran, and Retry runs it for the first time', [], { refusing: '', steps: [command('launch', COUNTED), TELL], edge: failEdge('one', 'launch', 'tell') }, async (run) => {
  await heldSandbox(run);
  await unlink(join(run.env.home, 'refuse'));
  await run.retry();
  await completed(run, ['launch', 'tell']);
  assert.equal(await runsOf(run), 1);
});

readers('a sandbox that has not started when the time limit of the command is reached started nothing', [], { refusing: 'sleep 5; ', steps: [command('launch', COUNTED, ', timeout_ms: 1000')] }, heldSandbox);

const markOf = async (run: World): Promise<unknown> => {
  const saved = await run.checkpoint().catch(() => undefined); // The runner writes its first one after the start.
  return saved?.attempts[saved.position.attempt ?? '']?.own_launch;
};

readers('Pause before the sandbox of a command has started leaves nothing, and Resume runs the command for the first time', [], { refusing: 'echo > "$HOME/starting"; sleep 5; ', steps: [command('launch', COUNTED)] }, async (run) => {
  await eventually(() => existsSync(join(run.env.home, 'starting')), Boolean);
  assert.notEqual(await markOf(run), undefined);
  assert.equal((await run.pause()).state, 'paused');
  assert.deepEqual([await markOf(run), await runsOf(run), await savedEnds(run), await run.events('own_step')], [undefined, 0, [], []]);
  await unlink(join(run.env.home, 'refuse'));
  await run.resume();
  await completed(run, ['launch']);
  assert.equal(await runsOf(run), 1);
});

const CHANGE = 'echo {} > .mcp.json; ';

// Alone, and with a time limit that is reached beside it.
for (const [beside, more, limit] of [['', '', ''], [' and its time limit', 'sleep 5; ', ', timeout_ms: 1000']] as const) {
  readers(`a protected file that changed before the sandbox started${beside}: a person looks first, and Retry runs the command for the first time`, [], { refusing: `${CHANGE}${more}`, steps: [command('launch', COUNTED, limit)] }, async (run) => {
    await heldCommand(run, /^The step launch has no result\. A file that the sandbox protects changed before its command started\. Check that first, because sf retry runs its command\.$/);
    assert.notEqual(await markOf(run), undefined);
    assert.deepEqual([await runsOf(run), await savedEnds(run), await run.events('own_step')], [0, [], []]);
    await unlink(join(run.env.home, 'refuse'));
    await run.retry();
    await completed(run, ['launch']);
    assert.equal(await runsOf(run), 1);
  });
}

readers('Pause beside a protected file that changed before the sandbox started: Resume asks a person first', [], { refusing: `${CHANGE}sleep 5; `, steps: [command('launch', COUNTED)] }, async (run, started) => {
  await eventually(() => existsSync(join(started.worktree, '.mcp.json')), Boolean);
  assert.equal((await run.pause()).state, 'paused');
  await unlink(join(run.env.home, 'refuse'));
  await run.resume();
  await heldCommand(run, CUT_OFF);
  assert.deepEqual([await runsOf(run), await savedEnds(run), await run.events('own_step')], [0, [], []]);
  await run.retry();
  await completed(run, ['launch']);
  assert.equal(await runsOf(run), 1);
});

// A dead runner, and Pause

readers('a runner killed between the mark of a command and its start: nothing ran, and Retry runs it for the first time', [], { cut: 'launched', steps: [command('launch', COUNTED)] }, async (run) => {
  await run.cut();
  await run.kill();
  await run.pickUp();
  await heldCommand(run, CUT_OFF);
  assert.deepEqual([await runsOf(run), await run.events('own_step')], [0, []]);
  await run.retry();
  await completed(run, ['launch']);
  assert.equal(await runsOf(run), 1);
});

for (const end of ['killed', 'paused'] as const) {
  readers(`a command whose runner was ${end} while it ran has no result and does not run again by itself`, [], { steps: [command('launch', `echo "pad A"; ${HELD}`), TELL], edge: failEdge('one', 'launch', 'tell') }, async (run) => {
    await runs(run);
    if (end === 'killed') {
      await run.kill();
      await run.pickUp();
    } else {
      assert.equal((await run.pause()).state, 'paused');
      await run.resume();
    }
    await heldCommand(run, CUT_OFF);
    // The last lines of the command that Pause cut off stay in its result.
    assert.deepEqual((await savedEnds(run)).map(({ result: { reason, own } }) => [reason, own.exit_code, own.summary, own.routable]), end === 'killed' ? [] : [['cancelled', null, 'pad A', false]]);
    assert.deepEqual([await runsOf(run), await run.events('own_step')], [1, []]);
    // The stop is saved, so a later pickup asks nothing again.
    await run.pickUp();
    await heldCommand(run, CUT_OFF);
    await release(run);
    await run.retry();
    await completed(run, ['launch', 'tell']);
    assert.equal(await runsOf(run), 2);
  });
}

readers('Pause just after a command ended, before the runner took its end, leaves no code', [], { cut: 'ended', steps: [command('launch', `${COUNTED}; echo "pad A"`), TELL] }, async (run) => {
  await run.cut();
  assert.equal(await run.pauseHeld(), 'paused');
  assert.deepEqual((await savedEnds(run)).map(({ result: { status, reason, own } }) => [status, reason, own.exit_code, own.summary]), [['fail', 'cancelled', null, 'pad A']]);
  await run.resume();
  await heldCommand(run, CUT_OFF);
  assert.deepEqual([await runsOf(run), await run.events('own_step')], [1, []]);
});

readers('Pause while the result of a command is being written keeps its code, and Resume follows it', [], { cut: 'writing', steps: [command('launch', COUNTED), TELL] }, async (run) => {
  await run.cut();
  assert.deepEqual([await savedEnds(run), await run.events('own_step')], [[], []]);
  assert.equal(await run.pauseHeld(), 'paused');
  await run.resume();
  await completed(run, ['launch', 'tell']);
  assert.deepEqual([await codesOf(run), await runsOf(run)], [[['launch', 0], ['tell', 0]], 1]);
});

for (const paused of [false, true]) {
  readers(`a runner killed between the saved code of a command and its event${paused ? ', then Pause and Resume' : ''}: the event comes once, and the command does not run again`, [], { cut: 'saved', steps: [command('launch', `${COUNTED}; echo "pad A"`), TELL] }, async (run) => {
    await run.cut();
    assert.deepEqual(await run.events('own_step'), []);
    await run.kill();
    if (paused) {
      await run.pause();
      await run.resume();
    } else {
      await run.pickUp();
    }
    await completed(run, ['launch', 'tell']);
    assert.deepEqual((await run.events('own_step')).map(({ step, exit_code: code, summary }) => [step, code, summary]), [['launch', 0, 'pad A'], ['tell', 0, '']]);
    assert.equal(await runsOf(run), 1);
  });
}

readers('a runner killed after an end without a code was saved: its event and its reason come once', [], { cut: 'saved', steps: [command('launch', HELD, ', timeout_ms: 2000')] }, async (run) => {
  await run.cut();
  assert.deepEqual(await run.events('own_step'), []);
  await run.kill();
  await run.pickUp();
  await heldCommand(run, /^The step launch has no result\. It reached its time limit of 2 seconds\. What its command did/);
  assert.deepEqual((await run.events('own_step')).map(({ exit_code: code, error }) => [code, error]), [[null, 'It reached its time limit of 2 seconds.']]);
  assert.equal(await runsOf(run), 1);
});

// The clock was set back between the start of the run and its event.
for (const [name, shell, more] of [['a code', COUNTED, ''], ['no code', HELD, ', timeout_ms: 2000']] as const) {
  readers(`an event with ${name} that stands already is not written again, whatever its time`, [], { cut: 'told', steps: [command('launch', shell, more)] }, async (run) => {
    await run.cut();
    await run.kill();
    const log = join(run.dir, 'events.jsonl');
    await writeFile(log, (await readFile(log, 'utf8')).replace(/^(\{"ts":")[^"]*("[^\n]*"type":"own_step")/m, '$12026-01-01T00:00:00.000Z$2'));
    await run.pickUp();
    await (more === '' ? completed(run, ['launch']) : heldCommand(run, /^The step launch has no result\. It reached its time limit of 2 seconds\./));
    assert.deepEqual((await run.events('own_step')).map(({ ts, step }) => [ts, step]), [['2026-01-01T00:00:00.000Z', 'launch']]);
    assert.equal(await runsOf(run), 1);
  });
}

// What a pickup finds beside the mark of a launch and cannot follow.
for (const [name, whole, change] of [
  ['that contradicts itself', {}, { exit_code: null }],
  ['whose status does not fit its code', { status: 'fail' }, {}],
  ['with the code of a signal', { status: 'fail' }, { exit_code: 143, error: 'It ended with exit code 143.' }],
  ['with a code that nothing may follow', {}, { routable: false }],
  ['without a code', {}, { exit_code: undefined }],
  ['that Pause cut off', { status: 'fail', reason: 'cancelled' }, { exit_code: null, error: 'It ended without an exit code.', routable: false }],
] as const) {
  readers(`a saved end ${name} leads nowhere`, [], { cut: 'saved', steps: [command('launch', COUNTED), TELL] }, async (run) => {
    await run.cut();
    await run.kill();
    const [saved] = await savedEnds(run);
    await writeFile(saved!.path, JSON.stringify({ ...saved!.result, ...whole, own: { ...saved!.result.own, ...change } }));
    await run.pickUp();
    await heldCommand(run, CUT_OFF);
    assert.deepEqual([await runsOf(run), await run.events('own_step')], [1, []]);
  });
}

readers('a runner killed before the stop of a failed command was saved', [], { cut: 'stopping', steps: [command('launch', `${COUNTED}; echo "pad A"; exit 3`)] }, async (run) => {
  await run.cut();
  assert.equal((await run.job()).state, 'running_step');
  await run.kill();
  await run.pickUp();
  await heldCommand(run, /^The step launch failed\. It ended with exit code 3\. Its last lines: “pad A”\. Run sf retry to run its command again\.$/);
  assert.equal(await runsOf(run), 1);
});

// The factory gives this Retry by itself. It brings the stop and runs nothing.
for (const [code, stop] of [[3, /^The step launch failed\. It ended with exit code 3\. Run sf retry to run its command again\.$/], [143, /^The step launch has no result\. It ended with exit code 143, as a killed command does\./]] as const) {
  readers(`the stop of a command with exit code ${code} that could not be saved comes with the next Retry`, [], { fails: 'unstopped', steps: [command('launch', `${COUNTED}; exit ${code}`)] }, async (run) => {
    const held = await run.state('needs_human');
    assert.deepEqual([held.error, retryCommand(held, new Date())], [{ code: 'own_step_failed', message: NO_SPACE }, 'retry']);
    await run.retry();
    await eventually(run.job, ({ error }) => error !== undefined && error.code !== 'own_step_failed');
    await heldCommand(run, stop);
    assert.deepEqual([await runsOf(run), (await codesOf(run)).length], [1, 1]);
  });
}

// The factory's own Retry and a person's can both wait for the runner. The first brings a stop that
// nobody has seen, so the second must not run the command.
for (const code of [3, 143]) {
  readers(`two Retries at a stop that could not be saved, after exit code ${code}: only one asked for at the new stop runs the command again`, [], { fails: 'unstopped', steps: [command('launch', `${COUNTED}; exit ${code}`)] }, async (run) => {
    await run.state('needs_human');
    // Either of the two can be the first in the queue.
    const refused = (await Promise.allSettled([run.retry(), run.retry()])).flatMap((answer) => (answer.status === 'rejected' ? [String(answer.reason)] : []));
    assert.equal(refused.length, 1);
    assert.match(refused[0]!, /The job has stopped anew since this Retry was asked for/);
    assert.deepEqual([(await run.job()).error?.code, await runsOf(run)], [code === 3 ? 'own_command_failed' : 'own_command_unknown', 1]);
    await run.retry();
    await eventually(() => runsOf(run), (found) => found === 2);
    await run.state('needs_human');
    assert.equal(await runsOf(run), 2);
  });
}

for (const [code, stop] of [[3, 'own_command_failed'], [143, 'own_command_unknown']] as const) {
  readers(`the factory's own Retry that comes in after a person's brought the stop of exit code ${code} is refused`, [], { fails: 'unstopped', steps: [command('launch', `${COUNTED}; exit ${code}`)] }, async (run) => {
    const refused = await lateFactoryRetry(run, ({ error }) => error?.code === stop);
    assert.deepEqual(refused.map((error) => (error as { code?: string }).code), ['invalid_state']);
    assert.match(String(refused[0]), /The factory does not run a command again by itself/);
    assert.deepEqual([(await run.job()).error?.code, await runsOf(run)], [stop, 1]);
    await run.retry();
    await eventually(() => runsOf(run), (found) => found === 2);
    await run.state('needs_human');
    assert.equal(await runsOf(run), 2);
  });
}

// The event of a saved end cannot be written. Nothing follows that end before its event stands.
for (const [code, said] of [[0, 0], [143, null]] as const) {
  readers(`a command with exit code ${code} whose event cannot be written stops, and Retry writes the event once and runs nothing again`, [], { fails: 'saved', steps: [command('launch', `${COUNTED}; exit ${code}`), TELL] }, async (run) => {
    const held = await run.state('needs_human');
    assert.deepEqual([held.error, retryCommand(held, new Date())], [{ code: 'own_step_failed', message: NO_SPACE }, 'retry']);
    assert.deepEqual([(await savedEnds(run)).map(({ result }) => result.own.exit_code), await run.events('own_step')], [[said], []]);
    assert.notEqual(await markOf(run), undefined);
    await run.retry();
    if (said === null) {
      await eventually(run.job, ({ error }) => error?.code === 'own_command_unknown');
      await heldCommand(run, /^The step launch has no result\. It ended with exit code 143, as a killed command does\./);
    } else {
      await completed(run, ['launch', 'tell']);
    }
    assert.deepEqual([await codesOf(run), await runsOf(run)], [said === null ? [['launch', null]] : [['launch', 0], ['tell', 0]], 1]);
  });
}

// A person says how a command without a result ended

// Leaves no exit code at once, so nobody knows what it did.
const LOST = `${COUNTED}; exit 143`;
const NO_CODE = /^The step launch has no result\. It ended with exit code 143, as a killed command does\./;
const UNSAVED = /^The step launch has no result\. The last answer could not be saved\. What its command did is not known\. Check that first, because sf retry runs it again\.$/;
const SAID_FAILED = 'A person said that its command failed.';
const MOVED_ON = { code: 'invalid_state', message: 'The job has moved on since the page showed this stop. Look at it again.' };
const NO_RUN = { code: 'invalid_state', message: 'The run that this answer is for is no longer saved. Retry the step, or abort the job.' };
const NOT_SAVED = { code: 'answer_unsaved', message: 'The last answer could not be saved. Answer again.' };
// As sf answer hands it over.
const answered = ({ execution }: Pick<World, 'execution'>, ...words: string[]): Promise<unknown> => COMMANDS.answer.run({ execution } as Serve, checkArgs(COMMANDS.answer, [APP, TICKET, ...words]).args);
const saidOf = async (run: World): Promise<unknown[]> => (await run.events('own_step')).map(({ step, exit_code: code, answer, summary, error }) => [step, code, answer, summary, error]);
const LOST_SAID = ['launch', null, undefined, '', 'It ended with exit code 143, as a killed command does.'];
const PASSED_SAID = (step: string): unknown[] => [step, 0, undefined, '', undefined];
// What a refused answer leaves as it was. The runner that takes the request writes its own files.
const untouched = async (run: World): Promise<unknown[]> => [await readFile(join(run.dir, 'job.json'), 'utf8'), await readFile(join(run.dir, CHECKPOINT_FILE), 'utf8').catch(() => 'gone'), await savedEnds(run), await saidOf(run), await runsOf(run)];

readers('It passed: the workflow goes on with the words as the result of the step, and the command does not run again', [], { steps: [command('launch', LOST), TELL] }, async (run) => {
  await heldCommand(run, NO_CODE);
  // The words come from the terminal one by one and stay as they were typed.
  await answered(run, 'yes', 'It', 'landed,', 'I  saw it.');
  await completed(run, ['launch', 'tell']);
  assert.deepEqual([await saidOf(run), await runsOf(run)], [[LOST_SAID, ['launch', undefined, 'yes', 'It landed, I  saw it.', undefined], PASSED_SAID('tell')], 1]);
  const { resultRef, usageKeys } = Object.values((await run.checkpoint()).attempts)[0]!;
  const result = parseResult(JSON.parse(await readFile(join(run.dir, resultRef!.path), 'utf8')));
  assert.deepEqual([result?.status, result?.own?.answer, result?.own?.summary, result?.own?.exit_code, result?.metrics.model, result?.metrics.cost_usd, usageKeys], ['pass', 'yes', 'It landed, I  saw it.', undefined, null, 0, []]);
  const decided = (await readFile(join(run.dir, 'decisions.jsonl'), 'utf8')).split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.deepEqual(decided.filter(({ action }) => action === 'answer_step').map(({ from, to }) => [from, to]), [['needs_human', 'running_step']]);
});

readers('It failed without an edge stops the job as failed and quotes no words, and Retry runs the command again in a new visit', [], { steps: [command('launch', LOST), TELL] }, async (run) => {
  await heldCommand(run, NO_CODE);
  await answered(run, 'no', 'It fell into the sea.');
  await heldCommand(run, /^The step launch failed\. A person said that its command failed\. Run sf retry to run its command again\.$/);
  assert.deepEqual([(await saidOf(run)).at(-1), await runsOf(run)], [['launch', undefined, 'no', 'It fell into the sea.', SAID_FAILED], 1]);
  // That stop takes no answer.
  await assert.rejects(answered(run, 'yes'), { code: 'invalid_state', message: 'An answer needs a workflow step that asks a question, or whose command has no result. The job is needs_human.' });
  await run.retry();
  await eventually(() => runsOf(run), (found) => found === 2);
  await eventually(run.job, ({ error }) => error?.code === 'own_command_unknown');
  await answered(run, 'yes');
  await completed(run, ['launch', 'launch', 'tell']);
  assert.deepEqual([(await saidOf(run)).at(-2), await runsOf(run)], [['launch', undefined, 'yes', '', undefined], 2]);
});

readers('It failed follows the edge of a failure; before that every wrong answer is refused and changes nothing', [], {
  steps: [command('launch', LOST), command('land', COUNTED), command('mourn', 'true')], edge: failEdge('lost', 'launch', 'mourn'),
}, async (run) => {
  await heldCommand(run, NO_CODE);
  const before = await untouched(run);
  const { updated_at: at } = await run.job();
  assert.throws(() => answered(run, 'maybe'), { code: 'bad_request', message: 'answer needs <workspace> <ticket> yes|no [text...].' });
  await assert.rejects(run.execution.answerStep(APP, TICKET, 'maybe', ''), { code: 'bad_request' });
  await assert.rejects(run.execution.answerStep(APP, TICKET, 'no', 'x'.repeat(2_001)), { code: 'bad_request', message: 'Write at most 2000 characters with the answer.' });
  await assert.rejects(run.execution.answerStep(APP, TICKET, 'yes', '', '2026-01-01T00:00:00.000Z'), MOVED_ON);
  assert.deepEqual(await untouched(run), before);
  // The spaces around the words do not count.
  await run.execution.answerStep(APP, TICKET, 'no', `  ${'x'.repeat(2_000)}\n`, at);
  await completed(run, ['launch', 'mourn']);
  assert.deepEqual([await saidOf(run), await runsOf(run)], [[LOST_SAID, ['launch', undefined, 'no', 'x'.repeat(2_000), SAID_FAILED], PASSED_SAID('mourn')], 1]);
  // Another person's answer took the job on: the old page hears that first, whatever state the job has.
  await assert.rejects(run.execution.answerStep(APP, TICKET, 'yes', '', at), MOVED_ON);
  await assert.rejects(answered(run, 'yes'), { code: 'invalid_state', message: 'An answer needs a workflow step that asks a question, or whose command has no result. The job is completed.' });
});

readers('It failed with an edge that leads back runs the command once more, in a visit of its own', [], {
  steps: [command('launch', `${COUNTED}; [ "$(wc -l < "$HOME/runs")" -gt 1 ] || exit 143`), TELL], edge: failEdge('again', 'launch', 'launch', ', cap: 1'),
}, async (run) => {
  await heldCommand(run, NO_CODE);
  await answered(run, 'no');
  await completed(run, ['launch', 'launch', 'tell']);
  assert.deepEqual([await saidOf(run), await runsOf(run)], [[LOST_SAID, ['launch', undefined, 'no', '', SAID_FAILED], PASSED_SAID('launch'), PASSED_SAID('tell')], 2]);
});

readers('of two answers for one stop the first counts, and the other one never reaches the next stop', [], { steps: [command('launch', LOST), command('land', LOST)] }, async (run) => {
  await heldCommand(run, NO_CODE);
  const { updated_at: first } = await run.job();
  const sent = await Promise.allSettled([answered(run, 'yes'), answered(run, 'yes')]);
  assert.deepEqual(sent.flatMap((one) => (one.status === 'rejected' ? [(one.reason as { code?: string }).code] : [])), ['invalid_state']);
  await eventually(run.job, ({ error }) => error?.message.startsWith('The step land has no result.') === true);
  // One that nobody checked when it came in, as it waits in line behind the first.
  const before = await untouched(run);
  await assert.rejects(run.send({ kind: 'answer', answer: 'yes', text: '', at: first }), MOVED_ON);
  assert.deepEqual(await untouched(run), before);
  assert.deepEqual([(await saidOf(run)).map((said) => (said as unknown[]).slice(0, 3)), await runsOf(run)], [[['launch', null, undefined], ['launch', undefined, 'yes'], ['land', null, undefined]], 2]);
});

for (const [what, point] of [['mark', 'marked'], ['result', 'writing']] as const) {
  readers(`an answer whose ${what} cannot be written follows no edge, and the next one counts`, [], { steps: [command('launch', LOST), TELL, command('mourn', 'true')], edge: failEdge('lost', 'launch', 'mourn') }, async (run) => {
    await heldCommand(run, NO_CODE);
    for (const answer of ['yes', 'no']) {
      const { updated_at: before } = await run.job();
      await run.points.arm(point, 'fail');
      await assert.rejects(answered(run, answer, 'I looked.'), NOT_SAVED);
      await heldCommand(run, UNSAVED);
      assert.notEqual((await run.job()).updated_at, before);
      assert.deepEqual([await saidOf(run), Object.values((await run.checkpoint()).attempts).length, await runsOf(run)], [[LOST_SAID], 1, 1]);
    }
    await answered(run, 'no', 'I looked again.');
    await completed(run, ['launch', 'mourn']);
    assert.deepEqual([await saidOf(run), await runsOf(run)], [[LOST_SAID, ['launch', undefined, 'no', 'I looked again.', SAID_FAILED], PASSED_SAID('mourn')], 1]);
  });
}

readers('an answer that is saved but whose event cannot be written waits: Retry writes the event once and follows the answer', [], { steps: [command('launch', LOST), TELL] }, async (run) => {
  await heldCommand(run, NO_CODE);
  await run.points.arm('saved', 'fail');
  assert.equal((await answered(run, 'yes', 'It landed.') as Job).state, 'needs_human');
  assert.deepEqual([await run.stop(), await saidOf(run)], [{ code: 'own_step_failed', message: NO_SPACE }, [LOST_SAID]]);
  await run.retry();
  await completed(run, ['launch', 'tell']);
  assert.deepEqual([await saidOf(run), await runsOf(run)], [[LOST_SAID, ['launch', undefined, 'yes', 'It landed.', undefined], PASSED_SAID('tell')], 1]);
});

for (const answer of ['yes', 'no'] as const) {
  readers(`an answer ${answer} that is saved but cannot be read at once stays: no other answer takes its place, and Retry follows it once`, [], { steps: [command('launch', LOST), TELL, command('mourn', 'true')], edge: failEdge('lost', 'launch', 'mourn') }, async (run) => {
    await heldCommand(run, NO_CODE);
    await run.points.arm('reading', 'fail');
    // It counts, so its sender does not hear that it was not saved.
    assert.equal((await answered(run, answer, 'I looked.') as Job).state, 'needs_human');
    const unread = { code: 'own_step_failed', message: 'The workflow step could not finish: its saved result could not be read.' };
    assert.deepEqual([await run.stop(), await saidOf(run)], [unread, [LOST_SAID]]);
    const saved = async (): Promise<unknown[]> => (await savedEnds(run)).filter(({ result: { own } }) => own.answer !== undefined).map(({ result }) => [result.attempt, result.own.answer]);
    const kept = [[(await markOf(run) as { session: string }).session, answer]];
    assert.deepEqual(await saved(), kept);
    await assert.rejects(answered(run, answer === 'yes' ? 'no' : 'yes', 'It was the other way.'), { code: 'invalid_state', message: 'An answer needs a workflow step that asks a question, or whose command has no result. The job is needs_human.' });
    // The next read fails too, and still nothing takes its place.
    await run.points.arm('reading', 'fail');
    await run.retry();
    assert.deepEqual([await run.stop(), await saved(), (await markOf(run) as { session: string }).session], [unread, kept, kept[0]![0]]);
    await run.retry();
    await completed(run, answer === 'yes' ? ['launch', 'tell', 'mourn'] : ['launch', 'mourn']);
    const said = ['launch', undefined, answer, 'I looked.', answer === 'yes' ? undefined : SAID_FAILED];
    assert.deepEqual([(await saidOf(run)).slice(0, 2), (await saidOf(run)).length, await saved(), await runsOf(run)], [[LOST_SAID, said], answer === 'yes' ? 4 : 3, kept, 1]);
  });
}

readers('at a pending decision and at a failed hook an answer hears its own refusal: first that the job has moved on, then that no command waits', [], { steps: [command('launch', LOST), TELL] }, async (run) => {
  await heldCommand(run, NO_CODE);
  const { updated_at: old, ...held } = await run.job();
  for (const code of ['decision_requested', 'hook_failed']) {
    // The next stop, as the job's record has it.
    const at = new Date(Date.parse(old) + 1_000).toISOString();
    await writeFile(join(run.dir, 'job.json'), JSON.stringify({ ...held, updated_at: at, error: { code, message: 'Stopped.' } }));
    const before = await untouched(run);
    const elsewhere = { code: 'invalid_state', message: 'An answer needs a workflow step that asks a question, or whose command has no result. The job is needs_human.' };
    await assert.rejects(run.execution.answerStep(APP, TICKET, 'yes', '', old), MOVED_ON, code);
    await assert.rejects(run.execution.answerStep(APP, TICKET, 'yes', '', at), elsewhere, code);
    await assert.rejects(answered(run, 'no'), elsewhere, code);
    // One that waited in line, which only the runner checks.
    await assert.rejects(run.send({ kind: 'answer', answer: 'yes', text: '', at: old }), MOVED_ON, code);
    await assert.rejects(run.send({ kind: 'answer', answer: 'yes', text: '', at }), elsewhere, code);
    assert.deepEqual(await untouched(run), before, code);
  }
});

// The runner ends with the answer in its hand. The reply never comes.
async function cutAnswer(run: World, at: Cut, ...words: string[]): Promise<void> {
  await run.points.arm(at, 'hold');
  const sent = answered(run, ...words).catch(() => undefined);
  await run.cut();
  await run.kill();
  await run.pickUp();
  await sent;
}

for (const [at, stop] of [['retried', NO_CODE], ['marked', CUT_OFF], ['writing', CUT_OFF]] as const) {
  readers(`a runner killed at the point ${at}, before an answer was saved, stops there again, and the next answer counts`, [], { steps: [command('launch', LOST), TELL] }, async (run) => {
    await heldCommand(run, NO_CODE);
    await cutAnswer(run, at, 'yes', 'It landed.');
    await heldCommand(run, stop);
    assert.deepEqual([await saidOf(run), await runsOf(run)], [[LOST_SAID], 1]);
    await answered(run, 'yes', 'It did land.');
    await completed(run, ['launch', 'tell']);
    assert.deepEqual([await saidOf(run), await runsOf(run)], [[LOST_SAID, ['launch', undefined, 'yes', 'It did land.', undefined], PASSED_SAID('tell')], 1]);
  });
}

for (const at of ['linked', 'saved', 'told', 'bound', 'settled'] as const) {
  readers(`a runner killed at the point ${at}, after an answer was saved, goes on from it: its event stands once, and nobody is asked again`, [], { steps: [command('launch', LOST), TELL] }, async (run) => {
    await heldCommand(run, NO_CODE);
    await cutAnswer(run, at, 'yes', 'I saw it land.');
    await completed(run, ['launch', 'tell']);
    assert.deepEqual([await saidOf(run), await runsOf(run)], [[LOST_SAID, ['launch', undefined, 'yes', 'I saw it land.', undefined], PASSED_SAID('tell')], 1]);
  });
}

for (const at of ['saved', 'stopping'] as const) {
  readers(`a runner killed at the point ${at} after It failed brings the stop of the failure, without the words`, [], { steps: [command('launch', LOST), TELL] }, async (run) => {
    await heldCommand(run, NO_CODE);
    await cutAnswer(run, at, 'no', 'It fell into the sea.');
    await heldCommand(run, /^The step launch failed\. A person said that its command failed\. Run sf retry to run its command again\.$/);
    assert.deepEqual([await saidOf(run), await runsOf(run)], [[LOST_SAID, ['launch', undefined, 'no', 'It fell into the sea.', SAID_FAILED]], 1]);
  });
}

readers('an answer never starts a command: not where a runner ended inside a Retry, and not without the saved place', [], { steps: [command('launch', `${COUNTED}; [ -e "$HOME/release" ] || exit 143`), TELL] }, async (run) => {
  await heldCommand(run, NO_CODE);
  // The mark of the launch goes before the job leaves its stop.
  await run.points.arm('unmarked', 'hold');
  const retried = run.retry().catch(() => undefined);
  await run.cut();
  await run.kill();
  await run.pickUp();
  await retried;
  await heldCommand(run, NO_CODE);
  const unmarked = await untouched(run);
  await assert.rejects(answered(run, 'yes'), NO_RUN);
  assert.deepEqual(await untouched(run), unmarked);
  const path = join(run.dir, CHECKPOINT_FILE);
  const kept = await readFile(path, 'utf8');
  await rm(path);
  const lost = await untouched(run);
  await assert.rejects(answered(run, 'yes'), { code: 'workflow_recovery_invalid' });
  assert.deepEqual([await untouched(run), await runsOf(run)], [lost, 1]);
  await writeFile(path, kept);
  await release(run);
  await run.retry();
  await completed(run, ['launch', 'tell']);
  assert.equal(await runsOf(run), 2);
});

// The first answer's entry is written at once, and that of the second one by a pickup.
for (const answer of ['yes', 'no'] as const) {
  readers(`a credential in the words of an answer ${answer} is redacted in the saved summary, the entry and the entry that a pickup restores`, [], {
    steps: [command('launch', LOST), command('land', LOST), TELL], ...(answer === 'yes' ? {} : { edge: `${failEdge('one', 'launch', 'land')}, ${failEdge('two', 'land', 'tell')}` }),
  }, async (run) => {
    const token = `ghp_${'a'.repeat(36)}`;
    const words = `It used ${token} to land.`;
    await heldCommand(run, NO_CODE);
    await answered(run, answer, words);
    await eventually(run.job, ({ error }) => error?.message.startsWith('The step land has no result.') === true);
    await cutAnswer(run, 'saved', answer, words);
    await completed(run, ['launch', 'land', 'tell']);
    const kept = 'It used [redacted] to land.';
    assert.deepEqual((await run.events('own_step')).filter((event) => event.answer !== undefined).map(({ step, summary }) => [step, summary]), [['launch', kept], ['land', kept]]);
    const saved = (await savedEnds(run)).filter(({ result: { own } }) => own.answer !== undefined);
    assert.deepEqual(saved.map(({ result: { own } }) => [own.answer, own.summary]), [[answer, kept], [answer, kept]]);
    for (const path of [run.jobs.eventsPath(APP, TICKET), join(run.dir, 'job.json'), join(run.dir, CHECKPOINT_FILE), ...saved.map((each) => each.path)]) {
      assert.equal((await readFile(path, 'utf8')).includes(token), false, path);
    }
  });
}

const QUESTION = 'The route is ready. Do we fly?';
const ASKED = `The step go asks: ${QUESTION}`;
const ASK_AGAIN = 'The last answer was No, and this workflow has no transition for it.';
const QUESTION_UNSAVED = `${ASKED}\nThe last answer could not be saved.`;
const ask = (id: string, text = QUESTION): string => `{id: ${id}, action: ask, text: ${JSON.stringify(text)}}`;

async function heldQuestion(run: World, message = ASKED): Promise<Job> {
  const job = await run.state('needs_human');
  assert.deepEqual(job.error, { code: 'workflow_question', message });
  assert.equal(retryCommand(job, new Date()), undefined);
  assert.deepEqual(jobActions(job, { ...NO_FACTS, earlyStep: true }, new Date()).actions.map(({ action, label }) => [action, label]), [
    ['answer-yes', 'Yes'], ['answer-no', 'No'], ['abort', 'Abort…'],
  ]);
  return job;
}

readers('a question runs nothing while it waits, and Yes with its words leads on', [], { steps: [ask('go'), TELL] }, async (run) => {
  const { updated_at: at } = await heldQuestion(run);
  const before = await untouched(run);
  assert.deepEqual([await run.prompts(), await saidOf(run), await runsOf(run)], [[], [], 0]);
  await assert.rejects(run.execution.answerStep(APP, TICKET, 'maybe', ''), { code: 'bad_request' });
  await assert.rejects(run.execution.answerStep(APP, TICKET, 'no', 'x'.repeat(2001)), { code: 'bad_request', message: 'Write at most 2000 characters with the answer.' });
  await assert.rejects(run.retry(), { code: 'invalid_state' });
  await assert.rejects(run.pause(), { code: 'invalid_state' });
  await assert.rejects(run.execution.say(APP, TICKET, 'Fly.'), { code: 'invalid_state' });
  assert.deepEqual(await untouched(run), before);
  await run.execution.answerStep(APP, TICKET, 'yes', '  Clear skies.\n', at);
  await completed(run, ['go', 'tell']);
  assert.deepEqual((await saidOf(run))[0], ['go', undefined, 'yes', 'Clear skies.', undefined]);
  const saved = (await savedEnds(run)).find(({ result }) => result.own.answer === 'yes')!;
  const result = parseResult(saved.result);
  assert.deepEqual([result?.status, result?.own?.answer, result?.own?.summary, result?.own?.routable, result?.metrics.cost_usd], ['pass', 'yes', 'Clear skies.', true, 0]);
});

readers('No follows a backward edge and counts for its cap and the limit of rounds', [], {
  steps: [command('route', 'true'), ask('go')], edge: failEdge('again', 'go', 'route', ', cap: 1'),
}, async (run) => {
  await heldQuestion(run);
  await answered(run, 'no', 'The wind is too strong.');
  await heldQuestion(run);
  assert.deepEqual(await saidOf(run), [PASSED_SAID('route'), ['go', undefined, 'no', 'The wind is too strong.', 'The answer is No.'], PASSED_SAID('route')]);
  const no = (await savedEnds(run)).find(({ result }) => result.own.answer === 'no')!.result;
  assert.deepEqual([no.status, no.own.error], ['fail', 'The answer is No.']);
  assert.deepEqual((await run.checkpoint()).counters, { iterations: 1, edgeUses: { 0: 1 } });
  await answered(run, 'yes');
  await completed(run, ['route', 'go', 'route', 'go']);
});

for (const [name, steps, edge, visits] of [
  ['without an edge', [ask('go')], undefined, ['go', 'go', 'go']],
  ['with a condition that does not hold', [command('route', 'true'), ask('go')], failEdge('back', 'go', 'route', ', when: {result: route, status: fail}, cap: 1'), ['route', 'go', 'go', 'go']],
] as const) {
  readers(`No ${name} asks again without counting an edge or a round`, [], { steps: [...steps], ...(edge === undefined ? {} : { edge }) }, async (run) => {
    const { updated_at: at } = await heldQuestion(run);
    const { counters } = await run.checkpoint();
    await answered(run, 'no');
    await heldQuestion(run, `${ASKED}\n${ASK_AGAIN}`);
    await assert.rejects(run.execution.answerStep(APP, TICKET, 'yes', '', at), MOVED_ON);
    await answered(run, 'no');
    await heldQuestion(run, `${ASKED}\n${ASK_AGAIN}`);
    assert.deepEqual((await run.checkpoint()).counters, counters);
    await answered(run, 'yes');
    await completed(run, [...visits]);
    // Each saved answer has an attempt of its own, with one result and one entry in the Stream.
    const no = ['go', undefined, 'no', '', 'The answer is No.'];
    assert.deepEqual((await saidOf(run)).slice(visits.length - 3), [no, no, ['go', undefined, 'yes', '', undefined]]);
    assert.deepEqual((await savedEnds(run)).flatMap(({ result }) => (result.own.answer == null ? [] : [result.own.answer])).sort(), ['no', 'no', 'yes']);
  });
}

readers('the words of an unsaved answer in the question itself do not change what an answer means', [], {
  steps: [ask('go', 'Go on?\n  The last answer could not be saved.')],
}, async (run) => {
  const quoted = 'The step go asks: Go on? The last answer could not be saved.';
  await heldQuestion(run, quoted);
  await answered(run, 'no');
  await heldQuestion(run, `${quoted}\n${ASK_AGAIN}`);
  await answered(run, 'yes');
  await completed(run, ['go', 'go']);
});

readers('a waiting question survives pickup, and its answer needs the saved place', [], { steps: [ask('go')] }, async (run) => {
  const { updated_at: at } = await heldQuestion(run);
  await run.kill();
  await run.pickUp();
  assert.equal((await heldQuestion(run)).updated_at, at);
  const path = join(run.dir, CHECKPOINT_FILE);
  const checkpoint = await readFile(path, 'utf8');
  await unlink(path);
  const lost = await untouched(run);
  await assert.rejects(answered(run, 'yes'), { code: 'workflow_recovery_invalid' });
  assert.deepEqual(await untouched(run), lost);
  await writeFile(path, checkpoint);
  await answered(run, 'yes');
  await completed(run, ['go']);
});

for (const [cut, message] of [['retried', ASKED], ['questionMarked', QUESTION_UNSAVED]] as const) {
  readers(`a runner killed at ${cut} leaves the question in its visit`, [], { steps: [ask('go'), TELL] }, async (run) => {
    await heldQuestion(run);
    const { position } = await run.checkpoint();
    await cutAnswer(run, cut, 'no', 'Not yet.');
    await heldQuestion(run, message);
    assert.deepEqual([(await run.checkpoint()).position, await saidOf(run), await runsOf(run)], [position, [], 0]);
    await answered(run, 'yes');
    await completed(run, ['go', 'tell']);
  });
}

readers('an answer that waited in line cannot answer the next question, whose text is redacted', [], {
  steps: [ask('go'), ask('land', 'Is API_TOKEN=abc123 right?')],
}, async (run) => {
  const { updated_at: at } = await heldQuestion(run);
  const both = await Promise.allSettled([answered(run, 'yes'), answered(run, 'yes')]);
  assert.deepEqual(both.map(({ status }) => status).sort(), ['fulfilled', 'rejected']);
  await heldQuestion(run, 'The step land asks: Is API_TOKEN=[redacted] right?');
  await assert.rejects(run.send({ kind: 'answer', answer: 'yes', text: '', at }), MOVED_ON);
  await answered(run, 'yes');
  await completed(run, ['go', 'land']);
});

readers('a credential that a line break of the question splits is redacted at each of its stops', [], {
  steps: [ask('go', 'Is API_TOKEN="abc123\n  def456" right?')],
}, async (run) => {
  const asked = 'The step go asks: Is API_TOKEN=[redacted] right?';
  await heldQuestion(run, asked);
  await answered(run, 'no');
  await heldQuestion(run, `${asked}\n${ASK_AGAIN}`);
  await cutAnswer(run, 'saved', 'no');
  await heldQuestion(run, `${asked}\n${ASK_AGAIN}`);
  await answered(run, 'yes');
  await completed(run, ['go', 'go', 'go']);
  for (const path of [run.jobs.eventsPath(APP, TICKET), join(run.dir, 'job.json'), join(run.dir, CHECKPOINT_FILE)]) {
    assert.doesNotMatch(await readFile(path, 'utf8'), /abc123|def456/, path);
  }
});

readers('a question stays in its visit when either answer cannot be saved', [], {
  steps: [ask('go')], edge: failEdge('again', 'go', 'go', ', cap: 1'),
}, async (run) => {
  await heldQuestion(run);
  const { position, counters } = await run.checkpoint();
  for (const [point, answer] of [['write', 'yes'], ['writing', 'yes'], ['writing', 'no']] as const) {
    await run.points.arm(point, 'fail');
    await assert.rejects(answered(run, answer, 'I looked.'), NOT_SAVED);
    await heldQuestion(run, QUESTION_UNSAVED);
    const saved = await run.checkpoint();
    assert.deepEqual([saved.position, saved.counters, await saidOf(run)], [position, counters, []]);
  }
  await answered(run, 'yes');
  await completed(run, ['go']);
});

readers('an answer that cannot open the next visit after an unhandled No leaves the question waiting', [], { steps: [ask('go')] }, async (run) => {
  await heldQuestion(run);
  await answered(run, 'no');
  await heldQuestion(run, `${ASKED}\n${ASK_AGAIN}`);
  const before = await run.checkpoint();
  await run.points.arm('write', 'fail');
  await assert.rejects(answered(run, 'yes'), NOT_SAVED);
  await heldQuestion(run, `${ASKED}\n${ASK_AGAIN}`);
  assert.deepEqual(await run.checkpoint(), before);
  await answered(run, 'yes');
  await completed(run, ['go', 'go']);
});

readers('a runner killed after the next answer opened its visit and before anything of that answer was saved leaves the question waiting', [], { steps: [ask('go')] }, async (run) => {
  await heldQuestion(run);
  await answered(run, 'no');
  await heldQuestion(run, `${ASKED}\n${ASK_AGAIN}`);
  await cutAnswer(run, 'cleared', 'yes');
  await heldQuestion(run, `${ASKED}\n${ASK_AGAIN}`);
  assert.equal((await saidOf(run)).length, 1);
  await answered(run, 'yes');
  await completed(run, ['go', 'go']);
});

readers('a pickup follows a saved answer to a question once', [], { steps: [ask('go'), TELL] }, async (run) => {
  await heldQuestion(run);
  await cutAnswer(run, 'saved', 'yes', 'Clear skies.');
  await completed(run, ['go', 'tell']);
  assert.deepEqual(await saidOf(run), [['go', undefined, 'yes', 'Clear skies.', undefined], PASSED_SAID('tell')]);
});

for (const at of ['saved', 'stopping'] as const) {
  readers(`a runner killed at ${at} after a No without an edge asks again, with what became of the No`, [], { steps: [ask('go'), TELL] }, async (run) => {
    await heldQuestion(run);
    await cutAnswer(run, at, 'no', 'Not yet.');
    await heldQuestion(run, `${ASKED}\n${ASK_AGAIN}`);
    const no = ['go', undefined, 'no', 'Not yet.', 'The answer is No.'];
    assert.deepEqual(await saidOf(run), [no]);
    await answered(run, 'yes');
    await completed(run, ['go', 'go', 'tell']);
    assert.deepEqual((await saidOf(run)).slice(0, 2), [no, ['go', undefined, 'yes', '', undefined]]);
  });
}

const LEFT = 'printf %s "$SF_STEP_RESULTS"';
// What each visit of a command that prints it got.
const leftOf = async (run: World, id: string): Promise<Array<Array<Record<string, unknown>>>> => (await run.events('own_step')).filter(({ step }) => step === id).map(({ summary }) => JSON.parse(String(summary)));

// A person says at a used-up failure edge whether the result is good enough

const INVALID = { code: 'workflow_recovery_invalid', message: 'Workflow recovery data is missing or invalid.' };
const NO_ANSWER_HERE = { code: 'invalid_state', message: 'An answer needs a workflow step that asks a question, or whose command has no result. The job is needs_human.' };
const FAILS = `${COUNTED}; exit 3`;
const BACK = failEdge('back', 'check', 'draft', ', cap: 1');
const TWICE = ['draft', 'check', 'draft', 'check'];

readers('a No to a question follows its edge until the cap, and then the workflow asks whether that No is good enough', [], {
  steps: [command('route', 'true'), ask('go'), command('land', LEFT)], edge: failEdge('again', 'go', 'route', ', cap: 1'),
}, async (run) => {
  await heldQuestion(run);
  await answered(run, 'no', 'The wind is too strong.');
  await heldQuestion(run);
  await answered(run, 'no', 'It still blows.');
  await heldCap(run, capped('go', 'route'));
  assert.deepEqual(await charged(run), [1, 1]);
  await answered(run, 'yes', 'We fly all the same.');
  await completed(run, ['route', 'go', 'route', 'go', 'land']);
  // The answer to the question stays the step's result. The answer at the cap is beside it.
  assert.deepEqual((await leftOf(run, 'land'))[0]!.at(-1), {
    step: 'go', status: 'fail', answer: 'no', error: 'The answer is No.', summary: 'It still blows.', cap_answer: { answer: 'yes', text: 'We fly all the same.' }, comments: [],
  });
  assert.equal((await saidOf(run)).length, 5);
});

readers('Yes takes the pass edge of its step, later conditions read that pass, and the later steps read the failure with the answer beside it', [ANSWER], {
  steps: [
    command('draft', 'echo loud'), command('check', 'echo too loud; exit 3'), command('mend', 'true'), command('land', LEFT, ', when: {result: check, status: pass}'),
    '{id: tell, action: skill, skills: [tdd], when: {not: {result: check, status: fail}}}', command('mourn', 'true', ', when: {result: check, status: fail}'),
  ],
  edge: `${BACK}, {id: on, from: {node: check, status: pass}, to: land}`,
}, async (run) => {
  await heldCap(run, capped('check', 'draft'));
  await answered(run, 'yes', 'I like it.');
  await completed(run, [...TWICE, 'land', 'tell']);
  const [left] = await leftOf(run, 'land');
  assert.deepEqual(left, [
    { step: 'draft', status: 'pass', exit_code: 0, summary: 'loud', comments: [] },
    { step: 'check', status: 'fail', exit_code: 3, error: 'It ended with exit code 3.', summary: 'too loud', cap_answer: { answer: 'yes', text: 'I like it.' }, comments: [] },
  ]);
  assert.deepEqual(Object.keys(left![1]!).slice(-3), ['summary', 'cap_answer', 'comments']);
  const told = JSON.parse(/<earlier_steps>\n(.*)\n<\/earlier_steps>/.exec((await run.prompts())[0]!)![1]!) as unknown[];
  assert.deepEqual(told.slice(0, 2), left);
  assert.equal((await run.checkpoint()).results.check?.status, 'fail');
});

readers('No sends the work back once more with its words, and the next failure asks again; a stale or overlong answer is refused and changes nothing', [], {
  steps: [command('draft', LEFT), command('check', 'exit 3'), TELL], edge: BACK,
}, async (run) => {
  const asks = capped('check', 'draft');
  const { updated_at: first } = await heldCap(run, asks);
  const before = await untouched(run);
  assert.throws(() => answered(run, 'maybe'), { code: 'bad_request' });
  await assert.rejects(run.execution.answerStep(APP, TICKET, 'no', 'x'.repeat(2_001), first), { code: 'bad_request', message: 'Write at most 2000 characters with the answer.' });
  await assert.rejects(run.execution.answerStep(APP, TICKET, 'yes', '', '2026-01-01T00:00:00.000Z'), MOVED_ON);
  assert.deepEqual(await untouched(run), before);
  await run.execution.answerStep(APP, TICKET, 'no', '  Softer, please.\n', first);
  await heldCap(run, asks);
  assert.deepEqual([await charged(run), await capAnswers(run)], [[2, 2], [['check', 'no', 'Softer, please.']]]);
  // The writer reads the words on the way that they chose, and nothing of an answer before that.
  assert.deepEqual((await leftOf(run, 'draft')).map((left) => left.filter(({ step }) => step === 'check').map(({ status, cap_answer: said }) => [status, said])), [
    [], [['fail', undefined]], [['fail', { answer: 'no', text: 'Softer, please.' }]],
  ]);
  // The page of the first stop, and an answer that waited in line since then.
  const held = await untouched(run);
  await assert.rejects(run.execution.answerStep(APP, TICKET, 'yes', '', first), MOVED_ON);
  await assert.rejects(run.send({ kind: 'answer', answer: 'yes', text: '', at: first }), MOVED_ON);
  assert.deepEqual(await untouched(run), held);
  await answered(run, 'yes', 'x'.repeat(2_000));
  await completed(run, [...TWICE, 'draft', 'check', 'tell']);
  assert.deepEqual([await charged(run), await capAnswers(run)], [[2, 2], [['check', 'no', 'Softer, please.'], ['check', 'yes', 'x'.repeat(2_000)]]]);
});

readers('the question names the first step of a group that can run and counts the cap, also when a pickup asks it', [], {
  steps: [command('look', 'true'), `{id: again, kind: sequential, children: [${command('mend', 'true', ', when: {result: look, status: fail}')}, ${command('draft', 'true')}]}`, command('check', FAILS)],
  edge: failEdge('back', 'check', 'again', ', cap: 2'), cut: 'stopping',
}, async (run) => {
  // The decision of the stop is saved, and the job does not say so yet.
  await run.cut();
  assert.equal((await run.job()).state, 'running_step');
  await run.kill();
  await run.pickUp();
  await heldCap(run, capped('check', 'draft', 2));
  assert.deepEqual([await charged(run), await runsOf(run)], [[2, 2], 3]);
  await answered(run, 'yes');
  await completed(run, ['look', 'draft', 'check', 'draft', 'check', 'draft', 'check']);
});

for (const answer of ['yes', 'no'] as const) {
  readers(`the limit of rounds is a limit of its own after ${answer} at a used-up edge`, [ANSWER, FAIL, ANSWER, FAIL], { edge: backEdge('back', 'fail', 1), loops: 1 }, async (run) => {
    await heldCap(run, capped('second', 'first'));
    await answered(run, answer);
    if (answer === 'yes') {
      await completed(run, ['first', 'second', 'first', 'second']);
    } else {
      const job = await eventually(run.job, ({ state, error }) => state === 'needs_human' && error?.code !== 'workflow_edge_question');
      assert.deepEqual(job.error, { code: 'iteration_limit', message: 'This job reached its limit of 1 round.' });
      await assert.rejects(answered(run, 'yes'), NO_ANSWER_HERE);
    }
    assert.deepEqual([await charged(run), await capAnswers(run), (await run.prompts()).length], [[1, 1], [['second', answer, '']], 4]);
  });

  // Each of the four sessions costs 0.02.
  readers(`a used-up cost limit starts no step after ${answer} at a used-up edge, and what is held back is not counted`, [ANSWER, JUDGED, ANSWER, JUDGED], {
    cost: 0.08, steps: ['{id: first, action: skill, skills: [code-review]}', '{id: second, action: skill, skills: [tdd], findings: fail}', command('land', COUNTED)], edge: backEdge('back', 'fail', 1),
  }, async (run) => {
    await heldCap(run, capped('second', 'first'));
    await answered(run, answer);
    const job = await eventually(run.job, ({ state, error }) => state === 'needs_human' && error?.code !== 'workflow_edge_question');
    assert.equal(job.error?.code, 'workflow_cost_cap');
    assert.deepEqual([await charged(run), await capAnswers(run), (await run.prompts()).length, await runsOf(run)], [[1, 1], [['second', answer, '']], 4, 0]);
    assert.equal(Object.keys((await run.checkpoint()).attempts).length, 4);
    await assert.rejects(answered(run, 'yes'), NO_ANSWER_HERE);
  });
}

// What the saved place may not have lost or changed since the job asked.
readers('an answer at a used-up edge needs the visit, the failure, the edge and the decision that the job asked about: without one of them it is refused, and nothing of it is saved', [], {
  steps: [command('draft', 'true'), command('check', 'exit 3'), TELL], edge: `${BACK}, ${failEdge('other', 'check', 'draft', ', cap: 1')}`,
}, async (run) => {
  await heldCap(run, capped('check', 'draft'));
  const path = join(run.dir, CHECKPOINT_FILE);
  const kept = await readFile(path, 'utf8');
  const [earlier] = Object.entries((await run.checkpoint()).attempts).find(([, { stepId }]) => stepId === 'check')!;
  const spoiled: Array<[string, (next: WorkflowCheckpointV1) => void]> = [
    ['another attempt', (next) => { next.position.attempt = earlier; next.results.check!.attempt = earlier; }],
    ['another attempt, also in the result and the decision', (next) => { next.position.attempt = earlier; next.results.check!.attempt = earlier; next.decisions.last!.decision.source.attempt = earlier; }],
    ['the result of another attempt', (next) => { next.results.check!.attempt = earlier; }],
    ['a stop at another step', ({ decisions: { last } }) => { Object.assign(last!.decision, { at: 'draft' }); }],
    ['no failure', (next) => { next.results.check!.status = 'pass'; }],
    ['another edge', ({ decisions: { last } }) => { Object.assign((last!.decision as { reason: object }).reason, { edgeId: 'other', edgeIndex: 1 }); }],
    ['another cap', ({ decisions: { last } }) => { Object.assign((last!.decision as { reason: object }).reason, { cap: 2 }); }],
    ['an edge with uses left', (next) => { next.counters.edgeUses = {}; }],
    ['another decision ID', ({ decisions }) => { const id = `result:${earlier}`; decisions.applied = decisions.applied.map((each) => (each === decisions.last!.id ? `${id}-2` : each)); decisions.last!.id = `${id}-2`; }],
    ['the route of an answer already applied, without the answer', ({ position, decisions }) => { decisions.applied.push(`cap:${position.attempt}`); }],
  ];
  const refused = async (what: string): Promise<void> => {
    const before = await untouched(run);
    for (const answer of ['yes', 'no']) {
      await assert.rejects(answered(run, answer, 'I looked.'), INVALID, `${what} ${answer}`);
      assert.deepEqual(await untouched(run), before, `${what} ${answer}`);
    }
  };
  for (const [what, spoil] of spoiled) {
    const next = parseCheckpoint(JSON.parse(kept));
    spoil(next);
    // Each of them can be read, so that the answer meets its own check.
    await writeFile(path, JSON.stringify(parseCheckpoint(JSON.parse(JSON.stringify(next)))));
    await refused(what);
  }
  await rm(path);
  await refused('no checkpoint');
  await writeFile(path, kept);
  await answered(run, 'yes');
  await completed(run, [...TWICE, 'tell']);
});

readers('an answer at a used-up edge that cannot be saved follows no edge and asks again with a second line, and the next one counts', [], { steps: [command('draft', 'true'), command('check', FAILS), TELL], edge: BACK }, async (run) => {
  const asks = capped('check', 'draft');
  await heldCap(run, asks);
  const before = await run.checkpoint();
  for (const answer of ['yes', 'no']) {
    const { updated_at: at } = await run.job();
    await run.points.arm('capSaving', 'fail');
    await assert.rejects(answered(run, answer, 'I looked.'), NOT_SAVED);
    assert.notEqual((await heldCap(run, asks, 'The last answer could not be saved.')).updated_at, at);
    assert.deepEqual([await run.checkpoint(), await runsOf(run)], [before, 2]);
  }
  // The second line stays with the question when a new runner takes the job.
  await run.pickUp();
  await heldCap(run, asks, 'The last answer could not be saved.');
  await answered(run, 'yes', 'I looked again.');
  await completed(run, [...TWICE, 'tell']);
  assert.deepEqual([await capAnswers(run), await runsOf(run)], [[['check', 'yes', 'I looked again.']], 2]);
});

for (const answer of ['yes', 'no'] as const) {
  for (const at of ['retried', 'capSaving', 'capSaved', 'capApplied'] as const) {
    const saved = at === 'capSaved' || at === 'capApplied';
    readers(`a runner killed at the point ${at} of ${answer} at a used-up edge ${saved ? 'follows the answer once and asks nobody again' : 'asks the same again, and the next answer counts'}`, [], {
      steps: [command('draft', 'true'), command('check', `${COUNTED}; [ "$(wc -l < "$HOME/runs")" -gt 2 ] || exit 3`), TELL], edge: BACK,
    }, async (run) => {
      const asks = capped('check', 'draft');
      await heldCap(run, asks);
      await cutAnswer(run, at, answer, 'I looked.');
      if (!saved) {
        await heldCap(run, asks);
        assert.deepEqual([await capAnswers(run), await charged(run), await runsOf(run)], [[], [1, 1], 2]);
        await answered(run, answer, 'I looked.');
      }
      await completed(run, [...TWICE, ...(answer === 'yes' ? [] : ['draft', 'check']), 'tell']);
      assert.deepEqual([await charged(run), await runsOf(run), await capAnswers(run), (await capRoutes(run)).length], [answer === 'yes' ? [1, 1] : [2, 2], answer === 'yes' ? 2 : 3, [['check', answer, 'I looked.']], 1]);
      const stops = (await readFile(join(run.dir, 'decisions.jsonl'), 'utf8')).split('\n').filter((line) => line.includes('"to":"needs_human"'));
      assert.equal(stops.length, saved ? 1 : 2);
    });
  }
}

// Each step with commands keeps what it was given in the home, where no limit of an output cuts it.
const KEEP = 'printf "%s\\n" "$SF_STEP_RESULTS" >> "$HOME/left"';
readers('a credential in the words at a used-up edge is redacted in the checkpoint, in the prompt of a later session and in what a later command reads', [ANSWER, ANSWER, ANSWER, ANSWER], {
  steps: ['{id: draft, action: skill, skills: [tdd]}', command('check', `${KEEP}; exit 3`), command('land', KEEP), '{id: tell, action: skill, skills: [tdd]}'], edge: BACK,
}, async (run) => {
  const token = `ghp_${'a'.repeat(36)}`;
  const kept = 'It used [redacted] to play.';
  for (const answer of ['no', 'yes']) {
    await heldCap(run, capped('check', 'draft'));
    await answered(run, answer, `It used ${token} to play.`);
  }
  await completed(run, [...TWICE, 'draft', 'check', 'land', 'tell']);
  assert.deepEqual(await capAnswers(run), [['check', 'no', kept], ['check', 'yes', kept]]);
  // A draft after No and the last session after Yes; the check after No and the command after Yes.
  const words = (text: string): boolean[] => (['no', 'yes'] as const).map((answer) => text.includes(JSON.stringify({ cap_answer: { answer, text: kept } }).slice(1, -1)));
  assert.deepEqual((await run.prompts()).map(words), [[false, false], [false, false], [true, false], [false, true]]);
  const left = await readFile(join(run.env.home, 'left'), 'utf8');
  assert.deepEqual(left.trim().split('\n').map(words), [[false, false], [false, false], [true, false], [false, true]]);
  for (const text of [left, ...await run.prompts(), ...await Promise.all([run.jobs.eventsPath(APP, TICKET), join(run.dir, 'job.json'), join(run.dir, CHECKPOINT_FILE), join(run.dir, 'decisions.jsonl')].map((path) => readFile(path, 'utf8')))]) {
    assert.equal(text.includes(token), false);
  }
});

readers('at the limit of the earlier results a person\'s choice stays; the comments go first, then the words of the answer, then the summary', [ANSWER, JUDGED, ANSWER, JUDGED], REVISE, async (run) => {
  await heldCap(run, capped('second', 'first'));
  await answered(run, 'yes', 'Loud, and that is how I like it');
  const job = await completed(run, ['first', 'second', 'first', 'second']);
  const { payload: { workflow } } = (await readVerifiedSnapshot(run.dir, 'workflow'))!;
  const judged = (await earlierSteps(run.jobs, job, workflow, await run.checkpoint())).at(-1)!;
  // A step's name of this length fills the list to its last byte with these of the texts.
  const read = (name: string): Array<Record<string, unknown>> => JSON.parse(stepResultsText([{ ...judged, step: name }])) as Array<Record<string, unknown>>;
  const roomy = read('n')[0]!;
  const [comment] = JUDGED.output.comments;
  const whole = {
    step: 'n', status: 'fail', error: 'It asks for 1 change.', summary: JUDGED.output.summary, cap_answer: { answer: 'yes', text: 'Loud, and that is how I like it' },
    comments: [{ path: comment!.path, line: comment!.line, text: `[change] ${comment!.text}` }],
  };
  assert.deepEqual(roomy, whole);
  const none = { comments: [], comments_left_out: 1 };
  const bare = { cap_answer: { answer: 'yes' }, ...none };
  const steps = [whole, { ...whole, ...none }, { ...whole, ...bare }, { ...whole, summary: null, ...bare }];
  for (const [index, fits] of steps.entries()) {
    const name = 'n'.repeat(MAX_STEP_RESULTS_BYTES - Buffer.byteLength(JSON.stringify([fits])) + 1);
    assert.deepEqual(read(name), [{ ...fits, step: name }], String(index));
    const next = steps[index + 1];
    if (next !== undefined) {
      assert.deepEqual(read(`${name}n`), [{ ...next, step: `${name}n` }], String(index));
    }
  }
});

readers('a job that is already parked at the older stop of a used-up edge keeps it, also after a pickup, and takes no answer', [], { steps: [command('check', 'exit 3')], edge: failEdge('again', 'check', 'check', ', cap: 1') }, async (run) => {
  const job = await heldCap(run, capped('check', 'check'));
  const parked = { ...job, error: { code: 'workflow_edge_cap', message: 'Workflow edge again reached limit 1.' } };
  await writeFile(join(run.dir, 'job.json'), JSON.stringify(parked));
  await run.pickUp();
  assert.deepEqual((await run.job()).error, parked.error);
  assert.deepEqual(jobActions(await run.job(), { ...NO_FACTS, earlyStep: true }, new Date()).actions.map(({ action }) => action), ['restart', 'abort']);
  await assert.rejects(answered(run, 'yes'), NO_ANSWER_HERE);
  await assert.rejects(run.retry(), NOT_FAILED);
  assert.deepEqual(await capAnswers(run), []);
});

test('a used-up failure edge of a workflow with an Implementer keeps its own stop beside a step of the workspace, and takes no answer', TIMEOUT, async () => {
  const clean = { output: { verdict: 'clean', summary: 'Read.', items: [], accepted_sensitive: [] } };
  const run = await world([ANSWER, clean, clean, clean], { settings: '', reviewed: true });
  try {
    await writeFile(join(run.env.config, 'workflows', `${APP}.yaml`), 'schema_version: 1\nextends: classic\ninsert_after:\n  - {after: implement, step: {id: read_it, executor: claude, action: skill, skills: [tdd], findings: comments}}\n');
    await saveRegistry({ workspaces: { [APP]: { read_checkout: run.repo, work_checkout: run.repo, test_command: 'exit 1' } } }, run.env.config);
    await script(run.env, ['one', 'two', 'three', 'four'].map((word) => ({ write: { 'README.md': `${word}\n` }, text: `Report: ${word}` })));
    await run.start();
    const job = await eventually(run.job, ({ state }) => state === 'needs_human');
    const { attempts, counters, results } = await run.checkpoint();
    assert.deepEqual([job.error?.code, results.tests?.status, counters.edgeUses[2]], ['tests_failed', 'fail', 2]);
    assert.ok(Object.values(attempts).some(({ stepId }) => stepId === 'read_it'));
    await assert.rejects(answered(run, 'yes'), NO_ANSWER_HERE);
  } finally {
    await run.cleanup();
  }
});

// A lost checkpoint. Before the first command the workflow is entered as ever, and after it nobody
// can tell which commands ran.
for (const cut of ['entry', 'named'] as const) {
  readers(`a runner killed at the point ${cut}, before the first command started, runs it once`, [], { cut, steps: [command('launch', COUNTED), TELL] }, async (run) => {
    await run.cut();
    assert.equal(await runsOf(run), 0);
    await run.kill();
    await run.pickUp();
    await completed(run, ['launch', 'tell']);
    assert.equal(await runsOf(run), 1);
  });
}

for (const end of ['killed', 'paused'] as const) {
  readers(`a checkpoint lost after a command has passed, with the runner ${end}: the workflow does not start again`, [waiting(ANSWER), ANSWER], { steps: [command('launch', COUNTED), '{id: tell, action: skill, skills: [tdd]}'] }, async (run) => {
    await eventually(() => existsSync(join(run.env.home, 'reading')), Boolean);
    const path = join(run.dir, CHECKPOINT_FILE);
    if (end === 'killed') {
      await unlink(path);
      await run.kill();
      await run.pickUp();
    } else {
      assert.equal((await run.pause()).state, 'paused');
      await unlink(path);
      await assert.rejects(run.resume(), { code: 'workflow_recovery_invalid' });
    }
    assert.equal((await run.stop()).code, 'workflow_recovery_invalid');
    await assert.rejects(run.retry(), NOT_FAILED);
    assert.equal(await runsOf(run), 1);
    await run.execution.restart(APP, TICKET);
    await completed(run, ['launch', 'tell']);
    assert.equal(await runsOf(run), 2);
  });
}

readers('a checkpoint lost at the stop of a command: Retry is refused and runs nothing', [], { steps: [command('launch', COUNTED), command('mend', 'exit 143')] }, async (run) => {
  assert.equal((await run.stop()).code, 'own_command_unknown');
  await unlink(join(run.dir, CHECKPOINT_FILE));
  await assert.rejects(run.retry(), { code: 'workflow_recovery_invalid' });
  assert.deepEqual([(await run.job()).error?.code, await runsOf(run)], ['own_command_unknown', 1]);
});

readers('a second Retry of a command that waited while the first one ran it does not run it once more', [], { steps: [command('launch', `${COUNTED}; exit 143`)] }, async (run) => {
  await run.state('needs_human');
  await run.points.arm('retried', 'hold');
  const asked = [run.retry(), run.retry()];
  await run.cut();
  await run.points.letGo();
  const answers = await Promise.allSettled(asked);
  assert.deepEqual(answers.map(({ status }) => status).toSorted(), ['fulfilled', 'rejected']);
  await eventually(() => runsOf(run), (found) => found === 2);
  await run.state('needs_human');
  assert.equal(await runsOf(run), 2);
});

readers('a pickup whose stop at the mark of a command cannot be saved runs nothing, and neither does the next Retry', [], { cut: 'launched', steps: [command('launch', COUNTED)] }, async (run) => {
  await run.cut();
  await run.kill();
  await run.points.arm('unstopped', 'fail');
  await run.pickUp();
  assert.deepEqual(await run.stop(), { code: 'own_step_failed', message: NO_SPACE });
  await run.retry();
  await eventually(run.job, ({ error }) => error?.code === 'own_command_unknown');
  await heldCommand(run, CUT_OFF);
  assert.equal(await runsOf(run), 0);
});

// Retry takes the mark of the launch out of the checkpoint, then changes the job's state, and then the command runs.
for (const cut of ['unmarked', 'retried'] as const) {
  readers(`a runner killed during Retry of a command without a result when it had ${cut}`, [], { steps: [command('launch', `${COUNTED}; [ "$(wc -l < "$HOME/runs")" -gt 1 ] || exit 143`)] }, async (run) => {
    const unknown = /^The step launch has no result\. It ended with exit code 143, as a killed command does\./;
    await heldCommand(run, unknown);
    await run.points.arm(cut, 'hold');
    const asked = run.retry().catch(() => undefined);
    await run.cut();
    assert.deepEqual([(await run.job()).state, await runsOf(run)], [cut === 'unmarked' ? 'needs_human' : 'running_step', 1]);
    await run.kill();
    // Without its runner the request is served by the next one, where it is still in the queue.
    await run.pickUp();
    await asked;
    if ((await run.job()).state === 'needs_human') {
      await heldCommand(run, unknown);
      assert.equal(await runsOf(run), 1);
      await run.retry();
    }
    await completed(run, ['launch']);
    assert.equal(await runsOf(run), 2);
  });
}

// What stays of the output

// A key that begins before the kept end of an output, with a line in it that no key has.
const longKey = (end = ''): string => `echo '-----BEGIN PRIVATE'' KEY-----'; seq 100000 145000; echo a warning; seq 145001 146000${end}`;

readers('nothing shows of a line or of a private key that began before the kept end of the output', [], {
  steps: [
    command('closed', longKey("; echo '-----END PRIVATE'' KEY-----'; echo last")), command('open', longKey()),
    command('line', "printf 'API_TOKEN='; head -c 300000 /dev/zero | tr '\\0' q; echo; echo last"), command('launch', longKey('; exit 3')),
  ],
}, async (run) => {
  await heldCommand(run, /^The step launch failed\. It ended with exit code 3\. Its last lines: “\[redacted\]”\. Run sf retry to run its command again\.$/);
  assert.deepEqual((await run.events('own_step')).map(({ step, summary }) => [step, summary]), [['closed', '[redacted]\nlast'], ['open', '[redacted]'], ['line', 'last'], ['launch', '[redacted]']]);
  const saved = JSON.stringify([await savedEnds(run), await run.events('own_step')]);
  assert.doesNotMatch(saved, /145999|a warning|qqq/);
});

// In the real sandbox
const PROBES = [
  '(echo made > made.txt) 2>/dev/null && echo wrote', '(cat "$HOME/.ssh/key") 2>/dev/null && echo read', 'env | grep -vE "^SF_(STEP_RESULTS|FILES)=" | grep -c "^SF_\\|FAKE_SECRET" || true',
  // Outside the sandbox there is more than the loopback.
  'grep -c : /proc/net/dev', `echo ${SECRET}`,
].join('; ');

readers('a command changes nothing, reaches nothing that is hidden, and leaves its last 40 lines without a secret', [], {
  real: true, steps: [
    command('probe', PROBES), command('count', 'seq 1 60'),
    // The secret stands where the end of the line is cut.
    command('wide', `printf 'x%.0s' $(seq 1 3000); printf ' %s ' ${SECRET}; printf 'y%.0s' $(seq 1 1992)`),
    // 3,000 bytes in one line. Of the 1,999 that are kept, the first is half a character.
    command('split', "printf 'я%.0s' $(seq 1 1500)"), command('launch', `echo pad ${SECRET}; exit 3`),
  ],
}, async (run) => {
  await heldCommand(run, /^The step launch failed\. It ended with exit code 3\. Its last lines: “pad \[redacted\]”\./);
  assert.deepEqual((await run.events('own_step')).map(({ step, summary }) => [step, summary]), [
    ['probe', '0\n1\n[redacted]'], ['count', Array.from({ length: 40 }, (_, index) => String(index + 21)).join('\n')],
    // The secret is masked before the cut, so none of it is left.
    ['wide', `acted] ${'y'.repeat(1992)}`], ['split', 'я'.repeat(999)], ['launch', 'pad [redacted]'],
  ]);
  const saved = await savedEnds(run);
  assert.equal(saved.length, 5);
  assert.ok(!JSON.stringify([saved, await run.events('own_step'), (await run.job()).error]).includes(SECRET.slice(0, 12)));
});

readers('a command that kills its own shell in the real sandbox has no result', [], { real: true, steps: [command('launch', 'kill -KILL $$')] }, async (run) => {
  await heldCommand(run, /^The step launch has no result\. It ended with exit code 137, as a killed command does\./);
});

// The mounts of a command that the fake sandbox logged: which folders are hidden, and where the worktree is mounted back.
async function mountsOf(run: World, shell: string): Promise<{ argv: string[]; hidden: string[] }> {
  const { argv } = (await bwrapLog(run.env)).find((each) => each.argv.at(-1) === shell)!;
  return { argv, hidden: argv.flatMap((word, at) => (word === '--tmpfs' ? [argv[at + 1]!] : [])) };
}

readers('a command has a read-only worktree, and the state folder around it is hidden', [], { steps: [command('launch', 'true')] }, async (run, started) => {
  await completed(run, ['launch']);
  const { argv, hidden } = await mountsOf(run, 'true');
  const state = argv.indexOf(run.env.state);
  assert.ok(hidden.includes(run.env.state), hidden.join(' '));
  // Mounted back after the folder was hidden, and never to write in.
  const back = argv.flatMap((word, at) => (word === started.worktree && argv[at - 1] === started.worktree ? [[argv[at - 2], at > state]] : []));
  assert.ok(back.length > 0);
  assert.deepEqual(back.filter(([how, after]) => how !== '--ro-bind' || after !== true), []);
});

readers('a temporary folder outside /tmp is hidden from a command, with what is in it, and its own one stands in /tmp', [], { outer: 'tmp', steps: [command('launch', 'true')] }, async (run) => {
  await completed(run, ['launch']);
  const { argv, hidden } = await mountsOf(run, 'true');
  // Nothing is mounted inside the hidden folder: the sandbox could not start then.
  assert.deepEqual([...new Set(argv.filter((word) => word.startsWith(run.outer!)))], [run.outer]);
  assert.ok(hidden.includes(run.outer!), hidden.join(' '));
  assert.ok(argv.some((word, at) => argv[at - 1] === '--ro-bind' && /^\/tmp\/sf-command-[^/]+$/.test(word)), argv.join(' '));
});

readers('in the real sandbox a command starts beside a temporary folder outside /tmp, finds nothing in it and writes in its own', [], {
  real: true, outer: 'tmp', steps: [command('launch', `cat ${OUTER}/${OUTER_NAME}*/left.txt 2>/dev/null; echo own > "$TMPDIR/own.txt" && cat "$TMPDIR/own.txt"`)],
}, async (run) => {
  await completed(run, ['launch']);
  assert.equal((await run.events('own_step'))[0]!.summary, 'own');
});

readers('in the real sandbox a command finds nothing in a state folder outside /tmp but its own worktree', [], { real: true, outer: 'state', steps: [command('launch', 'ls -A ../../..; ls -A ../..; ls; (echo made > ../../../made.txt) 2>/dev/null || echo closed')] }, async (run) => {
  await completed(run, ['launch']);
  assert.equal((await run.events('own_step'))[0]!.summary, `worktrees\n${APP}\nREADME.md\nclosed`);
});

readers('a job of the state format before this one: the saved answer of its session is followed once', [ANSWER, ANSWER], { cut: 'saved' }, async (run) => {
  await run.cut();
  await run.kill();
  await writeFile(join(run.env.state, STATE_VERSION_FILE), `${STATE_VERSION - 1}\n`);
  await run.pickUp();
  await completed(run);
  assert.deepEqual([(await run.prompts()).length, await toldOf(run)], [2, ['first', 'second']]);
  assert.equal((await readFile(join(run.env.state, STATE_VERSION_FILE), 'utf8')).trim(), String(STATE_VERSION));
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

test('a command stands among own steps alone, whichever file they come from: in a template, and in a frozen workflow, which no longer names its file', () => {
  const launch = { id: 'launch', executor: 'sh', action: 'run', command: 'go', lock: null, ports: [] };
  const work = { id: 'work', executor: 'claude', action: 'implement' };
  const sealed = { shell: 'true', credentials: { TOKEN: { env: 'SF_TOKEN' } } };
  const built = (children: unknown[], go: unknown = { shell: 'true' }) => buildWorkflow('own', JSON.stringify({
    schema_version: 1, id: 'own', facts: [], limits: { iterations: null, cost_usd: null, codex_tokens: null },
    bindings: {
      executors: { claude: { kind: 'agent', handler: 'claude' }, sh: { kind: 'command', handler: 'command' } },
      actions: { skill: { executor: 'claude', handler: 'skill' }, implement: { executor: 'claude', handler: 'implement' }, run: { executor: 'sh', handler: 'run' } },
      commands: { go },
    },
    flow: { id: 'all', kind: 'sequential', children },
  })).workflow;
  const alone = built([launch, { id: 'read', executor: 'claude', action: 'skill', skills: ['tdd'] }]);
  const frozen = (children: unknown[], go: unknown = { shell: 'true' }) => validateEffectiveWorkflow({ ...alone, bindings: { ...alone.bindings, commands: { go } }, flow: { ...alone.flow, children } });
  assert.deepEqual(validateEffectiveWorkflow(JSON.parse(JSON.stringify(alone))), alone);
  const without = (field: string, more: Record<string, unknown> = {}): Record<string, unknown> => ({ ...Object.fromEntries(Object.entries(launch).filter(([name]) => name !== field)), ...more });
  const refused: Array<[children: unknown[], why: RegExp, go?: unknown]> = [
    [[launch, work], /A step with the action run stands only in a workflow that has the workspace's own steps alone/],
    [[{ ...launch, lock: 'e2e' }], /Remove lock\. A step with the action run takes none\./],
    [[{ ...launch, ports: [4200] }], /Remove ports\. A step with the action run takes none\./],
    [[launch], /A step with the action run takes a shell command without credentials\./, sealed],
    // Only a workspace's own file may leave these out, or write the command in its step.
    [[without('executor')], /executor: Required field is missing/],
    [[without('lock')], /lock: A command step requires lock/],
    [[without('ports')], /ports: A command step requires ports/],
    [[without('command', { shell: 'true' })], /shell: Unknown field/],
  ];
  for (const [children, why, go] of refused) {
    assert.throws(() => built(children, go), why, `template: ${why.source}`);
    assert.throws(() => frozen(children, go), why, `frozen: ${why.source}`);
  }
});

// ---------- What the earlier steps left ----------

const shortly = (steps: Array<Record<string, unknown>>): unknown[] => steps.map(({ step, status, exit_code: code }) => [step, status, code]);

readers('each step reads what the steps before it left, a skill in its prompt and a command in SF_STEP_RESULTS', [{ output: { summary: 'By the Moon.', comments: [] }, costTotal: 0.02 }, ANSWER], {
  steps: ['{id: route, action: skill, skills: [tdd]}', ask('go'), command('launch', LEFT), '{id: tell, action: skill, skills: [tdd]}'],
}, async (run) => {
  await heldQuestion(run);
  await answered(run, 'yes', 'Clear skies.');
  await completed(run, ['route', 'go', 'launch', 'tell']);
  const left = [{ step: 'route', status: 'pass', summary: 'By the Moon.', comments: [] }, { step: 'go', status: 'pass', answer: 'yes', summary: 'Clear skies.', comments: [] }];
  assert.deepEqual(await leftOf(run, 'launch'), [left]);
  const [first, last] = await run.prompts();
  assert.ok(!first!.includes('earlier_steps'), first);
  const block = /<earlier_steps>\n(.*)\n<\/earlier_steps>/.exec(last!)![1]!;
  assert.deepEqual(JSON.parse(block), [...left, { step: 'launch', status: 'pass', exit_code: 0, summary: JSON.stringify(left), comments: [] }]);
});

readers('a step that ran twice stands once for the later ones, with its latest result and at its latest place', [], {
  steps: [command('look', `${COUNTED}; wc -l < "$HOME/runs"`), command('launch', `${LEFT}; [ "$(wc -l < "$HOME/runs")" -gt 1 ] || exit 3`), command('land', LEFT)], edge: failEdge('again', 'launch', 'look', ', cap: 1'),
}, async (run) => {
  await completed(run, ['look', 'launch', 'look', 'launch', 'land']);
  const [first, second] = await leftOf(run, 'launch');
  assert.deepEqual(shortly(first!), [['look', 'pass', 0]]);
  // The step's own failure is an earlier result too.
  assert.deepEqual(shortly(second!), [['launch', 'fail', 3], ['look', 'pass', 0]]);
  assert.deepEqual([first![0]!.summary, second![1]!.summary].map((text) => String(text).trim()), ['1', '2']);
  assert.deepEqual(shortly((await leftOf(run, 'land'))[0]!), [['look', 'pass', 0], ['launch', 'pass', 0]]);
});

readers('a step that its condition left out and a failure that Retry took back are no earlier results', [], {
  steps: [command('look', `${LEFT}; ${COUNTED}; [ "$(wc -l < "$HOME/runs")" -gt 1 ]`), command('mend', 'true', ', when: {result: look, status: fail}'), command('land', LEFT)],
}, async (run) => {
  await heldCommand(run, /^The step look failed\./);
  await run.retry();
  await completed(run, ['look', 'look', 'land']);
  // The step that Retry runs again does not get its own failure.
  assert.deepEqual(await leftOf(run, 'look'), [[], []]);
  assert.deepEqual(await leftOf(run, 'land'), [[{ step: 'look', status: 'pass', exit_code: 0, summary: '[]', comments: [] }]]);
});

readers('a step that is left out on a later pass keeps the result of the pass on which it ran', [], {
  steps: [command('look', `${COUNTED}; [ "$(wc -l < "$HOME/runs")" -gt 1 ]`), command('mend', 'echo mended; exit 1', ', when: {result: look, status: fail}'), command('land', LEFT)],
  edge: `${failEdge('broken', 'look', 'mend')}, {id: again, from: {node: mend, status: fail}, to: look, cap: 1}`,
}, async (run) => {
  await completed(run, ['look', 'mend', 'look', 'land']);
  const [left] = await leftOf(run, 'land');
  assert.deepEqual(shortly(left!), [['mend', 'fail', 1], ['look', 'pass', 0]]);
  assert.equal(String(left![0]!.summary).trim(), 'mended');
});

readers('a first command has no earlier results, and a step whose result is gone keeps its name and its status', [], { steps: [command('route', LEFT), ask('go'), command('launch', LEFT)] }, async (run) => {
  await heldQuestion(run);
  const { resultRef } = Object.values((await run.checkpoint()).attempts)[0]!;
  await rm(join(run.dir, resultRef!.path));
  await answered(run, 'yes');
  await completed(run, ['route', 'go', 'launch']);
  assert.deepEqual(await leftOf(run, 'route'), [[]]);
  assert.deepEqual(await leftOf(run, 'launch'), [[{ step: 'route', status: 'pass', summary: null, comments: [] }, { step: 'go', status: 'pass', answer: 'yes', summary: '', comments: [] }]]);
});

// ---------- Files that commands left ----------

const OUTPUTS = ', files: [route.txt, art/cover.png]';
const WRITE_OUTPUTS = 'printf moon > "$SF_OUT/route.txt" && printf sky > "$SF_OUT/art/cover.png" && touch "$SF_OUT/extra"';
const OUTPUT_NAMES = [{ path: 'route.txt', bytes: 4 }, { path: 'art/cover.png', bytes: 3 }];

// The folders of files in the iteration, with one that never got its name.
const keptFolders = async (run: World): Promise<string[]> => (await readdir(join(run.dir, 'iterations', '000'))).filter((name) => name.includes('own-files-'));

async function keptFiles(run: World): Promise<string> {
  const names = await keptFolders(run);
  assert.equal(names.length, 1);
  return join(run.dir, 'iterations', '000', names[0]!);
}

for (const real of [false, true]) {
  // Beside /tmp only SF_OUT can be written, also not the folder around it.
  const refused = (path: string): string => (real ? `(printf wrong > "${path}") 2>/dev/null && exit 4; ` : '');
  const mountCheck = `test -z "\${SF_OUT+set}" || exit 5; ${refused('$SF_FILES/route/route.txt')}${refused('$SF_FILES/new')}${refused('$SF_FILES/../new')}`;
  readers(`a detached runner hands off two declared files (${real ? 'bubblewrap' : 'test launcher'})`, [ANSWER], {
    ...(real ? { real } : {}),
    steps: [
      command('route', `${refused('$SF_OUT/../new')}test -d "$SF_FILES" && test -z "$(ls -A "$SF_FILES")" && ${WRITE_OUTPUTS}`, OUTPUTS),
      command('read', `${mountCheck}test ! -e "$SF_FILES/route/extra" && test "$(cat "$SF_FILES/route/route.txt" "$SF_FILES/route/art/cover.png")" = moonsky && ${LEFT}`),
      '{id: tell, action: skill, skills: [tdd]}',
    ],
  }, async (run) => {
    await completed(run, ['route', 'read', 'tell']);
    const [route] = await run.events('own_step');
    assert.deepEqual(route!.files, OUTPUT_NAMES);
    assert.deepEqual((await leftOf(run, 'read'))[0]?.[0]?.files, OUTPUT_NAMES);
    // A skill gets the names and the sizes, without a hash and without what is in the files.
    const [prompt] = await run.prompts();
    const block = /<earlier_steps>\n(.*)\n<\/earlier_steps>/.exec(prompt!)![1]!;
    const told = JSON.parse(block) as unknown[];
    assert.deepEqual(told[0], { step: 'route', status: 'pass', exit_code: 0, summary: '', files: OUTPUT_NAMES, comments: [] });
    assert.doesNotMatch(block, /moonsky|sha256/);
    const result = parseResult((await savedEnds(run)).find(({ result }) => result.step_id === 'route')?.result);
    const folder = await keptFiles(run);
    assert.equal(folder.endsWith(`/own-files-${result?.attempt}`), true);
    assert.deepEqual((await readdir(folder)).sort(), ['art', 'route.txt']);
    const manifest = [];
    for (const entry of OUTPUT_NAMES) {
      const file = await readFile(join(folder, entry.path));
      manifest.push({ ...entry, sha256: createHash('sha256').update(file).digest('hex') });
    }
    assert.deepEqual(result?.own?.files, manifest);
  });
}

for (const routed of [false, true]) {
  const edge = routed ? failEdge('recover', 'route', 'read') : undefined;
  readers(`a missing declared file ${routed ? 'follows a failure edge' : 'stops without a failure edge'}`, [], {
    steps: [command('route', 'true', OUTPUTS), command('read', LEFT)], edge,
  }, async (run) => {
    if (routed) await completed(run, ['route', 'read']);
    else await heldCommand(run, /The step route failed\. It did not write route\.txt\./);
    const [route] = await run.events('own_step');
    assert.deepEqual([route!.exit_code, route!.error, route!.files], [0, 'It did not write route.txt.', undefined]);
    assert.deepEqual(await keptFolders(run), []);
    if (routed) assert.equal((await leftOf(run, 'read'))[0]?.[0]?.status, 'fail');
  });
}

readers('the sentence of a missing file shows no credential of its name', [], { steps: [command('route', 'true', ', files: ["API_TOKEN=abc123"]')] }, async (run) => {
  await heldCommand(run, /The step route failed\. It did not write API_TOKEN=\[redacted\]/);
  assert.doesNotMatch(JSON.stringify([await run.checkpoint(), await saidOf(run), await run.stop()]), /abc123/);
});

readers('a command that leaves a folder without permissions beside its file passes, and its own folder is removed', [], {
  steps: [command('route', 'echo "$SF_OUT" > "$HOME/out"; printf moon > "$SF_OUT/route.txt"; mkdir "$SF_OUT/shut" && touch "$SF_OUT/shut/in" && chmod 000 "$SF_OUT/shut"', ', files: [route.txt]')],
}, async (run) => {
  await completed(run, ['route']);
  assert.deepEqual((await run.events('own_step'))[0]!.files, [{ path: 'route.txt', bytes: 4 }]);
  const out = (await readFile(join(run.env.home, 'out'), 'utf8')).trim();
  assert.match(out, /\/sf-command-[^/]+\/out$/);
  assert.equal(existsSync(dirname(out)), false, out);
});

readers('a failed revisit hides the files of the earlier pass', [], {
  steps: [
    command('route', `${COUNTED}; [ "$(wc -l < "$HOME/runs")" -eq 1 ] || exit 3; ${WRITE_OUTPUTS}`, OUTPUTS),
    command('again', 'test -f "$SF_FILES/route/route.txt" && exit 3; exit 4'),
    command('read', `test ! -e "$SF_FILES/route" && ${LEFT}`),
  ],
  edge: `${failEdge('back', 'again', 'route', ', cap: 1')}, ${failEdge('forward', 'route', 'read')}`,
}, async (run) => {
  await completed(run, ['route', 'again', 'route', 'read']);
  const [first, again, failed] = await run.events('own_step');
  assert.deepEqual(first!.files, OUTPUT_NAMES);
  assert.deepEqual([again!.exit_code, failed!.exit_code, failed!.files], [3, 3, undefined]);
  const [earlier] = await leftOf(run, 'read');
  assert.deepEqual(earlier!.filter(({ step }) => step === 'route').map(({ status, files }) => [status, files]), [['fail', undefined]]);
  assert.ok(await keptFiles(run));
});

readers('a runner killed after a missing declared file was saved as a failure follows its edge once', [], {
  cut: 'saved', steps: [command('route', COUNTED, OUTPUTS), command('read', 'true')],
  edge: failEdge('recover', 'route', 'read'),
}, async (run) => {
  await run.cut();
  await run.kill();
  await run.pickUp();
  await completed(run, ['route', 'read']);
  const own = (await savedEnds(run)).find(({ result }) => result.step_id === 'route')?.result.own;
  assert.deepEqual((await saidOf(run)).map((entry) => (entry as unknown[])[0]), ['route', 'read']);
  assert.deepEqual([own?.exit_code, own?.error, own?.files, await runsOf(run)], [0, 'It did not write route.txt.', undefined, 1]);
});

// A saved result counts only when it has exactly the files that the workflow names for its step.
for (const [name, files, spoil] of [
  ['with one file less', OUTPUTS, (own) => ({ ...own, files: own.files!.slice(1) })],
  ['with its files in another order', OUTPUTS, (own) => ({ ...own, files: own.files!.toReversed() })],
  ['with a file of another name', OUTPUTS, (own) => ({ ...own, files: own.files!.map((file, index) => (index === 0 ? { ...file, path: 'other.txt' } : file)) })],
  ['without files', OUTPUTS, ({ files: _, ...own }) => own],
  ['with files at a step that names none', '', (own) => ({ ...own, files: [{ path: 'route.txt', bytes: 0, sha256: createHash('sha256').digest('hex') }] })],
  ['with an error after exit code 0 at a step that names none', '', (own) => ({ ...own, error: 'It did not write route.txt.' })],
] as Array<[string, string, (own: OwnResultDetails) => object]>) {
  readers(`a saved result ${name} is no result: nothing follows it and the command waits for a person`, [], {
    cut: 'saved',
    steps: [command('route', files === '' ? COUNTED : `${COUNTED}; ${WRITE_OUTPUTS}`, files), command('read', 'true')],
    edge: failEdge('recover', 'route', 'read'),
  }, async (run) => {
    await run.cut();
    await run.kill();
    const [saved] = await savedEnds(run);
    const original = parseResult(saved?.result)?.own;
    assert.ok(original);
    const own = spoil(original) as { error: string | null };
    await writeFile(saved!.path, JSON.stringify({ ...saved!.result, status: own.error === null ? 'pass' : 'fail', own }));
    await run.pickUp();
    await heldCommand(run, /The step route has no result\./);
    assert.deepEqual([await saidOf(run), await runsOf(run)], [[], 1]);
  });
}

readers('a runner killed after keeping the files leaves them unreachable without a result', [], {
  cut: 'filesKept', steps: [command('route', `${COUNTED}; ${WRITE_OUTPUTS}`, OUTPUTS), command('read', COUNTED)],
}, async (run) => {
  await run.cut();
  const kept = await keptFiles(run);
  assert.equal(await readFile(join(kept, 'route.txt'), 'utf8'), 'moon');
  assert.deepEqual(await savedEnds(run), []);
  await run.kill();
  await run.pickUp();
  await heldCommand(run, /The step route has no result\./);
  assert.deepEqual([await saidOf(run), await runsOf(run)], [[], 1]);
});

for (const [what, fails, folders] of [['whose files cannot be kept', 'filesKept', 0], ['whose result cannot be written beside its kept files', 'writing', 1]] as const) {
  readers(`a command ${what} has no result: no edge is followed, nothing runs it again by itself, and a person can answer`, [], {
    fails, steps: [command('launch', `${COUNTED}; ${WRITE_OUTPUTS}`, OUTPUTS), command('read', `test ! -e "$SF_FILES/launch" && ${LEFT}`)], edge: failEdge('recover', 'launch', 'read'),
  }, async (run) => {
    const held = async (): Promise<void> => {
      await heldCommand(run, /^The step launch has no result\. Its result could not be saved\. What its command did is not known\./);
      assert.deepEqual([await runsOf(run), await savedEnds(run), (await keptFolders(run)).length], [1, [], folders]);
    };
    await held();
    await run.pickUp();
    await held();
    await answered(run, 'yes', 'I saw them.');
    await completed(run, ['launch', 'read']);
    assert.deepEqual([await leftOf(run, 'read'), await runsOf(run)], [[[{ step: 'launch', status: 'pass', answer: 'yes', summary: 'I saw them.', comments: [] }]], 1]);
  });
}

// The step read has not started: its mark is gone, and nobody can answer for it.
async function heldUnstarted(run: World, why: string): Promise<void> {
  await heldCommand(run, /^The step read did not start\. /);
  assert.equal((await run.stop()).message, `The step read did not start. ${why} Run sf retry to look again, or sf restart to begin with the first step.`);
  assert.deepEqual([await markOf(run), await runsOf(run)], [undefined, 0]);
  await assert.rejects(answered(run, 'yes'), { code: 'invalid_state' });
}
const fileFault = (path: string, step: string): string => `The file ${path} that the step ${step} left is missing or was changed.`;
const resultFault = (step: string): string => `The result of the step ${step}, which lists its files, is missing or was changed.`;

// What spoils the files between the two commands: an edit of the same size, a deletion, a link to a file
// with the same bytes, or the loss of the result that lists them.
for (const spoiled of ['edited', 'deleted', 'linked', 'unlisted'] as const) {
  readers(`a command does not start while a file for it is ${spoiled}: nobody can answer for it, and Retry starts it once the file is back`, [], {
    steps: [command('route', WRITE_OUTPUTS, OUTPUTS), ask('go'), command('read', `${COUNTED}; cat "$SF_FILES/route/route.txt"`)],
  }, async (run) => {
    await heldQuestion(run);
    const { resultRef } = Object.values((await run.checkpoint()).attempts)[0]!;
    const path = spoiled === 'unlisted' ? join(run.dir, resultRef!.path) : join(await keptFiles(run), 'route.txt');
    const bytes = await readFile(path);
    if (spoiled === 'linked') {
      await writeFile(join(run.dir, 'same'), bytes);
      await unlink(path);
      await symlink(join(run.dir, 'same'), path);
    } else {
      await (spoiled === 'deleted' ? unlink(path) : writeFile(path, spoiled === 'edited' ? 'mars' : '{}'));
    }
    await answered(run, 'yes');
    const why = spoiled === 'unlisted' ? resultFault('route') : fileFault('route.txt', 'route');
    await heldUnstarted(run, why);
    await run.retry();
    await heldUnstarted(run, why);
    assert.deepEqual((await run.events('own_step')).map(({ step }) => step), ['route', 'go']);
    await rm(path, { force: true });
    await writeFile(path, bytes);
    await run.retry();
    await completed(run, ['route', 'go', 'read']);
    assert.deepEqual([(await run.events('own_step')).at(-1)?.summary, await runsOf(run)], ['moon', 1]);
  });
}

readers('of several faults the first is told: a lost result before the files, and the files in the order of their step', [], {
  steps: [command('route', WRITE_OUTPUTS, OUTPUTS), command('chart', 'printf sea > "$SF_OUT/chart.txt"', ', files: [chart.txt]'), ask('go'), command('read', COUNTED)],
}, async (run) => {
  await heldQuestion(run);
  const [route, chart] = Object.values((await run.checkpoint()).attempts);
  const files = join(run.dir, 'iterations', '000', `own-files-${route!.adapterAttempt}`);
  const paths = [join(run.dir, chart!.resultRef!.path), join(files, 'route.txt'), join(files, 'art', 'cover.png')];
  const kept = await Promise.all(paths.map((path) => readFile(path)));
  for (const path of paths) await unlink(path);
  await answered(run, 'yes');
  for (const [index, why] of [resultFault('chart'), fileFault('route.txt', 'route'), fileFault('art/cover.png', 'route')].entries()) {
    await heldUnstarted(run, why);
    await writeFile(paths[index]!, kept[index]!);
    await run.retry();
  }
  await completed(run, ['route', 'chart', 'go', 'read']);
  assert.equal(await runsOf(run), 1);
});

// No folder can have the ID of the first step as its name.
const LONG_ID = `route-${'x'.repeat(250)}`;
readers('files that cannot be prepared for a command refuse its launch: nobody can answer for it, and Retry stops the same way', [], {
  steps: [command(LONG_ID, WRITE_OUTPUTS, OUTPUTS), command('read', COUNTED)],
}, async (run) => {
  const held = async (): Promise<void> => {
    assert.deepEqual(await run.stop(), { code: 'sandbox_unavailable', message: sandboxStopMessage('scratch_unsafe') });
    assert.deepEqual([await markOf(run), await runsOf(run), await run.events('own_step').then((events) => events.length)], [undefined, 0, 1]);
    await assert.rejects(answered(run, 'yes'), { code: 'invalid_state' });
  };
  await held();
  await run.retry();
  await held();
});

// ---------- Files that steps with skills left ----------

const skill = (id: string, more = ''): string => `{id: ${id}, action: skill, skills: [tdd]${more}}`;
const JUDGE = ', findings: fail';
interface Probe { tool: string; input: Record<string, string> }
const write = (path: string, content: string): Probe => ({ tool: 'Write', input: { file_path: `$SF_OUT/${path}`, content } });
const readInput = (path: string): Probe => ({ tool: 'Read', input: { file_path: `$SF_FILES/${path}` } });
// It finds nothing in the folder for the files of the step.
const LOOK: Probe = { tool: 'Glob', input: { pattern: '**', path: '$SF_OUT' } };
const LOOK_INPUTS: Probe = { tool: 'Glob', input: { pattern: '**', path: '$SF_FILES' } };
const WRITES = [LOOK, write('route.txt', 'moon'), write('art/cover.png', 'sky'), write('extra', 'thrown away')];
const probing = (answer: object, probes: Probe[] = WRITES): object => ({ ...answer, probes });
// A Retry of the factory that nobody checked when it came in.
const QUEUED_RETRY = { kind: 'retry', by_factory: true } as const;

// The calls of the sessions, without their answers, in order.
const callsOf = async (run: World) => (await probeLog(run.env)).filter(({ tool }) => tool !== 'StructuredOutput');
// The folder for its files that each session of a writer looked at first, and what it found there.
async function outsOf(run: World): Promise<string[]> {
  const looks = (await callsOf(run)).filter(({ tool, input }) => tool === 'Glob' && String(input.path).endsWith('/out'));
  assert.deepEqual(looks.map(({ decision, output }) => [decision, output]), looks.map(() => ['allow', '']), 'each session starts with an empty folder');
  const outs = looks.map(({ input }) => String(input.path));
  assert.equal(new Set(outs).size, outs.length, 'each session has a folder of its own');
  return outs;
}
// Nothing of the private folders is left on the machine.
const outsGone = async (run: World, count: number): Promise<void> => {
  const outs = await outsOf(run);
  assert.deepEqual([outs.length, outs.filter((out) => existsSync(dirname(out)))], [count, []]);
};
const filesTold = async (run: World): Promise<unknown[]> => (await run.events('own_step')).map(({ step, files }) => [step, files]);
const earlierIn = (prompt: string | undefined): Array<Record<string, unknown>> => JSON.parse(/<earlier_steps>\n(.*)\n<\/earlier_steps>/.exec(prompt!)![1]!);

// The saved result of a step's latest visit names the files that stand in the folder of its session.
async function manifestOf(run: World, step: string): Promise<{ session: string; bytes: string[] }> {
  const { attempts, results } = await run.checkpoint();
  const { resultRef, adapterAttempt } = attempts[results[step]!.attempt]!;
  const saved = parseResult(JSON.parse(await readFile(join(run.dir, resultRef!.path), 'utf8')));
  assert.equal(saved?.attempt, adapterAttempt);
  const bytes: string[] = [];
  for (const { path, bytes: size, sha256 } of saved?.own?.files ?? []) {
    const data = await readFile(join(run.dir, 'iterations', '000', `own-files-${adapterAttempt}`, path));
    assert.deepEqual([data.length, createHash('sha256').update(data).digest('hex')], [size, sha256]);
    bytes.push(data.toString('utf8'));
  }
  return { session: adapterAttempt!, bytes };
}

readers('a skill reads the files of a command, writes and edits its own, and hands them to a skill and a command', [
  probing(ANSWER, [LOOK, readInput('route/start.txt'), write('route.txt', 'the sun'), { tool: 'Edit', input: { file_path: '$SF_OUT/route.txt', old_string: 'the sun', new_string: 'moon' } }, write('art/cover.png', 'sky'), write('extra', 'thrown away')]),
  probing(ANSWER, [readInput('draw/route.txt'), readInput('draw/art/cover.png'), readInput('draw/extra'), readInput('route/start.txt')]),
], {
  steps: [
    command('route', 'printf north > "$SF_OUT/start.txt"', ', files: [start.txt]'), skill('draw', OUTPUTS), skill('tell'),
    command('read', 'test ! -e "$SF_FILES/draw/extra" && cat "$SF_FILES/draw/route.txt" "$SF_FILES/draw/art/cover.png"'),
  ],
}, async (run) => {
  await completed(run, ['route', 'draw', 'tell', 'read']);
  assert.deepEqual(await filesTold(run), [['route', [{ path: 'start.txt', bytes: 5 }]], ['draw', OUTPUT_NAMES], ['tell', undefined], ['read', undefined]]);
  assert.equal((await run.events('own_step')).at(-1)?.summary, 'moonsky');
  assert.deepEqual((await manifestOf(run, 'draw')).bytes, ['moon', 'sky']);
  const calls = await callsOf(run);
  assert.deepEqual(calls.map(({ decision }) => decision), calls.map(() => 'allow'));
  assert.deepEqual(calls.map(({ output }) => output.split(':')[0]), ['', 'north', 'written', 'edited', 'written', 'written', 'moon', 'sky', 'error', 'north']);
  await outsGone(run, 1);
  const [drawing, telling] = await run.prompts();
  const [out] = await outsOf(run);
  assert.ok(drawing!.includes('You read; you change nothing outside the folder for your files.'), drawing);
  assert.ok(drawing!.includes('Your tools are Read, Grep, Glob, Write and Edit; nothing else is available.'));
  assert.ok(drawing!.includes(`The folder for your files (SF_OUT) is ${out}. `));
  assert.ok(drawing!.includes('in this order: ["route.txt","art/cover.png"]'));
  assert.ok(drawing!.includes(`are in the folder ${join(dirname(out!), 'files')}, which you can only read`));
  assert.doesNotMatch(drawing!, /The files stay also when your answer asks for changes/);
  assert.deepEqual(earlierIn(drawing)[0]!.files, [{ path: 'start.txt', bytes: 5 }]);
  // A step that names no files gets the inputs and stays as it was in all else.
  assert.match(telling!, /You read; you change nothing\.\n/);
  assert.match(telling!, /Your tools are Read, Grep and Glob; nothing else is available\./);
  assert.match(telling!, /The files that the steps before this one left are in the folder \/\S+\/files, which you can only read/);
  assert.doesNotMatch(telling!, /SF_OUT/);
  assert.deepEqual(earlierIn(telling)[1]!.files, OUTPUT_NAMES);
  const [writer, reader] = (await reviewLog(run.env)).map(({ argv }) => (name: string) => {
    const at = argv.findIndex((arg) => arg === `--${name}` || arg.startsWith(`--${name}=`));
    return at === -1 ? undefined : argv[at]!.includes('=') ? argv[at]!.slice(name.length + 3) : argv[at + 1];
  });
  assert.deepEqual(['tools', 'permission-mode', 'setting-sources'].map((name) => writer!(name)), ['Read,Grep,Glob,Write,Edit', 'dontAsk', '']);
  assert.deepEqual(['tools', 'permission-mode', 'setting-sources', 'allowedTools'].map((name) => reader!(name)), ['Read,Grep,Glob', 'auto', 'project', undefined]);
  assert.equal(writer!('allowedTools'), `Read,Grep,Glob,StructuredOutput,Write(/${out}/**),Edit(/${out}/**)`);
  const [denied, deniedReader] = [writer!, reader!].map((option) => option('disallowedTools')!.split(','));
  for (const tool of ['Bash', 'NotebookEdit', 'WebFetch', 'WebSearch', 'Task', 'Agent', 'mcp__*']) {
    assert.ok(denied!.includes(tool) && deniedReader!.includes(tool), tool);
  }
  assert.deepEqual(['Write', 'Edit'].map((tool) => [denied!.includes(tool), deniedReader!.includes(tool)]), [[false, true], [false, true]]);
});

readers('the guard of a writer refuses every place outside its folder', [
  probing(ANSWER, [
    ...['README.md', `.software-factory/${TICKET}.md`, '$SF_FILES/route/route.txt', '$SF_FILES/new', '$SF_OUT/../new', '$SF_OUT/../files/new', '$SF_OUT', '$SF_OUT/../../new', `../../../jobs/${APP}/${TICKET}/job.json`]
      .flatMap((path): Probe[] => [{ tool: 'Write', input: { file_path: path, content: 'wrong' } }, { tool: 'Edit', input: { file_path: path, old_string: 'a', new_string: 'wrong' } }]),
    ...WRITES,
  ]),
], { steps: [command('route', WRITE_OUTPUTS, OUTPUTS), skill('draw', OUTPUTS), command('read', 'cat "$SF_FILES/route/route.txt"; git status --porcelain')] }, async (run) => {
  await completed(run, ['route', 'draw', 'read']);
  const calls = await callsOf(run);
  const refused = calls.slice(0, 18);
  assert.deepEqual(refused.map(({ decision }) => decision), refused.map(() => 'deny'));
  for (const { output } of refused) {
    assert.match(output, /is outside the folder for this step's files, \/\S+\/out\.$/);
  }
  assert.deepEqual(calls.slice(18).map(({ decision }) => decision), WRITES.map(() => 'allow'));
  assert.equal((await run.events('own_step')).at(-1)?.summary, 'moon');
});

// The step judge names the file notes.md, and the writer that it sends back gets it.
const NOTES = [LOOK, write('notes.md', 'redraw')];
for (const cut of [undefined, 'judged'] as const) {
  readers(cut === undefined ? 'the files of a judgement stay and go to the step that it sends the work back to' : 'a pickup follows a saved judgement once, with the same files', [
    probing(ANSWER), probing(JUDGED, [...NOTES, readInput('draw/route.txt')]), probing(ANSWER, [readInput('judge/notes.md'), ...WRITES]), probing(GOOD, NOTES),
  ], { ...(cut === undefined ? {} : { cut }), steps: [skill('draw', OUTPUTS), skill('judge', `${JUDGE}, files: [notes.md]`)], edge: failEdge('revise', 'judge', 'draw', ', cap: 1') }, async (run) => {
    let judged: string | undefined;
    if (cut !== undefined) {
      await run.cut();
      judged = (await savedEnds(run)).find(({ result }) => result.step_id === 'judge')?.path;
      await run.kill();
      assert.deepEqual([(await run.prompts()).length, await toldOf(run)], [2, ['draw']]);
      await run.pickUp();
    }
    await completed(run, ['draw', 'judge', 'draw', 'judge']);
    const notes = [{ path: 'notes.md', bytes: 6 }];
    assert.deepEqual(await filesTold(run), [['draw', OUTPUT_NAMES], ['judge', notes], ['draw', OUTPUT_NAMES], ['judge', notes]]);
    const [judgement] = await judgementsOf(run);
    assert.deepEqual([judgement!.changes_requested, judgement!.files], [1, notes]);
    if (judged !== undefined) {
      const { attempt, own } = parseResult(JSON.parse(await readFile(judged, 'utf8')))!;
      assert.deepEqual([judgement!.attempt, own?.changes_requested, own?.files?.map(({ path }) => path)], [attempt, 1, ['notes.md']]);
    }
    const prompts = await run.prompts();
    assert.equal(prompts.length, 4);
    assert.match(prompts[1]!, /The files stay also when your answer asks for changes, for the user and for the steps after this one\./);
    const judge = earlierIn(prompts[2]).find(({ step }) => step === 'judge');
    assert.deepEqual([judge?.status, judge?.files], ['fail', notes]);
    const redraw = (await callsOf(run)).find(({ input }) => String(input.file_path).endsWith('/judge/notes.md') && !String(input.file_path).includes('/out/'));
    assert.equal(redraw?.output, 'redraw');
    assert.equal((await run.checkpoint()).counters.edgeUses[0], 1);
    await outsGone(run, 4);
  });
}

for (const [what, answer] of [['a pass', ANSWER], ['a judgement', JUDGED]] as const) {
  const judge = answer === JUDGED ? JUDGE : '';
  for (const [name, probes, why] of [
    ['a missing file', [LOOK, write('route.txt', 'moon')], 'It did not write art/cover.png.'],
    ['a folder in the place of a file', [LOOK, write('route.txt/moon', 'moon'), write('art/cover.png', 'sky')], 'route.txt is no plain file.'],
  ] as const) {
    readers(`${name} beside ${what} fails the step as every session that fails, and Retry starts with an empty folder`, [probing(answer, [...probes]), probing(GOOD)], { steps: [skill('draw', `${judge}${OUTPUTS}`)] }, async (run) => {
      assert.deepEqual(await run.stop(), { code: 'own_step_failed', message: `The step draw failed. ${why} Run sf retry to run it again.` });
      const [event] = await run.events('own_step');
      assert.deepEqual([event!.error, event!.files, event!.changes_requested, await keptFolders(run), await marksOf(run)], [why, undefined, undefined, [], [false]]);
      await run.retry();
      await completed(run, ['draw', 'draw']);
      assert.deepEqual((await manifestOf(run, 'draw')).bytes, ['moon', 'sky']);
      await outsGone(run, 2);
    });
  }
}

readers('a missing file of a judgement leads on as a failure, and the next step gets no files', [probing(JUDGED, [LOOK]), probing(ANSWER, [LOOK_INPUTS])], {
  steps: [skill('draw', `${JUDGE}${OUTPUTS}`), skill('tell')], edge: failEdge('on', 'draw', 'tell'),
}, async (run) => {
  await completed(run, ['draw', 'tell']);
  assert.deepEqual((await callsOf(run)).at(-1)?.output, '');
  const [draw] = earlierIn((await run.prompts())[1]);
  assert.deepEqual([draw!.status, draw!.error, draw!.files], ['fail', 'It did not write route.txt.', undefined]);
});

readers('the sentence of a missing file of a skill shows no credential of its name', [ANSWER], { steps: [skill('draw', ', files: ["API_TOKEN=abc123"]')] }, async (run) => {
  assert.match((await run.stop()).message, /^The step draw failed\. It did not write API_TOKEN=\[redacted\]/);
  assert.doesNotMatch(JSON.stringify([await run.checkpoint(), await saidOf(run)]), /abc123/);
});

// Each wrote its files and gave no answer that counts.
for (const [name, answer] of [['an answer of another form', { output: { summary: 7 } }], ['no answer', { noOutput: true }], ['a failed session', FAIL]] as const) {
  readers(`${name} keeps no files, and Retry starts with an empty folder`, [probing(answer), probing(ANSWER)], { steps: [skill('draw', OUTPUTS)] }, async (run) => {
    assert.match((await run.stop()).message, /^The step draw failed\. /);
    assert.deepEqual([await keptFolders(run), await filesTold(run)], [[], [['draw', undefined]]]);
    await run.retry();
    await completed(run, ['draw', 'draw']);
    await outsGone(run, 2);
  });
}

readers('a usage limit at a writer keeps no files, and Resume starts with an empty folder', [probing(LIMIT), probing(ANSWER)], { steps: [skill('draw', OUTPUTS)] }, async (run) => {
  await run.state('waiting_limit');
  assert.deepEqual([await keptFolders(run), (await savedEnds(run)).map(({ result }) => result.own.files)], [[], [undefined]]);
  await run.resume();
  await completed(run, ['draw']);
  assert.deepEqual((await manifestOf(run, 'draw')).bytes, ['moon', 'sky']);
  await outsGone(run, 2);
});

readers('an expired sign-in at a writer keeps no files, and Retry starts with an empty folder', [probing(SIGN_IN), probing(ANSWER)], { signIn: true, steps: [skill('draw', OUTPUTS)] }, async (run) => {
  assert.equal((await run.stop()).code, 'workflow_auth_refresh_required');
  assert.deepEqual([await keptFolders(run), (await savedEnds(run)).map(({ result }) => result.own.files)], [[], [undefined]]);
  await run.retry();
  await completed(run, ['draw']);
  assert.deepEqual((await manifestOf(run, 'draw')).bytes, ['moon', 'sky']);
  await outsGone(run, 2);
});

for (const [end, answer, judge] of [['Pause', ANSWER, ''], ['Pause', JUDGED, JUDGE], ['Abort', ANSWER, '']] as const) {
  readers(`${end} after ${judge === '' ? 'a writer' : 'a judging writer'} wrote its files keeps none of them`, [{ ...probing(answer), probedFile: 'probed' }, probing(GOOD)], { steps: [skill('draw', `${judge}${OUTPUTS}`)] }, async (run) => {
    await eventually(() => existsSync(join(run.env.home, 'probed')), Boolean);
    const [out] = await outsOf(run);
    assert.equal(await readFile(join(out!, 'route.txt'), 'utf8'), 'moon');
    await (end === 'Pause' ? run.pause() : run.execution.abort(APP, TICKET, true));
    assert.deepEqual([await keptFolders(run), (await filesTold(run)).filter((entry) => (entry as unknown[])[1] !== undefined), await marksOf(run)], [[], [], [false]]);
    await outsGone(run, 1);
    if (end === 'Pause') {
      await run.resume();
      await completed(run, ['draw']);
      assert.deepEqual((await manifestOf(run, 'draw')).bytes, ['moon', 'sky']);
      await outsGone(run, 2);
    }
  });
}

// The session of the step read has not started. Its mark is gone and nothing is told of it, and the
// factory leaves the stop to a person.
async function skillUnstarted(run: World, why: string, sessions = 0): Promise<void> {
  const job = await run.state('needs_human');
  assert.deepEqual(job.error, { code: 'own_step_failed', message: `The step read did not start. ${why} Run sf retry to look again, or sf restart to begin with the first step.` });
  assert.deepEqual([retryCommand(job, new Date()), await markOf(run)], [undefined, undefined]);
  await leftToAPerson(run, job, sessions);
}

for (const spoiled of ['edited', 'deleted', 'linked', 'unlisted'] as const) {
  // The retry comes from a person, or it is one of the factory's that was queued when the stop came.
  const byFactory = spoiled === 'deleted';
  readers(`a skill does not start while a file for it is ${spoiled}, and ${byFactory ? 'a queued Retry of the factory' : 'Retry'} starts it once the file is back`, [probing(ANSWER, [readInput('route/route.txt')])], {
    steps: [command('route', WRITE_OUTPUTS, OUTPUTS), ask('go'), skill('read')], edge: failEdge('never', 'read', 'route', ', cap: 1'),
  }, async (run) => {
    await heldQuestion(run);
    const { resultRef } = Object.values((await run.checkpoint()).attempts)[0]!;
    const path = spoiled === 'unlisted' ? join(run.dir, resultRef!.path) : join(await keptFiles(run), 'route.txt');
    const bytes = await readFile(path);
    if (spoiled === 'linked') {
      await writeFile(join(run.dir, 'same'), bytes);
      await unlink(path);
      await symlink(join(run.dir, 'same'), path);
    } else {
      await (spoiled === 'deleted' ? unlink(path) : writeFile(path, spoiled === 'edited' ? 'mars' : '{}'));
    }
    await answered(run, 'yes');
    const why = spoiled === 'unlisted' ? resultFault('route') : fileFault('route.txt', 'route');
    await skillUnstarted(run, why);
    await run.retry();
    await skillUnstarted(run, why);
    assert.deepEqual([await toldOf(run), (await run.checkpoint()).counters.edgeUses], [['route', 'go'], {}], 'no edge is taken and nothing is told of it');
    await rm(path, { force: true });
    await writeFile(path, bytes);
    await (byFactory ? run.send(QUEUED_RETRY) : run.retry());
    await completed(run, ['route', 'go', 'read']);
    assert.equal((await callsOf(run))[0]?.output, 'moon');
  });
}

readers('a judgement that lost its result keeps the next step from starting', [probing(JUDGED), probing(ANSWER, [readInput('draw/route.txt')])], {
  steps: [skill('draw', `${JUDGE}${OUTPUTS}`), ask('go'), skill('read', ', files: [notes.md]')], edge: failEdge('on', 'draw', 'go'),
}, async (run) => {
  await heldQuestion(run);
  await unlink(join(run.dir, Object.values((await run.checkpoint()).attempts)[0]!.resultRef!.path));
  await answered(run, 'yes');
  await skillUnstarted(run, resultFault('draw'), 1);
});

readers('the reason why a skill did not start shows no credential of a file\'s name', [], {
  steps: [command('route', 'printf moon > "$SF_OUT/API_TOKEN=abc123"', ', files: ["API_TOKEN=abc123"]'), ask('go'), skill('read')],
}, async (run) => {
  await heldQuestion(run);
  await unlink(join(await keptFiles(run), 'API_TOKEN=abc123'));
  await answered(run, 'yes');
  const { message } = await run.stop();
  assert.match(message, /^The step read did not start\. The file API_TOKEN=\[redacted\]/);
  assert.doesNotMatch(message, /abc123/);
});

readers('a sandbox that refuses a writer starts no session, and Retry runs it', [probing(ANSWER)], { refusing: '', steps: [skill('draw', OUTPUTS)] }, async (run) => {
  assert.deepEqual(await run.stop(), { code: 'sandbox_unavailable', message: sandboxStopMessage('startup_failed') });
  assert.deepEqual([await markOf(run), await run.prompts(), await savedEnds(run), await run.events('own_step')], [undefined, [], [], []]);
  await unlink(join(run.env.home, 'refuse'));
  await run.retry();
  await completed(run, ['draw']);
  assert.deepEqual((await manifestOf(run, 'draw')).bytes, ['moon', 'sky']);
});

readers('files that cannot be prepared for a skill refuse its launch as a sandbox that does not start', [], { steps: [command(LONG_ID, WRITE_OUTPUTS, OUTPUTS), skill('read')] }, async (run) => {
  assert.deepEqual(await run.stop(), { code: 'sandbox_unavailable', message: sandboxStopMessage('scratch_unsafe') });
  assert.deepEqual([await markOf(run), await run.prompts(), (await run.events('own_step')).length], [undefined, [], 1]);
});

for (const [cut, folders] of [['filesKept', 2], ['writing', 2]] as const) {
  readers(`a runner killed at the point ${cut} has no result of its writer, and a pickup runs it with an empty folder`, [probing(ANSWER), probing(ANSWER, [LOOK, write('route.txt', 'mars'), write('art/cover.png', 'sea')]), probing(ANSWER, [readInput('draw/route.txt')])], {
    cut, steps: [skill('draw', OUTPUTS), skill('tell')],
  }, async (run) => {
    await run.cut();
    const [first] = await keptFolders(run);
    assert.deepEqual([await savedEnds(run), await toldOf(run)], [[], []]);
    await run.kill();
    await run.pickUp();
    await completed(run, ['draw', 'tell']);
    const { session, bytes } = await manifestOf(run, 'draw');
    assert.deepEqual([bytes, (await keptFolders(run)).length, (await callsOf(run)).at(-1)?.output, (await run.prompts()).length], [['mars', 'sea'], folders, 'mars', 3]);
    assert.notEqual(first, `own-files-${session}`);
    assert.deepEqual(await filesTold(run), [['draw', OUTPUT_NAMES], ['tell', undefined]]);
    assert.equal((await outsOf(run)).length, 2);
  });
}

for (const cut of ['saved', 'told', 'bound'] as const) {
  readers(`a runner killed at the point ${cut} has the answer of its writer, and a pickup follows it once with its files`, [probing(ANSWER), probing(ANSWER, [readInput('draw/route.txt')])], { cut, steps: [skill('draw', OUTPUTS), skill('tell')] }, async (run) => {
    await run.cut();
    const [saved] = await savedEnds(run);
    await run.kill();
    await run.pickUp();
    await completed(run, ['draw', 'tell']);
    assert.equal((await manifestOf(run, 'draw')).session, saved!.result.attempt);
    assert.deepEqual([(await run.prompts()).length, (await callsOf(run)).at(-1)?.output, await filesTold(run)], [2, 'moon', [['draw', OUTPUT_NAMES], ['tell', undefined]]]);
  });
}

for (const [answer, judge] of [[ANSWER, ''], [JUDGED, JUDGE]] as const) {
  const kind = judge === '' ? 'a pass' : 'a judgement';
  for (const fails of ['filesKept', 'writing'] as const) {
    readers(`${kind} whose ${fails === 'writing' ? 'result' : 'files'} cannot be kept is not recorded, and Retry starts with an empty folder`, [probing(answer), probing(GOOD)], { fails, steps: [skill('draw', `${judge}${OUTPUTS}`)] }, async (run) => {
      assert.deepEqual(await run.stop(), { code: 'own_step_failed', message: 'The step draw failed. Its result could not be recorded. Run sf retry to run it again.' });
      const [event] = await run.events('own_step');
      assert.deepEqual([event!.attempt, event!.files, event!.changes_requested, await savedEnds(run), await marksOf(run)], [null, undefined, undefined, [], [false]]);
      await run.retry();
      await completed(run, ['draw', 'draw']);
      assert.deepEqual((await manifestOf(run, 'draw')).bytes, ['moon', 'sky']);
      await outsGone(run, 2);
    });
  }

  // What stands where the answer was saved. After its event it may not be gone either.
  type Spoil = (own: OwnResultDetails) => object | string | undefined;
  const unreadable: Spoil = () => '{';
  const misfit: Spoil = (own) => ({ ...own, files: own.files!.slice(1) });
  const bare: Spoil = ({ files: _, ...own }) => own;
  const gone: Spoil = () => undefined;
  for (const [cut, name, spoil] of [
    ['saved', 'unreadable', unreadable], ['saved', 'saved with one file less', misfit], ['saved', 'saved without files', bare],
    ['told', 'unreadable', unreadable], ['told', 'saved with one file less', misfit], ['told', 'gone', gone],
    ['bound', 'unreadable', unreadable], ['bound', 'saved with one file less', misfit], ['bound', 'gone', gone],
    ['settled', 'unreadable', unreadable], ['settled', 'saved with one file less', misfit], ['settled', 'gone', gone],
    ['decided', 'unreadable', unreadable], ['decided', 'saved with one file less', misfit], ['decided', 'gone', gone],
  ] as const) {
    readers(`the answer of ${kind} that is ${name} at the point ${cut} stops the job, without a session and without an edge`, [probing(answer)], {
      cut, steps: [skill('draw', `${judge}${OUTPUTS}`), skill('tell')], edge: failEdge('again', 'draw', 'tell'),
    }, async (run) => {
      await run.cut();
      await run.kill();
      const [saved] = await savedEnds(run);
      const told = await toldOf(run);
      const own = spoil(parseResult(saved!.result)!.own!);
      await (own === undefined ? unlink(saved!.path) : writeFile(saved!.path, typeof own === 'string' ? own : JSON.stringify({ ...saved!.result, own })));
      await run.pickUp();
      assert.deepEqual(await run.stop(), { code: 'workflow_recovery_invalid', message: 'Workflow recovery data is missing or invalid.' });
      assert.deepEqual([(await run.prompts()).length, await toldOf(run), (await run.checkpoint()).counters.edgeUses], [1, told, {}]);
    });
  }
}

// A session's saved details without what only a pass or a judgement has.
const plainEnd = ({ own }: ReviewResult): OwnResultDetails => {
  const { files: _files, changes_requested: _changes, ...plain } = own!;
  return plain;
};
const A_JUDGEMENT = 'a judgement';
// Another end in the place of a session's answer. Each reads as a result, but no session of the step
// ends so: only one of a step with findings: fail judges.
const SUBSTITUTES: Record<string, (saved: ReviewResult) => Partial<ReviewResult>> = {
  [A_JUDGEMENT]: ({ own }) => ({ status: 'fail', own: { ...own!, error: 'It asks for 1 change.', changes_requested: 1 } }),
  'a person\'s answer': (saved) => ({ own: { ...plainEnd(saved), answer: saved.status === 'pass' ? 'yes' : 'no' } }),
  'the end of a command': (saved) => ({ own: { ...plainEnd(saved), exit_code: saved.status === 'pass' ? 0 : 3 } }),
  'a command without an exit code': (saved) => ({ status: 'fail', findings: [], own: { ...plainEnd(saved), error: 'It was cut off.', exit_code: null, routable: false } }),
  'an answer that nothing may follow': (saved) => { const { files: _files, ...own } = saved.own!; return { own: { ...own, routable: false } }; },
};
for (const [kind, answer, more] of [['a pass', ANSWER, `, findings: comments${OUTPUTS}`], [A_JUDGEMENT, JUDGED, `${JUDGE}${OUTPUTS}`], ['a pass without files', ANSWER, '']] as const) {
  const names = Object.keys(SUBSTITUTES).filter((name) => name !== kind);
  // A binding takes no result that nothing may follow.
  const bindable = names.filter((name) => [A_JUDGEMENT, 'a person\'s answer', 'the end of a command'].includes(name));
  for (const [cut, name] of [...names.map((each) => ['saved', each] as const), ...bindable.map((each) => ['bound', each] as const)]) {
    readers(`${name} in the place of ${kind} at the point ${cut} stops the job, without a session and without an edge`, [probing(answer)], {
      cut, steps: [skill('draw', more), skill('tell')], edge: failEdge('again', 'draw', 'tell'),
    }, async (run) => {
      await run.cut();
      await run.kill();
      const [saved] = await savedEnds(run);
      const told = await toldOf(run);
      const was = parseResult(saved!.result)!;
      const text = JSON.stringify({ ...was, ...SUBSTITUTES[name]!(was) });
      assert.ok(parseResult(JSON.parse(text)), 'it reads as a result');
      await writeFile(saved!.path, text);
      if (cut === 'bound') {
        // The binding names these very bytes, so only their form is wrong.
        const checkpoint = await run.checkpoint();
        const attempt = checkpoint.attempts[checkpoint.position.attempt!]!;
        attempt.resultRef = { ...attempt.resultRef!, sha256: createHash('sha256').update(text).digest('hex') };
        delete attempt.judged;
        if (name === A_JUDGEMENT) {
          attempt.judged = true;
        }
        await writeFile(join(run.dir, CHECKPOINT_FILE),JSON.stringify(parseCheckpoint(checkpoint)));
      }
      await run.pickUp();
      assert.deepEqual(await run.stop(), { code: 'workflow_recovery_invalid', message: 'Workflow recovery data is missing or invalid.' });
      assert.deepEqual([(await run.prompts()).length, await toldOf(run), (await run.checkpoint()).counters.edgeUses], [1, told, {}]);
    });
  }
}

// A step that names no files is held to the same.
for (const cut of ['saved', 'told', 'bound', 'settled', 'decided'] as const) {
  readers(`the unreadable answer of a step without files at the point ${cut} stops the job, without a session and without an edge`, [ANSWER], { cut }, async (run) => {
    await run.cut();
    await run.kill();
    const [saved] = await savedEnds(run);
    const told = await toldOf(run);
    await writeFile(saved!.path, '{');
    await run.pickUp();
    assert.equal((await run.stop()).code, 'workflow_recovery_invalid');
    assert.deepEqual([(await run.prompts()).length, await toldOf(run)], [1, told]);
  });
}

readers('a revisit of a writer that fails cannot hand on the files of the earlier pass', [probing(ANSWER), probing(FAIL), probing(ANSWER, [LOOK_INPUTS])], {
  steps: [skill('draw', OUTPUTS), command('again', 'test -f "$SF_FILES/draw/route.txt" && exit 3; exit 4'), skill('read')],
  edge: `${failEdge('back', 'again', 'draw', ', cap: 1')}, ${failEdge('forward', 'draw', 'read')}`,
}, async (run) => {
  await completed(run, ['draw', 'again', 'draw', 'read']);
  assert.deepEqual(await codesOf(run), [['draw', undefined], ['again', 3], ['draw', undefined], ['read', undefined]]);
  assert.deepEqual(await filesTold(run), [['draw', OUTPUT_NAMES], ['again', undefined], ['draw', undefined], ['read', undefined]]);
  assert.equal((await callsOf(run)).at(-1)?.output, '');
  const draw = earlierIn((await run.prompts()).at(-1)).find(({ step }) => step === 'draw');
  assert.deepEqual([draw?.status, draw?.files], ['fail', undefined]);
  assert.ok(await keptFiles(run), 'the history keeps the old files');
});

// The names of 16 such steps are longer than the list of the earlier steps may be.
const LONG_NAMES = Array.from({ length: 20 }, (_, index) => `${index + 10}-${'n'.repeat(180)}`);
const MANY = Array.from({ length: 16 }, (_, index) => `s${index}`);
readers('a skill opens the copy of a file whose step was left out of the list for room', [probing(ANSWER, [readInput(`s0/${LONG_NAMES[0]}`)])], {
  steps: [...MANY.map((id) => command(id, `cd "$SF_OUT"; for at in $(seq 10 29); do printf ${id} > "$at-${'n'.repeat(180)}"; done`, `, files: [${LONG_NAMES.join(', ')}]`)), skill('read')],
}, async (run) => {
  await completed(run, [...MANY, 'read']);
  const [prompt] = await run.prompts();
  const listed = earlierIn(prompt).map(({ step }) => step);
  assert.deepEqual([listed.includes('s0'), listed.includes('s15')], [false, true]);
  assert.match(prompt!, /An entry can be left out there for room, but its files are in the folder all the same\./);
  assert.equal((await callsOf(run))[0]?.output, 's0');
});

// Written as such a template has it.
readers('a Task runs a template of commands that it names', [], { template: true, whole: `bindings:
  executors: {sh: {kind: command, handler: command}}
  actions: {run: {executor: sh, handler: run}}
  commands: {go: {shell: ${JSON.stringify(COUNTED)}}}
flow: {id: mission, kind: sequential, children: [{id: launch, executor: sh, action: run, command: go, lock: null, ports: []}]}` }, async (run) => {
  await completed(run, ['launch']);
  assert.deepEqual([await codesOf(run), await runsOf(run)], [[['launch', 0]], 1]);
});

// Codex reads a step. What the fake tells of its usage by itself is TOLD, which counts as 1,100 tokens.
const codex = (id: string, more = '', skills = 'code-review'): string => `{id: ${id}, executor: codex, action: skill, skills: [${skills}]${more}}`;
const TOLD = { input: 1000, cached_input: 200, output: 100 };
const FINDS = { output: ANSWER.output };
const FINDS_GOOD = { output: GOOD.output };
const ASKS_CHANGE = { output: JUDGED.output };
const codexReadings = async (run: World) => (existsSync(join(run.env.home, 'fake-codex.log')) ? codexLog(run.env) : []);
const usageOf = async (run: World) => (await run.checkpoint()).usage;
// What the events and the results of the job say of Codex, in order.
const codexToldOf = async (run: World): Promise<unknown[]> => (await run.events('own_step')).map(({ step, executor, tokens }) => [step, executor, tokens]);
const metricsIn = async (run: World) => (await savedEnds(run)).map(({ result }) => result.metrics as Record<string, unknown>);
const CLAUDE_TOOLS = 'Your tools are Read, Grep and Glob; nothing else is available.';
const offline = (worktree: string): string[] => [
  'approval_policy="never"', 'web_search="disabled"', 'features.apps=false', 'features.plugins=false', 'features.skill_mcp_dependency_install=false', 'features.multi_agent=false', 'features.multi_agent_v2=false',
  'project_root_markers=[]', `projects={"${worktree}"={trust_level="untrusted"}}`,
].flatMap((setting) => ['-c', setting]);

readers('Codex reads a step of a workflow of its own: the inputs of Claude\'s reader, its own tools sentence, nothing to write and no network', [ANSWER], {
  codex: [FINDS], quote: CLAUDE_TOOLS,
  steps: [command('route', 'printf north > "$SF_OUT/start.txt"', ', files: [start.txt]'), codex('look', '', 'grilling'), skill('tell')],
}, async (run, started) => {
  await completed(run, ['route', 'look', 'tell']);
  const [reading, ...more] = await codexReadings(run);
  assert.deepEqual([more, reading!.cwd], [[], started.worktree]);
  const lines = reading!.prompt.split('\n');
  assert.equal(lines[1], "The current directory is the job's worktree. You work read-only and have no network: you may run read-only commands (`rg`, `git log`, `git show`, reading files) in this directory and in the folder of the earlier files named below. Read nothing else, and no credentials (`.env*` files, keys, `~/.ssh`, `~/.config`).");
  // The Task and the skill keep the sentence that they quote.
  assert.equal(lines.filter((line) => line.includes(CLAUDE_TOOLS)).length, 2);
  assert.ok(reading!.prompt.includes('<skill name="grilling">') && reading!.prompt.includes(`# S-1: ${FIRST_TITLE}`), reading!.prompt);
  assert.match(reading!.prompt, /Where the method says to run a command or to read a diff, read the files instead\./);
  assert.deepEqual(earlierIn(reading!.prompt).map(({ step, files }) => [step, files]), [['route', [{ path: 'start.txt', bytes: 5 }]]]);
  assert.deepEqual(reading!.images.map(({ sha256 }) => sha256), [createHash('sha256').update(await readFile(join(run.repo, '.software-factory', TICKET, '1.png'))).digest('hex')]);
  const inputs = /are in the folder (\/\S+\/files), which you can only read/.exec(reading!.prompt)![1]!;
  assert.ok(reading!.env.includes('SF_FILES') && !reading!.env.includes('SF_OUT'), reading!.env.join(' '));
  // The sandbox around the session: the inputs and the worktree to read, and the state folder hidden.
  const [listing, session] = (await bwrapLog(run.env)).filter((each) => each.argv.includes(inputs));
  const { argv } = session!;
  // Codex lists its MCP servers in the same sandbox, which has no network then.
  const mountsAlone = (words: string[]): string[] => words.slice(0, words.indexOf('--'));
  assert.deepEqual(mountsAlone(listing!.argv), ['--unshare-net', ...mountsAlone(argv)]);
  const mounted = (path: string): string[] => argv.flatMap((word, at) => (word === path && argv[at - 1] === path ? [argv[at - 2]!] : []));
  assert.deepEqual([[...new Set(mounted(inputs))], [...new Set(mounted(started.worktree))]], [['--ro-bind'], ['--ro-bind']]);
  assert.ok(argv.some((word, at) => word === '--tmpfs' && argv[at + 1] === run.env.state), argv.join(' '));
  // Of the job's own folder it gets the private scratch with its config, and its picture to read.
  const picture = join(run.dir, 'attachments', '1.png');
  const scratch = join(scratchRoot(run.dir), scratchKey('last_review', 'look'));
  assert.deepEqual([...new Set(argv.filter((word) => word.startsWith(run.dir)))].toSorted(), [scratch, join(scratch, 'config', 'config.toml'), picture].toSorted());
  assert.deepEqual([...new Set(mounted(picture))], ['--ro-bind']);
  const settings = ['--ignore-rules', ...offline(started.worktree)];
  assert.deepEqual(reading!.argv.slice(0, 4 + settings.length), ['exec', ...settings, '--ephemeral', '--sandbox', 'read-only']);
  assert.equal(reading!.argv.some((arg) => arg.includes('mcp_servers')), false);
  // The step after it gets its answer. Codex told tokens and no dollars.
  assert.equal(earlierIn((await run.prompts())[0]).at(-1)?.summary, SUMMARY);
  assert.deepEqual(await codexToldOf(run), [['route', undefined, undefined], ['look', 'codex', TOLD], ['tell', undefined, undefined]]);
  const [, look] = await savedEnds(run);
  assert.deepEqual([look!.result.status, look!.result.own.error], ['pass', null]);
  const metrics = look!.result.metrics as Record<string, unknown>;
  assert.deepEqual([metrics.executor, metrics.cost_usd, metrics.tokens], ['codex', null, TOLD]);
  assert.deepEqual(await usageOf(run), { claude_usd: { total: 0.02, complete: true }, codex_tokens: { total: 1100, complete: true } });
  assert.equal(existsSync(dirname(inputs)), false, 'the private folder is gone');
});

// The model and the effort that Codex got, and those that the result records.
const chosenOf = async (run: World): Promise<unknown[]> => {
  const metrics = await metricsIn(run);
  return (await codexReadings(run)).map(({ argv }, index) => {
    const effort = argv.find((arg) => arg.startsWith('model_reasoning_effort='))?.slice('model_reasoning_effort='.length);
    return [argv.includes('--model') ? argv[argv.indexOf('--model') + 1] : undefined, effort, metrics[index]!.model, metrics[index]!.effort];
  });
};
const OWN_CONFIG = 'model = "config-model"\nmodel_reasoning_effort = "low"\n';
readers('a Codex step without a model or an effort takes the factory\'s Codex settings before those of Codex\'s own config, and one with them its own', [], {
  codex: [FINDS, FINDS], config: OWN_CONFIG, extra: { SF_CODEX_MODEL: 'factory-model', SF_CODEX_EFFORT: 'high' }, steps: [codex('look'), codex('again', ', model: step-model, effort: medium')],
}, async (run) => {
  await completed(run, ['look', 'again']);
  assert.deepEqual(await chosenOf(run), [['factory-model', 'high', 'factory-model', 'high'], ['step-model', 'medium', 'step-model', 'medium']]);
});
readers('what only Codex\'s own config names goes to the record, not to its command line', [], { codex: [FINDS], config: OWN_CONFIG, steps: [codex('look')] }, async (run) => {
  await completed(run, ['look']);
  assert.deepEqual(await chosenOf(run), [[undefined, undefined, 'config-model', 'low']]);
});

readers('each MCP server that Codex names is switched off by its name', [], { codex: [FINDS], servers: `echo '[{"name":"docs"},{"name":"my \\"wiki\\""}]'`, steps: [codex('look')] }, async (run) => {
  await completed(run, ['look']);
  const [reading] = await codexReadings(run);
  assert.ok(reading!.argv.includes('mcp_servers={"docs"={enabled=false},"my \\"wiki\\""={enabled=false}}'), reading!.argv.join(' '));
  assert.match(await readFile(join(run.env.home, 'mcp.log'), 'utf8'), /^mcp list --json /);
});

// Codex's own config, with and without one at the start, and the project's get a server after the list.
const LATE = '[mcp_servers.late]\nurl = "https://late.example"\n';
for (const [how, config, change] of [
  ['grows', OWN_CONFIG, `printf '${LATE.replaceAll('\n', '\\n')}' >> "$HOME/.codex/config.toml"`],
  ['is replaced', OWN_CONFIG, `printf '${LATE.replaceAll('\n', '\\n')}' > "$HOME/new.toml"; mv "$HOME/new.toml" "$HOME/.codex/config.toml"`],
  ['comes', undefined, `mkdir -p "$HOME/.codex"; printf '${LATE.replaceAll('\n', '\\n')}' > "$HOME/.codex/config.toml"`],
] as const) {
  readers(`a config of Codex that ${how} between the list of its MCP servers and the session changes nothing for the session`, [], {
    codex: [FINDS], ...(config === undefined ? {} : { config }), servers: `${change}; echo '[{"name":"docs"}]'`, steps: [codex('look')],
  }, async (run, started) => {
    await completed(run, ['look']);
    assert.ok((await readFile(join(run.env.home, '.codex', 'config.toml'), 'utf8')).endsWith(LATE), 'the config has the late server');
    const instructions = ['AGENTS.override.md', 'AGENTS.md'].map((name) => `${join(started.worktree, name)}\n`).join('');
    assert.deepEqual(await Promise.all(['seen-mcp', 'seen-exec'].map((name) => readFile(join(run.env.home, name), 'utf8'))), [`${instructions}${config ?? ''}`, `${instructions}${config ?? ''}`]);
    // Neither reads the config of the project, or of a folder above it.
    const [reading] = await codexReadings(run);
    const listed = await readFile(join(run.env.home, 'mcp.log'), 'utf8');
    for (const setting of offline(started.worktree)) {
      assert.deepEqual([reading!.argv.includes(setting), listed.includes(setting)], [true, true], setting);
    }
    // The copy goes with the session.
    const copies = (await bwrapLog(run.env)).slice(-2).map(({ argv }) => argv[argv.findLastIndex((word) => word.endsWith('/config/config.toml')) - 1]!);
    assert.deepEqual([copies[0] === copies[1], copies[0]!.startsWith(run.env.home), existsSync(dirname(copies[0]!))], [true, false, false]);
  });
}

test('the machine\'s own config of Codex is frozen with the user\'s; one that comes later is seen, and a config reached through a link is refused', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sf-frozen-config-'));
  try {
    const [home, system] = [join(root, 'codex'), join(root, 'system')];
    await mkdir(home);
    const freeze = () => frozenCodexConfig({ env: { CODEX_HOME: home } }, '/private', system);
    const none = await freeze();
    assert.deepEqual([none.mounts.length, none.mounts[2], await readFile(none.mounts[1]!, 'utf8'), none.current()], [3, '/private/config.toml', '', true]);
    await mkdir(system);
    assert.equal(none.current(), false, 'the machine has a config that the list did not see');
    await writeFile(join(system, 'requirements.toml'), 'rules');
    await writeFile(join(system, 'config.toml'), LATE);
    await writeFile(join(home, 'config.toml'), OWN_CONFIG);
    const both = await freeze();
    await writeFile(join(system, 'config.toml'), 'changed');
    await writeFile(join(system, 'managed_config.toml'), 'new');
    const [, user, , option, copy, target] = both.mounts;
    assert.deepEqual([option, target, both.current(), await readFile(user!, 'utf8'), (await readdir(copy!)).toSorted(), await readFile(join(copy!, 'config.toml'), 'utf8')], ['--ro-bind', system, true, OWN_CONFIG, ['config.toml', 'requirements.toml'], LATE]);
    await Promise.all([none.dispose(), both.dispose()]);
    assert.deepEqual([existsSync(user!), existsSync(copy!)], [false, false]);
    await rename(join(home, 'config.toml'), join(home, 'real.toml'));
    await symlink('real.toml', join(home, 'config.toml'));
    await assert.rejects(freeze(), { reason: 'mount_unsafe' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Codex was refused before it read: the job is held as for a sandbox that does not start, nothing is
// counted, no edge is followed, and the proof names the visit and the reader of the frozen workflow.
async function heldReading(run: World): Promise<void> {
  await heldSandbox(run);
  const { counters, position, results } = await run.checkpoint();
  assert.deepEqual([await codexReadings(run), await usageOf(run), counters.edgeUses, results], [[], { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } }, {}, {}]);
  const { step_id: step, attempt, executor } = JSON.parse(await readFile(join(run.dir, 'agent-refusals', (await readdir(join(run.dir, 'agent-refusals')))[0]!), 'utf8')) as Record<string, unknown>;
  assert.deepEqual([step, attempt, executor], ['look', position.attempt, { handler: 'skill', vendor: 'codex' }]);
}

// Until the test writes "listed" the list goes wrong in one of these ways. The last one is cut at the
// time limit of the step.
for (const [how, wrong, more = ''] of [
  ['fails', `echo '[{"name":"docs","env":{"KEY":"fake-server-key"}}]'; echo fake-server-key >&2; exit 1`], ['is no list', 'echo {}'], ['names no server', "echo '[{}]'"], ['is cut off', "echo '[{'"],
  ['does not come before the time limit of the step', 'exec sleep 60', ', timeout_ms: 3000'],
] as const) {
  readers(`where the list of the MCP servers ${how}, Codex is refused: the job is held without a result, usage or an edge, and Retry reads`, [], {
    codex: [FINDS, FINDS], servers: `if [ -e "$HOME/listed" ]; then echo '[]'; else ${wrong}; fi`, steps: [codex('look', more), codex('again')], edge: failEdge('repair', 'look', 'again'),
  }, async (run) => {
    await heldReading(run);
    const log = await readFile(join(run.dir, 'runner.log'), 'utf8');
    assert.match(log, /The own step did not start: the MCP servers of Codex could not be listed, so they could not be switched off\./);
    // The list can hold credentials.
    assert.doesNotMatch(log + await readFile(join(run.dir, 'events.jsonl'), 'utf8'), /fake-server-key/);
    await writeFile(join(run.env.home, 'listed'), '');
    await run.retry();
    await completed(run, ['look', 'again']);
    assert.deepEqual([(await codexReadings(run)).length, (await usageOf(run)).codex_tokens], [2, { total: 2200, complete: true }]);
  });
}

// The sandbox lets Codex list its servers and does not start for the session.
const ONLY_THE_LIST = 'case "$*" in *" mcp list "*) PATH="${PATH#*:}" exec bwrap "$@";; esac; ';
for (const [how, refusing, more] of [['refuses', '', ''], ['has not started at the time limit of', 'exec sleep 60; ', ', timeout_ms: 3000']] as const) {
  readers(`a sandbox that ${how} the session after the list of the MCP servers holds the job too, and Retry reads`, [], {
    refusing: `${ONLY_THE_LIST}${refusing}`, codex: [FINDS, FINDS], steps: [codex('look', more), codex('again')], edge: failEdge('repair', 'look', 'again'),
  }, async (run) => {
    await heldReading(run);
    assert.equal((await readFile(join(run.env.home, 'mcp.log'), 'utf8')).trim().split('\n').length, 1);
    await unlink(join(run.env.home, 'refuse'));
    await run.retry();
    await completed(run, ['look', 'again']);
    assert.equal((await codexReadings(run)).length, 2);
  });
}

readers('Pause while Codex lists its MCP servers starts no session, and Resume reads', [], { codex: [FINDS], servers: 'echo > "$HOME/listing"; [ -e "$HOME/listed" ] || exec sleep 60; echo "[]"', steps: [codex('look')] }, async (run) => {
  await eventually(() => existsSync(join(run.env.home, 'listing')), Boolean);
  assert.equal((await run.pause()).state, 'paused');
  assert.deepEqual([await codexReadings(run), (await run.checkpoint()).results.look], [[], undefined]);
  await writeFile(join(run.env.home, 'listed'), '');
  await run.resume();
  await completed(run, ['look']);
  assert.equal((await codexReadings(run)).length, 1);
});

// The tests set SF_TUNNEL to off, so the word is redacted wherever it stands.
for (const [how, extra, reason] of [['SF_GATE=off', { SF_GATE: 'off' }, 'SF_GATE=[redacted:SF_TUNNEL]'], ['no executable', { SF_CODEX: '/nowhere/codex' }, 'SF_CODEX /nowhere/codex is not an executable file']] as const) {
  readers(`${how}: the Codex step fails with that reason, nothing starts, and its failure edge is followed`, [ANSWER], { codex: [], extra, steps: [codex('look'), skill('tell')], edge: failEdge('repair', 'look', 'tell') }, async (run) => {
    await completed(run, ['look', 'tell']);
    assert.deepEqual((await run.events('own_step')).map(({ step, error }) => [step, error]), [['look', `The session could not start: Codex is not available (${reason}).`], ['tell', undefined]]);
    assert.deepEqual([await codexReadings(run), (await run.checkpoint()).results.look?.status], [[], 'fail']);
  });
}

readers('a sandbox that refuses Codex holds the job, with no result, no usage and no edge, and Retry reads', [], { refusing: '', codex: [FINDS, FINDS], steps: [codex('look'), codex('again')], edge: failEdge('repair', 'look', 'again') }, async (run) => {
  await heldReading(run);
  await unlink(join(run.env.home, 'refuse'));
  await run.retry();
  await completed(run, ['look', 'again']);
  assert.equal((await codexReadings(run)).length, 2);
});

// Whatever ends a session that had started. The last one is cut at its time limit and told nothing.
readers('each Codex session that started and failed counts what it told and follows the failure edge', [ANSWER], {
  codex: [{ ...FINDS, exitCode: 3 }, { noOutput: true }, { invalid: true, usage: { input_tokens: 700, cached_input_tokens: 0, output_tokens: 0 } }, { ...FINDS, usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 }, exitCode: 3 }, { delayMs: 60_000 }],
  steps: [codex('ends'), codex('silent'), codex('broken'), codex('unmeasured'), codex('late', ', timeout_ms: 3000'), skill('tell')],
  edge: [failEdge('one', 'ends', 'silent'), failEdge('two', 'silent', 'broken'), failEdge('three', 'broken', 'unmeasured'), failEdge('four', 'unmeasured', 'late'), failEdge('five', 'late', 'tell')].join(', '),
}, async (run) => {
  await completed(run, ['ends', 'silent', 'broken', 'unmeasured', 'late', 'tell']);
  const only = { input: 700, cached_input: 0, output: 0 };
  assert.deepEqual(await codexToldOf(run), [['ends', 'codex', TOLD], ['silent', 'codex', TOLD], ['broken', 'codex', only], ['unmeasured', 'codex', undefined], ['late', 'codex', undefined], ['tell', undefined, undefined]]);
  assert.deepEqual((await metricsIn(run)).map(({ tokens }) => tokens).slice(0, 5), [TOLD, TOLD, only, null, null]);
  const events = await run.events('own_step');
  assert.deepEqual([events[4]!.error, events[4]!.timed_out], ['It reached its time limit of 3 seconds.', true]);
  assert.deepEqual((await usageOf(run)).codex_tokens, { total: 1100 + 1100 + 700, complete: false });
});

readers('a Codex step that fails without a failure edge stops the job, and Retry reads again', [], { codex: [{ ...FINDS, exitCode: 3 }, FINDS], steps: [codex('look')] }, async (run) => {
  const { code, message } = await run.stop();
  assert.equal(code, 'own_step_failed');
  assert.match(message, /^The step look failed\. .*Run sf retry to run it again\.$/s);
  await run.retry();
  await completed(run, ['look', 'look']);
  assert.deepEqual(await usageOf(run), { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 2200, complete: true } });
});

for (const cut of [undefined, 'judged'] as const) {
  readers(cut === undefined ? 'a judgement by Codex sends the writer back with its comments' : 'a pickup follows and counts a saved judgement by Codex once', [ANSWER, ANSWER], {
    codex: [ASKS_CHANGE, FINDS_GOOD], steps: [skill('first'), codex('second', JUDGE)], edge: backEdge('revise', 'fail', 1), ...(cut === undefined ? {} : { cut }),
  }, async (run) => {
    if (cut !== undefined) {
      await run.cut();
      await run.kill();
      await run.pickUp();
    }
    await completed(run, ['first', 'second', 'first', 'second']);
    assert.match((await codexReadings(run))[0]!.prompt, /A comment of the kind change fails this step/);
    const back = earlierIn((await run.prompts())[1]).at(-1)!;
    assert.deepEqual([back.step, back.status, back.error, back.summary], ['second', 'fail', 'It asks for 1 change.', JUDGED.output.summary]);
    const { counters, usage } = await run.checkpoint();
    assert.deepEqual([counters.edgeUses[0], usage.codex_tokens, await marksOf(run)], [1, { total: 2200, complete: true }, [false, true, false, false]]);
    assert.deepEqual((await judgementsOf(run)).map(({ step, changes_requested, executor, tokens }) => [step, changes_requested, executor, tokens]), [['second', 1, 'codex', TOLD]]);
  });
}

readers('an expired sign-in of Codex stops the step, and Retry reads', [], { codex: [{ error: 'unexpected status 401 Unauthorized', noOutput: true, exitCode: 1 }, FINDS], steps: [codex('look')] }, async (run) => {
  assert.deepEqual(await run.stop(), { code: 'workflow_auth_refresh_required', message: STEP_AUTH_INSTRUCTION });
  await run.retry();
  await completed(run, ['look']);
  assert.deepEqual((await codexReadings(run)).length, 2);
});

readers('a usage limit of Codex parks the step, and Resume reads the changed Task', [], { codex: [{ error: "You've hit your usage limit. Try again in 40 minutes.", noOutput: true, exitCode: 1 }, FINDS], steps: [codex('look')] }, async (run) => {
  const { limit, paused } = await run.state('waiting_limit');
  assert.deepEqual([limit?.provider, typeof limit?.resets_at, paused?.step], ['codex', 'string', 'workflow_step']);
  await run.retitle();
  await run.resume();
  await completed(run, ['look']);
  assert.deepEqual((await codexReadings(run)).map(({ prompt }) => prompt.includes(NEW_TITLE)), [false, true]);
  assert.deepEqual((await usageOf(run)).codex_tokens, { total: 2200, complete: true });
});

for (const end of ['Pause', 'Abort'] as const) {
  readers(`${end} cuts a Codex session, whose answer decides nothing`, [], { codex: [waiting(ASKS_CHANGE), FINDS_GOOD], steps: [codex('look', JUDGE)] }, async (run) => {
    await eventually(() => existsSync(join(run.env.home, 'reading')), Boolean);
    await (end === 'Pause' ? run.pause() : run.execution.abort(APP, TICKET, true));
    const { results } = await run.checkpoint();
    assert.deepEqual([results.look, await judgementsOf(run), await marksOf(run)], [undefined, [], [false]]);
    assert.deepEqual((await usageOf(run)).codex_tokens, { total: 0, complete: false });
    if (end === 'Pause') {
      await run.resume();
      await completed(run, ['look']);
      assert.deepEqual((await usageOf(run)).codex_tokens, { total: 1100, complete: false });
    }
  });
}

// The answer is saved, and Codex is switched off and its model changed before the next runner. The
// pickup follows the answer of the visit, tells it once and counts its tokens once.
for (const cut of ['linked', 'saved', 'told', 'bound', 'settled', 'over'] as const) {
  readers(`a runner killed at the point ${cut} of a Codex step, and other settings: the saved answer is followed and counted once`, [], { codex: [FINDS], extra: { SF_CODEX_MODEL: 'first-model' }, cut, steps: [codex('first')] }, async (run) => {
    await run.cut();
    await run.kill();
    Object.assign(run.settings, { SF_GATE: 'off', SF_CODEX_MODEL: 'other-model' });
    await run.pickUp();
    await completed(run, ['first']);
    assert.equal((await codexReadings(run)).length, 1);
    const [{ attempt, comments, ts: _ts, ...told }, ...more] = await run.events('own_step') as [Record<string, unknown>];
    assert.deepEqual([more, attempt, comments], [[], Object.values((await run.checkpoint()).attempts)[0]!.adapterAttempt, 1]);
    assert.deepEqual([told.executor, told.tokens, told.summary], ['codex', TOLD, SUMMARY]);
    assert.deepEqual((await metricsIn(run)).map(({ model, tokens }) => [model, tokens]), [['first-model', TOLD]]);
    assert.deepEqual(await usageOf(run), { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 1100, complete: true } });
  });
}

readers('a runner killed before the answer of Codex was saved: its usage is unknown, and the step reads again with the settings of that start', [], { codex: [FINDS, FINDS], cut: 'writing', steps: [codex('look')] }, async (run) => {
  await run.cut();
  await run.kill();
  Object.assign(run.settings, { SF_CODEX_MODEL: 'other-model' });
  await run.pickUp();
  await completed(run, ['look']);
  assert.deepEqual([(await codexReadings(run)).length, (await metricsIn(run)).at(-1)?.model], [2, 'other-model']);
  assert.deepEqual((await usageOf(run)).codex_tokens, { total: 1100, complete: false });
});

readers('the workflow\'s limit of Codex tokens stops the job after a reading, and the gate\'s own ceiling does not', [], { codex: [FINDS, FINDS], extra: { SF_GATE_MAX_TOKENS: '10' }, tokens: 1500, steps: [codex('look'), codex('again'), codex('more')] }, async (run) => {
  assert.equal((await run.stop()).code, 'workflow_cost_cap');
  assert.deepEqual([(await codexReadings(run)).length, (await usageOf(run)).codex_tokens], [2, { total: 2200, complete: true }]);
});
