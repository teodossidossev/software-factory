// The world of the tests of a workflow that the workspace has written by hand in one file: a workspace
// with its Task, the real detached runner, a fake Claude and Codex, and a fake or the real bubblewrap,
// with the points at which a runner can be cut off. The Task names the workflow. A template that a run
// takes exists for the loader alone: other tests list the folder workflows/ at the same time, so
// nothing is written there.
import assert from 'node:assert/strict';
import { accessSync, constants, existsSync } from 'node:fs';
import fs, { appendFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkArgs, COMMANDS, type Serve } from '../../src/commands.js';
import { loadConfig } from '../../src/config.js';
import { jobDetail, jobsPayload, ToolCallCounter } from '../../src/dashboard-payloads.js';
import { Execution } from '../../src/execution.js';
import { sandboxStopMessage } from '../../src/execution/agent-holds.js';
import type { Job } from '../../src/jobs.js';
import { liveOwner } from '../../src/pid-lock.js';
import { resolveWorkspace } from '../../src/registry.js';
import { lockPath, runnerLauncher, type RunnerRequest, Runners } from '../../src/runner.js';
import { jobActions, NO_FACTS } from '../../src/stops.js';
import { RETRY_AFTER_MS, retriedNotifier, retryCommand, technicalRetryLook } from '../../src/technical-retry.js';
import { CHECKPOINT_FILE, parseCheckpoint, type WorkflowCheckpointV1 } from '../../src/workflow-checkpoint-schema.js';
import { fakeActions, fakeSetup } from './dashboard-client.js';
import {
  bubblewrapStarts, BWRAP_CANNOT_START, codexScript, type Env, FAKE, FAKE_SKILLS, fakeCodex, fakeLog, git, newEnv, newRepo, processEnv, putTask, reviewLog, reviewScript, script, skillsSourceDir,
} from './harness.js';

export const APP = 'app';
export const TICKET = 'S-1';
export const TIMEOUT = { timeout: 60_000 };
export const SUMMARY = 'The files are consistent.';
export const ANSWER = { output: { summary: SUMMARY, comments: [{ path: 'README.md', line: 1, text: 'Clarify the introduction.', kind: 'change' }] }, costTotal: 0.02 };
export const FAIL = { subtype: 'error_during_execution', errors: ['The reader broke.'], costTotal: 0.02 };
export const LIMIT = { ...FAIL, errors: ["You've hit your limit · try again in 3s"] };
export const SIGN_IN = { ...FAIL, errors: ['The sign-in failed.'] };
// The session writes the file "reading" and answers when the test writes "release".
export const waiting = (answer: object): object => ({ ...answer, startFile: 'reading', waitFile: 'release' });
export const NO_SPACE = 'The workflow step could not finish: no space left';
export const NOT_FAILED = /Retry needs a workflow step that failed/;

// Where a runner is held until the test kills it or lets it go on, or where one of its writes, or its
// read of a saved result, fails: the write, the side of it, and what it brings. A result gets its name
// with a link, and then the file beside it goes. The files of a command get the name of their folder
// before that. The scratch folder of a command goes after its end. The functions run in the runner, so
// they use nothing from here.
type Write = WorkflowCheckpointV1 & Job & { changes_requested?: number; own?: { answer?: string } };
type Point = readonly [kind: 'checkpoint' | 'job' | 'event' | 'result' | 'beside' | 'scratch' | 'read' | 'files' | 'copy' | 'prompt' | 'state', side: 'before' | 'after', matches: (next: Write, old: Write | undefined) => boolean];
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
  // The hand-over at Implement: the walk stands there, its attempt has begun, its Task goes into the worktree, the job is the
  // Implementer's, and the prompt stands in the log and has not reached a session.
  arrived: ['checkpoint', 'after', (next) => next.position.stepId === 'implement' && next.position.attempt === null],
  begun: ['checkpoint', 'after', (next, old) => next.position.stepId === 'implement' && next.position.attempt !== null && old?.position.attempt === null],
  copying: ['copy', 'before', () => true],
  handing: ['job', 'before', (next, old) => old?.state === 'running_step' && next.state === 'working'],
  handed: ['job', 'after', (next, old) => old?.state === 'running_step' && next.state === 'working'],
  prompted: ['prompt', 'after', () => true],
  // The event of the change to the Implementer, after the job was saved.
  moved: ['state', 'before', (next) => (next.state as unknown as { from?: string }).from === 'running_step' && (next.state as unknown as { to?: string }).to === 'working'],
} satisfies Record<string, Point>;
export type Cut = keyof typeof POINTS;

interface Options {
  cut?: Cut; fails?: Cut; // Hold the runner there, or let that write fail, once.
  condition?: 'pass' | 'fail'; // Of the second step, on the first one's result.
  none?: 'skipped' | 'off'; // For both steps.
  edge?: string; // The one transition. The template's run gives two, with a comma between them.
  cost?: number; loops?: number;
  settings?: string; // The workspace's settings file extends the workflow, with these lines. The Task names none.
  // The factory's workflow classic with an Implementer, which takes these turns. The lines stand in the
  // workspace's settings, in an own file of differences and in the shared settings. The Task names none.
  code?: { settings?: string; own?: string; shared?: string; turns?: unknown[] };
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
export const OUTER = ['/var/tmp', fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, '')].find((path) => {
  try {
    accessSync(path, constants.W_OK);
    return !path.startsWith('/tmp/');
  } catch { // Not there, or not writable here.
    return false;
  }
});
export const OUTER_NAME = 'sf-skill-workflow-';
export const SECRET = 'fake-secret-value-0123456789';

export const backEdge = (id: string, on: 'fail' | 'pass', cap: number): string => `{id: ${id}, from: {node: second, status: ${on}}, to: first, cap: ${cap}}`;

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

// The files of a workflow with an Implementer. Each extends the one under it.
function codeFiles({ settings = '', own, shared }: NonNullable<Options['code']>): Array<[path: string, text: string]> {
  const [base, last] = [shared === undefined ? 'classic' : 'shared', own === undefined ? undefined : 'careful'];
  const differences = (id: string, lines: string): string => `schema_version: 1\nextends: ${id}\n${lines}`;
  return [
    ...(shared === undefined ? [] : [['_shared.yaml', differences('classic', shared)] as [string, string]]),
    ...(own === undefined ? [] : [[`${APP}/careful.yaml`, differences(base, own)] as [string, string]]),
    [`${APP}.yaml`, differences(last ?? base, settings)],
  ];
}

// Steps before Implement, as the lines of one of these files.
export const insertBefore = (...steps: string[]): string => `insert_before:\n${steps.map((step) => `  - {before: implement, step: ${step}}\n`).join('')}`;
export const reader = (id: string, more = '', executor: 'claude' | 'codex' = 'claude'): string => `{id: ${id}, executor: ${executor}, action: skill, skills: [tdd]${more}}`;

// The loader finds this template in the factory's folder until the function that comes back is called.
function plantTemplate(id: string, text: string): () => void {
  const path = fileURLToPath(new URL(`../../../workflows/${id}.yaml`, import.meta.url));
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
fs.appendFile = (path, data, ...rest) => {
  const kind = String(data).includes('"type":"own_step"') ? 'event' : /^\\{"ts":[^,]*,"iteration":\\\d+,"prompt":/.test(String(data)) ? 'prompt'
    : /^\\{"ts":[^,]*,"iteration":\\d+,"state":/.test(String(data)) ? 'state' : undefined;
  return kind === undefined ? appendFile(path, data, ...rest) : through(kind, JSON.parse(String(data)), undefined, () => appendFile(path, data, ...rest));
};
fs.open = async (path, ...rest) => {
  let handle;
  const read = async () => { handle = await open(path, ...rest); };
  await (basename(String(path)).startsWith('skill.result-') ? through('read', await parsed(path), undefined, read) : read());
  return handle;
};
fs.rename = async (from, to) => {
  if (basename(String(to)).startsWith('own-files-')) return through('files', {}, undefined, () => rename(from, to));
  if (String(to).endsWith(${JSON.stringify(`/.software-factory/${TICKET}.md`)})) return through('copy', {}, undefined, () => rename(from, to));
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

export async function eventually<T>(read: () => Promise<T> | T, matches: (value: T) => boolean): Promise<T> {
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

export const taskPath = (repo: string): string => join(repo, '.software-factory', `${TICKET}.md`);

// The Task names the workflow, when one is given.
async function putPlan(env: Env, repo: string, title: string, image: string, workflow?: string): Promise<void> {
  await putTask(env, repo, TICKET, title);
  await (workflow === undefined ? undefined : editTask(repo, '\nbase: ', `\nworkflow: ${workflow}\nbase: `));
  await mkdir(join(repo, '.software-factory', TICKET), { recursive: true });
  await writeFile(join(repo, '.software-factory', TICKET, image), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  await appendFile(taskPath(repo), `\n![The plan](${TICKET}/${image})\n`);
}

export const FIRST_TITLE = 'Read this repository';
export const NEW_TITLE = 'Read the changed plan';
const editTask = async (repo: string, from: string, to: string): Promise<void> => writeFile(taskPath(repo), (await readFile(taskPath(repo), 'utf8')).replaceAll(from, to));

let count = 0;

export async function world(answers: unknown[], options: Options) {
  count += 1;
  const name = `skill-workflow-${count}`;
  const env = await newEnv(name, options.reviewed === true ? { SF_REVIEW: 'on' } : {}, { realBwrap: options.real === true });
  const outer = options.outer === undefined ? undefined : await realpath(await mkdtemp(join(OUTER!, OUTER_NAME)));
  if (options.outer === 'state') {
    env.state = join(outer!, 'state');
  }
  const repo = await newRepo(env, name, false);
  const id = options.template === undefined ? 'readers' : `${name}-${process.pid}`;
  const named = options.settings === undefined && options.code === undefined ? id : undefined;
  const file = join(env.config, 'workflows', APP, `${id}.yaml`);
  const uproot = options.template === undefined ? undefined : plantTemplate(id, template(id, options));
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await (uproot === undefined && options.code === undefined ? writeFile(file, template(id, options)) : undefined);
  for (const [path, text] of options.code === undefined ? [] : codeFiles(options.code)) {
    await writeFile(join(env.config, 'workflows', path), text);
  }
  await script(env, options.code?.turns ?? []);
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
    // Those of the Implementer.
    turns: async (): Promise<string[]> => (existsSync(join(env.home, 'fake-claude.log')) ? (await fakeLog(env)).map(({ prompt }) => prompt) : []),
    restart: (keepFiles = false) => execution.restart(APP, TICKET, keepFiles),
    say: (words: string) => execution.say(APP, TICKET, words),
    abort: () => execution.abort(APP, TICKET, false),
    // What the job's page gets of the workspace's own steps, and its row on the Board.
    async shown() {
      const detail = await jobDetail(jobs, await run.job(), true, fakeActions(), fakeSetup());
      const row = (await jobsPayload(jobs, fakeSetup(), fakeActions(), new ToolCallCounter())).jobs.find(({ ticket }) => ticket === TICKET)!;
      return { steps: detail.own_steps?.steps.map(({ id, state }) => [id, state]), workflow: detail.job.own_workflow, row: Object.hasOwn(row, 'own_step') };
    },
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

export type World = Awaited<ReturnType<typeof world>>;
type Started = Awaited<ReturnType<World['start']>>;

export function readers(name: string, answers: unknown[], options: Options, check: (run: World, started: Started) => Promise<void>): void {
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

export const branchOf = (run: World, { branch }: Pick<Started, 'branch'>): string => git(run.repo, 'branch', '--list', branch).trim();
export const nothingLeft = (run: World, started: Started): void => assert.deepEqual([existsSync(started.worktree), branchOf(run, started)], [false, '']);

// The job is over, and each attempt of the checkpoint is one of these steps, in order.
export async function completed(run: World, steps = ['first', 'second']): Promise<Job> {
  const job = await run.state('completed');
  assert.deepEqual([job.iteration, job.prepared_commit, job.error, job.mr], [0, null, undefined, null]);
  const { attempts, decisions } = await run.checkpoint();
  assert.deepEqual(Object.values(attempts).map(({ stepId }) => stepId), steps);
  assert.equal(job.workflow_decision, decisions.last?.id);
  assert.deepEqual([existsSync(join(run.dir, 'iterations', '001')), existsSync(join(run.env.home, 'fake-claude.log'))], [false, false], 'no Implementer ran');
  return job;
}

export const toldOf = async (run: World): Promise<unknown[]> => (await run.events('own_step')).map(({ step }) => step);

// What a used-up failure edge asks. cap is its limit, whatever a person's No added to its uses.
export const capped = (step: string, to: string, cap = 1): string => `The step ${step} sent the work back to ${to} ${cap} ${cap === 1 ? 'time' : 'times'}, the most this workflow allows. Is its result good enough to go on?`;

// The job asks that, and takes an answer, a new run or its end, and no Retry. The visit in place has ended and has no answer.
export async function heldCap(run: World, asks: string, last?: string): Promise<Job> {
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
export const capAnswers = async (run: World): Promise<unknown[]> => Object.values((await run.checkpoint()).attempts).flatMap(({ stepId, cap_answer: said }) => (said === undefined ? [] : [[stepId, said.answer, said.text]]));
export const charged = async (run: World): Promise<number[]> => { const { counters } = await run.checkpoint(); return [counters.edgeUses[0] ?? 0, counters.iterations]; };
export const capRoutes = async (run: World): Promise<string[]> => (await run.checkpoint()).decisions.applied.filter((id) => id.startsWith('cap:'));

// A step that judges

export const GOOD = { ...ANSWER, output: { summary: 'The draft is ready.', comments: [{ path: 'README.md', line: 1, text: 'Who is the audience?', kind: 'question' }] } };
export const JUDGED = { ...ANSWER, output: { ...ANSWER.output, summary: 'The draft needs an edit.' } };
export const REVISE: Options = { judge: 'second', edge: backEdge('revise', 'fail', 1) };
export const judgementsOf = async (run: World): Promise<Array<Record<string, unknown>>> => (await run.events('own_step')).filter((event) => event.changes_requested !== undefined);
export const marksOf = async (run: World): Promise<boolean[]> => Object.values((await run.checkpoint()).attempts).map(({ judged }) => judged === true);

// What the factory does by itself with the stop: the notifier plans a Retry, and the look gives it.
export async function scanTechnicalRetries(run: World, job: Job): Promise<void> {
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
export async function lateFactoryRetry(run: World, stopped: (job: Job) => boolean): Promise<unknown[]> {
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
export async function leftToAPerson(run: World, job: Job, sessions: number): Promise<void> {
  await scanTechnicalRetries(run, job);
  assert.deepEqual([await run.events('technical_retry'), (await run.prompts()).length, (await run.job()).state], [[], sessions, 'needs_human']);
}

// Commands: the action run

export const command = (id: string, shell: string, more = ''): string => `{id: ${id}, action: run, shell: ${JSON.stringify(shell)}${more}}`;
export const TELL = command('tell', 'true');
export const COUNTED = 'echo run >> "$HOME/runs"';
export const release = (run: World): Promise<void> => writeFile(join(run.env.home, 'release'), '');
export const runsOf = async (run: World): Promise<number> => (await readFile(join(run.env.home, 'runs'), 'utf8').catch(() => '')).split('\n').length - 1;
export const codesOf = async (run: World): Promise<unknown[]> => (await run.events('own_step')).map(({ step, exit_code: code }) => [step, code]);
export const CUT_OFF = /^The step launch has no result\. Its command was cut off while it ran\. What its command did is not known\. Check that first, because sf retry runs it again\.$/;
export const failEdge = (id: string, from: string, to: string, more = ''): string => `{id: ${id}, from: {node: ${from}, status: fail}, to: ${to}${more}}`;

// The step file that stands in the folder of the job's results.
export async function savedEnds(run: World): Promise<Array<{ path: string; result: Record<string, unknown> & { own: Record<string, unknown> } }>> {
  const folder = join(run.dir, 'iterations', '000');
  const names = (await readdir(folder).catch(() => [])).filter((name) => name.startsWith('skill.result-')).toSorted();
  return Promise.all(names.map(async (name) => ({ path: join(folder, name), result: JSON.parse(await readFile(join(folder, name), 'utf8')) })));
}

// A stop of a command. The factory never runs one again by itself, and a person does with Retry. Where
// nobody knows how it ended, a person can say so.
export async function heldCommand(run: World, message: RegExp): Promise<void> {
  const held = await run.state('needs_human');
  assert.match(held.error!.message, message);
  assert.equal(held.error!.code, held.error!.message.includes(' has no result. ') ? 'own_command_unknown' : 'own_command_failed');
  assert.equal(retryCommand(held, new Date()), undefined);
  const choices = held.error!.code === 'own_command_unknown' ? ['retry', 'answer-yes', 'answer-no', 'abort'] : ['retry', 'abort'];
  assert.deepEqual(jobActions(held, { ...NO_FACTS, earlyStep: true }, new Date()).actions.map(({ action }) => action), choices);
}

// The stop of a session whose sandbox does not start. The command never ran, and nothing of it stays.
export async function heldSandbox(run: World): Promise<void> {
  const held = await run.state('needs_human');
  assert.deepEqual(held.error, { code: 'sandbox_unavailable', message: sandboxStopMessage('startup_failed') });
  assert.deepEqual(jobActions(held, { ...NO_FACTS, earlyStep: true }, new Date()).actions.map(({ action }) => action), ['retry', 'abort']);
  const { attempts, position } = await run.checkpoint();
  assert.deepEqual([await runsOf(run), attempts[position.attempt!]?.own_launch, await savedEnds(run), await run.events('own_step')], [0, undefined, [], []]);
  assert.equal(existsSync(join(run.dir, 'guarded-refusals')), false);
}

export const markOf = async (run: World): Promise<unknown> => {
  const saved = await run.checkpoint().catch(() => undefined); // The runner writes its first one after the start.
  return saved?.attempts[saved.position.attempt ?? '']?.own_launch;
};
// As sf answer hands it over.
export const answered = ({ execution }: Pick<World, 'execution'>, ...words: string[]): Promise<unknown> => COMMANDS.answer.run({ execution } as Serve, checkArgs(COMMANDS.answer, [APP, TICKET, ...words]).args);
export const saidOf = async (run: World): Promise<unknown[]> => (await run.events('own_step')).map(({ step, exit_code: code, answer, summary, error }) => [step, code, answer, summary, error]);

const QUESTION = 'The route is ready. Do we fly?';
export const ASKED = `The step go asks: ${QUESTION}`;
export const ask = (id: string, text = QUESTION): string => `{id: ${id}, action: ask, text: ${JSON.stringify(text)}}`;

export async function heldQuestion(run: World, message = ASKED): Promise<Job> {
  const job = await run.state('needs_human');
  assert.deepEqual(job.error, { code: 'workflow_question', message });
  assert.equal(retryCommand(job, new Date()), undefined);
  assert.deepEqual(jobActions(job, { ...NO_FACTS, earlyStep: true }, new Date()).actions.map(({ action, label }) => [action, label]), [
    ['answer-yes', 'Yes'], ['answer-no', 'No'], ['abort', 'Abort…'],
  ]);
  return job;
}

export const LEFT = 'printf %s "$SF_STEP_RESULTS"';
// What each visit of a command that prints it got.
export const leftOf = async (run: World, id: string): Promise<Array<Array<Record<string, unknown>>>> => (await run.events('own_step')).filter(({ step }) => step === id).map(({ summary }) => JSON.parse(String(summary)));

// ---------- Files that steps with skills left ----------

export const skill = (id: string, more = ''): string => `{id: ${id}, action: skill, skills: [tdd]${more}}`;
export const JUDGE = ', findings: fail';
export const earlierIn = (prompt: string | undefined): Array<Record<string, unknown>> => JSON.parse(/<earlier_steps>\n(.*)\n<\/earlier_steps>/.exec(prompt!)![1]!);
