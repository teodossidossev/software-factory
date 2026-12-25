// The shared part of the end-to-end tests of `sf smoke` (SF-090; test/live-smoke.test.ts,
// test/live-smoke-halt.test.ts, test/live-smoke-sandbox.test.ts and test/live-smoke-gate.test.ts,
// split so that no file runs near run-tests' per-file limit):
// the fake turns and reviews of a clean run (one leg's, and both legs' in order), sf smoke run as
// the user would, its output read by leg (classic/ and workflow/ rows), and what a run must leave
// behind (at most the classic proof in the user's state directory).
import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { CLASSIC_PROOF_FILE, readClassicProof } from '../../src/classic-proof.js';
import { type Leg, PROBES, STEPS } from '../../src/live-smoke.js';
import { STATE_VERSION_FILE } from '../../src/state-version.js';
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
  // The classic leg's temporary directory: the "classic: <dir>" line of its output ('' when none).
  dir: string;
  // Each started leg's temporary directory.
  dirs: Partial<Record<Leg, string>>;
  // The classic leg's rows by step: [result, detail].
  rows: Map<string, { status: string; detail: string }>;
  // Each leg's rows by step.
  legs: Record<Leg, Map<string, { status: string; detail: string }>>;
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

// Given each line of a run, lets the fakes' sessions go on once one says that a try of a leg starts:
// the try before has ended its Cleanup by then, and the new one's first session waits for this. Not at
// the run's first try, which nothing holds: that line, seen late, would free what the try holds itself.
export function releaseAtTry(env: Env): (line: string) => void {
  let first = true;
  return (line) => {
    if (/^(?:classic|workflow): \//.test(line)) {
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
  await writeFile(join(env.config, 'auth.env'), 'SF_GITHUB_TOKEN=ghp_fakeFakeFakeFakeFakeFake1234\nSF_NTFY_TOKEN=tk_fake\n');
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

// The legs' directories and rows of a run's output.
export function parseRun(stdout: string): Pick<Ran, 'dir' | 'dirs' | 'rows' | 'legs'> {
  const legs: Record<Leg, Map<string, { status: string; detail: string }>> = { classic: new Map(), workflow: new Map() };
  const dirs: Partial<Record<Leg, string>> = {};
  for (const line of stdout.split('\n')) {
    const dir = /^(classic|workflow): (\/.*)$/.exec(line);
    if (dir !== null) {
      dirs[dir[1] as Leg] = dir[2]!;
    }
    const match = /^(classic|workflow)\/(.+?): (PASS|FAIL|SKIP) \(\d+\.\d s\)(?: (.*))?$/.exec(line);
    if (match !== null && (STEPS as readonly string[]).includes(match[2]!)) {
      legs[match[1] as Leg].set(match[2]!, { status: match[3]!, detail: match[4] ?? '' });
    }
  }
  return { dir: dirs.classic ?? '', dirs, rows: legs.classic, legs };
}

export const statuses = (ran: Pick<Ran, 'legs'>, leg: Leg = 'classic'): string[] => STEPS.map((step) => ran.legs[leg].get(step)?.status ?? 'missing');
// Every step of a leg PASS, or SKIP for a leg a halt never started.
export const ALL_PASS = STEPS.map(() => 'PASS');
export const ALL_SKIP = STEPS.map(() => 'SKIP');

// What a run leaves in its TMPDIR: at most the Task checks' shared parent directory (SF-100, made by
// sf serve and the checks, kept for the next run), empty.
export async function onlyChecksDir(tmp: string): Promise<void> {
  const left = await readdir(tmp);
  assert.deepEqual(left.filter((name) => name !== basename(taskChecksDir(tmp))), []);
  if (left.length > 0) {
    assert.deepEqual(await readdir(taskChecksDir(tmp)), []);
  }
}

// The user's state and config of the test: the config only the env file; the state directory
// absent, or (proved: the classic leg passed) holding only its state version and the classic proof
// sf smoke recorded there (src/classic-proof.ts), never the lock.
export async function untouched(ran: Ran, proved = false): Promise<void> {
  assert.deepEqual(await readdir(ran.env.config), ['auth.env']);
  if (!proved) {
    assert.equal(existsSync(ran.env.state), false, 'the user\'s state directory was created');
    return;
  }
  assert.deepEqual((await readdir(ran.env.state)).sort(), [CLASSIC_PROOF_FILE, STATE_VERSION_FILE]);
  const read = await readClassicProof(ran.env.state);
  assert.ok(read.kind === 'proof' && read.proof.source === 'smoke' && read.proof.job === undefined, JSON.stringify(read));
  assert.match(ran.stdout, /\nclassic proof recorded\n/);
}

// The fake sessions of one clean leg: the Task check, the Implementer's turn, the Claude review, the
// gate, the MR text.
export const CLEAN_LEG = { turns: CLEAN_TURNS, reviews: [{ output: CHECK_READY }, { output: CLAUDE_CLEAN }], runs: [{}] };

// The fakes' sessions of one try of a leg, as script, reviewScript and codexScript take them.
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

// The lines that say a leg runs once more, and the directory of each of the leg's tries.
export const secondTries = (stdout: string, leg: Leg): string[] => stdout.split('\n').filter((line) => line.startsWith(`${leg}: runs once more (`));
export const tryDirs = (stdout: string, leg: Leg): string[] => stdout.split('\n').filter((line) => line.startsWith(`${leg}: /`)).map((line) => line.slice(leg.length + 2));

// Both legs clean: the fakes' scripts, consumed in order, twice over.
export async function cleanScripts(env: Env): Promise<void> {
  await giveScripts(env, CLEAN_LEG, CLEAN_LEG);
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
