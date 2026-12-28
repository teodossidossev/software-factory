// The world of the tests of a workspace's own steps after Implement in a job of the classic workflow: a job
// through the real sf serve, runner and CLI with the fake Claude and Codex, the scripts of its sessions, and
// the words that a Fix has for each step.
import assert from 'node:assert/strict';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { type Job, JobStore } from '../../src/jobs.js';
import { saveRegistry } from '../../src/registry.js';
import { eventsOf, gateEnv, mrText } from './gate.js';
import {
  call, codexScript, type Env, FAKE, FAKE_SKILLS, fakeCodex, fakeLog, newEnv, newRepo, putTask, reviewLog, reviewScript, runCli, script, serve, type Served, skillsSourceDir, stop, temp,
} from './harness.js';
import { command } from './own-workflow.js';

export const TIMEOUT = { timeout: 240_000 };
export const T = 'O-1';
export const STEP = 'human_review';
export type Fields = Record<string, unknown>;

export const FIRST = { write: { 'README.md': 'hello world\n' }, text: 'Report of iteration 1' };
export const FIXED = { write: { 'README.md': 'hello reader\n' }, text: 'Done.' };
export const FIXED_AGAIN = { write: { 'README.md': 'hello dear reader\n' }, text: '| R1 | fixed | Checked now. |' };
export const PREPARED = { write: { [`.software-factory/${T}.mr.md`]: mrText(`feat(${T}): Greet the reader`) }, text: 'prepared' };
const verdict = (...items: Fields[]): Fields => ({ output: { verdict: items.length === 0 ? 'clean' : 'fix', summary: 'Read.', items, accepted_sensitive: [] } });
export const CLEAN = verdict();
export const FIX = verdict({ path: 'README.md', problem: 'It greets anyone.', expected: 'Check the reader first.', severity: 'major' });
export const comment = (kind: string, text: string, line = 1): Fields => ({ path: 'README.md', line, text, kind });
export const answer = (...comments: Fields[]): Fields => ({ output: { summary: 'One note.', comments } });
export const CHANGE = comment('change', 'Greet the reader by name.');
export const NOTHING = answer();

// The step as the workflow file of the workspace inserts it (lines: more fields of it), and more of that file.
export const overlay = (lines: string[] = [], more: string[] = []): string => [
  'schema_version: 1', 'extends: classic', 'insert_after:', '  - after: implement', '    step:', `      id: ${STEP}`, '      executor: claude', '      action: skill', '      skills: [human-review]',
  ...lines.map((line) => `      ${line}`), ...more, '',
].join('\n');

export interface World { env: Env; repo: string; jobs: JobStore; dir: string; served: Served }
// turns, reviews (the own step's sessions and the Claude reviews in one order) and gates (none: the gate
// is off): the scripts. own: the workflow file. alone: the gate is the Task's only reviewer. task: a line at
// the end of the Task.
export interface Setup { turns: Fields[]; reviews: Fields[]; gates?: Fields[]; own?: string; extra?: Record<string, string>; alone?: boolean; task?: string }

// The skills human-review, a whole folder, and tone in the source every job's copy is made from, written
// once for the flows that run beside each other.
let written: Promise<void> | undefined;
async function writeSkills(): Promise<void> {
  const own = join(skillsSourceDir(), 'human-review');
  await mkdir(own, { recursive: true });
  await writeFile(join(own, 'SKILL.md'), '---\nname: human-review\ndescription: How we read a change.\n---\n# Human review\n\nRead every changed line as its next reader would.\n');
  await writeFile(join(own, 'CHECKLIST.md'), '- Names say what they hold.\n');
  await mkdir(join(skillsSourceDir(), 'tone'), { recursive: true });
  await writeFile(join(skillsSourceDir(), 'tone', 'SKILL.md'), '---\nname: tone\ndescription: Our tone.\n---\n\nPlain words only.\n');
  const skills = Object.fromEntries([...Object.keys(FAKE_SKILLS), 'human-review', 'tone'].map((name) => [name, { skillFolderHash: `${name}-hash` }]));
  await writeFile(join(skillsSourceDir(), '..', '.skill-lock.json'), JSON.stringify({ version: 3, skills }));
}

// A started job in workspace app after sf serve stops.
export async function flow(name: string, { turns, reviews, gates, own = overlay(), extra, alone, task }: Setup, work: (w: World) => Promise<void>): Promise<void> {
  const env = await newEnv(`own-${name}`, { SF_REVIEW: 'on', ...(gates === undefined ? {} : gateEnv({ SF_CODEX: await listingCodex(name) })), SF_CLAUDE: await signInClaude(name), ...extra });
  const repo = await newRepo(env, `own-${name}-repo`, false);
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: 'echo all tests passed' } } }, env.config);
  await mkdir(join(env.config, 'workflows'), { recursive: true, mode: 0o700 });
  await writeFile(join(env.config, 'workflows', 'app.yaml'), own);
  await (written ??= writeSkills());
  // The Task's front matter ends with its base, so a line more names its reviewer.
  await putTask(env, repo, T, 'Greet the reader', alone === true ? 'main\nreview: codex' : 'main');
  await (task === undefined ? undefined : appendFile(join(repo, '.software-factory', `${T}.md`), `\n${task}\n`));
  await script(env, turns);
  await reviewScript(env, reviews);
  await codexScript(env, gates ?? []);
  const jobs = new JobStore(env.state);
  const w: World = { env, repo, jobs, dir: jobs.dir('app', T), served: await serve(env) };
  try {
    await call(w.served, 'start', { workspace: 'app', ticket: T });
    assert.equal((await jobOf(w)).engine, 'workflow');
    await work(w);
  } finally {
    await stop(w.served);
  }
}

// The fake Claude Code, whose refused sign-in of a session follows the assistant message Claude Code
// reports it with (error authentication_failed).
export const SIGN_IN = { subtype: 'error_during_execution', errors: ['The sign-in failed.'], costTotal: 0.1 };
async function signInClaude(name: string): Promise<string> {
  const path = join(temp, `own-${name}-claude.mjs`);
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

// The fake Codex that also lists its MCP servers: none. While the file "refuse" stands in the home the
// list fails.
async function listingCodex(name: string): Promise<string> {
  const path = join(temp, `own-${name}-codex`);
  await writeFile(path, `#!/bin/sh\nif [ "$1" = mcp ]; then [ -e "$HOME/refuse" ] && exit 1; echo '[]'; exit; fi\nexec '${fakeCodex}' "$@"\n`, { mode: 0o755 });
  return path;
}

export const jobOf = async (w: World): Promise<Job> => (await w.jobs.read('app', T))!;
export const pause =(ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

export async function eventually(what: string, w: World, condition: () => Promise<boolean>): Promise<void> {
  for (const deadline = Date.now() + 90_000; !(await condition()); await pause(50)) {
    if (Date.now() > deadline) {
      const { state, iteration, error } = await jobOf(w);
      assert.fail(`timed out waiting for ${what}: ${JSON.stringify({ state, iteration, error, sessions: await sessionsOf(w) })}`);
    }
  }
}
export const inState = (w: World, state: Job['state'], code?: string): Promise<void> => eventually(`${state} ${code ?? ''}`, w, async () => {
  const job = await jobOf(w);
  assert.ok(job.state !== 'needs_human' || job.error?.code === code, `${JSON.stringify(job.error)} ${JSON.stringify(await sessionsOf(w))}`);
  return job.state === state;
});
export const ready = (w: World): Promise<void> => inState(w, 'ready_for_human_review');
export async function done(w: World, ...args: string[]): Promise<void> {
  const { code, stdout, stderr } = await runCli(w.env, [args[0]!, 'app', T, ...args.slice(1)]);
  assert.equal(code, 0, stdout + stderr);
}

// The sessions of the own step and of the Claude review in their order, each with the iteration it read.
export async function sessionsOf(w: World): Promise<string[]> {
  return (await reviewLog(w.env).catch(() => [])).map(({ prompt }) => {
    const own = /^Step (\S+) of ticket \S+, iteration (\d+):/.exec(prompt);
    return own !== null ? `${own[1]} ${own[2]}` : `review ${/^Code review of iteration (\d+) /.exec(prompt)?.[1]}`;
  });
}
export const ownEvents = async (w: World): Promise<Fields[]> => (await eventsOf(w.env, T)).filter((event) => event.type === 'own_step');
export const fixOf = (w: World, iteration = 1): Promise<string | undefined> => w.jobs.readFix('app', T, { kind: 'iteration', n: iteration });

export const fixText = (...blocks: string[]): string => `## Fix 1\n\n${blocks.join('\n\n')}\n`;
// The Fix without the key that a command's own Fix carries.
export const sentFix = async (w: World, iteration = 1): Promise<string | undefined> => (await fixOf(w, iteration))?.replace(/<!-- continuation: \S+ -->\n\n/, '');
export const turnsOf = async (w: World): Promise<string[]> => (await fakeLog(w.env)).map(({ prompt }) => prompt);
export const nextOf = async (w: World): Promise<string> => (await jobOf(w)).error!.message.split('\n').at(-1)!;
export const WORDS = 'Be polite.';

// ---------- A row with commands and questions ----------

export const inserted = (...steps: string[]): string => `insert_after:\n${steps.map((step) => `  - {after: implement, step: ${step}}\n`).join('')}`;
export const mixed = (...steps: string[]): string => `schema_version: 1\nextends: classic\n${inserted(...steps)}`;
// A command that writes its name down each time it runs.
export const noted = (id: string, shell = 'true', more = ''): string => command(id, `echo ${id} >> "$HOME/ran"; ${shell}`, more);
export const ranOf = async (at: string): Promise<string[]> => (await readFile(join(at, 'ran'), 'utf8').catch(() => '')).split('\n').filter((line) => line !== '');
export const ranIn = (w: World): Promise<string[]> => ranOf(w.env.home);
export const GO = 'Is it good enough?';
export const ASKS_GO = `The step go asks: ${GO}`;
export const TESTS_FAIL = 'echo "2 tests failed"; exit 3';
export const endedWith = (id: string, code: number, output: string, iteration = 1): string => `The step ${id} ran its command on iteration ${iteration}, and it ended with exit code ${code}. The end of its output:\n\n\`\`\`text\n${output}\n\`\`\``;
const saysWords = (words?: string): string => (words === undefined ? '' : `\nIt says: ${words}`);
export const saidNo = (words?: string, question = GO): string => `The step go asked: ${question} The answer is No.${saysWords(words)}`;
export const unseen = (id: string, words?: string): string => `The step ${id} ran its command on iteration 1. Nobody saw how it ended, and a person says that it failed.${saysWords(words)}`;
// Hangs until the file "release" stands in the home, over its time limit before that.
export const HANGS = 'until [ -e "$HOME/release" ]; do sleep 0.05; done';
