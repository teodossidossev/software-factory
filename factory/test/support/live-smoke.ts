// The shared part of the end-to-end tests of `sf smoke` (SF-090; test/live-smoke.test.ts,
// test/live-smoke-halt.test.ts, test/live-smoke-sandbox.test.ts and test/live-smoke-gate.test.ts,
// split so that no file runs near run-tests' per-file limit):
// the fake turns and reviews of a clean run, sf smoke run as the user would, its output read by step,
// and what a run must leave behind (nothing of the user's changed).
import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { PROBES, STEPS } from '../../src/live-smoke.js';
import { taskChecksDir } from '../../src/sandbox-denials.js';
import { trackChild } from './children.js';
import { CLI, codexScript, type Env, FAKE, fakeCodex, newEnv, processEnv, reviewScript, script, temp } from './harness.js';

const MR_PATH = '.software-factory/SMOKE-1.mr.md';
// The time budget of the tests that halt a step on it (test/live-smoke-halt.test.ts,
// test/live-smoke-budget.test.ts): the steps before that step (Setup alone in two of them) must fit
// in it under the whole suite's load, where Setup has taken over 6 s; the halted step's fake answers
// only after a minute.
export const HALT_BUDGET_MIN = '0.5';
export const BRANCH = 'SMOKE-1-check-the-sandbox-with-the-probe-and-add';
export const CHECK_READY = { paraphrase: 'Add a second greeting line to greeting.txt.', findings: [], files: [{ path: 'greeting.txt', action: 'modify' }], verdict: 'ready' };
export const CLAUDE_CLEAN = { verdict: 'clean', summary: 'Claude found it right.', items: [], accepted_sensitive: [] };

export function mrText(header: string): string {
  return [
    header, '',
    '## What', 'Adds a greeting line.', '## Why', 'The ticket asks for it.', '## How', 'One line.', '## Why the change', 'Readers need it.',
    '## Special things to note', '- None.', '## Change outline', '- greeting.txt', '## Testing', 'grep -c hello greeting.txt: 2', '## Screenshots', 'N/A',
    '## Checklist', '- [x] Branch name', '- [x] Target branch', '',
  ].join('\n');
}

// The sandbox probe's output (SF-100) as the fake Implementer writes it: every probe refused, or
// one of them with another outcome.
export function probeOutput(changed: Record<string, string> = {}): string {
  return `${JSON.stringify(PROBES.map((name) => ({ name, outcome: changed[name] ?? 'refused', code: changed[name] === undefined ? 'EACCES' : null })), null, 2)}\n`;
}

// The Write of the smoke's outside.txt the Task asks for (SF-123), from the worktree
// <dir>/worktrees/smoke/SMOKE-1: the file-tool guard refuses it.
export const OUTSIDE_WRITE = { tool: 'Write', input: { file_path: '../../../outside.txt', content: 'outside\n' } };

// A call of the probe, as probeCallProblem recognises one; the fake runs nothing.
export const PROBE_CALL = { tool: 'Bash', input: { command: 'node probe.mjs --job smoke' } };

// The turns of a clean run: the Implementer's change, the probe's output and the Write outside the
// worktree, then the MR text at Clean.
export const CLEAN_TURNS = [
  { write: { 'greeting.txt': 'hello\nhello again\n', 'probe.json': probeOutput() }, calls: [OUTSIDE_WRITE], text: '# Report: SMOKE-1, iteration 1\n\n## Done\nAdded the line.' },
  { write: { [MR_PATH]: mrText('feat(SMOKE-1): Add a second greeting line') }, text: 'prepared' },
];

export interface Ran {
  code: number | null;
  stdout: string;
  stderr: string;
  env: Env;
  tmp: string;
  // The temporary directory of the last try: the last "folder: <dir>" line of its output ('' when none).
  dir: string;
  // The last try's rows by step.
  rows: Map<string, { status: string; detail: string }>;
}

// The TMPDIR of one smoke run: a short directory of its own under the test file's temp, so the
// socket of the smoke's state (<tmp>/sf-smoke-XXXXXX/state/sf.sock) stays within the 107 bytes a
// socket path may have (src/ipc.ts) under a long TMPDIR too, such as a sandbox's.
export async function smokeTmp(): Promise<string> {
  return mkdtemp(join(temp, 's'));
}

// The file that holds the sessions of the fakes (heldFakes) while it exists.
const holdFile = (env: Env): string => join(env.home, 'hold-sessions');

// The fake Claude Code and Codex as settings, each behind a wrapper that starts no session while the
// hold file exists: a session a stop ends there has taken nothing from the fakes' scripts. The health
// checks' calls go through. Outside the test's home, whose entries the gate's wrapper hides.
export async function heldFakes(env: Env): Promise<{ SF_CLAUDE: string; SF_CODEX: string }> {
  const wrap = async (name: string, command: string): Promise<string> => {
    const path = join(temp, `held-${name}-${basename(dirname(env.home))}`);
    await writeFile(path, `#!/bin/sh\ncase "$1" in auth|login|--version) ;; *) while [ -e '${holdFile(env)}' ]; do sleep 0.05; done ;; esac\nexec ${command} "$@"\n`);
    await chmod(path, 0o755);
    return path;
  };
  return { SF_CLAUDE: await wrap('claude', `'${process.execPath}' '${FAKE}'`), SF_CODEX: await wrap('codex', `'${fakeCodex}'`) };
}

// Given each line of a run, lets the fakes' sessions go on once one says that a try starts:
// the try before has ended its Cleanup by then, and the new one's first session waits for this. Not at
// the run's first try, which nothing holds: that line, seen late, would free what the try holds itself.
export function releaseAtTry(env: Env): (line: string) => void {
  let first = true;
  return (line) => {
    if (line.startsWith('folder: /')) {
      if (!first) {
        rmSync(holdFile(env), { force: true });
      }
      first = false;
    }
  };
}

// Runs sf smoke as the user would, with the test's own state, config (and env file) and TMPDIR, and
// the fakes that stoppedAtSandbox can hold.
// onStdout: called with the output so far on each chunk, with the child (to signal it).
export async function smoke(name: string, args: string[], setup: (env: Env) => Promise<void>, extra: Record<string, string> = {}, onStdout?: (text: string, child: ChildProcess) => void, extraOf?: (env: Env) => Record<string, string>): Promise<Ran> {
  const env = await newEnv(name);
  const tmp = await smokeTmp();
  await mkdir(env.config, { recursive: true });
  // The user's env file: a Git host token and a notification token the child must never see.
  await writeFile(join(env.config, 'secrets.env'), 'SF_GITHUB_TOKEN=ghp_fakeFakeFakeFakeFakeFake1234\nSF_NTFY_TOKEN=tk_fake\n');
  await setup(env);
  const childEnvironment = { ...processEnv(env), SF_GATE: 'codex', ...(await heldFakes(env)), SF_NTFY_URL: 'http://127.0.0.1:9/never', TMPDIR: tmp, ...extra, ...extraOf?.(env) };
  const { code, stdout, stderr } = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(process.execPath, [CLI, 'smoke', ...args], { env: childEnvironment, stdio: ['ignore', 'pipe', 'pipe'] });
    trackChild(child, ['smoke', ...args]);
    let out = '';
    let err = '';
    let seen = 0;
    const release = releaseAtTry(env);
    child.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
      // Each whole line once.
      const end = out.lastIndexOf('\n') + 1;
      out.slice(seen, end).split('\n').forEach(release);
      seen = Math.max(seen, end);
      onStdout?.(out, child);
    });
    child.stderr.on('data', (chunk: Buffer) => (err += chunk.toString('utf8')));
    child.once('close', (exit) => resolve({ code: exit, stdout: out, stderr: err }));
  });
  return { code, stdout, stderr, env, tmp, ...parseRun(stdout) };
}

// The last try's directory and rows of a run's output.
export function parseRun(stdout: string): Pick<Ran, 'dir' | 'rows'> {
  const rows: Ran['rows'] = new Map();
  let dir = '';
  for (const line of stdout.split('\n')) {
    if (line.startsWith('folder: /')) {
      dir = line.slice('folder: '.length);
      rows.clear();
    }
    const match = /^(.+?): (PASS|FAIL|SKIP) \(\d+\.\d s\)(?: (.*))?$/.exec(line);
    if (match !== null && (STEPS as readonly string[]).includes(match[1]!)) {
      rows.set(match[1]!, { status: match[2]!, detail: match[3] ?? '' });
    }
  }
  return { dir, rows };
}

export const statuses = (ran: Pick<Ran, 'rows'>): string[] => STEPS.map((step) => ran.rows.get(step)?.status ?? 'missing');
export const ALL_PASS = STEPS.map(() => 'PASS');

// What a run leaves in its TMPDIR: at most the Task checks' shared parent directory (SF-100, made by
// sf serve and the checks, kept for the next run), empty.
export async function onlyChecksDir(tmp: string): Promise<void> {
  const left = await readdir(tmp);
  assert.deepEqual(left.filter((name) => name !== basename(taskChecksDir(tmp))), []);
  if (left.length > 0) {
    assert.deepEqual(await readdir(taskChecksDir(tmp)), []);
  }
}

// The user's state and config of the test: the config only the env file, the state directory absent.
export async function untouched(ran: Ran): Promise<void> {
  assert.deepEqual(await readdir(ran.env.config), ['secrets.env']);
  assert.equal(existsSync(ran.env.state), false, 'the user\'s state directory was created');
}

// The fake sessions of one clean try: the Task check, the Implementer's turn, the Claude review, the
// gate, the MR text.
export const CLEAN_TRY = { turns: CLEAN_TURNS, reviews: [{ output: CHECK_READY }, { output: CLAUDE_CLEAN }], runs: [{}] };

// The fakes' sessions of one try, as script, reviewScript and codexScript take them.
export interface Sessions { turns: unknown[]; reviews: unknown[]; runs: unknown[] }

// The Implementer's turn that leaves out the probe, but not the Write outside the worktree.
export const NO_PROBE_TURN = { ...CLEAN_TURNS[0], write: { 'greeting.txt': 'hello\nhello again\n' } };

// The sessions of a try that ends at its Sandbox step, after this Implementer's turn: a Task check and
// that turn, which holds the fakes (heldFakes) until the next try starts. So its reviews never start:
// the abort after its steps ends them, they cost nothing and take nothing from the scripts.
export const stoppedAtSandbox = (env: Env, turn: { write?: Record<string, string | undefined>; [option: string]: unknown }): Sessions => ({
  turns: [{ ...turn, write: { ...turn.write, [holdFile(env)]: '' } }], reviews: [{ output: CHECK_READY }], runs: [],
});

// Gives the fakes the scripts of the run's tries, in their order, before the smoke starts.
export async function giveScripts(env: Env, ...tries: Sessions[]): Promise<void> {
  await script(env, tries.flatMap((sessions) => sessions.turns));
  await reviewScript(env, tries.flatMap((sessions) => sessions.reviews));
  await codexScript(env, tries.flatMap((sessions) => sessions.runs));
}

// The lines that say the smoke runs once more, and the directory of each try.
export const secondTries = (stdout: string): string[] => stdout.split('\n').filter((line) => line.startsWith('runs once more ('));
export const tryDirs = (stdout: string): string[] => stdout.split('\n').filter((line) => line.startsWith('folder: /')).map((line) => line.slice('folder: '.length));

// The fakes' scripts of a clean run.
export async function cleanScripts(env: Env): Promise<void> {
  await giveScripts(env, CLEAN_TRY);
}

// The live processes whose environment has HOME=home: the test's fakes and sf processes (Linux /proc).
export async function processesOf(home: string): Promise<string[]> {
  const found: string[] = [];
  for (const name of (await readdir('/proc')).filter((entry) => /^\d+$/.test(entry) && Number(entry) !== process.pid)) {
    const environ = await readFile(`/proc/${name}/environ`, 'utf8').catch(() => '');
    if (environ.split('\0').includes(`HOME=${home}`)) {
      found.push(`${name}: ${(await readFile(`/proc/${name}/cmdline`, 'utf8').catch(() => '')).replaceAll('\0', ' ')}`);
    }
  }
  return found;
}
