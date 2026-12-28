// A workspace's own step after Implement (src/execution/own-step.ts), through the
// real sf serve, runner and CLI with the fake Claude and Codex: what its answer leads to (the review round,
// one Fix before it, the stop review_failed and the two ways on from there), when it runs and when it does
// not, what its session gets, and every interruption while it runs: one attempt of the step, one result
// used, each session charged once. Every job that is not aborted, over its budget or without reviews ends ready.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFile, chmod, link, mkdir, readdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { scratchKey, scratchRoot } from '../src/agent-scratch.js';
import { refusalProved, sandboxHold } from '../src/execution/agent-holds.js';
import { AGENT_ROLES, type AgentRole, type SandboxRefusal } from '../src/execution/workflow-agent-launch.js';
import { commandStop } from '../src/execution/own-command.js';
import type { WorkflowPorts } from '../src/execution/workflow-dispatch-recovery.js';
import { STEP_CONTROLS } from '../src/execution/workflow-step-control.js';
import { explainInput, stopAnswers, stopId } from '../src/explain.js';
import { ownStepFailed, type OwnStepShown } from '../src/own-step-result.js';
import { jobUserMessages } from '../src/job-stream.js';
import { type Job, JobStore } from '../src/jobs.js';
import { saveRegistry } from '../src/registry.js';
import { REVIEW_DENIED_TOOLS } from '../src/review.js';
import { metricsOf, parseResult, type ResultFinding, type ReviewResult, skillResult } from '../src/review-results.js';
import { lockPath } from '../src/runner.js';
import { leftOut, MAX_ROW_FIX_BYTES, rowEnd, rowFixText } from '../src/execution/reader-fix.js';
import { MAX_COMMENTS } from '../src/last-review.js';
import { MAX_FIX_BYTES } from '../src/task-file.js';
import { MAX_OVERLAY_BYTES } from '../src/workflow-overlay.js';
import { buildWorkflow, validateEffectiveWorkflow } from '../src/workflow.js';
import { type AttemptRecord, CHECKPOINT_FILE, type WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import { evaluateSequential, type WorkflowContext, type WorkflowPosition, type WorkflowResult } from '../src/workflow-evaluator.js';
import { ROW_BYTES, ROW_LINE_BYTES, rowLengthProblems } from '../src/workflow-readers.js';
import { SNAPSHOT_FILE, workflowSnapshotDigest, type WorkflowSnapshotV1 } from '../src/workflow-snapshot.js';
import { STATE_VERSION, STATE_VERSION_FILE } from '../src/state-version.js';
import { killGroup } from './support/children.js';
import { fetchRaw } from './support/dashboard-client.js';
import { eventsOf, exists, gateEnv, mrText, worktreeOf } from './support/gate.js';
import {
  assertPathDenials, call, codexLog, codexScript, type Env, FAKE, FAKE_SKILLS, fakeBwrapBin, fakeCodex, fakeLog, newEnv, newRepo, putTask, reviewLog, reviewScript, runCli, runnerPids, script, serve, type Served, skillsSourceDir, stop, temp,
} from './support/harness.js';
import {
  answered as answerIn, APP, ask, command, earlierIn, eventually as within, LEFT, reader, scanTechnicalRetries, TICKET, world, type World as FactoryWorld,
} from './support/own-workflow.js';

const TIMEOUT = { timeout: 240_000 };
const T = 'O-1';
const STEP = 'human_review';
type Fields = Record<string, unknown>;

const FIRST = { write: { 'README.md': 'hello world\n' }, text: 'Report of iteration 1' };
const FIXED = { write: { 'README.md': 'hello reader\n' }, text: 'Done.' };
const FIXED_AGAIN = { write: { 'README.md': 'hello dear reader\n' }, text: '| R1 | fixed | Checked now. |' };
const PREPARED = { write: { [`.software-factory/${T}.mr.md`]: mrText(`feat(${T}): Greet the reader`) }, text: 'prepared' };
const verdict = (...items: Fields[]): Fields => ({ output: { verdict: items.length === 0 ? 'clean' : 'fix', summary: 'Read.', items, accepted_sensitive: [] } });
const CLEAN = verdict();
const FIX = verdict({ path: 'README.md', problem: 'It greets anyone.', expected: 'Check the reader first.', severity: 'major' });
const comment = (kind: string, text: string, line = 1): Fields => ({ path: 'README.md', line, text, kind });
const answer = (...comments: Fields[]): Fields => ({ output: { summary: 'One note.', comments } });
const CHANGE = comment('change', 'Greet the reader by name.');
const NOTHING = answer();
// What the fakes spend beside the step in a job without a Fix: the Implementer's session and the round.
const REST = 0.0123 + 0.0456;

// The step as the workflow file of the workspace inserts it (lines: more fields of it), and more of that file.
const overlay = (lines: string[] = [], more: string[] = []): string => [
  'schema_version: 1', 'extends: classic', 'insert_after:', '  - after: implement', '    step:', `      id: ${STEP}`, '      executor: claude', '      action: skill', '      skills: [human-review]',
  ...lines.map((line) => `      ${line}`), ...more, '',
].join('\n');

interface World { env: Env; repo: string; jobs: JobStore; dir: string; served: Served }
// turns, reviews (the own step's sessions and the Claude reviews in one order) and gates (none: the gate
// is off): the scripts. own: the workflow file. alone: the gate is the Task's only reviewer. task: a line at
// the end of the Task.
interface Setup { turns: Fields[]; reviews: Fields[]; gates?: Fields[]; own?: string; extra?: Record<string, string>; alone?: boolean; task?: string }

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
async function flow(name: string, { turns, reviews, gates, own = overlay(), extra, alone, task }: Setup, work: (w: World) => Promise<void>): Promise<void> {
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
const SIGN_IN = { subtype: 'error_during_execution', errors: ['The sign-in failed.'], costTotal: 0.1 };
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

// A bubblewrap that starts nothing while the file "refuse" stands in the home.
async function refusing(name: string): Promise<Record<string, string>> {
  const bin = join(temp, `own-${name}-bwrap`);
  await mkdir(bin);
  await writeFile(join(bin, 'bwrap'), `#!/bin/sh\n[ -e "$HOME/refuse" ] && exit 1\nexec '${join(fakeBwrapBin, 'bwrap')}' "$@"\n`, { mode: 0o755 });
  return { PATH: `${bin}:${fakeBwrapBin}:${process.env.PATH ?? ''}` };
}

const jobOf = async (w: World): Promise<Job> => (await w.jobs.read('app', T))!;
const checkpointOf = async (w: World): Promise<WorkflowCheckpointV1> => JSON.parse(await readFile(join(w.dir, CHECKPOINT_FILE), 'utf8')) as WorkflowCheckpointV1;
const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

async function eventually(what: string, w: World, condition: () => Promise<boolean>): Promise<void> {
  for (const deadline = Date.now() + 90_000; !(await condition()); await pause(50)) {
    if (Date.now() > deadline) {
      const { state, iteration, error } = await jobOf(w);
      assert.fail(`timed out waiting for ${what}: ${JSON.stringify({ state, iteration, error, sessions: await sessionsOf(w) })}`);
    }
  }
}
const inState = (w: World, state: Job['state'], code?: string): Promise<void> => eventually(`${state} ${code ?? ''}`, w, async () => {
  const job = await jobOf(w);
  assert.ok(job.state !== 'needs_human' || job.error?.code === code, `${JSON.stringify(job.error)} ${JSON.stringify(await sessionsOf(w))}`);
  return job.state === state;
});
const ready = (w: World): Promise<void> => inState(w, 'ready_for_human_review');
// The job's runner killed with its sessions, between beside nobody running, and a new sf serve.
async function killed(w: World, between: () => Promise<void> = async () => undefined): Promise<void> {
  await stop(w.served);
  for (const pid of await runnerPids(w.env.state)) {
    assert.ok(await killGroup(pid));
  }
  await between();
  w.served = await serve(w.env);
}
const runnerGone = (w: World): Promise<void> => eventually('the runner to end', w, async () => !(await exists(lockPath(w.dir))));
const home = (w: World, name: string): string => join(w.env.home, name);
async function done(w: World, ...args: string[]): Promise<void> {
  const { code, stdout, stderr } = await runCli(w.env, [args[0]!, 'app', T, ...args.slice(1)]);
  assert.equal(code, 0, stdout + stderr);
}

// The sessions of the own step and of the Claude review in their order, each with the iteration it read.
async function sessionsOf(w: World): Promise<string[]> {
  return (await reviewLog(w.env).catch(() => [])).map(({ prompt }) => {
    const own = /^Step (\S+) of ticket \S+, iteration (\d+):/.exec(prompt);
    return own !== null ? `${own[1]} ${own[2]}` : `review ${/^Code review of iteration (\d+) /.exec(prompt)?.[1]}`;
  });
}
const attemptsOf = (checkpoint: WorkflowCheckpointV1): AttemptRecord[] => Object.values(checkpoint.attempts).filter((each) => each.stepId === STEP);
const ownEvents = async (w: World): Promise<Fields[]> => (await eventsOf(w.env, T)).filter((event) => event.type === 'own_step');
// The step's unified results of an iteration, by their ids; every one parses.
async function resultsOf(w: World, iteration = 1): Promise<Array<{ id: string; result: ReviewResult }>> {
  const dir = w.jobs.iterationDir('app', T, iteration);
  const names = (await readdir(dir)).filter((name) => name.startsWith('skill.result-')).sort();
  return Promise.all(names.map(async (name) => {
    const result = parseResult(JSON.parse(await readFile(join(dir, name), 'utf8')));
    assert.ok(result !== undefined, name);
    return { id: name.slice('skill.result-'.length, -'.json'.length), result };
  }));
}
const fixOf = (w: World, iteration = 1): Promise<string | undefined> => w.jobs.readFix('app', T, { kind: 'iteration', n: iteration });
// The step's comments as the job's page gets them.
async function shownOf(w: World): Promise<OwnStepShown[]> {
  const { body } = await fetchRaw(new URL(`api/jobs/app/${T}/stream?from=0`, w.served.dashboard));
  return (JSON.parse(body) as { entries: Array<OwnStepShown & { t: string }> }).entries.filter((entry) => entry.t === 'own_step');
}

// The end of every flow of one attempt of the step on iteration 1: the attempt completed on the last
// result, every session charged once, in the run's total too (cost: what every session of the job is
// known to have spent). lost: the sessions that left no result.
async function charged(w: World, results: number, cost: number, lost: readonly string[] = []): Promise<void> {
  const checkpoint = await checkpointOf(w);
  const [attempt, ...others] = attemptsOf(checkpoint);
  assert.deepEqual([others.length, attempt!.disposition], [0, 'completed']);
  const ids = (await resultsOf(w)).map(({ id }) => id);
  assert.equal(ids.length, results);
  assert.deepEqual([...attempt!.settled_sessions ?? []].sort(), [...ids, ...lost].sort());
  assert.ok(attempt!.resultRef!.path.includes(ids.at(-1)!), 'bound to the last session\'s result');
  spentIs(checkpoint, cost);
}
const spentIs = ({ usage }: WorkflowCheckpointV1, cost: number): void => assert.ok(Math.abs(usage.claude_usd.total - cost) < 1e-6, `${usage.claude_usd.total} is not ${cost}`);

// The frozen run given a cost cap (null: none) or another change, as another claim would have frozen it, while no turn or runner writes it.
const capped = (w: World, usd: number | null): Promise<void> => refrozen(w, ({ workflow }) => void (workflow.limits.cost_usd = usd));
async function refrozen(w: World, change: (payload: WorkflowSnapshotV1) => void): Promise<void> {
  const { payload } = JSON.parse(await readFile(join(w.dir, SNAPSHOT_FILE), 'utf8')) as { payload: WorkflowSnapshotV1 };
  change(payload);
  const digest = workflowSnapshotDigest(payload);
  const checkpoint = await checkpointOf(w);
  await writeFile(join(w.dir, SNAPSHOT_FILE), `${JSON.stringify({ digest, payload }, null, 2)}\n`);
  await writeFile(join(w.dir, CHECKPOINT_FILE), JSON.stringify({ ...checkpoint, snapshot_digest: digest }));
}

describe('what the step\'s answer leads to', { concurrency: 4 }, () => {
  for (const [name, comments] of [['no comment', []], ['only questions', [comment('question', 'Which reader?'), comment('follow_up', 'Greet the writer.')]]] as const) {
    test(`${name}: one session of the step, then the round of iteration 1`, TIMEOUT, () => flow(`clean-${comments.length}`, { turns: [FIRST, PREPARED], reviews: [answer(...comments), CLEAN] }, async (w) => {
      await ready(w);
      assert.deepEqual([await sessionsOf(w), (await jobOf(w)).iteration, await fixOf(w)], [[`${STEP} 1`, 'review 1'], 1, undefined]);
      const [event, ...more] = await ownEvents(w);
      assert.deepEqual([more, event!.step, event!.iteration, event!.comments, event!.to_fix, event!.ignored], [[], STEP, 1, comments.length, 0, undefined]);
      await charged(w, 1, REST + 0.0456);
      assert.equal((await checkpointOf(w)).usage.claude_usd.complete, true);
    }));
  }

  test('a change comment: one Fix that names the step and holds the comment, then the round of iteration 2; no ledger entry, and with SF_MAX_ITERATIONS=1 the round\'s own Fix still follows', TIMEOUT, () => flow('change', {
    turns: [FIRST, FIXED, FIXED_AGAIN, PREPARED], reviews: [answer(comment('question', 'Which reader?'), comment('change', 'Greet the\nreader by name.', 3)), FIX, CLEAN], extra: { SF_MAX_ITERATIONS: '1' },
  }, async (w) => {
    await ready(w);
    assert.deepEqual([await sessionsOf(w), (await jobOf(w)).iteration], [[`${STEP} 1`, 'review 2', 'review 3'], 3]);
    assert.equal(await fixOf(w), `## Fix 1\n\nThe step ${STEP} read iteration 1 and asks for these changes:\n- \`README.md:3\`: Greet the reader by name.\n`);
    // The Implementer gets it as every Fix.
    assert.match((await fakeLog(w.env))[1]!.prompt, /Fix 1/);
    const ledger = await w.jobs.readLedger('app', T);
    assert.deepEqual(ledger.map((entry) => [entry.id, entry.problem, entry.iteration]), [['R1', 'It greets anyone.', 2]]);
    const checkpoint = await checkpointOf(w);
    const fixes = Object.values(checkpoint.attempts).filter((each) => each.stepId === 'fix').length;
    assert.deepEqual([attemptsOf(checkpoint).length, fixes], [1, 2]);
    assert.equal(checkpoint.usage.claude_usd.complete, true);
  }));

  // A question before the changes takes none of their 30 places.
  for (const [name, before, left] of [['31 change comments', [], '1 more comment was'], ['31 change comments behind a question', [comment('question', 'Which reader?')], '2 more comments were']] as const) {
    test(`${name}: the Fix lists 30, and its lead line says how many comments were left out`, TIMEOUT, () => flow(`many-${before.length}`, {
      turns: [FIRST, FIXED, PREPARED], reviews: [answer(...before, ...Array.from({ length: 31 }, (_each, n) => comment('change', `Change ${n + 1}.`, n + 1))), CLEAN],
    }, async (w) => {
      await ready(w);
      const lines = (await fixOf(w))!.trimEnd().split('\n').slice(2);
      assert.equal(lines[0], `The step ${STEP} read iteration 1 and asks for these changes (${left} left out: at most 30 are kept):`);
      assert.deepEqual(lines.slice(1), Array.from({ length: 30 }, (_each, n) => `- \`README.md:${n + 1}\`: Change ${n + 1}.`));
      assert.deepEqual((await ownEvents(w)).map((event) => [event.comments, event.to_fix]), [[30, 30]]);
    }));
  }

  test('findings: comments: no Fix; the change comment is on the job\'s page', TIMEOUT, () => flow('comments', { turns: [FIRST, PREPARED], reviews: [answer(CHANGE), CLEAN], own: overlay(['findings: comments']) }, async (w) => {
    await ready(w);
    assert.deepEqual([await sessionsOf(w), await fixOf(w)], [[`${STEP} 1`, 'review 1'], undefined]);
    assert.deepEqual((await shownOf(w)).map((entry) => [entry.step, entry.summary, entry.to_fix, entry.findings.map((finding) => [finding.text, finding.path, finding.line])]),
      [[STEP, 'One note.', 0, [['[change] Greet the reader by name.', 'README.md', 1]]]]);
    assert.match((await reviewLog(w.env))[0]!.prompt, /none goes to the change's author/);
  }));

  // The time limit leaves the second session, which has the same one, time to start on a busy machine.
  for (const [how, failure, said] of [
    ['an error', { subtype: 'error_max_turns', errors: ['Reached the turn limit.'] }, /error_max_turns/], ['no structured output', { noOutput: true }, /returned no structured output/], ['its time limit', { ...answer(CHANGE), holdAfterResult: 'held' }, /It reached its time limit of 15 seconds\./],
  ] as const) {
    test(`${how}: the stop names the step; Retry review runs the step in a new attempt, then the round`, TIMEOUT, () => flow(`failed-${how.length}`, {
      turns: [FIRST, PREPARED], reviews: [failure, NOTHING, CLEAN], own: overlay(['holdAfterResult' in failure ? 'timeout_ms: 15000' : 'effort: high']),
    }, async (w) => {
      await inState(w, 'needs_human', 'review_failed');
      const { message } = (await jobOf(w)).error!;
      assert.match(message, new RegExp(`^The step ${STEP} failed: .*\\nRetry review runs it again\\. A message goes to the Implementer, and the reviews follow without the step\\.$`));
      assert.match(message, said);
      const [event] = await ownEvents(w);
      assert.deepEqual([typeof event!.error, event!.timed_out], ['string', 'holdAfterResult' in failure ? true : undefined]);
      await done(w, 'review');
      await ready(w);
      assert.deepEqual(await sessionsOf(w), [`${STEP} 1`, `${STEP} 1`, 'review 1']);
      const checkpoint = await checkpointOf(w);
      assert.deepEqual(attemptsOf(checkpoint).map((each) => [each.disposition, each.settled_sessions?.length]), [['completed', 1], ['completed', 1]]);
      assert.deepEqual([checkpoint.superseded, Object.values(checkpoint.continuations!).map((each) => [each.action, typeof each.continued_at])], [undefined, [['rerun_review', 'string']]]);
    }));
  }

  // A Fix that cannot start for a moment, before its file is written and after: something is in the way, then gone.
  for (const [when, saved, block] of [
    ['before its file is saved', false, async (w: World) => {
      const { branch } = await jobOf(w);
      const git = join(w.repo, '.git');
      const head = await readFile(join(git, 'HEAD'), 'utf8');
      await writeFile(join(git, 'HEAD'), `ref: refs/heads/${branch}\n`);
      return () => writeFile(join(git, 'HEAD'), head);
    }],
    ['after its file is saved', true, async (w: World) => {
      const folder = join(w.repo, '.software-factory');
      await chmod(folder, 0o500);
      return () => chmod(folder, 0o700);
    }],
  ] as Array<[string, boolean, (w: World) => Promise<() => Promise<void>>]>) {
    for (const [how, command, turns] of [['Retry review', ['review'], [FIXED]], ['a message', ['say', 'Be polite.'], [FIXED, FIXED_AGAIN]]] as const) {
      test(`a Fix that cannot start, ${when}: the stop says that the changes were not sent; ${how} sends them, without a second session of the step`, TIMEOUT, () => flow(`unsent-${saved}-${command[0]}`, {
        turns: [FIRST, ...turns, PREPARED], reviews: [{ ...answer(CHANGE, ...Array.from({ length: 31 }, () => comment('question', 'Which reader?'))), startFile: 'step', waitFile: 'go' }, CLEAN],
      }, async (w) => {
        await eventually('the step', w, () => exists(home(w, 'step')));
        const free = await block(w);
        await writeFile(home(w, 'go'), '');
        await inState(w, 'needs_human', 'review_failed');
        await free();
        assert.equal((await fixOf(w)) !== undefined, saved);
        assert.ok((await jobOf(w)).error!.message.endsWith(`The changes the step ${STEP} asks for (1) were not sent to the Implementer. Retry review sends them, and so does a message, before your text.`));
        await done(w, ...command);
        await ready(w);
        const { iteration } = await jobOf(w);
        assert.deepEqual([await sessionsOf(w), (await checkpointOf(w)).superseded], [[`${STEP} 1`, `review ${iteration}`], undefined]);
        // The command keys the Fix it writes itself.
        assert.equal((await fixOf(w))!.replace(/<!-- continuation: \S+ -->\n\n/, ''), `## Fix 1\n\nThe step ${STEP} read iteration 1 and asks for these changes (2 more comments were left out: at most 30 are kept):\n- \`README.md:1\`: Greet the reader by name.\n`);
        const prompts = (await fakeLog(w.env)).map(({ prompt }) => prompt);
        assert.match(prompts[1]!, /Fix 1/);
        assert.equal(prompts.some((prompt) => prompt.includes('Be polite.')), command[0] === 'say');
      }));
    }
  }

  // With a condition of the workspace's own on the step fix too, one that a due Fix alone meets.
  const OWN_WHEN = ['steps:', '  fix: {when: {any: [{fact: simplify_due, equals: true}, {fact: fix_due, equals: true}]}}'];
  for (const [name, own] of [['', overlay()], [', findings: comments', overlay(['findings: comments'])], [', findings: comments and a condition of its own on fix', overlay(['findings: comments'], OWN_WHEN)]] as const) {
    test(`a failed answer${name}, a message instead: the Implementer's turn is a Fix, then the round without the step`, TIMEOUT, () => flow(`told-${name.length}`, { turns: [FIRST, FIXED, PREPARED], reviews: [{ noOutput: true }, CLEAN], own }, async (w) => {
      await inState(w, 'needs_human', 'review_failed');
      await done(w, 'say', 'Greet the reader.');
      await ready(w);
      const checkpoint = await checkpointOf(w);
      assert.deepEqual([await sessionsOf(w), (await jobOf(w)).iteration, checkpoint.superseded], [[`${STEP} 1`, 'review 2'], 2, undefined]);
      assert.deepEqual(['implement', 'fix'].map((id) => Object.values(checkpoint.attempts).filter((each) => each.stepId === id).length), [1, 1]);
    }));
  }
});

describe('when the step runs and what it gets', { concurrency: 4 }, () => {
  test('a message at the gate\'s failure in the first round: Implement runs again, the step reads iteration 2 with the message in its prompt, then the round', TIMEOUT, () => flow('gate', {
    turns: [FIRST, FIXED, PREPARED], reviews: [NOTHING, CLEAN, NOTHING, CLEAN], gates: [{ error: 'The gate broke.' }, { error: 'The gate broke.' }, CLEAN],
  }, async (w) => {
    await inState(w, 'needs_human', 'gate_failed');
    const gates = (await codexLog(w.env)).length;
    await codexScript(w.env, [CLEAN, CLEAN]);
    await done(w, 'say', 'Greet the reader.');
    await ready(w);
    assert.deepEqual([await sessionsOf(w), (await codexLog(w.env)).length - gates], [[`${STEP} 1`, 'review 1', `${STEP} 2`, 'review 2'], 1]);
    assert.deepEqual(attemptsOf(await checkpointOf(w)).map((each) => each.disposition), ['completed', 'completed']);
    const [before, , after] = (await reviewLog(w.env)).map(({ prompt }) => prompt);
    assert.ok(!before!.includes('user_decisions'), before);
    assert.match(after!, /\n<\/task_file>\n\n<user_decisions>\n<user_message iteration="2" at="[^"]+">\nGreet the reader\.\n<\/user_message>\n<\/user_decisions>\n\n<patch>\n/);
    assert.match(after!, /\n- The user's messages to the job [^\n]* Never ask to undo what a message asked for\. [^\n]*\n- Do not spawn sub-agents/);
  }));

  test('the session gets the step\'s model and effort, the whole folder of every skill it names, and the last review\'s tools and denials', TIMEOUT, () => flow('session', {
    turns: [FIRST, PREPARED], reviews: [NOTHING, CLEAN], own: overlay(['model: claude-own-model', 'effort: low']).replace('[human-review]', '[human-review, tone]'),
  }, async (w) => {
    await ready(w);
    const [run, review] = await reviewLog(w.env);
    assert.deepEqual(['--model=claude-own-model', '--effort=low'].filter((given) => !run!.argv.includes(given)), [], run!.argv.join(' '));
    assert.ok(!review!.argv.includes('--model=claude-own-model'));
    assert.equal(run!.cwd, worktreeOf(w.env, T));
    assert.ok(run!.argv.join(' ').includes('Read,Grep,Glob'), run!.argv.join(' '));
    assertPathDenials(run!.argv, w.env, worktreeOf(w.env, T), REVIEW_DENIED_TOOLS);
    assert.ok(run!.prompt.includes([
      '<review_method>', '<skill name="human-review">', '# Human review', '', 'Read every changed line as its next reader would.', '',
      '<skill_file path="CHECKLIST.md">', '- Names say what they hold.', '</skill_file>', '</skill>', '', '<skill name="tone">', 'Plain words only.', '</skill>', '</review_method>',
    ].join('\n')), run!.prompt);
    assert.match(run!.prompt, /no reviewer has read it yet/);
    assert.match(run!.prompt, /<patch>[\s\S]*\+hello world[\s\S]*<\/patch>/);
    const { result } = (await resultsOf(w))[0]!;
    assert.deepEqual([result.step_id, result.metrics.model, result.metrics.effort], [STEP, 'claude-own-model', 'low']);
  }));

  for (const [name, line] of [['a when that does not hold', 'when: { fact: simplify_due, equals: true }'], ['an optional step switched off', 'optional: true']] as const) {
    test(`${name}: the round follows Implement at once`, TIMEOUT, () => flow(`skipped-${line.length}`, {
      turns: [FIRST, PREPARED], reviews: [CLEAN], own: overlay([line, ...(line.startsWith('optional') ? ['enabled: false'] : [])]),
    }, async (w) => {
      await ready(w);
      assert.deepEqual([await sessionsOf(w), await ownEvents(w), attemptsOf(await checkpointOf(w))], [['review 1'], [], []]);
    }));
  }

  test('a job with review: codex: the step, then the gate alone', TIMEOUT, () => flow('alone', { turns: [FIRST, PREPARED], reviews: [NOTHING], gates: [CLEAN], alone: true }, async (w) => {
    await ready(w);
    assert.deepEqual([await sessionsOf(w), (await codexLog(w.env)).length], [[`${STEP} 1`], 1]);
  }));

  test('a run over its budget: no session of the step, and the budget\'s stop', TIMEOUT, () => flow('budget', { turns: [{ ...FIRST, startFile: 'first', waitFile: 'go' }], reviews: [] }, async (w) => {
    await eventually('the first turn', w, () => exists(home(w, 'first')));
    await capped(w, 0.01);
    await writeFile(home(w, 'go'), '');
    await eventually('the budget\'s stop', w, async () => (await jobOf(w)).state === 'needs_human');
    assert.match((await jobOf(w)).error!.message, /budget|cost/i);
    await runnerGone(w);
    assert.deepEqual([await sessionsOf(w), await ownEvents(w)], [[], []]);
  }));

  test('SF_REVIEW=off: the step does not run, and the job waits in awaiting_review', TIMEOUT, () => flow('off', { turns: [FIRST], reviews: [], extra: { SF_REVIEW: 'off' } }, async (w) => {
    await inState(w, 'awaiting_review');
    await pause(1_500);
    assert.deepEqual([await sessionsOf(w), (await jobOf(w)).state], [[], 'awaiting_review']);
  }));
});

// ---------- A row: several readers after Implement ----------

// The workflow file with a reader after Implement for each ID, in this order, each with more fields of it.
const rowOf = (readers: Record<string, string[]>, more: string[] = []): string => [
  'schema_version: 1', 'extends: classic', 'insert_after:',
  ...Object.entries(readers).flatMap(([id, lines]) => ['  - after: implement', '    step:', `      id: ${id}`, ...(lines.some((line) => line.startsWith('executor:')) ? [] : ['      executor: claude']), '      action: skill', '      skills: [human-review]', ...lines.map((line) => `      ${line}`)]),
  ...more, '',
].join('\n');
const THREE = rowOf({ first: [], second: [], third: ['findings: comments'] });
const FIXES = rowOf({ first: [], second: [], third: [] });
const asking = (text: string, more: Fields = {}): Fields => ({ ...answer(comment('change', text)), ...more });
const asked = (stepId: string, text: string, iteration = 1): string => `The step ${stepId} read iteration ${iteration} and asks for these changes:\n- \`README.md:1\`: ${text}`;
const fixText = (...blocks: string[]): string => `## Fix 1\n\n${blocks.join('\n\n')}\n`;
// The Fix without the key that a command's own Fix carries.
const sentFix = async (w: World, iteration = 1): Promise<string | undefined> => (await fixOf(w, iteration))?.replace(/<!-- continuation: \S+ -->\n\n/, '');
const turnsOf = async (w: World): Promise<string[]> => (await fakeLog(w.env)).map(({ prompt }) => prompt);
const nextOf = async (w: World): Promise<string> => (await jobOf(w)).error!.message.split('\n').at(-1)!;
// The person's messages as the Stream shows them.
async function wordsOf(w: World): Promise<string[]> {
  const { body } = await fetchRaw(new URL(`api/jobs/app/${T}/stream?from=0`, w.served.dashboard));
  return (JSON.parse(body) as { entries: Array<{ t: string; text: string }> }).entries.filter((entry) => entry.t === 'user').map(({ text }) => text);
}
// Every session of the row settled once, in the order of their visits. A command that follows a saved
// answer leaves the next reader's visit without a session, and gives it one of its own.
async function settledOnce(w: World, cost: number): Promise<void> {
  const checkpoint = await checkpointOf(w);
  const visits = Object.values(checkpoint.attempts).filter(({ stepId, disposition, admitted_at }) => ['first', 'second', 'third'].includes(stepId) && !(disposition === 'interrupted' && admitted_at === undefined));
  assert.deepEqual(visits.map((each) => [each.disposition, each.settled_sessions]), (await resultsOf(w)).map(({ id }) => ['completed', [id]]));
  spentIs(checkpoint, cost);
}
const WORDS = 'Be polite.';
const FAILED = { noOutput: true };

describe('several steps after Implement: a row', { concurrency: 4 }, () => {
  test('three readers read the same change one after the other, and what two of them ask for goes to the Implementer in one Fix; the third only comments, the reviews read the new version, and no reader runs again', TIMEOUT, () => flow('row', {
    turns: [FIRST, FIXED, FIXED_AGAIN, PREPARED], reviews: [asking('Name the reader.', { costTotal: 0.1 }), { ...answer(comment('question', 'Which reader?'), comment('change', 'Say hello.')), costTotal: 0.2 }, asking('Greet all.', { costTotal: 0.3 }), FIX, CLEAN], own: THREE, extra: { SF_MAX_ITERATIONS: '1' },
  }, async (w) => {
    await ready(w);
    assert.deepEqual([await sessionsOf(w), (await jobOf(w)).iteration], [['first 1', 'second 1', 'third 1', 'review 2', 'review 3'], 3]);
    assert.equal(await fixOf(w), fixText(asked('first', 'Name the reader.'), asked('second', 'Say hello.')));
    // The readers' Fix has no ledger entry and counts for no cap: the round's own Fix still followed.
    assert.deepEqual((await w.jobs.readLedger('app', T)).map(({ id, iteration }) => [id, iteration]), [['R1', 2]]);
    const prompts = (await reviewLog(w.env)).slice(0, 3).map(({ prompt }) => prompt);
    const patches = prompts.map((prompt) => /<patch>[\s\S]*<\/patch>/.exec(prompt)![0]);
    assert.ok(patches[0]!.includes('+hello world'));
    assert.deepEqual(patches.slice(1), [patches[0], patches[0]]);
    assert.deepEqual((await ownEvents(w)).map((event) => [event.step, event.comments, event.to_fix, event.ignored]), [['first', 1, 1, undefined], ['second', 2, 1, undefined], ['third', 1, 0, undefined]]);
    assert.deepEqual((await shownOf(w)).map((entry) => [entry.step, entry.to_fix, entry.findings.length]), [['first', 1, 1], ['second', 1, 2], ['third', 0, 1]]);
    assert.deepEqual((await resultsOf(w)).map(({ result }) => [result.step_id, result.metrics.cost_usd]), [['first', 0.1], ['second', 0.2], ['third', 0.3]]);
    await settledOnce(w, REST + 0.0456 + 0.6);
    // Each has what the ones before it said, and the third is told what becomes of their changes too.
    const told = 'What a step with the status findings asks to change goes to the Implementer in any case: do not ask for it again.';
    assert.ok(!prompts[0]!.includes('earlier_steps'), prompts[0]);
    assert.match(prompts[1]!, new RegExp(`\\nThe latest results of the steps that read before you are in <earlier_steps>, the oldest first\\. ${told}\\n<earlier_steps>\\n\\[\\{"step":"first".*Name the reader\\..*\\]\\n</earlier_steps>\\n\\n<patch>`));
    assert.match(prompts[2]!, new RegExp(`${told}\\n<earlier_steps>\\n\\[\\{"step":"first".*"step":"second".*\\]\\n</earlier_steps>`));
    assert.doesNotMatch(prompts[2]!, /"step":"implement"/);
  }));

  // later is a last reader that does not run, and one of another condition stands before it.
  test('without a change there is no Fix; readers that are off or whose condition does not hold are passed by, also as the last one', TIMEOUT, () => flow('row-clean', {
    turns: [FIRST, PREPARED], reviews: [answer(comment('question', 'Which reader?')), NOTHING, CLEAN],
    own: rowOf({ first: [], off: ['optional: true', 'enabled: false'], second: [], later: ['when: {result: first, status: findings}'] }),
  }, async (w) => {
    await ready(w);
    assert.deepEqual([await sessionsOf(w), await fixOf(w), (await jobOf(w)).iteration], [['first 1', 'second 1', 'review 1'], undefined, 1]);
    assert.deepEqual(Object.values((await checkpointOf(w)).attempts).map(({ stepId }) => stepId).slice(0, 4), ['implement', 'first', 'second', 'review_round']);
  }));

  test('a condition sees that the reader before it asked for a change and that no Fix is due yet; the last one is passed by, and the change is sent', TIMEOUT, () => flow('row-when', {
    turns: [FIRST, FIXED, PREPARED], reviews: [asking('Name the reader.'), NOTHING, CLEAN],
    own: rowOf({ first: [], passed: ['when: {result: first, status: pass}'], second: ['when: {result: first, status: findings}'], due: ['when: {fact: fix_due, equals: true}'] }),
  }, async (w) => {
    await ready(w);
    assert.deepEqual([await sessionsOf(w), await fixOf(w)], [['first 1', 'second 1', 'review 2'], fixText(asked('first', 'Name the reader.'))]);
  }));

  test('SF_REVIEW=off: no reader of the row runs', TIMEOUT, () => flow('row-off', { turns: [FIRST], reviews: [], own: THREE, extra: { SF_REVIEW: 'off' } }, async (w) => {
    await inState(w, 'awaiting_review');
    await pause(1_500);
    assert.deepEqual([await sessionsOf(w), (await jobOf(w)).state], [[], 'awaiting_review']);
  }));

  // Only a template of the factory can hold such a transition, so the frozen workflow gets it here.
  test('a transition from Implement on a pass leads past the row: no reader reads', TIMEOUT, () => flow('row-past', { turns: [{ ...FIRST, startFile: 'first', waitFile: 'go' }, PREPARED], reviews: [CLEAN], own: rowOf({ first: [], second: [] }) }, async (w) => {
    await eventually('the first turn', w, () => exists(home(w, 'first')));
    await refrozen(w, ({ workflow }) => {
      workflow.transitions!.push({ id: 'past', from: { node: 'implement', status: 'pass' }, to: 'review_round' });
      validateEffectiveWorkflow(workflow);
    });
    await writeFile(home(w, 'go'), '');
    await ready(w);
    assert.deepEqual([await sessionsOf(w), await ownEvents(w), (await jobOf(w)).iteration], [['review 1'], [], 1]);
  }));

  // The second of three readers fails. passing: the third one's condition asks for the pass of the second.
  for (const [what, first, blocks] of [['after a change of the first', asking('Name the reader.'), [asked('first', 'Name the reader.')]], ['without a change before it', NOTHING, []]] as const) {
    const [before, key] = [blocks.length > 0 ? ' with what the readers before it asked for,' : '', `row-failed-${blocks.length}`];
    test(`the second of three readers fails ${what}: Retry review runs it again, then the third`, TIMEOUT, () => flow(`${key}-review`, {
      turns: [FIRST, FIXED, PREPARED], reviews: [first, FAILED, asking('Say hello.'), NOTHING, CLEAN], own: FIXES,
    }, async (w) => {
      await inState(w, 'needs_human', 'review_failed');
      assert.match((await jobOf(w)).error!.message, /^The step second failed: /);
      assert.equal(await nextOf(w), `Retry review runs it again. A message goes to the Implementer,${before} and the reviews follow without the step and the readers after it.`);
      await done(w, 'review');
      await ready(w);
      assert.deepEqual([await sessionsOf(w), await sentFix(w), (await turnsOf(w)).length], [['first 1', 'second 1', 'second 1', 'third 1', 'review 2'], fixText(...blocks, asked('second', 'Say hello.')), 3]);
    }));

    for (const passing of [false, true]) {
      test(`the second of three readers fails ${what}, a message instead${passing ? ', where the third runs only after its pass' : ''}: one turn has the change and the words, and the reviews follow without the third`, TIMEOUT, () => flow(`${key}-say-${passing}`, {
        turns: [FIRST, FIXED, PREPARED], reviews: [first, FAILED, CLEAN], own: passing ? rowOf({ first: [], second: [], third: ['when: {result: second, status: pass}'] }) : FIXES,
      }, async (w) => {
        await inState(w, 'needs_human', 'review_failed');
        assert.equal(await nextOf(w), `Retry review runs it again. A message goes to the Implementer,${before} and the reviews follow without the step${passing ? '' : ' and the readers after it'}.`);
        await done(w, 'say', WORDS);
        await ready(w);
        const turns = await turnsOf(w);
        assert.deepEqual([await sessionsOf(w), await sentFix(w), turns.length, (await jobOf(w)).iteration, await wordsOf(w)], [['first 1', 'second 1', 'review 2'], blocks.length > 0 ? fixText(...blocks) : undefined, 3, 2, [WORDS]]);
        assert.ok(turns[1]!.includes(WORDS), turns[1]);
        assert.equal(/Fix 1/.test(turns[1]!), blocks.length > 0, turns[1]);
        const { attempts, superseded } = await checkpointOf(w);
        assert.deepEqual([superseded, Object.values(attempts).filter(({ stepId }) => ['implement', 'fix'].includes(stepId)).map(({ stepId }) => stepId)], [undefined, ['implement', 'fix']]);
      }));
    }
  }

  for (const [how, command, sessions] of [['Retry review runs it and sends one Fix', ['review'], ['first 1', 'second 1', 'third 1', 'third 1', 'review 2']], ['a message sends the changes and the words in one turn', ['say', WORDS], ['first 1', 'second 1', 'third 1', 'review 2']]] as const) {
    test(`the last of three readers fails: ${how}`, TIMEOUT, () => flow(`row-last-${command[0]}`, {
      turns: [FIRST, FIXED, PREPARED], reviews: [asking('Name the reader.'), asking('Say hello.'), FAILED, ...(command[0] === 'review' ? [NOTHING] : []), CLEAN], own: FIXES,
    }, async (w) => {
      await inState(w, 'needs_human', 'review_failed');
      assert.equal(await nextOf(w), 'Retry review runs it again. A message goes to the Implementer, with what the readers before it asked for, and the reviews follow without the step.');
      await done(w, ...command);
      await ready(w);
      const turns = await turnsOf(w);
      assert.deepEqual([await sessionsOf(w), await sentFix(w), turns.length], [[...sessions], fixText(asked('first', 'Name the reader.'), asked('second', 'Say hello.')), 3]);
      assert.deepEqual([/Fix 1/.test(turns[1]!), turns[1]!.includes(WORDS), await wordsOf(w)], [true, command[0] === 'say', command[0] === 'say' ? [WORDS] : []]);
    }));
  }

  for (const [how, command, sessions] of [['Retry review runs it, and the reviews follow without a Fix', ['review'], ['first 1', 'second 1', 'third 1', 'third 1', 'review 1']], ['a message goes to the Implementer alone', ['say', WORDS], ['first 1', 'second 1', 'third 1', 'review 2']]] as const) {
    test(`the last of three readers fails and no other asked for a change: ${how}`, TIMEOUT, () => flow(`row-last-none-${command[0]}`, {
      turns: [FIRST, ...(command[0] === 'say' ? [FIXED] : []), PREPARED], reviews: [NOTHING, NOTHING, FAILED, ...(command[0] === 'review' ? [NOTHING] : []), CLEAN], own: FIXES,
    }, async (w) => {
      await inState(w, 'needs_human', 'review_failed');
      assert.equal(await nextOf(w), 'Retry review runs it again. A message goes to the Implementer, and the reviews follow without the step.');
      await done(w, ...command);
      await ready(w);
      assert.deepEqual([await sessionsOf(w), await fixOf(w), await wordsOf(w), (await turnsOf(w)).map((prompt) => prompt.includes(WORDS))], [[...sessions], undefined, command[0] === 'say' ? [WORDS] : [], command[0] === 'say' ? [false, true, false] : [false, false]]);
    }));
  }

  // The first walk ends with the reviews' own failure, and the message there leads back to Implement.
  test('a route back to Implement starts the row anew: all readers read the new version, and one that is skipped leaves nothing of its earlier result', TIMEOUT, () => flow('row-anew', {
    turns: [FIRST, FIXED, { ...FIXED_AGAIN, text: 'Politer.' }, PREPARED],
    reviews: [answer(comment('question', 'Who reads it?')), NOTHING, answer(comment('question', 'Which of them?')), NOTHING, NOTHING, CLEAN, asking('Name the reader.'), asking('Greet all.'), CLEAN],
    gates: [{ error: 'The gate broke.' }, { error: 'The gate broke.' }],
    own: rowOf({ first: [], second: ['when: {result: first, status: pass}'], third: ['when: {result: second, status: pass}'], fourth: [] }, ['insert_before:', '  - before: implement', '    step: {id: early, executor: claude, action: skill, skills: [human-review]}']),
  }, async (w) => {
    await inState(w, 'needs_human', 'gate_failed');
    await codexScript(w.env, [CLEAN]);
    await done(w, 'say', WORDS);
    await ready(w);
    // The session before Implement has no iteration in its prompt.
    assert.deepEqual((await sessionsOf(w)).slice(1), ['first 1', 'second 1', 'third 1', 'fourth 1', 'review 1', 'first 2', 'fourth 2', 'review 3']);
    assert.equal((await sentFix(w, 2))!.replace(/^## Fix \d+\n\n/, ''), `${asked('first', 'Name the reader.', 2)}\n\n${asked('fourth', 'Greet all.', 2)}\n`);
    const readBefore = (await reviewLog(w.env)).map(({ prompt }) => {
      const block = /\n<earlier_steps>\n(.*)\n<\/earlier_steps>/.exec(prompt)?.[1];
      return block === undefined ? undefined : (JSON.parse(block) as Array<{ step: string; status: string }>).map(({ step, status }) => `${step} ${status}`);
    });
    assert.deepEqual(readBefore, [
      undefined, ['early pass'], ['early pass', 'first pass'], ['early pass', 'first pass', 'second pass'], ['early pass', 'first pass', 'second pass', 'third pass'], undefined,
      ['early pass'], ['early pass', 'first findings'], undefined,
    ]);
    assert.ok((await reviewLog(w.env)).slice(6, 8).every(({ prompt }) => prompt.includes('+hello reader')));
  }));

  test('the changes that a reader asked for before Implement ran again are no part of the row\'s Fix, in the live run and after a restart alike', () => {
    const own = (id: string): Fields => ({ id, executor: 'claude', action: 'skill', skills: ['tdd'] });
    const { workflow } = buildWorkflow('own', JSON.stringify({
      schema_version: 1, id: 'own', limits: { iterations: null, cost_usd: null, codex_tokens: null }, facts: ['fix_due'],
      bindings: { executors: { claude: { kind: 'agent', handler: 'claude' } }, actions: Object.fromEntries(['implement', 'fix', 'skill', 'simplify'].map((handler) => [handler, { executor: 'claude', handler }])) },
      flow: { id: 'root', kind: 'sequential', children: [
        { id: 'implement', executor: 'claude', action: 'implement' }, own('first'), { ...own('second'), when: { result: 'first', status: 'findings' } },
        { id: 'fix', executor: 'claude', action: 'fix', when: { fact: 'fix_due', equals: true } }, { id: 'polish', executor: 'claude', action: 'simplify' },
      ] },
      transitions: [{ id: 'anew', from: { node: 'polish', status: 'fail' }, to: 'implement', cap: 1 }],
    }));
    const change = { fingerprint: 'f', severity: 'major', path: null, line: null, text: '[change] Say hello.' } as unknown as ResultFinding;
    const visit = (stepId: string, status: 'pass' | 'findings', attempt: string): [string, WorkflowResult] => [stepId, { stepId, attempt, status, findings: status === 'findings' ? [change] : [] }];
    const ran = ['implement', 'first', 'second', 'fix', 'polish', 'implement', 'first'].map((stepId, n) => [`a${n}`, { stepId, disposition: 'completed' }]);
    const context = { facts: {}, results: Object.fromEntries([visit('second', 'findings', 'a2'), visit('implement', 'pass', 'a5'), visit('first', 'pass', 'a6')]), attempts: Object.fromEntries(ran), usage: { claude_usd: 0, codex_tokens: 0 }, edgeUses: {}, now: 0 } as unknown as WorkflowContext;
    const decision = evaluateSequential(workflow, { stepId: 'first', attempt: 'a6', edgeUses: {} } as unknown as WorkflowPosition, context.results.first as WorkflowResult, context);
    assert.deepEqual(['to' in decision && decision.to, decision.findings], ['polish', []]);
    const row = rowEnd(workflow, { attempts: context.attempts!, results: context.results as WorkflowCheckpointV1['results'], context: { facts: {} } as WorkflowCheckpointV1['context'] }, 'first');
    assert.deepEqual(row, { left: [], asked: [], changes: 0, mixed: false, halted: false });
  });

  // What a reader with findings: comments proposes can be asked for again. For Codex the second line of the prompt stays its own.
  test('the prompt of a later reader says what becomes of the changes only after a reader that asked for some, not after one that only comments; Codex reads in the row with its own line on the tools', TIMEOUT, () => flow('row-prompts', {
    turns: [FIRST, FIXED, PREPARED], reviews: [asking('Greet all.'), NOTHING, asking('Name the reader.'), CLEAN], gates: [NOTHING, CLEAN],
    own: rowOf({ first: ['findings: comments'], second: [], third: [], fourth: ['executor: codex', 'findings: comments'] }),
  }, async (w) => {
    await ready(w);
    assert.deepEqual([await sessionsOf(w), await fixOf(w)], [['first 1', 'second 1', 'third 1', 'review 2'], fixText(asked('third', 'Name the reader.'))]);
    const told = 'What a step with the status findings asks to change goes to the Implementer in any case';
    const [, second, third] = (await reviewLog(w.env)).map(({ prompt }) => prompt);
    const codex = (await codexLog(w.env))[0]!.prompt;
    assert.deepEqual([second!, third!, codex].map((prompt) => [prompt.includes('\n<earlier_steps>\n'), prompt.includes(told), prompt.includes('Greet all.')]), [[true, false, true], [true, false, true], [true, true, true]]);
    assert.match(codex.split('\n')[1]!, /^The current directory is the job's worktree: it holds the change, not committed\. .*You work read-only and have no network/);
  }));
});

// ---------- A row with commands and questions ----------

const inserted = (...steps: string[]): string => `insert_after:\n${steps.map((step) => `  - {after: implement, step: ${step}}\n`).join('')}`;
const mixed = (...steps: string[]): string => `schema_version: 1\nextends: classic\n${inserted(...steps)}`;
// A command that writes its name down each time it runs.
const noted = (id: string, shell = 'true', more = ''): string => command(id, `echo ${id} >> "$HOME/ran"; ${shell}`, more);
const ranOf = async (at: string): Promise<string[]> => (await readFile(join(at, 'ran'), 'utf8').catch(() => '')).split('\n').filter((line) => line !== '');
const ranIn = (w: World): Promise<string[]> => ranOf(w.env.home);
const GO = 'Is it good enough?';
const ASKS_GO = `The step go asks: ${GO}`;
const TESTS_FAIL = 'echo "2 tests failed"; exit 3';
const endedWith = (id: string, code: number, output: string, iteration = 1): string => `The step ${id} ran its command on iteration ${iteration}, and it ended with exit code ${code}. The end of its output:\n\n\`\`\`text\n${output}\n\`\`\``;
const saysWords = (words?: string): string => (words === undefined ? '' : `\nIt says: ${words}`);
const saidNo = (words?: string, question = GO): string => `The step go asked: ${question} The answer is No.${saysWords(words)}`;
const unseen = (id: string, words?: string): string => `The step ${id} ran its command on iteration 1. Nobody saw how it ended, and a person says that it failed.${saysWords(words)}`;
// Hangs until the file "release" stands in the home, over its time limit before that.
const HANGS = 'until [ -e "$HOME/release" ]; do sleep 0.05; done';
const LIMITED = ', timeout_ms: 2000';
const OVER_TIME = /^The step setup has no result\. It reached its time limit of 2 seconds\. What its command did is not known\. Check that first, because sf retry runs it again\.$/;
const CUT_OFF = 'The step setup has no result. Its command was cut off while it ran. What its command did is not known. Check that first, because sf retry runs it again.';
const visitsOf = async (w: World): Promise<string[]> => Object.values((await checkpointOf(w)).attempts).map(({ stepId }) => stepId).filter((stepId) => !['review_round', 'claude_review'].includes(stepId));
const answers = (w: World, ...words: string[]): Promise<void> => done(w, 'answer', ...words);
async function asksGo(w: World, last = ''): Promise<void> {
  await inState(w, 'needs_human', 'workflow_question');
  assert.equal((await jobOf(w)).error!.message, `${ASKS_GO}${last}`);
}
async function unknownEnd(w: World, message: RegExp = OVER_TIME): Promise<void> {
  await inState(w, 'needs_human', 'own_command_unknown');
  assert.match((await jobOf(w)).error!.message, message);
}
async function refusedWith(w: World, words: string, ...args: string[]): Promise<void> {
  const { code, stdout, stderr } = await runCli(w.env, [args[0]!, 'app', T, ...args.slice(1)]);
  assert.notEqual(code, 0, args[0]);
  assert.ok((stdout + stderr).includes(words), stdout + stderr);
}
type Row = Job & { ticket: string; now: { who: string; what: string } | null; actions: Array<{ action: string }>; availability: Record<string, string>; stop_code: string | null };
async function boardRow(w: World): Promise<Row> {
  const { body } = await fetchRaw(new URL('api/jobs', w.served.dashboard));
  return (JSON.parse(body) as { jobs: Row[] }).jobs.find(({ ticket }) => ticket === T)!;
}
const YES_NO = ['answer-yes', 'answer-no'];

// What a stop of the row offers: the answers, with a Retry only for a command, and nothing that goes past it.
async function controlsAt(w: World, retry: boolean): Promise<void> {
  const before = await jobOf(w);
  const row = await boardRow(w);
  assert.deepEqual(['early_step' in row, row.actions.map(({ action }) => action)], [false, [...(retry ? ['retry'] : []), ...YES_NO, 'abort']]);
  assert.ok(row.availability.say !== '' && row.availability.goon !== '', JSON.stringify(row.availability));
  assert.deepEqual([...YES_NO.map((id) => row.availability[id]), row.availability.retry === ''], ['', '', retry]);
  const words = ({ command: line }: { command: string }): string => line.replace(` app ${T}`, '');
  const offered = [...(retry ? ['sf retry'] : []), 'sf answer yes', 'sf answer no', 'sf abort'];
  assert.deepEqual([(await explainInput(w.jobs, before)).answers.map(words), stopAnswers(before, { ledger: [], review: undefined, earlyStep: true }).map(words)], [offered, offered]);
  assert.equal(stopId(before) === null, !retry, 'a question gets no generated explanation');
  for (const args of [['say', WORDS], ['review'], ['accept']]) {
    await refusedWith(w, STEP_CONTROLS, ...args);
  }
  assert.deepEqual([(await jobOf(w)).updated_at, (await jobOf(w)).error], [before.updated_at, before.error]);
}

describe('commands and questions after Implement', { concurrency: 4 }, () => {
  test('a command that fails, a reader that asks for a change, a No with words and a command that passes: one Fix with three blocks in their order, the reviews read its version, and nothing of the row runs again', TIMEOUT, () => flow('mixed', {
    turns: [FIRST, FIXED, PREPARED], reviews: [asking('Name the reader.'), CLEAN], own: mixed(noted('setup', TESTS_FAIL), reader('first'), ask('go', GO), noted('last', 'echo fine')),
  }, async (w) => {
    await asksGo(w);
    await answers(w, 'no', 'Too', 'windy.');
    await ready(w);
    assert.deepEqual([await fixOf(w), await sessionsOf(w), await ranIn(w), (await jobOf(w)).iteration], [fixText(endedWith('setup', 3, '2 tests failed'), asked('first', 'Name the reader.'), saidNo('Too windy.')), ['first 1', 'review 2'], ['setup', 'last'], 2]);
    assert.deepEqual((await visitsOf(w)).slice(0, 7), ['implement', 'setup', 'first', 'go', 'last', 'fix', 'clean']);
    assert.match((await turnsOf(w))[1]!, /Fix 1/);
    // Each result stands in the Stream of its iteration, once.
    assert.deepEqual((await ownEvents(w)).map(({ step, iteration, exit_code: code, answer: said, summary }) => [step, iteration, code, said, summary]), [
      ['setup', 1, 3, undefined, '2 tests failed'], ['first', 1, undefined, undefined, 'One note.'], ['go', 1, undefined, 'no', 'Too windy.'], ['last', 1, 0, undefined, 'fine'],
    ]);
    assert.deepEqual((await shownOf(w)).map(({ step }) => step), ['setup', 'first', 'go', 'last']);
    assert.deepEqual(await w.jobs.readLedger('app', T), []);
  }));

  // Each kind alone, and as the first step of a mixed row.
  for (const [what, steps, said, reviews, blocks] of [
    ['a failed command alone', [noted('setup', TESTS_FAIL)], false, [], [endedWith('setup', 3, '2 tests failed')]],
    ['a No alone', [ask('go', GO)], true, [], [saidNo()]],
    ['a failed command before a reader without a change', [noted('setup', TESTS_FAIL), reader('first')], false, [NOTHING], [endedWith('setup', 3, '2 tests failed')]],
    ['a No before a reader without a change', [ask('go', GO), reader('first')], true, [NOTHING], [saidNo()]],
    ['a reader with a change before a command that passes', [reader('first'), noted('setup')], false, [asking('Name the reader.')], [asked('first', 'Name the reader.')]],
  ] as const) {
    test(`${what} makes one Fix of one block`, TIMEOUT, () => flow(`one-${what.length}`, { turns: [FIRST, FIXED, PREPARED], reviews: [...reviews, CLEAN], own: mixed(...steps) }, async (w) => {
      if (said) {
        await asksGo(w);
        await answers(w, 'no');
      }
      await ready(w);
      assert.deepEqual([await fixOf(w), (await jobOf(w)).iteration, (await ranIn(w)).length, (await turnsOf(w)).length], [fixText(...blocks), 2, steps.some((step) => step.includes('setup')) ? 1 : 0, 3]);
    }));
  }

  test('all pass: no Fix; a step that is off and one whose condition does not hold are passed by, also as the last one', TIMEOUT, () => flow('mixed-pass', {
    turns: [FIRST, PREPARED], reviews: [answer(comment('question', 'Which reader?')), CLEAN],
    own: mixed(noted('setup'), noted('off', 'exit 3', ', optional: true, enabled: false'), ask('go', GO), reader('first'), noted('mourn', 'exit 3', ', when: {result: setup, status: fail}')),
  }, async (w) => {
    await asksGo(w);
    await answers(w, 'yes', 'Clear skies.');
    await ready(w);
    assert.deepEqual([await fixOf(w), await ranIn(w), await sessionsOf(w), (await jobOf(w)).iteration], [undefined, ['setup'], ['first 1', 'review 1'], 1]);
  }));

  test('a condition sees the failure of the command before it, and that no Fix is due yet; the last step is passed by, and the failure is sent', TIMEOUT, () => flow('mixed-when', {
    turns: [FIRST, FIXED, PREPARED], reviews: [CLEAN],
    own: mixed(noted('setup', TESTS_FAIL), noted('mourn', 'true', ', when: {result: setup, status: fail}'), noted('due', 'true', ', when: {fact: fix_due, equals: true}'), reader('late', ', when: {result: setup, status: pass}')),
  }, async (w) => {
    await ready(w);
    assert.deepEqual([await fixOf(w), await ranIn(w), await sessionsOf(w)], [fixText(endedWith('setup', 3, '2 tests failed')), ['setup', 'mourn'], ['review 2']]);
  }));

  test('a last command that runs only after a failure and fails too stands in the same Fix', TIMEOUT, () => flow('mixed-when-last', {
    turns: [FIRST, FIXED, PREPARED], reviews: [CLEAN], own: mixed(noted('setup', TESTS_FAIL), noted('logs', "echo 'a ``` in the log'; exit 4", ', when: {result: setup, status: fail}')),
  }, async (w) => {
    await ready(w);
    // A longer fence keeps the output in its block.
    const logs = endedWith('logs', 4, 'a ``` in the log').replace('```text', '````text').replace(/```$/, '````');
    assert.deepEqual([await fixOf(w), await ranIn(w)], [fixText(endedWith('setup', 3, '2 tests failed'), logs), ['setup', 'logs']]);
  }));

  test('SF_REVIEW=off: no command runs and no question is asked', TIMEOUT, () => flow('mixed-off', { turns: [FIRST], reviews: [], own: mixed(noted('setup'), ask('go', GO)), extra: { SF_REVIEW: 'off' } }, async (w) => {
    await inState(w, 'awaiting_review');
    await pause(1_500);
    assert.deepEqual([await ranIn(w), (await jobOf(w)).state, await ownEvents(w)], [[], 'awaiting_review', []]);
    // Nothing runs, so nothing says that a command does.
    assert.notEqual((await boardRow(w)).now?.what, 'running its command');
    await done(w, 'pause');
    assert.deepEqual([(await jobOf(w)).paused?.step, (await eventsOf(w.env, T)).filter(({ type }) => type === 'interrupted')], [null, []]);
  }));

  // How a person leads on from a command over its time limit.
  for (const [how, args, block, runs] of [
    ['Retry runs it again', ['retry'], undefined, 2], ['Yes goes on', ['answer', 'yes', 'It is up.'], undefined, 1], ['No goes into the Fix with its words', ['answer', 'no', 'It hung.'], unseen('setup', 'It hung.'), 1], ['No without words', ['answer', 'no'], unseen('setup'), 1],
  ] as const) {
    test(`a command over its time limit waits, with its own controls alone: ${how}`, TIMEOUT, () => flow(`unknown-${args.join('-').length}`, {
      turns: [FIRST, ...(block === undefined ? [] : [FIXED]), PREPARED], reviews: [NOTHING, CLEAN], own: mixed(noted('setup', HANGS, LIMITED), reader('first')),
    }, async (w) => {
      await unknownEnd(w);
      await controlsAt(w, true);
      assert.deepEqual([(await jobOf(w)).iteration, await ranIn(w)], [1, ['setup']]);
      await writeFile(home(w, 'release'), '');
      await done(w, ...args);
      await ready(w);
      assert.deepEqual([(await ranIn(w)).length, await fixOf(w), await sessionsOf(w)], [runs, block === undefined ? undefined : fixText(block), ['first 1', `review ${block === undefined ? 1 : 2}`]]);
    }));
  }

  test('a question waits with its own controls alone: it takes no Retry and no Pause, and Abort ends the run', TIMEOUT, () => flow('question-controls', { turns: [FIRST], reviews: [], own: mixed(ask('go', GO), noted('setup')) }, async (w) => {
    await asksGo(w);
    await controlsAt(w, false);
    await refusedWith(w, 'Retry needs a workflow step that failed', 'retry');
    await refusedWith(w, 'sf pause needs working or awaiting_review', 'pause');
    await asksGo(w);
    await done(w, 'abort');
    await runnerGone(w);
    assert.deepEqual([(await jobOf(w)).state, await ranIn(w), await fixOf(w)], ['aborted', [], undefined]);
  }));

  test('Abort at a command whose end nobody saw ends the run', TIMEOUT, () => flow('unknown-abort', { turns: [FIRST], reviews: [], own: mixed(noted('setup', HANGS, LIMITED), noted('last')) }, async (w) => {
    await unknownEnd(w);
    await done(w, 'abort');
    await runnerGone(w);
    assert.deepEqual([(await jobOf(w)).state, await ranIn(w), await fixOf(w)], ['aborted', ['setup'], undefined]);
  }));

  test('with a notification for each iteration, a Retry and an answer in the row send none on their way back', TIMEOUT, async () => {
    const bin = join(temp, 'own-notify-bin');
    await mkdir(bin);
    await writeFile(join(bin, 'notify-send'), '#!/bin/sh\necho "$*" | tr "\\n" " " >> "$HOME/notified"\necho >> "$HOME/notified"\n', { mode: 0o755 });
    await flow('mixed-notify', {
      turns: [FIRST, FIXED, PREPARED], reviews: [CLEAN], own: mixed(noted('setup', HANGS, LIMITED), ask('go', GO)),
      extra: { PATH: `${bin}:${fakeBwrapBin}:${process.env.PATH ?? ''}`, SF_DESKTOP_NOTIFY: 'on', SF_NOTIFY_ITERATIONS: 'on' },
    }, async (w) => {
      await unknownEnd(w);
      await writeFile(home(w, 'release'), '');
      await done(w, 'retry');
      await asksGo(w);
      await answers(w, 'no');
      await ready(w);
      const notified = async (): Promise<string[]> => (await readFile(home(w, 'notified'), 'utf8')).split('\n').filter((line) => line !== '');
      await eventually('the last notification', w, async () => (await notified()).some((line) => line.includes('ready_for_human_review')));
      // One for each version, and one for each stop.
      const lines = await notified();
      assert.deepEqual([1, 2].map((n) => lines.filter((line) => line.includes(`Report and Patch of iteration ${n} are ready`)).length), [1, 1], lines.join('\n'));
      assert.deepEqual(['own_command_unknown', 'workflow_question'].map((code) => lines.filter((line) => line.includes(code)).length), [1, 1]);
    });
  });

  for (const [how, args, sessions] of [['Retry review runs it', ['review'], ['second 1', 'second 1', 'third 1', 'review 2']], ['a message sends the block of the command before its words', ['say', WORDS], ['second 1', 'review 2']]] as const) {
    test(`a reader fails after a failed command: ${how}`, TIMEOUT, () => flow(`mixed-failed-${args[0]}`, {
      turns: [FIRST, FIXED, PREPARED], reviews: [FAILED, ...(args[0] === 'review' ? [NOTHING, NOTHING] : []), CLEAN], own: mixed(noted('setup', TESTS_FAIL), reader('second'), reader('third')),
    }, async (w) => {
      await inState(w, 'needs_human', 'review_failed');
      assert.equal(await nextOf(w), 'Retry review runs it again. A message goes to the Implementer, with what the steps before it asked for, and the reviews follow without the step and the steps after it.');
      await done(w, ...args);
      await ready(w);
      const turns = await turnsOf(w);
      assert.deepEqual([await sessionsOf(w), await sentFix(w), await ranIn(w), turns.length], [[...sessions], fixText(endedWith('setup', 3, '2 tests failed')), ['setup'], 3]);
      assert.deepEqual([/Fix 1/.test(turns[1]!), turns[1]!.includes(WORDS), await wordsOf(w)], [true, args[0] === 'say', args[0] === 'say' ? [WORDS] : []]);
      assert.ok(args[0] !== 'say' || turns[1]!.indexOf('The step setup ran its command') < turns[1]!.indexOf(WORDS), turns[1]);
    }));
  }

  // The first walk ends with the reviews' own failure, and the message there leads back to Implement.
  test('a route back to Implement: the whole row runs again, and what it said before counts no more', TIMEOUT, () => flow('mixed-anew', {
    turns: [FIRST, FIXED, { ...FIXED_AGAIN, text: 'Politer.' }, PREPARED], reviews: [NOTHING, CLEAN, NOTHING, CLEAN], gates: [{ error: 'The gate broke.' }, { error: 'The gate broke.' }],
    own: mixed(noted('setup', '[ "$(grep -c setup "$HOME/ran")" -eq 1 ] || { echo "2 tests failed"; exit 3; }'), ask('go', GO), noted('seen', LEFT), reader('first')),
  }, async (w) => {
    await asksGo(w);
    await answers(w, 'yes', 'Clear skies.');
    await inState(w, 'needs_human', 'gate_failed');
    await codexScript(w.env, [CLEAN]);
    await done(w, 'say', WORDS);
    await eventually('the question again', w, async () => (await jobOf(w)).error?.code === 'workflow_question');
    await answers(w, 'no');
    await ready(w);
    assert.deepEqual([await ranIn(w), await sessionsOf(w)], [['setup', 'seen', 'setup', 'seen'], ['first 1', 'review 1', 'first 2', 'review 3']]);
    assert.equal((await sentFix(w, 2))!.replace(/^## Fix \d+\n\n/, ''), `${endedWith('setup', 3, '2 tests failed', 2)}\n\n${saidNo()}\n`);
    const seen = (await ownEvents(w)).filter(({ step }) => step === 'seen').map(({ summary }) => (JSON.parse(String(summary)) as Fields[]).map(({ step, status, answer: said }) => [step, status, said]));
    assert.deepEqual(seen, [[['setup', 'pass', undefined], ['go', 'pass', 'yes']], [['setup', 'fail', undefined], ['go', 'fail', 'no']]]);
  }));

  test('each step gets what those before it left, a prompt says what becomes of a failure, no secret comes through, and the job names the command that runs', TIMEOUT, () => {
    const token = `ghp_${'a'.repeat(36)}`;
    const question = 'Is API_TOKEN=[redacted] right?';
    return flow('mixed-told', {
      turns: [FIRST, FIXED, PREPARED], reviews: [asking('Name the reader.'), NOTHING, NOTHING, CLEAN],
      own: mixed(noted('ready'), reader('first'), noted('setup', `until [ -e "$HOME/release" ]; do sleep 0.05; done; printf %s "$SF_STEP_RESULTS" > "$HOME/left"; echo "no ${token}"; exit 3`), reader('second'), ask('go', 'Is API_TOKEN="abc123\n  def456" right?'), reader('third')),
    }, async (w) => {
      await eventually('the command', w, async () => (await ranIn(w)).includes('setup'));
      const { state, now: line } = await boardRow(w);
      assert.deepEqual([state, line?.who, line?.what], ['awaiting_review', 'setup', 'running its command']);
      await writeFile(home(w, 'release'), '');
      await inState(w, 'needs_human', 'workflow_question');
      assert.equal((await jobOf(w)).error!.message, `The step go asks: ${question}`);
      await answers(w, 'no', `It is ${token}.`);
      await ready(w);
      assert.equal(await fixOf(w), fixText(asked('first', 'Name the reader.'), endedWith('setup', 3, 'no [redacted]'), saidNo('It is [redacted].', question)));
      const [first, second, third] = (await reviewLog(w.env)).map(({ prompt }) => prompt);
      const FIRST_SENTENCE = 'The latest results of the steps that read before you are in <earlier_steps>, the oldest first.';
      const FAILURE = ' What a step with the status findings asks to change, a command that failed and a No go to the Implementer in any case: do not ask for it again.';
      const told = (prompt: string): Array<unknown> => [prompt.split('\n').find((each) => each.startsWith(FIRST_SENTENCE)), earlierIn(prompt).map(({ step, status, exit_code: code, answer: said }) => [step, status, code, said])];
      const [ready1, first1, setup1, second1] = [['ready', 'pass', 0, undefined], ['first', 'findings', undefined, undefined], ['setup', 'fail', 3, undefined], ['second', 'pass', undefined, undefined]];
      // A command that passed is read with the first sentence alone.
      assert.deepEqual([first!, second!, third!].map(told), [
        [FIRST_SENTENCE, [ready1]], [`${FIRST_SENTENCE}${FAILURE}`, [ready1, first1, setup1]], [`${FIRST_SENTENCE}${FAILURE}`, [ready1, first1, setup1, second1, ['go', 'fail', undefined, 'no']]],
      ]);
      const left = JSON.parse(await readFile(home(w, 'left'), 'utf8')) as Fields[];
      assert.deepEqual(left, earlierIn(second!).slice(0, 2));
      for (const path of [w.jobs.eventsPath('app', T), join(w.dir, 'job.json'), join(w.dir, CHECKPOINT_FILE), join(worktreeOf(w.env, T), '.software-factory', `${T}.md`)]) {
        assert.doesNotMatch(await readFile(path, 'utf8'), /ghp_a|abc123|def456/, path);
      }
    });
  });

  // The first command leaves a sandbox that starts nothing while the file "refuse" stands.
  const REFUSES = `: > "$HOME/refuse"; ${TESTS_FAIL}`;
  async function refusedCommand(w: World): Promise<void> {
    await inState(w, 'needs_human', 'review_failed');
    await runnerGone(w);
    const { message } = (await jobOf(w)).error!;
    assert.match(message, /^The step setup failed: /);
    assert.doesNotMatch(message, /sf retry/);
    assert.equal(await nextOf(w), 'Retry review runs it again. A message goes to the Implementer, with what the steps before it asked for, and the reviews follow without the step and the steps after it.');
    const { attempts, position } = await checkpointOf(w);
    assert.deepEqual([await ranIn(w), attempts[position.attempt!]!.stepId, attempts[position.attempt!]!.disposition, attempts[position.attempt!]!.own_launch], [['before'], 'setup', 'active', undefined]);
    await unlink(home(w, 'refuse'));
  }
  for (const [how, args, ran] of [['Retry review starts it once, and the Fix has the block before it', ['review'], ['before', 'setup', 'last']], ['a message ends the row and sends the block before its words in one turn', ['say', WORDS], ['before']]] as const) {
    test(`the sandbox refuses a command after one that failed: ${how}`, TIMEOUT, async () => {
      const name = `mixed-refused-${args[0]}`;
      await flow(name, { turns: [FIRST, FIXED, PREPARED], reviews: [CLEAN], own: mixed(noted('before', REFUSES), noted('setup'), noted('last')), extra: await refusing(name) }, async (w) => {
        await refusedCommand(w);
        await done(w, ...args);
        await ready(w);
        const turns = await turnsOf(w);
        assert.deepEqual([await ranIn(w), await sentFix(w), turns.length, turns[1]!.includes(WORDS), await sessionsOf(w)], [[...ran], fixText(endedWith('before', 3, '2 tests failed')), 3, args[0] === 'say', ['review 2']]);
        assert.ok(args[0] !== 'say' || turns[1]!.indexOf('The step before ran') < turns[1]!.indexOf(WORDS), turns[1]);
      });
    });
  }
});

// The same row in a job whose factory runs in the test, which can give the requests that no command gives.
describe('what the factory asks for by itself, and an answer or a Retry that comes late', () => {
  const inFactory = (name: string, steps: string[], work: (run: FactoryWorld) => Promise<void>, { turns = [], refusing }: { turns?: Fields[]; refusing?: true } = {}): void => {
    test(name, TIMEOUT, async () => {
      const run = await world([CLEAN], { reviewed: true, code: { settings: inserted(...steps), turns: [FIRST, ...turns] }, ...(refusing === true ? { refusing: '' } : {}) });
      try {
        await (refusing === true ? unlink(join(run.env.home, 'refuse')) : undefined);
        await run.start();
        await work(run);
      } finally {
        await run.cleanup();
      }
    });
  };
  const stoppedAt = (run: FactoryWorld, code: string, not?: string): Promise<Job> => within(run.job, ({ state, error, updated_at: at }) => state === 'needs_human' && error?.code === code && at !== not);
  const fixIn = (run: FactoryWorld): Promise<string | undefined> => run.jobs.readFix(APP, TICKET, { kind: 'iteration', n: 1 });
  const reviewed = (run: FactoryWorld, iteration: number): Promise<unknown> => within(run.prompts, (prompts) => prompts.some((prompt) => prompt.startsWith(`Code review of iteration ${iteration} `)));

  inFactory('the factory\'s own Retry review starts a command that the sandbox refused, once', [noted('before', `: > "$HOME/refuse"; ${TESTS_FAIL}`), noted('setup')], async (run) => {
    const stopped = await stoppedAt(run, 'review_failed');
    assert.deepEqual(await ranOf(run.env.home), ['before']);
    await unlink(join(run.env.home, 'refuse'));
    await scanTechnicalRetries(run, stopped);
    await reviewed(run, 2);
    assert.deepEqual([await ranOf(run.env.home), (await run.events('technical_retry')).map(({ outcome }) => outcome)], [['before', 'setup'], ['planned', 'started']]);
    assert.equal((await fixIn(run))!.replace(/<!-- continuation: \S+ -->\n\n/, ''), fixText(endedWith('before', 3, '2 tests failed')));
  }, { turns: [FIXED], refusing: true });

  inFactory('a command whose end nobody saw runs again only for a person\'s Retry at this stop: not for the factory\'s and not for one from an older stop', [noted('setup', '[ -e "$HOME/release" ] || exit 143')], async (run) => {
    const first = await stoppedAt(run, 'own_command_unknown');
    const old = commandStop(first, await run.checkpoint());
    await run.retry();
    const second = await stoppedAt(run, 'own_command_unknown', first.updated_at);
    const ran = await ranOf(run.env.home);
    assert.equal(ran.length, 2);
    const byFactory = /The factory does not run a command again by itself\./;
    await assert.rejects(run.execution.retryMr(APP, TICKET, true), { code: 'invalid_state', message: byFactory });
    // One that waited in line while the job came to this stop.
    for (const queued of [{ asked_at: old }, { by_factory: true }]) {
      await assert.rejects(run.send({ kind: 'retry', ...queued } as Parameters<typeof run.send>[0]), { code: 'invalid_state', message: /^The job has stopped anew since this Retry was asked for/ });
    }
    assert.deepEqual([(await run.job()).updated_at, (await run.job()).error, await ranOf(run.env.home)], [second.updated_at, second.error, ran]);
    await run.send({ kind: 'move' }).then(() => assert.fail('the job was moved'), ({ message }: Error) => assert.equal(message, STEP_CONTROLS));
    await writeFile(join(run.env.home, 'release'), '');
    await run.retry();
    await reviewed(run, 1);
    assert.deepEqual([(await ranOf(run.env.home)).length, await fixIn(run)], [3, undefined]);
  });

  inFactory('a command whose unknown end cannot be told in the Stream waits at its own stop all the same', [noted('setup', 'until [ -e "$HOME/release" ]; do sleep 0.05; done; exit 143')], async (run) => {
    await within(() => ranOf(run.env.home), (ran) => ran.length === 1);
    await run.points.arm('saved', 'fail');
    await writeFile(join(run.env.home, 'release'), '');
    const { error } = await within(run.job, ({ state }) => state === 'needs_human');
    assert.deepEqual([error?.code, await run.events('own_step')], ['own_command_unknown', []]);
    await answerIn(run, 'yes');
    await reviewed(run, 1);
    assert.equal((await ranOf(run.env.home)).length, 1);
  });

  inFactory('an answer to an older stop is refused, and one that could not be saved is asked for again', [ask('go', GO), noted('setup', 'exit 143')], async (run) => {
    const { updated_at: old } = await stoppedAt(run, 'workflow_question');
    await assert.rejects(run.send({ kind: 'move' }), { code: 'invalid_state', message: STEP_CONTROLS });
    await run.points.arm('writing', 'fail');
    await assert.rejects(answerIn(run, 'no', 'Too windy.'), { code: 'answer_unsaved', message: 'The last answer could not be saved. Answer again.' });
    const again = await stoppedAt(run, 'workflow_question', old);
    assert.deepEqual([again.error!.message, await run.events('own_step')], [`${ASKS_GO}\nThe last answer could not be saved.`, []]);
    const late = { code: 'invalid_state', message: 'The job has moved on since the page showed this stop. Look at it again.' };
    await assert.rejects(run.execution.answerStep(APP, TICKET, 'yes', '', old), late);
    await answerIn(run, 'no', 'Too windy.');
    const { updated_at: at } = await stoppedAt(run, 'own_command_unknown');
    await assert.rejects(run.send({ kind: 'answer', answer: 'yes', text: '', at: again.updated_at }), late);
    assert.equal((await run.job()).updated_at, at);
    await run.points.arm('writing', 'fail');
    await assert.rejects(answerIn(run, 'no', 'It fell.'), { code: 'answer_unsaved' });
    assert.match((await stoppedAt(run, 'own_command_unknown', at)).error!.message, /^The step setup has no result\. The last answer could not be saved\./);
    await answerIn(run, 'no', 'It fell.');
    await reviewed(run, 2);
    assert.deepEqual([await fixIn(run), await ranOf(run.env.home)], [fixText(saidNo('Too windy.'), unseen('setup', 'It fell.')), ['setup']]);
  }, { turns: [FIXED] });

  // A step of the row: at waits until it is under way, and end ends it. Its command fails, or a person says No.
  const ENDS = {
    'a failed command': { id: 'setup', step: noted('setup', `${HANGS}; ${TESTS_FAIL}`), block: endedWith('setup', 3, '2 tests failed'), ran: ['setup'], async at(run: FactoryWorld) { await within(() => ranOf(run.env.home), (ran) => ran.includes('setup')); }, end: (run: FactoryWorld) => writeFile(join(run.env.home, 'release'), '') },
    'a No': { id: 'go', step: ask('go', GO), block: saidNo('Too windy.'), ran: [], async at(run: FactoryWorld) { await stoppedAt(run, 'workflow_question'); }, end: (run: FactoryWorld) => answerIn(run, 'no', 'Too windy.') },
  };
  const lastLine = ({ error }: Job): string => error!.message.split('\n').at(-1)!;
  const sentIn = async (run: FactoryWorld): Promise<string | undefined> => (await fixIn(run))?.replace(/<!-- continuation: \S+ -->\n\n/, '');

  // The result of the visit in place, published under its mark, written anew. What comes back restores it.
  // Without a change the file goes.
  async function spoil(run: FactoryWorld, change?: (text: string) => string): Promise<() => Promise<void>> {
    const { position, attempts } = await run.checkpoint();
    const { own_launch: launch } = attempts[position.attempt!]!;
    const path = join(run.jobs.iterationDir(APP, TICKET, launch!.iteration), `skill.result-${launch!.session}.json`);
    const text = await readFile(path, 'utf8');
    await (change === undefined ? unlink(path) : writeFile(path, change(text)));
    return () => writeFile(path, text);
  }
  const changedOwn = (change: Fields) => (text: string): string => {
    const result = JSON.parse(text) as { own: Fields };
    return JSON.stringify({ ...result, own: { ...result.own, ...change } });
  };
  const SPOILT: ReadonlyArray<readonly [how: string, change: (text: string) => string]> = [
    ['cut in the middle', (text) => text.slice(0, text.length / 2)], ['of another visit', changedOwn({ workflow_attempt: 'another' })], ['without its answer', changedOwn({ exit_code: undefined, answer: undefined })],
    ['that nothing may follow', changedOwn({ routable: false })],
  ];
  for (const [what, { id, step, block, ran, at, end }] of Object.entries(ENDS)) {
    for (const [how, change] of SPOILT) {
      inFactory(`the saved end of ${what} ${how} before it was bound, the runner killed: pickup stops the job, nothing runs or asks again, and no message passes it by until it is back`, [step, noted('last')], async (run) => {
        await at(run);
        await run.points.arm('saved', 'hold');
        const ending = Promise.resolve(end(run)).catch(() => undefined); // The reply ends with its runner.
        await run.cut();
        await run.kill();
        const restore = await spoil(run, change);
        await run.pickUp();
        const { error } = await stoppedAt(run, 'workflow_recovery_invalid');
        await ending;
        await assert.rejects(run.say(WORDS), { code: 'workflow_recovery_invalid' });
        assert.deepEqual([(await run.job()).error, await ranOf(run.env.home), await run.events('own_step'), await fixIn(run), (await run.turns()).length], [error, ran, [], undefined, 1]);
        await restore();
        await run.say(WORDS);
        await reviewed(run, 2);
        const [, turn] = await run.turns();
        assert.deepEqual([await sentIn(run), await ranOf(run.env.home), (await run.events('own_step')).length, turn!.includes('Fix 1') && turn!.includes(WORDS)], [fixText(block), ran, 1, true]);
      }, { turns: [FIXED] });
    }

    // The event proves the end that its file no longer holds.
    inFactory(`the event of ${what} is written, then the runner killed before the binding and the result gone: pickup stops the job, nothing runs or asks again, and no message passes it by until it is back`, [step, noted('last')], async (run) => {
      await at(run);
      await run.points.arm('told', 'hold');
      const ending = Promise.resolve(end(run)).catch(() => undefined);
      await run.cut();
      await run.kill();
      const restore = await spoil(run);
      const mark = async (): Promise<unknown> => {
        const { position, attempts } = await run.checkpoint();
        return attempts[position.attempt!]!.own_launch;
      };
      const marked = await mark();
      await run.pickUp();
      const { error } = await stoppedAt(run, 'workflow_recovery_invalid');
      await ending;
      await assert.rejects(run.say(WORDS), { code: 'workflow_recovery_invalid' });
      await assert.rejects(run.retry(), { code: 'invalid_state' });
      await assert.rejects(answerIn(run, 'yes'), { code: 'invalid_state' });
      assert.deepEqual([(await run.job()).error, await ranOf(run.env.home), (await run.events('own_step')).length, await fixIn(run), (await run.turns()).length, await mark()], [error, ran, 1, undefined, 1, marked]);
      await restore();
      await run.say(WORDS);
      await reviewed(run, 2);
      assert.deepEqual([await sentIn(run), await ranOf(run.env.home), (await run.events('own_step')).length], [fixText(block), ran, 1]);
    }, { turns: [FIXED] });

    inFactory(`the event of ${what} is written, its binding fails and the result goes: Retry review and a message are refused, and nothing runs or asks again`, [step, noted('last')], async (run) => {
      await at(run);
      await run.points.arm('binding', 'fail');
      await end(run);
      const { error } = await stoppedAt(run, 'review_failed');
      await spoil(run);
      for (const command of [() => run.execution.retryReview(APP, TICKET), () => run.say(WORDS)]) {
        await assert.rejects(command, { code: 'workflow_recovery_invalid' });
        assert.deepEqual([(await run.job()).error, await ranOf(run.env.home), (await run.events('own_step')).length, await fixIn(run)], [error, ran, 1, undefined]);
      }
    });

    const FIRST_FAILS = noted('before', TESTS_FAIL);
    const LEFT_NEXT = `The answer of the step ${id} is saved. Retry review goes on with the next step. A message goes to the Implementer, with what the steps asked for, and the reviews follow without the steps that are left.`;
    const UNSENT = 'The changes the steps asked for (2) were not sent to the Implementer. Retry review sends them, and so does a message, before your text.';
    for (const [place, steps, next, before, after] of [['with a step left', [step, noted('last')], LEFT_NEXT, [], ['last']], ['at the end of the row', [FIRST_FAILS, step], UNSENT, ['before'], []]] as const) {
      const fix = fixText(...before.map((id) => endedWith(id, 3, '2 tests failed')), block);
      for (const words of [undefined, WORDS]) {
        inFactory(`the event of ${what} cannot be written ${place}: the stop says what follows, and ${words === undefined ? 'Retry review' : 'a message'} sends one Fix with every block`, [...steps], async (run) => {
          await at(run);
          await run.points.arm('saved', 'fail');
          await end(run);
          const stopped = await stoppedAt(run, 'review_failed');
          const told = async (): Promise<unknown[]> => (await run.events('own_step')).map((event) => event.step);
          assert.deepEqual([lastLine(stopped), await told(), await fixIn(run)], [next, before, undefined]);
          await (words === undefined ? run.execution.retryReview(APP, TICKET) : run.say(words));
          await reviewed(run, 2);
          const followed = words === undefined ? after : [];
          assert.deepEqual([await sentIn(run), await ranOf(run.env.home), await told()], [fix, [...before, ...ran, ...followed], [...before, id, ...followed]]);
          // A message ends an unfinished row in the turn of the Fix. At the end of the row it follows in its own.
          const turns = (await run.turns()).map((prompt) => [prompt.includes('Fix 1'), prompt.includes(WORDS)]).slice(1, 3).filter((each) => each.includes(true));
          assert.deepEqual(turns, words === undefined ? [[true, false]] : after.length > 0 ? [[true, true]] : [[true, false], [false, true]]);
        }, { turns: [FIXED, FIXED_AGAIN] });
      }
    }

    inFactory(`a runner killed before the event of ${what}, which pickup cannot write either: the same stop, and Retry review goes on`, [step, noted('last')], async (run) => {
      await at(run);
      await run.points.arm('saved', 'hold');
      const ending = Promise.resolve(end(run)).catch(() => undefined);
      await run.cut();
      await run.kill();
      await run.points.arm('saved', 'fail');
      await run.pickUp();
      assert.equal(lastLine(await stoppedAt(run, 'review_failed')), LEFT_NEXT);
      await ending;
      await run.execution.retryReview(APP, TICKET);
      await reviewed(run, 2);
      assert.deepEqual([await sentIn(run), await ranOf(run.env.home), (await run.events('own_step')).length], [fixText(block), [...ran, 'last'], 2]);
    }, { turns: [FIXED] });

    // There is no event then. The binding proves that there was an end.
    for (const [how, change] of [['damaged', () => '{}'], ['gone', undefined]] as const) {
      inFactory(`the saved end of ${what} ${how} at the stop of an event that could not be written: Retry review and a message are refused, and nothing runs or asks again`, [step, noted('last')], async (run) => {
        await at(run);
        await run.points.arm('saved', 'fail');
        await end(run);
        const { error } = await stoppedAt(run, 'review_failed');
        await spoil(run, change);
        for (const command of [() => run.execution.retryReview(APP, TICKET), () => run.say(WORDS)]) {
          await assert.rejects(command, { code: 'workflow_recovery_invalid' });
          assert.deepEqual([(await run.job()).error, await ranOf(run.env.home), await run.events('own_step'), await fixIn(run)], [error, ran, [], undefined]);
        }
      });
    }
  }

  inFactory('a runner killed at the event of an unknown end, which pickup cannot write either: the command waits at its own stop', [noted('setup', `${HANGS}; exit 143`)], async (run) => {
    await within(() => ranOf(run.env.home), (ran) => ran.length === 1);
    await run.points.arm('saved', 'hold');
    await writeFile(join(run.env.home, 'release'), '');
    await run.cut();
    await run.kill();
    await run.points.arm('saved', 'fail');
    await run.pickUp();
    await stoppedAt(run, 'own_command_unknown');
    assert.deepEqual([(await ranOf(run.env.home)).length, await run.events('own_step')], [1, []]);
  });

  inFactory('a runner killed after the event of an unknown end, and the result gone: the event proves no exit code, so the command waits at its own stop', [noted('setup', `${HANGS}; exit 143`)], async (run) => {
    await within(() => ranOf(run.env.home), (ran) => ran.length === 1);
    await run.points.arm('told', 'hold');
    await writeFile(join(run.env.home, 'release'), '');
    await run.cut();
    await run.kill();
    await spoil(run);
    await run.pickUp();
    await stoppedAt(run, 'own_command_unknown');
    assert.deepEqual([(await ranOf(run.env.home)).length, (await run.events('own_step')).map(({ exit_code: code }) => code)], [1, [null]]);
  });
});

describe('the Fix of a long row', () => {
  const bytesOf = (text: string): number => Buffer.byteLength(text, 'utf8');
  test('the longest texts are cut to one length, the short ones stay whole, and every block, comment and answer is there; a short row is not touched', () => {
    const short = { stepId: 'short', exitCode: 1, output: 'One line.' };
    const asks = { stepId: 'first', left: '', findings: Array.from({ length: 30 }, (_each, n) => ({ path: 'README.md', line: n + 1, text: `[change] ${n + 1}: ${'€'.repeat(990)}` })) };
    const output = Array.from({ length: 39 }, (_each, n) => `line ${n + 1} ${'x'.repeat(40)}`).join('\n');
    const long = Array.from({ length: 30 }, (_each, n) => ({ stepId: `long${n}`, exitCode: 3, output }));
    const no = { stepId: 'go', question: GO, words: `Too windy. ${'é'.repeat(1900)}` };
    const text = rowFixText(1, [short, asks, ...long, no, { stepId: 'hung', words: 'It hung.' }]);
    assert.ok(bytesOf(text) <= MAX_ROW_FIX_BYTES && bytesOf(text) > MAX_ROW_FIX_BYTES - 200, String(bytesOf(text)));
    assert.ok(text.startsWith(`${endedWith('short', 1, 'One line.')}\n\nThe step first read iteration 1 and asks for these changes:\n- \`README.md:1\`: 1: €`));
    assert.ok(text.endsWith(`\n\n${unseen('hung', 'It hung.')}`));
    assert.equal(text.match(/^- `README\.md:\d+`: \d+: €+…$/gmu)?.length, 30);
    assert.match(text, /The step go asked: Is it good enough\? The answer is No\.\nIt says: Too windy\. é+…\n/);
    // The end of the output, in a block that is closed.
    assert.equal(text.match(/^The step long\d+ ran its command on iteration 1, and it ended with exit code 3\. The end of its output:\n\n```text\n….*\n(?:line \d+ x{40}\n)*line 39 x{40}\n```$/gmu)?.length, 30);
    assert.doesNotMatch(text, /�/);
    // One long line before a short last one uses the room too.
    const wide = rowFixText(1, long.map((step) => ({ ...step, output: `${'€'.repeat(1900)}\nend` })));
    assert.ok(bytesOf(wide) <= MAX_ROW_FIX_BYTES && bytesOf(wide) > MAX_ROW_FIX_BYTES - 200, String(bytesOf(wide)));
    assert.equal(wide.match(/^…€{300,}\nend\n```$/gmu)?.length, 30);
    assert.equal(rowFixText(1, [short, no]), `${endedWith('short', 1, 'One line.')}\n\n${saidNo(no.words)}`);
  });

  test('half a character and a NUL in a person\'s words, which no Fix takes, do not reach it', () => {
    assert.equal(rowFixText(1, [{ stepId: 'go', question: GO, words: 'Too\0 windy \ud83c' }]), saidNo('Too windy �'));
  });

  const SHORT = (n: number): string => `Steps that failed or ask for a change on iteration 1: ${n}. A Fix has no room for a block of each, so they stand here in one line each, in the order of the row.`;
  test('a row whose blocks alone pass the limit gets one line for each step, with as much of its text as there is room for', () => {
    const failing = (output: string) => Array.from({ length: 600 }, (_each, n) => ({ stepId: `c${n + 100}`, exitCode: 1, output }));
    assert.equal(rowFixText(1, failing('')), [SHORT(600), ...failing('').map(({ stepId }) => `- ${stepId} exit 1`)].join('\n'));
    const kinds = [
      { stepId: 'first', left: '', findings: [{ path: 'README.md', line: 1, text: '[change] Greet all.' }, { path: null, line: null, text: '[change] Be\nbrief.' }] },
      { stepId: 'go', question: GO, words: 'Too windy.' }, { stepId: 'hung', words: 'It hung.' }, { stepId: 'still', words: '' }, { stepId: 'last', exitCode: 3, output: 'One line.\n2 tests failed' },
    ];
    const lines = ['- first asks for 2 changes: `README.md:1`: Greet all. Be brief.', `- go answered No: Too windy. The question: ${GO}`, '- hung said to have failed: It hung.', '- still said to have failed', '- last exit 3: One line. 2 tests failed'];
    assert.equal(rowFixText(1, [...failing(''), ...kinds]), [SHORT(605), ...failing('').map(({ stepId }) => `- ${stepId} exit 1`), ...lines].join('\n'));
    // An output keeps its end here too.
    const long = rowFixText(1, failing(`${'€'.repeat(1900)}\nend`));
    assert.ok(bytesOf(long) <= MAX_ROW_FIX_BYTES && bytesOf(long) > MAX_ROW_FIX_BYTES - 2000, String(bytesOf(long)));
    assert.equal(long.match(/^- c\d+ exit 1: …€{10,} end$/gmu)?.length, 600);
  });

  // The bound of a row in workflow-readers.ts and the lines of the Fix hold together here.
  test('the longest row that the settings accept: one Fix names each step and says how it ended, also where every line is the longest one', () => {
    const problemsOf = (steps: readonly string[]): string[] => rowLengthProblems({
      bindings: { actions: Object.fromEntries(['implement', 'fix', 'skill', 'run', 'question'].map((handler) => [handler, { executor: 'claude', handler }])) },
      flow: { id: 'root', kind: 'sequential', children: [{ id: 'implement', action: 'implement' }, ...steps.map((id, n) => ({ id, action: ['skill', 'run', 'question', 'run'][n % 4]!, findings: 'comments' })), { id: 'fix', action: 'fix' }] },
    } as unknown as Parameters<typeof rowLengthProblems>[0]).map(({ path, message }) => `${path.join('.')}: ${message}`);
    // As many steps as there can be. The last one takes what is left of the room.
    const count = Math.floor(ROW_BYTES / (ROW_LINE_BYTES + 2));
    const letters = 'abcdefghijklmnopqrstuvwxyz0123456789';
    const names = Array.from({ length: count }, (_each, n) => `${letters[Math.floor(n / 36)]}${letters[n % 36]}`);
    names.push(names.pop()!.padEnd(2 + (ROW_BYTES % (ROW_LINE_BYTES + 2)), 'z'));
    assert.deepEqual([new Set(names).size, problemsOf(names)], [count, []]);
    assert.deepEqual(problemsOf([...names.slice(0, -1), `${names.at(-1)}z`]), [`flow.children.${count}.action: Too many steps stand after implement: one Fix has to name them all. Take some out.`]);

    const text = 'x'.repeat(2000);
    const dropped = leftOut(Number.MAX_SAFE_INTEGER);
    const findings = Array.from({ length: MAX_COMMENTS }, () => ({ path: 'README.md', line: 1, text }));
    const kinds = [
      [(stepId: string) => ({ stepId, left: dropped, findings }), `asks for ${MAX_COMMENTS} changes${dropped}`], [(stepId: string) => ({ stepId, exitCode: 4_294_967_295, output: text }), 'exit 4294967295'],
      [(stepId: string) => ({ stepId, question: text, words: text }), 'answered No'], [(stepId: string) => ({ stepId, words: text }), 'said to have failed'],
    ] as const;
    // The kinds in turn, and then each one alone.
    for (const row of [kinds, [kinds[0]], [kinds[1]], [kinds[3]]]) {
      const fix = rowFixText(1_000_000, names.map((id, n) => row[n % row.length]![0](id)));
      assert.ok(bytesOf(fix) <= MAX_ROW_FIX_BYTES, String(bytesOf(fix)));
      const lines = fix.split('\n').slice(1);
      const starts = names.map((id, n) => `- ${id} ${row[n % row.length]![1]}: `);
      assert.deepEqual(lines.map((line, n) => line.slice(0, starts[n]?.length)), starts);
      // With its line break and the sign of a cut text alone, each fits in the room that the settings count for it.
      assert.ok(names.every((id, n) => bytesOf(`- ${id} ${row[n % row.length]![1]}: …\n`) <= id.length + ROW_LINE_BYTES));
    }
    // Questions alone have shorter blocks, which fit.
    const asks = rowFixText(1_000_000, names.map(kinds[2][0]));
    assert.ok(bytesOf(asks) <= MAX_ROW_FIX_BYTES, String(bytesOf(asks)));
    assert.deepEqual(asks.split('\n\n').map((each) => /^The step (\S+) asked: x*… The answer is No\.\nIt says: x*…$/u.exec(each)?.[1]), names);
  });

  const COUNT = 40;
  const ids = Array.from({ length: COUNT }, (_each, n) => `check${n + 1}`);
  const LONG = mixed(...ids.map((id) => noted(id, `for n in $(seq 39); do echo "${id} $n ${'x'.repeat(36)}"; done; exit 3`)));
  // Every block in its order, each with the end of its output, in a Fix that the Implementer gets.
  async function wholeRow(w: World, turns: number): Promise<void> {
    await ready(w);
    const fix = (await sentFix(w))!;
    assert.ok(bytesOf(fix) > 60_000 && bytesOf(fix) <= MAX_FIX_BYTES, String(bytesOf(fix)));
    const blocks = [...fix.matchAll(/^The step (check\d+) ran its command on iteration 1, and it ended with exit code 3\. The end of its output:\n\n```text\n….*\n(?:\1 \d+ x+\n)+?```$/gmu)];
    assert.deepEqual([blocks.map(([, id]) => id), blocks.filter(([block, id]) => block.endsWith(`\n${id} 39 ${'x'.repeat(36)}\n\`\`\``)).length, await ranIn(w)], [ids, COUNT, ids]);
    const prompts = await turnsOf(w);
    assert.deepEqual([prompts.length, prompts.filter((prompt) => prompt.includes('Fix 1')).length, prompts[1]!.includes('Fix 1')], [turns, 1, true]);
    // The Implementer reads it in the Task, which has room for it.
    assert.ok((await readFile(join(worktreeOf(w.env, T), '.software-factory', `${T}.md`), 'utf8')).includes(fix.trimEnd().split('\n\n').slice(1).join('\n\n')));
  }
  test('forty commands fail with a long output each: one Fix within the limit has a block for each of them', TIMEOUT, () => flow('long', { turns: [FIRST, FIXED, PREPARED], reviews: [CLEAN], own: LONG }, (w) => wholeRow(w, 3)));

  // The attempt of the Fix fails to begin once.
  async function unsentOnce(name: string): Promise<string> {
    const path = join(temp, `own-${name}-fails.mjs`);
    await writeFile(path, `import { existsSync, writeFileSync } from 'node:fs';
import { WorkflowCheckpointStore } from ${JSON.stringify(new URL('../src/workflow-checkpoint.js', import.meta.url).href)};
const mark = ${JSON.stringify(join(temp, `own-${name}-fired`))};
const { beginAttempt } = WorkflowCheckpointStore.prototype;
WorkflowCheckpointStore.prototype.beginAttempt = async function (...args) {
  if (args[0].stepId === 'fix' && !existsSync(mark)) {
    writeFileSync(mark, '');
    throw new Error('injected fault');
  }
  return beginAttempt.apply(this, args);
};
`);
    return `--import=${pathToFileURL(path).href}`;
  }
  for (const args of [['review'], ['say', WORDS]]) {
    test(`the Fix of forty failed commands could not begin: ${args[0] === 'review' ? 'Retry review sends it' : 'a message sends it before its own turn'}`, TIMEOUT, async () => {
      const name = `long-${args[0]}`;
      await flow(name, { turns: [FIRST, FIXED, ...(args[0] === 'say' ? [FIXED_AGAIN] : []), PREPARED], reviews: [CLEAN], own: LONG, extra: { NODE_OPTIONS: await unsentOnce(name) } }, async (w) => {
        await inState(w, 'needs_human', 'review_failed');
        assert.equal(await nextOf(w), `The changes the steps asked for (${COUNT}) were not sent to the Implementer. Retry review sends them, and so does a message, before your text.`);
        await done(w, ...args);
        await wholeRow(w, args[0] === 'say' ? 4 : 3);
      });
    });

  }

  test('a reader that stands alone is no row: its Fix over the limit of a row and within that of a Fix arrives whole, at once, by Retry review and before a message', TIMEOUT, async () => {
    const texts = Array.from({ length: MAX_COMMENTS }, (_each, n) => `${n + 1}: ${'€'.repeat(715)}`);
    const block = [`The step ${STEP} read iteration 1 and asks for these changes:`, ...texts.map((text, n) => `- \`README.md:${n + 1}\`: ${text}`)].join('\n');
    assert.ok(bytesOf(block) > MAX_ROW_FIX_BYTES && bytesOf(block) < MAX_FIX_BYTES, String(bytesOf(block)));
    const reviews = [answer(...texts.map((text, n) => comment('change', text, n + 1))), CLEAN];
    for (const args of [undefined, ['review'], ['say', WORDS]]) {
      const name = `alone-${args?.[0]}`;
      const turns = [FIRST, FIXED, ...(args?.[0] === 'say' ? [FIXED_AGAIN] : []), PREPARED];
      await flow(name, { turns, reviews, ...(args === undefined ? {} : { extra: { NODE_OPTIONS: await unsentOnce(name) } }) }, async (w) => {
        if (args !== undefined) {
          await inState(w, 'needs_human', 'review_failed');
          await done(w, ...args);
        }
        await ready(w);
        assert.deepEqual([await sentFix(w) === fixText(block), (await turnsOf(w)).length], [true, turns.length], name);
      });
    }
  });

  // Long names bring the blocks over the limit with fewer commands, in a row and a file that are accepted.
  for (const [how, args] of [['the Fix has a line for each', undefined], ['the Fix could not begin, and Retry review sends it with a line for each', ['review']], ['the Fix could not begin, and a message sends it with a line for each before its own turn', ['say', WORDS]]] as const) {
    test(`commands without output whose blocks alone pass the limit: ${how}`, TIMEOUT, async () => {
      const name = `names-${args?.[0]}`;
      const named = Array.from({ length: 125 }, (_each, n) => `${'c'.repeat(409)}${n}`);
      const own = mixed(...named.map((id) => command(id, 'exit 1')));
      assert.ok(bytesOf(named.map((id) => endedWith(id, 1, '')).join('\n\n')) > MAX_ROW_FIX_BYTES && bytesOf(own) <= MAX_OVERLAY_BYTES);
      const says = args?.[0] === 'say';
      await flow(name, { turns: [FIRST, FIXED, ...(says ? [FIXED_AGAIN] : []), PREPARED], reviews: [CLEAN], own, ...(args === undefined ? {} : { extra: { NODE_OPTIONS: await unsentOnce(name) } }) }, async (w) => {
        if (args !== undefined) {
          await inState(w, 'needs_human', 'review_failed');
          assert.equal(await nextOf(w), 'The changes the steps asked for (125) were not sent to the Implementer. Retry review sends them, and so does a message, before your text.');
          await done(w, ...args);
        }
        await ready(w);
        assert.equal(await sentFix(w), fixText([SHORT(125), ...named.map((id) => `- ${id} exit 1`)].join('\n')));
        const prompts = await turnsOf(w);
        assert.deepEqual([prompts.length, prompts.filter((prompt) => prompt.includes('Fix 1')).length, (await ownEvents(w)).length], [says ? 4 : 3, 1, 125]);
      });
    });
  }
});

// A session that has answered with a change and is cut before its run ends: its answer must not be used.
const CUT = { ...answer(CHANGE), costTotal: 0.1, holdAfterResult: 'cut' };
const AFTER_CUT = { ...NOTHING, costTotal: 0.2 };

describe('an interruption while the step runs', { concurrency: 4 }, () => {
  const interrupted = (name: string, cut: Fields, work: (w: World) => Promise<void>, more: Partial<Setup> = {}): Promise<void> => flow(name, { turns: [FIRST, PREPARED], reviews: [cut, AFTER_CUT, CLEAN], ...more }, work);
  const answered = (w: World): Promise<void> => eventually('the session\'s answer', w, () => exists(home(w, 'cut')));
  // After the interruption: the same attempt ran again, and only what its last session said was used.
  async function ranAgain(w: World, results: number, cost: number, lost: readonly string[] = []): Promise<void> {
    await ready(w);
    assert.deepEqual([await sessionsOf(w), await fixOf(w), (await jobOf(w)).iteration], [[`${STEP} 1`, `${STEP} 1`, 'review 1'], undefined, 1]);
    await charged(w, results, cost, lost);
    const events = await ownEvents(w);
    assert.deepEqual(events.map((event) => event.ignored), [...Array.from({ length: results - 1 }, () => true), undefined]);
    assert.deepEqual(await routableOf(w), [...Array.from({ length: results - 1 }, () => false), true]);
  }
  const routableOf = async (w: World): Promise<Array<boolean | undefined>> => (await resultsOf(w)).map(({ result }) => result.own?.routable);
  const markOf = async (w: World): Promise<string> => {
    const session = attemptsOf(await checkpointOf(w))[0]?.own_launch?.session;
    assert.ok(session !== undefined, 'the launch has no mark');
    return session;
  };
  const checkpointText = (w: World): Promise<string> => readFile(join(w.dir, CHECKPOINT_FILE), 'utf8');

  test('Abort: its session ends, charged, and nothing follows', TIMEOUT, () => interrupted('abort', CUT, async (w) => {
    await answered(w);
    await done(w, 'abort');
    await runnerGone(w);
    const [only, ...more] = await resultsOf(w);
    assert.deepEqual([more, only!.result.status, only!.result.reason, only!.result.findings, only!.result.metrics.cost_usd], [[], 'fail', 'cancelled', [], 0.1]);
    await pause(1_000);
    assert.deepEqual([(await jobOf(w)).state, await sessionsOf(w), await fixOf(w)], ['aborted', [`${STEP} 1`], undefined]);
    const checkpoint = await checkpointOf(w);
    assert.deepEqual(attemptsOf(checkpoint).map((each) => each.settled_sessions), [[only!.id]]);
    spentIs(checkpoint, 0.1123);
  }));

  test('Pause and Resume', TIMEOUT, () => interrupted('pause', CUT, async (w) => {
    await answered(w);
    await done(w, 'pause');
    await inState(w, 'paused');
    await done(w, 'resume');
    await ranAgain(w, 2, REST + 0.3);
  }));

  const LIMIT = { subtype: 'error_during_execution', errors: ["You've hit your limit · try again in 3s"], costTotal: 0.1 };
  test('a usage limit and its reset', TIMEOUT, () => interrupted('limit', LIMIT, async (w) => {
    await inState(w, 'waiting_limit');
    await runnerGone(w);
    // Charged before the job parked.
    spentIs(await checkpointOf(w), 0.1123);
    await ready(w);
    assert.deepEqual(await sessionsOf(w), [`${STEP} 1`, `${STEP} 1`, 'review 1']);
    await charged(w, 2, REST + 0.3);
    assert.deepEqual((await ownEvents(w)).map((event) => typeof event.error), ['string', 'undefined']);
    assert.deepEqual(await routableOf(w), [false, true]);
  }));

  // What the sandbox's refusal leaves of the launch: no mark, no admission, nothing charged for it.
  async function refusedLaunch(w: World, settled: readonly string[], cost: number): Promise<void> {
    const checkpoint = await checkpointOf(w);
    assert.deepEqual(attemptsOf(checkpoint).map((each) => [each.disposition, each.own_launch, each.admitted_at, each.settled_sessions ?? []]), [['active', undefined, undefined, settled]]);
    assert.equal(checkpoint.usage.claude_usd.complete, true);
    spentIs(checkpoint, cost);
  }

  test('a usage limit, then a sandbox that does not start, and Retry: the last session alone is followed, and each is charged once', TIMEOUT, () => interrupted('limit-sandbox', { ...LIMIT, startFile: 'step', waitFile: 'go' }, async (w) => {
    await eventually('the step', w, () => exists(home(w, 'step')));
    // The scratch that the next launch gets too, its .claude.json with a second link.
    await link(join(scratchRoot(w.dir), scratchKey('last_review', STEP), 'config', '.claude.json'), home(w, 'second'));
    await writeFile(home(w, 'go'), '');
    await inState(w, 'needs_human', 'sandbox_unavailable');
    await runnerGone(w);
    await refusedLaunch(w, (await resultsOf(w)).map(({ id }) => id), 0.1123);
    assert.deepEqual(await routableOf(w), [false]);
    await unlink(home(w, 'second'));
    await done(w, 'retry');
    await ready(w);
    assert.deepEqual([await sessionsOf(w), await routableOf(w)], [[`${STEP} 1`, `${STEP} 1`, 'review 1'], [false, true]]);
    await charged(w, 2, REST + 0.3);
  }));

  test('an expired sign-in and Go on', TIMEOUT, () => interrupted('sign-in', SIGN_IN, async (w) => {
    await inState(w, 'needs_human', 'workflow_auth_refresh_required');
    await runnerGone(w);
    await done(w, 'say', 'Go on.');
    await ranAgain(w, 2, REST + 0.3);
  }));

  test('a sandbox that does not start and Retry', TIMEOUT, () => flow('sandbox', { turns: [{ ...FIRST, startFile: 'first', waitFile: 'go' }, PREPARED], reviews: [AFTER_CUT, CLEAN] }, async (w) => {
    await eventually('the first turn', w, () => exists(home(w, 'first')));
    // The scratch the step's launch gets, its .claude.json with a second link: refused before the provider starts.
    const config = join(scratchRoot(w.dir), scratchKey('last_review', STEP), 'config');
    await mkdir(config, { recursive: true, mode: 0o700 });
    await writeFile(join(config, '.claude.json'), '{}', { mode: 0o600 });
    await link(join(config, '.claude.json'), home(w, 'second'));
    await writeFile(home(w, 'go'), '');
    await inState(w, 'needs_human', 'sandbox_unavailable');
    await runnerGone(w);
    assert.deepEqual([await sessionsOf(w), await resultsOf(w), await ownEvents(w)], [[], [], []]);
    await refusedLaunch(w, [], 0.0123);
    await unlink(home(w, 'second'));
    await done(w, 'retry');
    await ready(w);
    assert.deepEqual(await sessionsOf(w), [`${STEP} 1`, 'review 1']);
    assert.deepEqual(attemptsOf(await checkpointOf(w)).map((each) => [each.disposition, each.settled_sessions?.length]), [['completed', 1]]);
  }));

  test('a session that cannot be prepared (no copy of the Task) and Retry review: a failed result, the launch keeps its mark, and the step runs again', TIMEOUT, () => flow('unprepared', {
    turns: [{ ...FIRST, startFile: 'first', waitFile: 'go' }, PREPARED], reviews: [AFTER_CUT, CLEAN],
  }, async (w) => {
    await eventually('the first turn', w, () => exists(home(w, 'first')));
    const copies = (await Promise.all(['review-task.md', 'task.md'].map(async (name) => ({ path: join(w.dir, name), text: await readFile(join(w.dir, name), 'utf8').catch(() => undefined) })))).filter(({ text }) => text !== undefined);
    await Promise.all(copies.map(({ path }) => unlink(path)));
    await writeFile(home(w, 'go'), '');
    await inState(w, 'needs_human', 'review_failed');
    await runnerGone(w);
    const session = await markOf(w);
    const failed = await checkpointOf(w);
    assert.deepEqual((await resultsOf(w)).map(({ id, result }) => [id, result.status, result.own?.routable]), [[session, 'fail', true]]);
    assert.match((await resultsOf(w))[0]!.result.own!.error!, /^The session could not start: the job has no copy of /);
    // Nobody measured the session, so its usage is unknown.
    assert.deepEqual([await sessionsOf(w), attemptsOf(failed).map((each) => each.settled_sessions), failed.usage.claude_usd.complete], [[], [[session]], false]);
    spentIs(failed, 0.0123);
    await Promise.all(copies.map(({ path, text }) => writeFile(path, text!)));
    await done(w, 'review');
    await ready(w);
    assert.deepEqual([await sessionsOf(w), await fixOf(w)], [[`${STEP} 1`, 'review 1'], undefined]);
    spentIs(await checkpointOf(w), REST + 0.2);
  }));

  // The step's session ends while its result cannot be written: the job stops, its launch marked and
  // its session settled with unknown usage. Returns that session.
  async function unwritten(w: World, words: RegExp): Promise<string> {
    await eventually('the step', w, () => exists(home(w, 'step')));
    const folder = w.jobs.iterationDir('app', T, 1);
    await chmod(folder, 0o500);
    await writeFile(home(w, 'go'), '');
    await inState(w, 'needs_human', 'review_failed').finally(() => chmod(folder, 0o700));
    await runnerGone(w);
    assert.match((await jobOf(w)).error!.message, words);
    const session = await markOf(w);
    const checkpoint = await checkpointOf(w);
    assert.deepEqual([await resultsOf(w), attemptsOf(checkpoint).map((each) => each.settled_sessions), checkpoint.usage.claude_usd.complete], [[], [[session]], false]);
    spentIs(checkpoint, 0.0123);
    return session;
  }
  for (const [what, end, words] of [['an answer', answer(CHANGE), /Its result could not be recorded\./], ['a failure', { noOutput: true }, /returned no structured output/]] as const) {
    test(`${what} whose file cannot be written, and Retry review: the step runs again, and the first session is settled once`, TIMEOUT, () => flow(`unwritten-${what.at(-1)}`, {
      turns: [FIRST, PREPARED], reviews: [{ ...end, costTotal: 0.1, startFile: 'step', waitFile: 'go' }, AFTER_CUT, CLEAN],
    }, async (w) => {
      const session = await unwritten(w, words);
      await done(w, 'review');
      await ready(w);
      assert.deepEqual([await sessionsOf(w), await fixOf(w)], [[`${STEP} 1`, `${STEP} 1`, 'review 1'], undefined]);
      const checkpoint = await checkpointOf(w);
      assert.deepEqual(attemptsOf(checkpoint).map((each) => each.settled_sessions), [[session], (await resultsOf(w)).map(({ id }) => id)]);
      spentIs(checkpoint, REST + 0.2);
    }));

    test(`${what} whose file cannot be written, and a message: the Implementer gets it once, the round follows without the step, and the session is settled once`, TIMEOUT, () => flow(`unwritten-say-${what.at(-1)}`, {
      turns: [FIRST, FIXED, PREPARED], reviews: [{ ...end, costTotal: 0.1, startFile: 'step', waitFile: 'go' }, CLEAN],
    }, async (w) => {
      const session = await unwritten(w, words);
      await done(w, 'say', 'Be polite.');
      await ready(w);
      assert.deepEqual([await sessionsOf(w), await fixOf(w)], [[`${STEP} 1`, 'review 2'], undefined]);
      assert.equal((await fakeLog(w.env)).filter(({ prompt }) => prompt.includes('Be polite.')).length, 1);
      const checkpoint = await checkpointOf(w);
      assert.deepEqual([attemptsOf(checkpoint).map((each) => each.settled_sessions), checkpoint.usage.claude_usd.complete], [[[session]], false]);
    }));
  }

  // The killed runner's session left no result: its ID is known from the launch, what it spent is not.
  test('a killed runner and a new sf serve', TIMEOUT, () => interrupted('killed', CUT, async (w) => {
    await answered(w);
    const session = await markOf(w);
    await killed(w);
    await ranAgain(w, 1, REST + 0.2, [session]);
    assert.equal((await checkpointOf(w)).usage.claude_usd.complete, false);
  }));

  // The runner killed between two writes of the step's end: the fault preload (test/support/fault.ts).
  const cutAt = (name: string, writer: string): Record<string, string> => ({
    NODE_OPTIONS: `--import=${new URL('./support/fault.js', import.meta.url).href}`, SF_TEST_FAULT: writer, SF_TEST_FAULT_MARK: join(temp, `own-${name}-fired`), SF_TEST_FAULT_MODE: 'kill',
  });
  async function servedAgain(w: World, name: string, between?: () => Promise<void>): Promise<void> {
    await eventually('the cut', w, () => exists(join(temp, `own-${name}-fired`)));
    await killed(w, between);
  }

  test('a runner killed after the step\'s findings were decided, before their Fix was saved: the same Fix, no second session', TIMEOUT, () => flow('cut-fix', { turns: [FIRST, FIXED, PREPARED], reviews: [answer(CHANGE), CLEAN], extra: cutAt('cut-fix', 'begun:fix') }, async (w) => {
    await servedAgain(w, 'cut-fix');
    await ready(w);
    assert.deepEqual([await sessionsOf(w), (await jobOf(w)).iteration], [[`${STEP} 1`, 'review 2'], 2]);
    assert.equal(await fixOf(w), `## Fix 1\n\nThe step ${STEP} read iteration 1 and asks for these changes:\n- \`README.md:1\`: Greet the reader by name.\n`);
  }));

  // The saved answer was followed: its Fix, its one session charged once, and no second one.
  async function followed(w: World): Promise<void> {
    await ready(w);
    assert.deepEqual([await sessionsOf(w), (await jobOf(w)).iteration], [[`${STEP} 1`, 'review 2'], 2]);
    assert.match((await fixOf(w))!, /Greet the reader by name\./);
    await charged(w, 1, REST + 0.1);
  }

  test('a runner killed after the step\'s event, before the workflow\'s gate: the saved answer is followed and charged once', TIMEOUT, () => flow('cut-gate', { turns: [FIRST, FIXED, PREPARED], reviews: [{ ...answer(CHANGE), costTotal: 0.1 }, CLEAN], extra: cutAt('cut-gate', 'event:own_step') }, async (w) => {
    await servedAgain(w, 'cut-gate');
    await followed(w);
  }));

  // The runner killed right before it logs the step's event, once: its result is saved, nothing else of its end.
  async function cutBeforeEvent(name: string, step = STEP): Promise<string> {
    const path = join(temp, `own-${name}-cut.mjs`);
    await writeFile(path, `import { existsSync, writeFileSync } from 'node:fs';
import { JobStore } from ${JSON.stringify(new URL('../src/jobs.js', import.meta.url).href)};
const mark = ${JSON.stringify(join(temp, `own-${name}-fired`))};
const { appendEvent } = JobStore.prototype;
JobStore.prototype.appendEvent = function (...args) {
  if (args[2].type === 'own_step' && args[2].step === ${JSON.stringify(step)} && !existsSync(mark)) {
    writeFileSync(mark, '');
    process.kill(process.pid, 'SIGKILL');
  }
  return appendEvent.apply(this, args);
};
`);
    return `--import=${pathToFileURL(path).href}`;
  }

  // The runner killed right after one of the gate's own writes at the step's end, once: the attempt bound to
  // the session's result (bound), completed (completed), or its decision applied (applied). Or after the
  // write that admits a session in the place of a settled one (marked).
  const WRITES = {
    bound: ['bindResult', '(args, next) => next.attempts[args[0]].stepId === STEP'], completed: ['completeAttempt', '(args) => args[0].stepId === STEP'], applied: ['applyDecision', '(args, next) => next.decisions.last.decision.source.stepId === STEP'],
    marked: ['amend', '(args, next) => Object.values(next.attempts).some((each) => each.stepId === STEP && each.own_launch !== undefined && each.settled_sessions?.length === 1 && !each.settled_sessions.includes(each.own_launch.session))'],
  } as const;
  async function cutAfter(name: string, write: keyof typeof WRITES, step = STEP): Promise<string> {
    const [method, matches] = WRITES[write];
    const path = join(temp, `own-${name}-cut.mjs`);
    await writeFile(path, `import { existsSync, writeFileSync } from 'node:fs';
import { WorkflowCheckpointStore } from ${JSON.stringify(new URL('../src/workflow-checkpoint.js', import.meta.url).href)};
const STEP = ${JSON.stringify(step)};
const matches = ${matches};
const mark = ${JSON.stringify(join(temp, `own-${name}-fired`))};
const { ${method}: original } = WorkflowCheckpointStore.prototype;
WorkflowCheckpointStore.prototype.${method} = async function (...args) {
  const next = await original.apply(this, args);
  if (!existsSync(mark) && matches(args, next)) {
    writeFileSync(mark, '');
    process.kill(process.pid, 'SIGKILL');
  }
  return next;
};
`);
    return `--import=${pathToFileURL(path).href}`;
  }

  // An answer of 32 comments: three changes, of which one is the last, among the questions.
  const MIXED = answer(comment('change', 'Change 1.', 1), comment('change', 'Change 2.', 2), ...Array.from({ length: 29 }, () => comment('question', 'Which reader?')), comment('change', 'Change 3.', 3));
  const MANY = answer(...Array.from({ length: 31 }, (_each, n) => comment('change', `Change ${n + 1}.`, n + 1)));

  test('a runner killed after the result was saved, before its event: the answer is followed with the number of its comments left out, and charged once', TIMEOUT, async () => {
    const name = 'before-event';
    await flow(name, { turns: [FIRST, FIXED, PREPARED], reviews: [{ ...MIXED, costTotal: 0.1 }, CLEAN], extra: { NODE_OPTIONS: await cutBeforeEvent(name) } }, async (w) => {
      await servedAgain(w, name, async () => {
        assert.deepEqual([await ownEvents(w), (await resultsOf(w)).map(({ result }) => result.own?.left_out)], [[], [2]]);
      });
      await ready(w);
      assert.deepEqual([await sessionsOf(w), (await jobOf(w)).iteration], [[`${STEP} 1`, 'review 2'], 2]);
      assert.equal(await fixOf(w), `## Fix 1\n\nThe step ${STEP} read iteration 1 and asks for these changes (2 more comments were left out: at most 30 are kept):\n${[1, 2, 3].map((n) => `- \`README.md:${n}\`: Change ${n}.\n`).join('')}`);
      await charged(w, 1, REST + 0.1);
    });
  });

  test('a runner killed after the result of a step that failed was saved, before its event: pickup stops with the step\'s own words, and Retry review runs it again', TIMEOUT, async () => {
    const name = 'before-event-failed';
    await flow(name, { turns: [FIRST, PREPARED], reviews: [{ noOutput: true }, NOTHING, CLEAN], extra: { NODE_OPTIONS: await cutBeforeEvent(name) } }, async (w) => {
      await servedAgain(w, name);
      await inState(w, 'needs_human', 'review_failed');
      assert.equal((await jobOf(w)).error!.message, ownStepFailed(STEP, (await resultsOf(w))[0]!.result.own!.error!));
      assert.match((await jobOf(w)).error!.message, /returned no structured output/);
      await done(w, 'review');
      await ready(w);
      assert.deepEqual([await sessionsOf(w), attemptsOf(await checkpointOf(w)).map((each) => [each.disposition, each.settled_sessions?.length])], [[`${STEP} 1`, `${STEP} 1`, 'review 1'], [['completed', 1], ['completed', 1]]]);
    });
  });

  test('a runner killed after the result of a usage limit was saved, before its stop: the step runs again, and both sessions are charged', TIMEOUT, async () => {
    const name = 'before-limit';
    await flow(name, { turns: [FIRST, PREPARED], reviews: [LIMIT, AFTER_CUT, CLEAN], extra: { NODE_OPTIONS: await cutBeforeEvent(name) } }, async (w) => {
      await servedAgain(w, name);
      await ready(w);
      assert.deepEqual([await sessionsOf(w), await fixOf(w), await routableOf(w)], [[`${STEP} 1`, `${STEP} 1`, 'review 1'], undefined, [false, true]]);
      await charged(w, 2, REST + 0.3);
    });
  });

  test('a runner killed once a new launch had its mark: the session before it was settled in the same write, and each ID is settled once', TIMEOUT, async () => {
    const name = 'cut-mark';
    await interrupted(name, CUT, async (w) => {
      await answered(w);
      const first = await markOf(w);
      await killed(w);
      let second = first;
      await servedAgain(w, name, async () => {
        second = await markOf(w);
        const checkpoint = await checkpointOf(w);
        assert.notEqual(second, first);
        assert.deepEqual([attemptsOf(checkpoint).map((each) => each.settled_sessions), checkpoint.usage.claude_usd.complete], [[[first]], false]);
      });
      await ranAgain(w, 1, REST + 0.2, [first, second]);
    }, { extra: { NODE_OPTIONS: await cutAfter(name, 'marked') } });
  });

  // The file of the attempt's bound result, damaged while no runner reads it.
  async function damage(w: World, disposition: AttemptRecord['disposition']): Promise<void> {
    const [attempt] = attemptsOf(await checkpointOf(w));
    assert.equal(attempt!.disposition, disposition);
    await writeFile(join(w.dir, attempt!.resultRef!.path), '{}');
  }

  // The open attempt's checkpoint and bound result written anew while no runner reads them. The digest
  // fits the file, so the binding itself holds.
  async function rebound(w: World, change: (attempt: AttemptRecord, result: ReviewResult) => ReviewResult): Promise<void> {
    const checkpoint = await checkpointOf(w);
    const [attempt] = attemptsOf(checkpoint);
    assert.equal(attempt!.disposition, 'active');
    const path = join(w.dir, attempt!.resultRef!.path);
    const text = JSON.stringify(change(attempt!, parseResult(JSON.parse(await readFile(path, 'utf8')))!));
    await writeFile(path, text);
    attempt!.resultRef!.sha256 = createHash('sha256').update(text).digest('hex');
    await writeFile(join(w.dir, CHECKPOINT_FILE), JSON.stringify(checkpoint));
  }
  const unmarked = (attempt: AttemptRecord): void => void delete attempt.own_launch;

  // What makes the binding of an open attempt no proof of an answer.
  const UNPROVED: ReadonlyArray<[string, string, (w: World) => Promise<void>]> = [
    ['damaged', 'open', (w) => damage(w, 'active')],
    ['with own, its visit without a mark', 'unmarked', (w) => rebound(w, (attempt, result) => (unmarked(attempt), result))],
    ['of another visit', 'visit', (w) => rebound(w, (_attempt, result) => ({ ...result, own: { ...result.own!, workflow_attempt: '20261224T101500000Z-11111111' } }))],
    ['that is not routable', 'unroutable', (w) => rebound(w, (_attempt, result) => ({ ...result, own: { ...result.own!, routable: false } }))],
  ];
  for (const [how, key, spoil] of UNPROVED) {
    test(`the bound result of an open attempt ${how}, the runner killed: pickup stops the job, nothing runs, and the checkpoint stays as it was`, TIMEOUT, async () => {
      const name = `damaged-${key}`;
      await flow(name, { turns: [FIRST], reviews: [answer(CHANGE)], extra: { NODE_OPTIONS: await cutAfter(name, 'bound') } }, async (w) => {
        let before = '';
        await servedAgain(w, name, async () => {
          await spoil(w);
          before = await checkpointText(w);
        });
        await inState(w, 'needs_human', 'workflow_recovery_invalid');
        await runnerGone(w);
        assert.deepEqual([await sessionsOf(w), (await fakeLog(w.env)).length], [[`${STEP} 1`], 1]);
        assert.equal(await checkpointText(w), before);
      });
    });
  }

  // A visit from before launches were marked, bound to a result without own.
  test('an open visit without a mark, bound to a result without own, the runner killed: pickup follows that answer, without a second session', TIMEOUT, async () => {
    const name = 'bound-older';
    await flow(name, { turns: [FIRST, FIXED, PREPARED], reviews: [{ ...answer(CHANGE), costTotal: 0.1 }, CLEAN], extra: { NODE_OPTIONS: await cutAfter(name, 'bound') } }, async (w) => {
      await servedAgain(w, name, () => rebound(w, (attempt, { own: _own, ...older }) => (unmarked(attempt), older)));
      await followed(w);
    });
  });

  // The recovery data changes or fails between the pickup's read and the launch's admission. Each entry:
  // what the admission's own read of the snapshot meets, once.
  for (const [what, key, fault] of [
    ['cannot be read', 'unread', "throw new FactoryError('checkpoint_malformed', 'injected fault');"], ['is gone', 'gone', 'return undefined;'], ['has the visit ended', 'ended', 'await this.interruptAttempt(position.attempt, {});'],
  ] as const) {
    test(`the checkpoint ${what} as a launch of the step is admitted: no session runs, no mark is left, and the job stops`, TIMEOUT, async () => {
      const name = `admission-${key}`;
      const path = join(temp, `own-${name}-fault.mjs`);
      const fired = join(temp, `own-${name}-fired`);
      await writeFile(path, `import { existsSync, writeFileSync } from 'node:fs';
import { FactoryError } from ${JSON.stringify(new URL('../src/errors.js', import.meta.url).href)};
import { WorkflowCheckpointStore } from ${JSON.stringify(new URL('../src/workflow-checkpoint.js', import.meta.url).href)};
const mark = ${JSON.stringify(fired)};
const { snapshot } = WorkflowCheckpointStore.prototype;
WorkflowCheckpointStore.prototype.snapshot = async function () {
  const admission = new Error().stack.includes('admitStockLaunch');
  const position = admission && !existsSync(mark) ? (await this.load())?.position : undefined;
  if (position?.stepId === ${JSON.stringify(STEP)}) {
    writeFileSync(mark, '');
    ${fault}
  }
  return snapshot.call(this);
};
`);
      await flow(name, { turns: [FIRST], reviews: [answer(CHANGE)], extra: { NODE_OPTIONS: `--import=${pathToFileURL(path).href}` } }, async (w) => {
        await inState(w, 'needs_human', 'workflow_recovery_invalid');
        await runnerGone(w);
        assert.ok(await exists(fired));
        assert.deepEqual([await sessionsOf(w), await ownEvents(w), await resultsOf(w), (await fakeLog(w.env)).length], [[], [], [], 1]);
        const checkpoint = await checkpointOf(w);
        assert.deepEqual(attemptsOf(checkpoint).map((each) => [each.disposition, each.own_launch, each.admitted_at, each.settled_sessions]), [[key === 'ended' ? 'interrupted' : 'active', undefined, undefined, undefined]]);
        spentIs(checkpoint, 0.0123);
      });
    });
  }

  // A failed write of the gate leaves the attempt open. The failure's own stop follows its completion.
  for (const [what, key, disposition, review, spoil] of [
    ...UNPROVED.map(([how, key, spoil]) => [`the bound result of an open attempt ${how}`, key, 'active', answer(CHANGE), spoil] as const),
    ['the result of the failure the job stopped at damaged', 'completed', 'completed', { noOutput: true }, (w: World) => damage(w, 'completed')] as const,
  ]) {
    test(`${what}: Retry review and a message are refused, nothing runs, and the checkpoint stays as it was`, TIMEOUT, async () => {
      const name = `refused-${key}`;
      await flow(name, { turns: [FIRST], reviews: [review], extra: disposition === 'active' ? { NODE_OPTIONS: await failsAt(name, 'completed') } : {} }, async (w) => {
        await inState(w, 'needs_human', 'review_failed');
        await runnerGone(w);
        await spoil(w);
        const [before, { error }] = [await checkpointText(w), await jobOf(w)];
        for (const command of [['review', 'app', T], ['say', 'app', T, 'Be polite.']]) {
          const { code, stdout, stderr } = await runCli(w.env, command);
          assert.notEqual(code, 0, command[0]);
          assert.match(stdout + stderr, /Workflow recovery data is missing or invalid/, command[0]);
          assert.equal(await checkpointText(w), before, command[0]);
          const job = await jobOf(w);
          assert.deepEqual([job.state, job.error], ['needs_human', error], command[0]);
        }
        assert.deepEqual([await sessionsOf(w), (await fakeLog(w.env)).length], [[`${STEP} 1`], 1]);
      });
    });
  }

  // A completed attempt has its changes in the checkpoint, so its Fix needs no result any more.
  for (const [how, command, turns] of [['Retry review', ['review'], [FIXED]], ['a message', ['say', 'Be polite.'], [FIXED, FIXED_AGAIN]]] as const) {
    test(`the result of a completed attempt damaged before its Fix: ${how} sends the changes that the checkpoint holds`, TIMEOUT, async () => {
      const name = `damaged-${command[0]}`;
      await flow(name, { turns: [FIRST, ...turns, PREPARED], reviews: [answer(CHANGE), CLEAN], extra: { NODE_OPTIONS: await failsAt(name, 'staged') } }, async (w) => {
        await inState(w, 'needs_human', 'review_failed');
        await runnerGone(w);
        await damage(w, 'completed');
        await done(w, ...command);
        await ready(w);
        assert.deepEqual(await sessionsOf(w), [`${STEP} 1`, `review ${(await jobOf(w)).iteration}`]);
        assert.match((await fixOf(w))!, /Greet the reader by name\./);
        assert.equal((await fakeLog(w.env)).filter(({ prompt }) => prompt.includes('Be polite.')).length, command[0] === 'say' ? 1 : 0);
      });
    });
  }

  test('the result of a completed attempt damaged before its Fix, the runner killed: pickup sends the changes that the checkpoint holds', TIMEOUT, async () => {
    const name = 'damaged-pickup';
    await flow(name, { turns: [FIRST, FIXED, PREPARED], reviews: [answer(CHANGE), CLEAN], extra: { NODE_OPTIONS: await cutAfter(name, 'completed') } }, async (w) => {
      await servedAgain(w, name, () => damage(w, 'completed'));
      await ready(w);
      assert.deepEqual(await sessionsOf(w), [`${STEP} 1`, 'review 2']);
      assert.match((await fixOf(w))!, /Greet the reader by name\./);
    });
  });
  for (const write of ['bound', 'completed', 'applied'] as const) {
    for (const [of, given, changes, left] of [['31 changes', MANY, 30, '1 more comment was'], ['3 changes among 29 questions', MIXED, 3, '2 more comments were']] as const) {
      test(`a runner killed once the attempt was ${write}, an answer of ${of}: the Fix is that answer's, with the exact number of the comments left out, and no second session`, TIMEOUT, async () => {
        const name = `${write}-${changes}`;
        await flow(name, { turns: [FIRST, FIXED, PREPARED], reviews: [given, CLEAN], extra: { NODE_OPTIONS: await cutAfter(name, write) } }, async (w) => {
          await servedAgain(w, name);
          await ready(w);
          assert.deepEqual([await sessionsOf(w), (await jobOf(w)).iteration], [[`${STEP} 1`, 'review 2'], 2]);
          assert.equal(await fixOf(w), [`## Fix 1\n\nThe step ${STEP} read iteration 1 and asks for these changes (${left} left out: at most 30 are kept):`,
            ...Array.from({ length: changes }, (_each, n) => `- \`README.md:${n + 1}\`: Change ${n + 1}.`), ''].join('\n'));
          const checkpoint = await checkpointOf(w);
          const [attempt, ...others] = attemptsOf(checkpoint);
          const [result, ...more] = await resultsOf(w);
          assert.deepEqual([others, more, attempt!.adapterAttempt, attempt!.settled_sessions], [[], [], result!.id, [result!.id]]);
        });
      });
    }

    test(`a runner killed once the attempt of a step that failed was ${write}: the step's own stop, which Retry review leaves with a new attempt`, TIMEOUT, async () => {
      const name = `${write}-failed`;
      await flow(name, { turns: [FIRST, PREPARED], reviews: [{ subtype: 'error_max_turns', errors: ['Reached the turn limit.'] }, NOTHING, CLEAN], extra: { NODE_OPTIONS: await cutAfter(name, write) } }, async (w) => {
        await servedAgain(w, name);
        await inState(w, 'needs_human', 'review_failed');
        const [event] = await ownEvents(w);
        assert.match(String(event!.error), /error_max_turns/);
        assert.equal((await jobOf(w)).error!.message, ownStepFailed(STEP, String(event!.error)));
        await done(w, 'review');
        await ready(w);
        assert.deepEqual([await sessionsOf(w), (await jobOf(w)).iteration], [[`${STEP} 1`, `${STEP} 1`, 'review 1'], 1]);
        assert.deepEqual(attemptsOf(await checkpointOf(w)).map((each) => [each.disposition, each.settled_sessions?.length]), [['completed', 1], ['completed', 1]]);
      });
    });
  }

  test('the runner killed before the gate took the answer, and the next one once it was bound: the same answer is followed and charged once', TIMEOUT, async () => {
    const name = 'two-cuts';
    const [first, second] = [cutAt(`${name}-1`, 'event:own_step'), await cutAfter(`${name}-2`, 'bound')];
    await flow(name, { turns: [FIRST, FIXED, PREPARED], reviews: [{ ...answer(CHANGE), costTotal: 0.1 }, CLEAN], extra: { ...first, NODE_OPTIONS: `${first.NODE_OPTIONS} ${second}` } }, async (w) => {
      await servedAgain(w, `${name}-1`);
      await servedAgain(w, `${name}-2`);
      await followed(w);
    });
  });

  test('a newer result of another step beside the session\'s own: the attempt is bound to its own', TIMEOUT, () => flow('beside', { turns: [FIRST, PREPARED], reviews: [{ ...NOTHING, startFile: 'step', waitFile: 'go' }, CLEAN] }, async (w) => {
    await eventually('the step', w, () => exists(home(w, 'step')));
    const later = '20991231T000000000Z-0123abcd';
    const metrics = metricsOf({ startedAt: '2099-12-31T00:00:00.000Z', endedAt: '2099-12-31T00:00:01.000Z', costUsd: null, tokens: null, model: null, reported: null, effort: null, role: 'advisory' }, { freeText: (text) => text });
    await writeFile(join(w.jobs.iterationDir('app', T, 1), `skill.result-${later}.json`), JSON.stringify(skillResult(1, 'another', { status: 'pass', reason: null, findings: [] }, metrics, later)));
    await writeFile(home(w, 'go'), '');
    await ready(w);
    const results = await resultsOf(w);
    assert.deepEqual(results.map(({ result }) => result.step_id), [STEP, 'another']);
    const checkpoint = await checkpointOf(w);
    assert.deepEqual(attemptsOf(checkpoint).map((each) => [each.adapterAttempt, each.resultRef!.attempt, each.settled_sessions]), [[results[0]!.id, results[0]!.id, [results[0]!.id]]]);
    // The other step's session, whose cost is unknown, is not charged here.
    spentIs(checkpoint, REST + 0.0456);
    assert.equal(checkpoint.usage.claude_usd.complete, true);
  }));

  // One of the gate's writes at the step's end fails, once, and the runner goes on: the job stops with the
  // answer kept. Each entry: the write that fails, before it is made, and which call of it. readable: the
  // same write, once it succeeds, makes the event log readable again.
  const FAILS = {
    bound: ['bindResult', '(args, now) => now.attempts[args[0]]?.stepId === STEP'], completed: ['completeAttempt', '(args) => args[0].stepId === STEP'], staged: ['stageDecision', '(args) => args[1].source.stepId === STEP && args[0].startsWith("result:")'],
    applied: ['applyDecision', '(args, now) => args[0].startsWith("result:") && now.decisions.pending?.decision.source.stepId === STEP'], begun: ['beginAttempt', '(args) => ["fix", "review_round"].includes(args[0].stepId)'],
    joined: ['beginJoin', '() => true'],
  } as const;
  async function failsAt(name: string, write: keyof typeof FAILS, readable = false, step = STEP): Promise<string> {
    const [method, matches] = FAILS[write];
    const path = join(temp, `own-${name}-fails.mjs`);
    // A refusal of the store has a code of its own, any other failed write has none.
    await writeFile(path, `import { chmodSync, existsSync, writeFileSync } from 'node:fs';
import { FactoryError } from ${JSON.stringify(new URL('../src/errors.js', import.meta.url).href)};
import { WorkflowCheckpointStore } from ${JSON.stringify(new URL('../src/workflow-checkpoint.js', import.meta.url).href)};
const STEP = ${JSON.stringify(step)};
const matches = ${matches};
const mark = ${JSON.stringify(join(temp, `own-${name}-fired`))};
const { ${method}: original } = WorkflowCheckpointStore.prototype;
WorkflowCheckpointStore.prototype.${method} = async function (...args) {
  if (!existsSync(mark) && matches(args, await this.load())) {
    writeFileSync(mark, '');
    throw ${write === 'completed' ? "new FactoryError('checkpoint_conflict', 'injected fault')" : "new Error('injected fault')"};
  }
  const next = await original.apply(this, args);
  if (${readable} && matches(args, next)) {
    chmodSync(this.jobDir + '/events.jsonl', 0o600);
  }
  return next;
};
`);
    return `--import=${pathToFileURL(path).href}`;
  }

  // The stop that a failed write caused: the step's one session (0.1) is in the run's total already.
  async function chargedAtStop(w: World): Promise<void> {
    const checkpoint = await checkpointOf(w);
    assert.deepEqual([attemptsOf(checkpoint).map((each) => each.settled_sessions), checkpoint.usage.claude_usd.complete], [[(await resultsOf(w)).map(({ id }) => id)], true]);
    spentIs(checkpoint, 0.1123);
  }

  for (const write of ['bound', 'completed'] as const) {
    test(`the write that has the attempt ${write} fails, then Abort: the session is charged all the same`, TIMEOUT, async () => {
      const name = `fails-${write}-abort`;
      await flow(name, { turns: [FIRST], reviews: [{ ...answer(CHANGE), costTotal: 0.1 }], extra: { NODE_OPTIONS: await failsAt(name, write) } }, async (w) => {
        await inState(w, 'needs_human', 'review_failed');
        await chargedAtStop(w);
        await done(w, 'abort');
        await runnerGone(w);
        assert.deepEqual([(await jobOf(w)).state, await sessionsOf(w)], ['aborted', [`${STEP} 1`]]);
        await chargedAtStop(w);
      });
    });
  }

  test('the write that has the attempt bound fails in a run over its budget: Retry review is refused with the session charged; without the limit it sends the changes, and charges nothing again', TIMEOUT, async () => {
    const name = 'fails-spent';
    await flow(name, { turns: [FIRST, FIXED, PREPARED], reviews: [{ ...answer(CHANGE), costTotal: 0.1 }, CLEAN], extra: { NODE_OPTIONS: await failsAt(name, 'bound') } }, async (w) => {
      await inState(w, 'needs_human', 'review_failed');
      await runnerGone(w);
      await capped(w, 0.05);
      const { code, stdout, stderr } = await runCli(w.env, ['review', 'app', T]);
      assert.deepEqual([code, (await jobOf(w)).state], [1, 'needs_human'], stdout + stderr);
      assert.match(stdout + stderr, /cost limit/);
      await chargedAtStop(w);
      await runnerGone(w);
      await capped(w, null);
      await done(w, 'review');
      await ready(w);
      assert.match((await fixOf(w))!, /Greet the reader by name\./);
      assert.deepEqual(await sessionsOf(w), [`${STEP} 1`, 'review 2']);
      await charged(w, 1, REST + 0.1);
    });
  });

  for (const write of ['bound', 'completed', 'staged', 'applied', 'begun'] as const) {
    for (const [how, command, turns] of [['Retry review', ['review'], [FIXED]], ['a message', ['say', 'Be polite.'], [FIXED, FIXED_AGAIN]]] as const) {
      test(`the write that has the attempt ${write} fails: the changes are kept, and ${how} sends them, without a second session of the step`, TIMEOUT, async () => {
        const name = `fails-${write}-${command[0]}`;
        await flow(name, { turns: [FIRST, ...turns, PREPARED], reviews: [{ ...MIXED, costTotal: 0.1 }, CLEAN], extra: { NODE_OPTIONS: await failsAt(name, write) } }, async (w) => {
          await inState(w, 'needs_human', 'review_failed');
          assert.ok((await jobOf(w)).error!.message.endsWith(`injected fault\nThe changes the step ${STEP} asks for (3) were not sent to the Implementer. Retry review sends them, and so does a message, before your text.`), (await jobOf(w)).error!.message);
          await chargedAtStop(w);
          await done(w, ...command);
          await ready(w);
          const { iteration } = await jobOf(w);
          assert.deepEqual([await sessionsOf(w), (await checkpointOf(w)).superseded], [[`${STEP} 1`, `review ${iteration}`], undefined]);
          assert.equal((await fixOf(w))!.replace(/<!-- continuation: \S+ -->\n\n/, ''), `## Fix 1\n\nThe step ${STEP} read iteration 1 and asks for these changes (2 more comments were left out: at most 30 are kept):\n${[1, 2, 3].map((n) => `- \`README.md:${n}\`: Change ${n}.\n`).join('')}`);
          const prompts = (await fakeLog(w.env)).map(({ prompt }) => prompt);
          assert.match(prompts[1]!, /Fix 1/);
          assert.equal(prompts.filter((prompt) => prompt.includes('Be polite.')).length, command[0] === 'say' ? 1 : 0);
          const checkpoint = await checkpointOf(w);
          const [result, ...more] = await resultsOf(w);
          assert.deepEqual([more, attemptsOf(checkpoint).map((each) => [each.disposition, each.adapterAttempt, each.settled_sessions])], [[], [['completed', result!.id, [result!.id]]]]);
          // Each measured session once. The total is not complete: a turn that resumes its session after a
          // stop measures no cost of its own (src/session.ts).
          spentIs(checkpoint, REST + 0.1);
        });
      });
    }

    test(`the write that has the attempt ${write} fails, an answer without a change: Retry review starts the round, without a second session of the step`, TIMEOUT, async () => {
      const name = `fails-${write}-pass`;
      await flow(name, { turns: [FIRST, PREPARED], reviews: [NOTHING, CLEAN], extra: { NODE_OPTIONS: await failsAt(name, write) } }, async (w) => {
        await inState(w, 'needs_human', 'review_failed');
        assert.match((await jobOf(w)).error!.message, new RegExp(`injected fault\\nThe step ${STEP} has no change for the Implementer\\. Retry review goes on with the reviews\\.`));
        await done(w, 'review');
        await ready(w);
        assert.deepEqual([await sessionsOf(w), await fixOf(w), (await jobOf(w)).iteration], [[`${STEP} 1`, 'review 1'], undefined, 1]);
        await charged(w, 1, REST + 0.0456);
      });
    });
  }

  test('a Retry review that is refused (SF_REVIEW=off) leaves the kept answer as it is; the next one, in another runner, sends its changes', TIMEOUT, async () => {
    const name = 'fails-refused';
    await flow(name, { turns: [FIRST, FIXED, PREPARED], reviews: [answer(CHANGE), CLEAN], extra: { NODE_OPTIONS: await failsAt(name, 'completed') } }, async (w) => {
      await inState(w, 'needs_human', 'review_failed');
      const before = await readFile(join(w.dir, CHECKPOINT_FILE), 'utf8');
      const on = w.env;
      w.env = { ...on, extra: { ...on.extra, SF_REVIEW: 'off' } };
      await killed(w);
      const { code, stdout, stderr } = await runCli(w.env, ['review', 'app', T]);
      assert.notEqual(code, 0);
      assert.match(stdout + stderr, /The Claude review is off \(SF_REVIEW=off\)/);
      assert.equal(await readFile(join(w.dir, CHECKPOINT_FILE), 'utf8'), before);
      w.env = on;
      await killed(w);
      await done(w, 'review');
      await ready(w);
      assert.deepEqual([await sessionsOf(w), (await jobOf(w)).iteration], [[`${STEP} 1`, 'review 2'], 2]);
      assert.match((await fixOf(w))!, /Greet the reader by name\./);
    });
  });

  // The next runner's pickup makes the gate's remaining writes itself.
  for (const [how, command, turns] of [['Retry review', ['review'], [FIXED]], ['a message', ['say', 'Be polite.'], [FIXED, FIXED_AGAIN]]] as const) {
    test(`a runner killed once the attempt was completed, and a failed write in the next one: the same stop, and ${how} sends the changes`, TIMEOUT, async () => {
      const name = `pickup-${command[0]}`;
      const NODE_OPTIONS = `${await cutAfter(name, 'completed')} ${await failsAt(`${name}-write`, 'staged')}`;
      // The write fails in the pickup alone: the first runner ends before it.
      await flow(name, { turns: [FIRST, ...turns, PREPARED], reviews: [answer(CHANGE), CLEAN], extra: { NODE_OPTIONS } }, async (w) => {
        await servedAgain(w, name);
        await inState(w, 'needs_human', 'review_failed');
        assert.equal((await jobOf(w)).error!.message, `injected fault\nThe changes the step ${STEP} asks for (1) were not sent to the Implementer. Retry review sends them, and so does a message, before your text.`);
        await done(w, ...command);
        await ready(w);
        assert.deepEqual(await sessionsOf(w), [`${STEP} 1`, `review ${(await jobOf(w)).iteration}`]);
        assert.match((await fixOf(w))!, /Greet the reader by name\./);
        assert.match((await fakeLog(w.env))[1]!.prompt, /Fix 1/);
      });
    });
  }

  // An open visit whose checkpoint has no mark, its answer in the log and in a result of either form.
  for (const [form, how, command, setup, sessions] of [
    ['with own', 'Retry review runs the step again', ['review'], { turns: [FIRST, PREPARED], reviews: [answer(CHANGE), NOTHING, CLEAN] }, [`${STEP} 1`, `${STEP} 1`, 'review 1']],
    ['without own', 'Retry review runs the step again', ['review'], { turns: [FIRST, PREPARED], reviews: [answer(CHANGE), NOTHING, CLEAN] }, [`${STEP} 1`, `${STEP} 1`, 'review 1']],
    ['with own', 'a message goes to the Implementer, and the round follows without the step', ['say', 'Be polite.'], { turns: [FIRST, FIXED, PREPARED], reviews: [answer(CHANGE), CLEAN] }, [`${STEP} 1`, 'review 2']],
  ] as const) {
    test(`a visit without its mark beside a result ${form}: no answer is followed, and ${how}`, TIMEOUT, async () => {
      const name = `unmarked-${form.length}-${command[0]}`;
      await flow(name, { turns: [...setup.turns], reviews: [...setup.reviews], extra: { NODE_OPTIONS: await failsAt(name, 'bound') } }, async (w) => {
        await inState(w, 'needs_human', 'review_failed');
        await runnerGone(w);
        const checkpoint = await checkpointOf(w);
        delete attemptsOf(checkpoint)[0]!.own_launch;
        await writeFile(join(w.dir, CHECKPOINT_FILE), JSON.stringify(checkpoint));
        const [{ id, result }] = await resultsOf(w) as [{ id: string; result: ReviewResult }];
        if (form === 'without own') {
          const { own: _own, ...older } = result;
          await writeFile(join(w.jobs.iterationDir('app', T, 1), `skill.result-${id}.json`), JSON.stringify(older));
        }
        await done(w, ...command);
        await ready(w);
        assert.deepEqual([await sessionsOf(w), await fixOf(w)], [sessions, undefined]);
        // Retry review visits the step anew. The visit without its mark is bound to nothing.
        const ids = (await resultsOf(w)).map((each) => each.id);
        assert.deepEqual([ids[0], attemptsOf(await checkpointOf(w)).map((each) => [each.adapterAttempt, each.settled_sessions])],
          [id, [[undefined, [id]], ...ids.slice(1).map((session) => [session, [session]])]]);
        assert.equal(ids.length, command[0] === 'say' ? 1 : 2);
        assert.equal((await fakeLog(w.env)).filter(({ prompt }) => prompt.includes('Be polite.')).length, command[0] === 'say' ? 1 : 0);
      });
    });
  }

  for (const [how, command, turns] of [['Retry review', ['review'], [FIXED]], ['a message', ['say', 'Be polite.'], [FIXED, FIXED_AGAIN]]] as const) {
    test(`an event log that cannot be read: ${how} follows the marked answer all the same, with the number of its comments left out, and nothing is launched or charged again`, TIMEOUT, async () => {
      const name = `unread-${command[0]}`;
      // The Implementer's turn after it needs the log, so the write that binds the answer gives it back.
      await flow(name, { turns: [FIRST, ...turns, PREPARED], reviews: [{ ...MIXED, costTotal: 0.1 }, CLEAN], extra: { NODE_OPTIONS: await failsAt(name, 'bound', true) } }, async (w) => {
        await inState(w, 'needs_human', 'review_failed');
        const log = w.jobs.eventsPath('app', T);
        await chmod(log, 0o200);
        await done(w, ...command).finally(() => chmod(log, 0o600));
        await ready(w);
        assert.deepEqual(await sessionsOf(w), [`${STEP} 1`, `review ${(await jobOf(w)).iteration}`]);
        assert.match((await fixOf(w))!, /asks for these changes \(2 more comments were left out: at most 30 are kept\):/);
        const prompts = (await fakeLog(w.env)).map(({ prompt }) => prompt);
        assert.match(prompts[1]!, /Fix 1/);
        assert.deepEqual(prompts.flatMap((prompt, index) => (prompt.includes('Be polite.') ? [index] : [])), command[0] === 'say' ? [2] : []);
        await charged(w, 1, REST + 0.1);
      });
    });
  }

  test('the write that applies a step\'s failure fails: the stop names the failure, and Retry review runs the step again', TIMEOUT, async () => {
    const name = 'fails-applied-failed';
    await flow(name, { turns: [FIRST, PREPARED], reviews: [{ noOutput: true }, NOTHING, CLEAN], extra: { NODE_OPTIONS: await failsAt(name, 'applied') } }, async (w) => {
      await inState(w, 'needs_human', 'review_failed');
      assert.match((await jobOf(w)).error!.message, new RegExp(`injected fault\\nThe step ${STEP} failed: .*returned no structured output`));
      await done(w, 'review');
      await ready(w);
      assert.deepEqual([await sessionsOf(w), attemptsOf(await checkpointOf(w)).map((each) => each.disposition)], [[`${STEP} 1`, `${STEP} 1`, 'review 1'], ['completed', 'completed']]);
    });
  });

  test('the write that begins the round after an answer without a change fails, a message instead: the Implementer\'s turn, then the round', TIMEOUT, async () => {
    const name = 'fails-begun-told';
    await flow(name, { turns: [FIRST, FIXED, PREPARED], reviews: [NOTHING, CLEAN], extra: { NODE_OPTIONS: await failsAt(name, 'begun') } }, async (w) => {
      await inState(w, 'needs_human', 'review_failed');
      await done(w, 'say', 'Be polite.');
      await ready(w);
      assert.deepEqual([await sessionsOf(w), (await jobOf(w)).iteration, await fixOf(w)], [[`${STEP} 1`, 'review 2'], 2, undefined]);
    });
  });

  test('a message at a Fix that could not start, the runner killed as it took the message: the Fix goes first all the same, then the message', TIMEOUT, () => flow('cut-say', {
    turns: [FIRST, FIXED, FIXED_AGAIN, PREPARED], reviews: [{ ...answer(CHANGE), startFile: 'step', waitFile: 'go' }, CLEAN], extra: cutAt('cut-say', 'apply:say'),
  }, async (w) => {
    await eventually('the step', w, () => exists(home(w, 'step')));
    // The user's checkout holds the job's branch, for a moment.
    const head = join(w.repo, '.git', 'HEAD');
    const before = await readFile(head, 'utf8');
    await writeFile(head, `ref: refs/heads/${(await jobOf(w)).branch}\n`);
    await writeFile(home(w, 'go'), '');
    await inState(w, 'needs_human', 'review_failed');
    await writeFile(head, before);
    await runCli(w.env, ['say', 'app', T, 'Be polite.']);
    await servedAgain(w, 'cut-say');
    await eventually('the job to be ready', w, async () => (await jobOf(w)).state === 'ready_for_human_review');
    const prompts = (await fakeLog(w.env)).map(({ prompt }) => prompt);
    assert.match(prompts[1]!, /Fix 1/);
    assert.equal(prompts.filter((prompt) => prompt.includes('Be polite.')).length, 1);
    assert.ok((await fixOf(w))!.endsWith(`The step ${STEP} read iteration 1 and asks for these changes:\n- \`README.md:1\`: Greet the reader by name.\n`));
    assert.deepEqual((await sessionsOf(w)).filter((each) => each.startsWith(STEP)), [`${STEP} 1`]);
  }));

  test('a restart of sf serve alone: the step goes on in its runner', TIMEOUT, () => flow('restart', { turns: [FIRST, PREPARED], reviews: [{ ...NOTHING, startFile: 'step', waitFile: 'go' }, CLEAN] }, async (w) => {
    await eventually('the step', w, () => exists(home(w, 'step')));
    await stop(w.served);
    w.served = await serve(w.env);
    await writeFile(home(w, 'go'), '');
    await ready(w);
    assert.deepEqual(await sessionsOf(w), [`${STEP} 1`, 'review 1']);
    await charged(w, 1, REST + 0.0456);
  }));

  // The paused step's session is charged, so the budget knows of it when the user resumes.
  test('Resume of a run whose cut session spent its budget: refused, no second session', TIMEOUT, () => interrupted('spent', CUT, async (w) => {
    await answered(w);
    await done(w, 'pause');
    await inState(w, 'paused');
    await runnerGone(w);
    await capped(w, 0.05);
    const { code, stderr } = await runCli(w.env, ['resume', 'app', T]);
    assert.deepEqual([code, /cost limit reached/.test(stderr), (await jobOf(w)).state], [1, true, 'paused'], stderr);
    assert.deepEqual(await sessionsOf(w), [`${STEP} 1`]);
    spentIs(await checkpointOf(w), 0.1123);
  }));

  test('a killed runner of a run over its budget: the budget\'s stop, no second session', TIMEOUT, () => interrupted('killed-spent', CUT, async (w) => {
    await answered(w);
    await killed(w, () => capped(w, 0.01));
    await eventually('the budget\'s stop', w, async () => (await jobOf(w)).state === 'needs_human');
    await runnerGone(w);
    assert.match((await jobOf(w)).error!.message, /cost limit reached/);
    assert.deepEqual(await sessionsOf(w), [`${STEP} 1`]);
  }));

  // ---------- In a row of readers ----------

  const [NAME, HELLO, ALL] = ['Name the reader.', 'Say hello.', 'Greet all.'];
  const RETRY = ['review'];
  const SAY = ['say', WORDS];
  const LEFT = (asking: boolean): string => `The answer of the step second is saved. Retry review goes on with the next reader. A message goes to the Implementer,${asking ? ' with what the readers asked for,' : ''} and the reviews follow without the readers that are left.`;
  const unsent = (count: number): string => `The changes the readers asked for (${count}) were not sent to the Implementer. Retry review sends them, and so does a message, before your text.`;

  for (const [write, asks] of [['bound', true], ['completed', true], ['applied', true], ['completed', false]] as const) {
    const blocks = asks ? [asked('first', NAME), asked('second', HELLO)] : [];
    const [first, second] = asks ? [asking(NAME), asking(HELLO)] : [NOTHING, NOTHING];
    const what = `the write that has the second of three readers ${write} fails${asks ? '' : ', no change asked for'}`;
    test(`${what}: Retry review follows its answer with the third reader`, TIMEOUT, async () => {
      const name = `row-kept-${write}-${asks}-review`;
      await flow(name, { turns: [FIRST, ...(asks ? [FIXED] : []), PREPARED], reviews: [first, second, NOTHING, CLEAN], own: FIXES, extra: { NODE_OPTIONS: await failsAt(name, write, false, 'second') } }, async (w) => {
        await inState(w, 'needs_human', 'review_failed');
        assert.equal(await nextOf(w), LEFT(asks));
        await done(w, ...RETRY);
        await ready(w);
        assert.deepEqual([await sessionsOf(w), await sentFix(w)], [['first 1', 'second 1', 'third 1', `review ${asks ? 2 : 1}`], asks ? fixText(...blocks) : undefined]);
        await settledOnce(w, REST + 3 * 0.0456);
      });
    });

    test(`${what}, a message instead: one turn has the changes of both and the words, and the reviews follow without the third`, TIMEOUT, async () => {
      const name = `row-kept-${write}-${asks}-say`;
      await flow(name, { turns: [FIRST, FIXED, PREPARED], reviews: [first, second, CLEAN], own: FIXES, extra: { NODE_OPTIONS: await failsAt(name, write, false, 'second') } }, async (w) => {
        await inState(w, 'needs_human', 'review_failed');
        await done(w, ...SAY);
        await ready(w);
        const turns = await turnsOf(w);
        assert.deepEqual([await sessionsOf(w), await sentFix(w), turns.length, await wordsOf(w)], [['first 1', 'second 1', 'review 2'], asks ? fixText(...blocks) : undefined, 3, [WORDS]]);
        assert.deepEqual([turns[1]!.includes(WORDS), /Fix 1/.test(turns[1]!)], [true, asks]);
        await settledOnce(w, REST + 2 * 0.0456);
      });
    });
  }

  for (const [how, command, sessions] of [['Retry review starts the round', RETRY, ['first 1', 'second 1', 'review 1']], ['a message goes to the Implementer', SAY, ['first 1', 'second 1', 'review 2']]] as const) {
    test(`the answer of the second reader is kept, the third is off and nothing was asked for: ${how}, as with a single reader`, TIMEOUT, async () => {
      const name = `row-kept-off-${command[0]}`;
      await flow(name, {
        turns: [FIRST, ...(command === SAY ? [FIXED] : []), PREPARED], reviews: [NOTHING, NOTHING, CLEAN], own: rowOf({ first: [], second: [], third: ['optional: true', 'enabled: false'] }), extra: { NODE_OPTIONS: await failsAt(name, 'completed', false, 'second') },
      }, async (w) => {
        await inState(w, 'needs_human', 'review_failed');
        assert.equal(await nextOf(w), 'The step second has no change for the Implementer. Retry review goes on with the reviews. A message goes to the Implementer, and the reviews follow.');
        await done(w, ...command);
        await ready(w);
        assert.deepEqual([await sessionsOf(w), await fixOf(w), await wordsOf(w)], [[...sessions], undefined, command === SAY ? [WORDS] : []]);
      });
    });
  }

  for (const write of ['completed', 'applied', 'begun'] as const) {
    for (const command of [RETRY, SAY]) {
      test(`the row has ended and its changes could not be sent (${write}): ${command === SAY ? 'a message sends the Fix first, then its words in a turn of its own' : 'Retry review sends them'}`, TIMEOUT, async () => {
        const name = `row-unsent-${write}-${command[0]}`;
        await flow(name, {
          turns: [FIRST, FIXED, ...(command === SAY ? [FIXED_AGAIN] : []), PREPARED], reviews: [asking(NAME), answer(comment('change', HELLO), comment('change', ALL)), NOTHING, CLEAN], own: FIXES, extra: { NODE_OPTIONS: await failsAt(name, write, false, 'third') },
        }, async (w) => {
          await inState(w, 'needs_human', 'review_failed');
          assert.equal(await nextOf(w), unsent(3));
          await done(w, ...command);
          await ready(w);
          const turns = await turnsOf(w);
          const { iteration } = await jobOf(w);
          assert.deepEqual([await sessionsOf(w), await sentFix(w), turns.length], [['first 1', 'second 1', 'third 1', `review ${iteration}`], fixText(asked('first', NAME), `${asked('second', HELLO)}\n- \`README.md:1\`: ${ALL}`), command === SAY ? 4 : 3]);
          assert.deepEqual([/Fix 1/.test(turns[1]!), turns.map((prompt) => prompt.includes(WORDS)), await wordsOf(w)], [true, command === SAY ? [false, false, true, false] : [false, false, false], command === SAY ? [WORDS] : []]);
          await settledOnce(w, REST + 3 * 0.0456);
        });
      });
    }
  }

  // Where the turn of a message at a reader that failed is cut: its choice of the way, the Fix it saves, the job's state, the entry into Fix, and its prompt.
  // A prompt that is cut before the turn's first answer goes out again and still is one message. A turn that has begun is told to go on.
  for (const [n, cut, sent, goesOn] of [
    [0, 'intent:say', 1, 0], [1, 'apply:say', 1, 0], [2, 'fixbody', 1, 0], [3, 'task', 1, 0], [4, 'state:needs_human>working', 1, 0], [5, 'begun:fix', 1, 0], [6, 'prompt', 2, 0], [7, 'final', 1, 1],
  ] as const) {
    test(`a runner killed while a message at a failed reader begins its turn (${cut}): one turn has each block and the words once`, TIMEOUT, async () => {
      const name = `row-say-${n}`;
      await flow(name, { turns: [FIRST, FIXED, ...(goesOn > 0 ? [FIXED] : []), PREPARED], reviews: [asking(NAME), asking(HELLO), FAILED, CLEAN], own: FIXES, extra: cutAt(name, cut) }, async (w) => {
        await inState(w, 'needs_human', 'review_failed');
        await runCli(w.env, ['say', 'app', T, WORDS]);
        await servedAgain(w, name);
        await eventually('the job to be ready', w, async () => (await jobOf(w)).state === 'ready_for_human_review');
        const turns = (await turnsOf(w)).filter((prompt) => prompt.includes(WORDS));
        assert.deepEqual([await sessionsOf(w), await sentFix(w), (await jobOf(w)).iteration, await wordsOf(w)], [['first 1', 'second 1', 'third 1', 'review 2'], fixText(asked('first', NAME), asked('second', HELLO)), 2, [WORDS]]);
        // The log keeps each prompt that went out, and the reviewers get the person's decision once.
        assert.equal((await eventsOf(w.env, T)).filter(({ by, prompt }) => by === 'user' && prompt !== undefined).length, sent);
        assert.deepEqual((await jobUserMessages(w.jobs, 'app', T)).map(({ text }) => text), [WORDS]);
        assert.equal((await reviewLog(w.env)).at(-1)!.prompt.split(WORDS).length, 2);
        assert.deepEqual([turns.length, turns[0]!.split(WORDS).length, (await turnsOf(w)).length], [1, 2, 3 + goesOn]);
        assert.match(turns[0]!, /Fix 1/);
        const task = await readFile(join(worktreeOf(w.env, T), '.software-factory', `${T}.md`), 'utf8');
        assert.deepEqual([task.split(NAME).length, task.split(HELLO).length], [2, 2]);
      });
    });
  }

  // Every cut of a walk with a change of each reader leaves the same one Fix, and no new session where an answer was saved.
  for (const [at, step, write] of [
    ['before the event of the first reader', 'first', 'event'], ['once the first reader was completed', 'first', 'completed'], ['once the decision after the first reader was applied', 'first', 'applied'],
    ['before the event of the last reader', 'third', 'event'], ['once the last reader was bound', 'third', 'bound'], ['once the last reader was completed', 'third', 'completed'], ['once the decision to Fix was applied', 'third', 'applied'],
  ] as const) {
    test(`a runner killed ${at}: one Fix with the changes of the whole row, one charge for each session, and none runs again`, TIMEOUT, async () => {
      const name = `row-cut-${step}-${write}`;
      const fault = await (write === 'event' ? cutBeforeEvent(name, step) : cutAfter(name, write, step));
      await flow(name, { turns: [FIRST, FIXED, PREPARED], reviews: [asking(NAME, { costTotal: 0.1 }), asking(HELLO, { costTotal: 0.2 }), asking(ALL, { costTotal: 0.3 }), CLEAN], own: FIXES, extra: { NODE_OPTIONS: fault } }, async (w) => {
        await servedAgain(w, name);
        await ready(w);
        assert.deepEqual([await sessionsOf(w), await fixOf(w), (await turnsOf(w)).length], [['first 1', 'second 1', 'third 1', 'review 2'], fixText(asked('first', NAME), asked('second', HELLO), asked('third', ALL)), 3]);
        await settledOnce(w, REST + 0.6);
      });
    });
  }

  test('a runner killed before the row\'s Fix was saved, and again in its turn: the same one Fix, and no reader runs again', TIMEOUT, () => flow('row-cut-fix', {
    turns: [FIRST, { ...FIXED, startFile: 'fixing', waitFile: 'never' }, FIXED, PREPARED], reviews: [asking(NAME), NOTHING, asking(ALL), CLEAN], own: FIXES, extra: cutAt('row-cut-fix', 'begun:fix'),
  }, async (w) => {
    await servedAgain(w, 'row-cut-fix');
    await eventually('the turn of the Fix', w, () => exists(home(w, 'fixing')));
    await killed(w);
    await ready(w);
    assert.deepEqual([await sessionsOf(w), await fixOf(w), (await jobOf(w)).iteration], [['first 1', 'second 1', 'third 1', 'review 2'], fixText(asked('first', NAME), asked('third', ALL)), 2]);
    const task = await readFile(join(worktreeOf(w.env, T), '.software-factory', `${T}.md`), 'utf8');
    assert.deepEqual([task.split(NAME).length, task.split(ALL).length], [2, 2]);
  }));

  // A turn publishes its version before job.json names it. Both cuts stand between the two.
  for (const [at, step, write] of [
    ['the decision after Implement was applied', 'implement', 'applied'], ['the first reader had begun', 'implement', 'begun:first'], ['the decision after the Fix was applied', 'fix', 'applied'], ['the reviews had begun', 'fix', 'begun:review_round'],
  ] as const) {
    test(`a runner killed once ${at}, before the job was given to its readers: they read the version that the turn published, with no second Fix`, TIMEOUT, async () => {
      const name = `row-new-${step}-${write.slice(0, 5)}`;
      await flow(name, { turns: [FIRST, FIXED, PREPARED], reviews: [asking(NAME), NOTHING, asking(ALL), CLEAN], own: FIXES, extra: write === 'applied' ? { NODE_OPTIONS: await cutAfter(name, write, step) } : cutAt(name, write) }, async (w) => {
        await servedAgain(w, name);
        await ready(w);
        assert.deepEqual([await sessionsOf(w), await fixOf(w), (await jobOf(w)).iteration, (await turnsOf(w)).length], [['first 1', 'second 1', 'third 1', 'review 2'], fixText(asked('first', NAME), asked('third', ALL)), 2, 3]);
        const prompts = (await reviewLog(w.env)).map(({ prompt }) => prompt);
        assert.deepEqual(prompts.map((prompt) => ['+hello world', '+hello reader'].filter((line) => prompt.includes(line))), [['+hello world'], ['+hello world'], ['+hello world'], ['+hello reader']]);
        assert.equal(Object.values((await checkpointOf(w)).attempts).filter(({ stepId }) => stepId === 'fix').length, 1);
        await settledOnce(w, REST + 3 * 0.0456);
      });
    });
  }

  // The job awaits its review before the readers begin, so the state says nothing of a round whose reviewers have no attempts yet.
  // With Pause the next runner finds the job paused, and Resume goes on.
  for (const [what, ids] of [['a row', ['first', 'second', 'third']], ['a single reader', ['first']]] as const) {
    for (const [at, begun, paused] of [['the reviews had begun', true, false], ['the reviews had begun', true, true], ['the decision for the reviews was applied', false, false], ['the decision for the reviews was applied', false, true]] as const) {
      test(`a runner killed once ${at} after ${what} that asked for no change${paused ? ', then Pause and Resume' : ''}: the round's reviewer has one attempt with its charge, no reader runs again, and there is no Fix`, TIMEOUT, async () => {
        const name = `clean-${ids.length}${begun ? '-b' : '-a'}${paused ? '-p' : ''}`;
        const extra = begun ? cutAt(name, 'begun:review_round') : { NODE_OPTIONS: await cutAfter(name, 'applied', ids.at(-1)) };
        await flow(name, { turns: [FIRST, PREPARED], reviews: [...ids.map(() => NOTHING), CLEAN], own: rowOf(Object.fromEntries(ids.map((id) => [id, []]))), extra }, async (w) => {
          await eventually('the cut', w, () => exists(join(temp, `own-${name}-fired`)));
          const cut = await checkpointOf(w);
          assert.deepEqual([(await jobOf(w)).state, cut.position.stepId, cut.position.attempt !== null, Object.keys(cut.joins ?? {})], ['awaiting_review', 'review_round', begun, []]);
          if (paused) {
            await done(w, 'pause');
            await inState(w, 'paused');
            await done(w, 'resume');
          } else {
            await killed(w);
          }
          await ready(w);
          assert.deepEqual([await sessionsOf(w), await fixOf(w), (await jobOf(w)).iteration, (await turnsOf(w)).length], [[...ids.map((id) => `${id} 1`), 'review 1'], undefined, 1, 2]);
          const { attempts } = await checkpointOf(w);
          const visits = Object.values(attempts).filter(({ stepId }) => ['fix', 'review_round', 'claude_review'].includes(stepId));
          assert.deepEqual(visits.map(({ stepId, disposition, resultRef }) => [stepId, disposition, resultRef?.iteration]), [['review_round', 'completed', undefined], ['claude_review', 'completed', 1]]);
          // The total has the reviewer's cost too.
          await settledOnce(w, REST + ids.length * 0.0456);
        });
      });
    }
  }

  for (const [at, step] of [['the first reader', 'first'], ['the last reader', 'third']] as const) {
    test(`a runner killed once the decision after ${at} was applied, then Pause and Resume: one Fix with the changes of the whole row, one charge for each session, and none runs again`, TIMEOUT, async () => {
      const name = `row-paused-${step}`;
      await flow(name, { turns: [FIRST, FIXED, PREPARED], reviews: [asking(NAME), asking(HELLO), asking(ALL), CLEAN], own: FIXES, extra: { NODE_OPTIONS: await cutAfter(name, 'applied', step) } }, async (w) => {
        await eventually('the cut', w, () => exists(join(temp, `own-${name}-fired`)));
        await done(w, 'pause');
        await inState(w, 'paused');
        await done(w, 'resume');
        await ready(w);
        assert.deepEqual([await sessionsOf(w), await fixOf(w), (await turnsOf(w)).length], [['first 1', 'second 1', 'third 1', 'review 2'], fixText(asked('first', NAME), asked('second', HELLO), asked('third', ALL)), 3]);
        await settledOnce(w, REST + 3 * 0.0456);
      });
    });
  }

  test('the write that gives the round\'s reviewers their attempts fails after a row that asked for no change: Retry review starts the round, and its reviewer has an attempt with its charge', TIMEOUT, async () => {
    const name = 'clean-join-fails';
    await flow(name, { turns: [FIRST, PREPARED], reviews: [NOTHING, NOTHING, NOTHING, CLEAN], own: FIXES, extra: { NODE_OPTIONS: await failsAt(name, 'joined') } }, async (w) => {
      await inState(w, 'needs_human', 'review_failed');
      await done(w, ...RETRY);
      await ready(w);
      assert.deepEqual([await sessionsOf(w), await fixOf(w)], [['first 1', 'second 1', 'third 1', 'review 1'], undefined]);
      assert.deepEqual(Object.values((await checkpointOf(w)).attempts).filter(({ stepId }) => stepId === 'claude_review').map(({ disposition, resultRef }) => [disposition, resultRef?.iteration]), [['completed', 1]]);
      await settledOnce(w, REST + 3 * 0.0456);
    });
  });

  test('a runner killed once the Fix had used up the budget, before the job was stopped: the stop names the version of the Fix', TIMEOUT, async () => {
    const name = 'row-new-stop';
    await flow(name, { turns: [FIRST, { ...FIXED, startFile: 'fixing', waitFile: 'go' }], reviews: [asking(NAME), NOTHING, NOTHING], own: FIXES, extra: { NODE_OPTIONS: await cutAfter(name, 'applied', 'fix') } }, async (w) => {
      await eventually('the turn of the Fix', w, () => exists(home(w, 'fixing')));
      await capped(w, 0.01);
      await writeFile(home(w, 'go'), '');
      await servedAgain(w, name);
      await eventually('the stop', w, async () => (await jobOf(w)).state === 'needs_human');
      const { error, iteration } = await jobOf(w);
      assert.deepEqual([error?.code, iteration, await sessionsOf(w)], ['workflow_cost_cap', 2, ['first 1', 'second 1', 'third 1']]);
    });
  });

  // The second reader does not end, and the job goes on there with what the first one said.
  const atSecond = (name: string, second: Fields, stop: (w: World) => Promise<void>, { ran = true, first = {} }: { ran?: boolean; first?: Fields } = {}): Promise<void> => flow(`row-${name}`, {
    turns: [FIRST, FIXED, PREPARED], reviews: [asking(NAME, first), ...(ran ? [second] : []), asking(HELLO), NOTHING, CLEAN], own: FIXES,
  }, async (w) => {
    await stop(w);
    await ready(w);
    assert.deepEqual([await sessionsOf(w), await fixOf(w)], [['first 1', ...(ran ? ['second 1'] : []), 'second 1', 'third 1', 'review 2'], fixText(asked('first', NAME), asked('second', HELLO))]);
    const again = (await reviewLog(w.env)).at(-3)!.prompt;
    assert.match(again, /\n<earlier_steps>\n\[\{"step":"first".*Name the reader\..*\]\n<\/earlier_steps>\n/);
    assert.deepEqual(Object.values((await checkpointOf(w)).attempts).map(({ stepId }) => stepId).slice(0, 5), ['implement', 'first', 'second', 'third', 'fix']);
  });
  test('a runner killed in the session of the second reader: it runs again, and the first one does not', TIMEOUT, () => atSecond('killed', CUT, async (w) => {
    await answered(w);
    await killed(w);
  }));
  test('Pause and Resume at the second reader', TIMEOUT, () => atSecond('pause', CUT, async (w) => {
    await answered(w);
    await done(w, 'pause');
    await inState(w, 'paused');
    await done(w, 'resume');
  }));
  test('a usage limit at the second reader and its reset', TIMEOUT, () => atSecond('limit', LIMIT, async (w) => {
    await inState(w, 'waiting_limit');
    await runnerGone(w);
  }));
  test('an expired sign-in at the second reader and Go on', TIMEOUT, () => atSecond('sign-in', SIGN_IN, async (w) => {
    await inState(w, 'needs_human', 'workflow_auth_refresh_required');
    await runnerGone(w);
    await done(w, 'say', 'Go on.');
  }));
  // The first reader waits for its file "read" until the scratch of the second has what the sandbox refuses.
  async function refusedSecond(w: World): Promise<void> {
    await eventually('the first reader', w, () => exists(home(w, 'reading')));
    const config = join(scratchRoot(w.dir), scratchKey('last_review', 'second'), 'config');
    await mkdir(config, { recursive: true, mode: 0o700 });
    await writeFile(join(config, '.claude.json'), '{}', { mode: 0o600 });
    await link(join(config, '.claude.json'), home(w, 'other'));
    await writeFile(home(w, 'read'), '');
    await inState(w, 'needs_human', 'sandbox_unavailable');
    await runnerGone(w);
    const checkpoint = await checkpointOf(w);
    assert.deepEqual([await sessionsOf(w), checkpoint.usage.claude_usd.complete], [['first 1'], true]);
    spentIs(checkpoint, 0.0123 + 0.0456);
    await unlink(home(w, 'other'));
  }
  test('a sandbox that does not start at the second reader and Retry: the refused launch costs nothing', TIMEOUT, () => atSecond('sandbox', {}, async (w) => {
    await refusedSecond(w);
    await done(w, 'retry');
  }, { ran: false, first: { startFile: 'reading', waitFile: 'read' } }));

  test('a sandbox that does not start at the second reader and a message: its turn has what the first reader asked for, and the reviews follow', TIMEOUT, () => flow('row-sandbox-say', {
    turns: [FIRST, FIXED, PREPARED], reviews: [asking(NAME, { startFile: 'reading', waitFile: 'read' }), CLEAN], own: FIXES,
  }, async (w) => {
    await refusedSecond(w);
    await done(w, ...SAY);
    await ready(w);
    const turns = await turnsOf(w);
    assert.deepEqual([await sessionsOf(w), await sentFix(w), turns.length, /Fix 1/.test(turns[1]!), turns[1]!.includes(WORDS)], [['first 1', 'review 2'], fixText(asked('first', NAME)), 3, true, true]);
  }));

  // ---------- At a command or a question of the row ----------

  const MIXED_ROW = mixed(noted('setup', TESTS_FAIL), ask('go', GO), reader('third'));
  const THREE_BLOCKS = [endedWith('setup', 3, '2 tests failed'), saidNo('Too windy.'), asked('third', ALL)];
  // The end of a walk over that row: each step ran once, each saved result has one event and one result, and one Fix has every block.
  async function walkedOnce(w: World): Promise<void> {
    await ready(w);
    assert.deepEqual([await ranIn(w), await sessionsOf(w), await sentFix(w), (await turnsOf(w)).length, (await jobOf(w)).iteration], [['setup'], ['third 1', 'review 2'], fixText(...THREE_BLOCKS), 3, 2]);
    assert.deepEqual([(await ownEvents(w)).filter(({ step }) => step !== 'third').map(({ step }) => step), (await resultsOf(w)).map(({ result }) => result.step_id)], [['setup', 'go'], ['setup', 'go', 'third']]);
    assert.deepEqual((await visitsOf(w)).slice(0, 5), ['implement', 'setup', 'go', 'third', 'fix']);
  }

  for (const [step, write] of [['setup', 'event'], ['setup', 'bound'], ['setup', 'completed'], ['setup', 'applied'], ['go', 'event'], ['go', 'bound'], ['go', 'completed'], ['go', 'applied'], ['third', 'applied']] as const) {
    test(`a runner killed ${write === 'event' ? 'before the event' : `once the attempt was ${write}`} of ${{ setup: 'a command that failed', go: 'a No', third: 'the reader behind both' }[step]}: its saved end leads on once, and one Fix has every block`, TIMEOUT, async () => {
      const name = `mixed-cut-${step}-${write}`;
      const fault = await (write === 'event' ? cutBeforeEvent(name, step) : cutAfter(name, write, step));
      await flow(name, { turns: [FIRST, FIXED, PREPARED], reviews: [asking(ALL), CLEAN], own: MIXED_ROW, extra: { NODE_OPTIONS: fault } }, async (w) => {
        await (step === 'setup' ? servedAgain(w, name) : undefined);
        await asksGo(w);
        // The reply to the answer never comes where the runner ends with it.
        await runCli(w.env, ['answer', 'app', T, 'no', 'Too windy.']);
        await (step === 'setup' ? undefined : servedAgain(w, name));
        await walkedOnce(w);
      });
    });
  }

  test('a runner killed before the Fix of a mixed row was saved: one Fix has every block, and nothing of the row runs again', TIMEOUT, () => flow('mixed-cut-fix', { turns: [FIRST, FIXED, PREPARED], reviews: [asking(ALL), CLEAN], own: MIXED_ROW, extra: cutAt('mixed-cut-fix', 'begun:fix') }, async (w) => {
    await asksGo(w);
    await answers(w, 'no', 'Too windy.');
    await servedAgain(w, 'mixed-cut-fix');
    await walkedOnce(w);
  }));

  const RUNNING = mixed(noted('before', TESTS_FAIL), noted('setup', HANGS), noted('last'));
  const atWork = (w: World): Promise<void> => eventually('the command', w, async () => (await ranIn(w)).includes('setup'));
  test('a runner killed while a command runs: nobody saw its end, so it waits, and a No goes into the Fix behind the block before it', TIMEOUT, () => flow('mixed-killed', { turns: [FIRST, FIXED, PREPARED], reviews: [CLEAN], own: RUNNING }, async (w) => {
    await atWork(w);
    await killed(w);
    await inState(w, 'needs_human', 'own_command_unknown');
    assert.deepEqual([(await jobOf(w)).error!.message, await ranIn(w)], [CUT_OFF, ['before', 'setup']]);
    // A new factory leaves the stop as it is.
    const { updated_at: at } = await jobOf(w);
    await killed(w);
    await pause(1_000);
    assert.equal((await jobOf(w)).updated_at, at);
    await answers(w, 'no', 'It hung.');
    await ready(w);
    assert.deepEqual([await ranIn(w), await sentFix(w)], [['before', 'setup', 'last'], fixText(endedWith('before', 3, '2 tests failed'), unseen('setup', 'It hung.'))]);
  }));

  test('Pause and Resume at a running command: the pause names a workflow step and no reviewer, Resume takes no message, and the command waits for a person', TIMEOUT, () => flow('mixed-pause', { turns: [FIRST, FIXED, PREPARED], reviews: [CLEAN], own: RUNNING }, async (w) => {
    await atWork(w);
    await done(w, 'pause');
    await inState(w, 'paused');
    const { paused } = await jobOf(w);
    assert.deepEqual([paused?.from, paused?.step], ['awaiting_review', 'workflow_step']);
    const cut = (await eventsOf(w.env, T)).filter(({ type }) => type === 'interrupted');
    assert.deepEqual(cut.map(({ step, iteration, reviewer: by }) => [step, iteration, by]), [['workflow_step', 1, undefined]]);
    await refusedWith(w, 'Resume this step without a message.', 'resume', WORDS);
    assert.equal((await jobOf(w)).state, 'paused');
    await done(w, 'resume');
    await inState(w, 'needs_human', 'own_command_unknown');
    assert.deepEqual([(await jobOf(w)).error!.message, await ranIn(w)], [CUT_OFF, ['before', 'setup']]);
    await writeFile(home(w, 'release'), '');
    await done(w, 'retry');
    await ready(w);
    assert.deepEqual([await ranIn(w), await sentFix(w)], [['before', 'setup', 'setup', 'last'], fixText(endedWith('before', 3, '2 tests failed'))]);
  }));

  for (const [what, step] of [['a command', 'setup'], ['a question', 'go']] as const) {
    test(`a runner killed once the end of ${what} was saved, then Pause and Resume: it is followed once`, TIMEOUT, async () => {
      const name = `mixed-paused-${step}`;
      await flow(name, { turns: [FIRST, FIXED, PREPARED], reviews: [asking(ALL), CLEAN], own: MIXED_ROW, extra: { NODE_OPTIONS: await cutBeforeEvent(name, step) } }, async (w) => {
        const answering = step === 'go' ? asksGo(w).then(() => runCli(w.env, ['answer', 'app', T, 'no', 'Too windy.'])) : undefined;
        await eventually('the cut', w, () => exists(join(temp, `own-${name}-fired`)));
        await done(w, 'pause');
        await inState(w, 'paused');
        await done(w, 'resume');
        await answering;
        if (step === 'setup') {
          await asksGo(w);
          await answers(w, 'no', 'Too windy.');
        }
        await walkedOnce(w);
      });
    });
  }

  // The bound result of a step of the row, damaged while no runner reads it. What comes back restores it.
  async function damaged(w: World, step: string): Promise<() => Promise<void>> {
    const visit = Object.values((await checkpointOf(w)).attempts).find(({ stepId }) => stepId === step)!;
    const path = join(w.dir, visit.resultRef!.path);
    const text = await readFile(path, 'utf8');
    await writeFile(path, '{}');
    return () => writeFile(path, text);
  }
  for (const [write, last] of [['bound', 'its own end'], ['completed', 'the block of the Fix']] as const) {
    test(`a runner killed once a failed command was ${write}, its result damaged: without ${last} pickup stops the job, the command does not run again, and a message is refused until the result is back; then the Fix goes before it`, TIMEOUT, async () => {
      const name = `mixed-damaged-${write}`;
      await flow(name, { turns: [FIRST, FIXED, FIXED_AGAIN, PREPARED], reviews: [CLEAN], own: mixed(noted('setup', TESTS_FAIL)), extra: { NODE_OPTIONS: await cutAfter(name, write, 'setup') } }, async (w) => {
        let restore = async (): Promise<void> => undefined;
        await servedAgain(w, name, async () => void (restore = await damaged(w, 'setup')));
        await inState(w, 'needs_human', 'workflow_recovery_invalid');
        await runnerGone(w);
        const { error } = await jobOf(w);
        await refusedWith(w, 'Workflow recovery data is missing or invalid', 'say', WORDS);
        assert.deepEqual([(await jobOf(w)).error, await ranIn(w), await fixOf(w), (await turnsOf(w)).length], [error, ['setup'], undefined, 1]);
        await restore();
        await done(w, 'say', WORDS);
        await ready(w);
        assert.deepEqual([await ranIn(w), await sentFix(w), (await turnsOf(w)).map((prompt) => prompt.includes(WORDS))], [['setup'], fixText(endedWith('setup', 3, '2 tests failed')), [false, false, true, false]]);
      });
    });
  }

  // A write of the gate fails once and the runner goes on. The end of the command is saved.
  const KEPT = 'The answer of the step setup is saved. Retry review goes on with the next step. A message goes to the Implementer, with what the steps asked for, and the reviews follow without the steps that are left.';
  for (const write of ['bound', 'completed', 'applied'] as const) {
    for (const args of [RETRY, SAY]) {
      test(`the write that has a failed command ${write} fails: ${args === SAY ? 'a message ends the row, with the block of the command and the words in one turn' : 'Retry review goes on with the next step'}, and the command does not run again`, TIMEOUT, async () => {
        const name = `mixed-kept-${write}-${args[0]}`;
        await flow(name, { turns: [FIRST, FIXED, PREPARED], reviews: [...(args === SAY ? [] : [NOTHING]), CLEAN], own: mixed(noted('setup', TESTS_FAIL), reader('third')), extra: { NODE_OPTIONS: await failsAt(name, write, false, 'setup') } }, async (w) => {
          await inState(w, 'needs_human', 'review_failed');
          assert.equal(await nextOf(w), KEPT);
          await done(w, ...args);
          await ready(w);
          const turns = await turnsOf(w);
          assert.deepEqual([await ranIn(w), await sessionsOf(w), await sentFix(w), turns.length, turns[1]!.includes(WORDS)], [['setup'], [...(args === SAY ? [] : ['third 1']), 'review 2'], fixText(endedWith('setup', 3, '2 tests failed')), 3, args === SAY]);
          assert.deepEqual((await ownEvents(w)).filter(({ step }) => step === 'setup').length, 1);
        });
      });
    }
  }

  for (const args of [RETRY, SAY]) {
    test(`a mixed row has ended and its Fix could not begin: ${args === SAY ? 'a message sends the Fix first, then its words in a turn of its own' : 'Retry review sends it'}`, TIMEOUT, async () => {
      const name = `mixed-unsent-${args[0]}`;
      await flow(name, {
        turns: [FIRST, FIXED, ...(args === SAY ? [FIXED_AGAIN] : []), PREPARED], reviews: [answer(comment('change', HELLO), comment('change', ALL)), NOTHING, CLEAN], own: mixed(noted('setup', TESTS_FAIL), reader('first'), ask('go', GO), reader('third')), extra: { NODE_OPTIONS: await failsAt(name, 'begun', false, 'third') },
      }, async (w) => {
        await asksGo(w);
        await answers(w, 'no');
        await inState(w, 'needs_human', 'review_failed');
        // Two of the reader, one of the command and one of the question.
        assert.equal(await nextOf(w), 'The changes the steps asked for (4) were not sent to the Implementer. Retry review sends them, and so does a message, before your text.');
        await done(w, ...args);
        await ready(w);
        const turns = await turnsOf(w);
        const { iteration } = await jobOf(w);
        assert.deepEqual([await ranIn(w), await sessionsOf(w), await sentFix(w)], [['setup'], ['first 1', 'third 1', `review ${iteration}`], fixText(endedWith('setup', 3, '2 tests failed'), `${asked('first', HELLO)}\n- \`README.md:1\`: ${ALL}`, saidNo())]);
        assert.deepEqual([/Fix 1/.test(turns[1]!), turns.map((prompt) => prompt.includes(WORDS))], [true, args === SAY ? [false, false, true, false] : [false, false, false]]);
      });
    });
  }

  // A job of the state format before the one that knows a row: its saved workflow has one reader.
  test('a job with one reader whose Fix was under way before the state format rose: its saved workflow goes on, and the step does not run again', TIMEOUT, () => flow('older', { turns: [FIRST, { ...FIXED, startFile: 'fixing', waitFile: 'never' }, FIXED, PREPARED], reviews: [asking(NAME), CLEAN] }, async (w) => {
    await eventually('the turn of the Fix', w, () => exists(home(w, 'fixing')));
    const saved = await readFile(join(w.dir, SNAPSHOT_FILE), 'utf8');
    await killed(w, () => writeFile(join(w.env.state, STATE_VERSION_FILE), '43\n'));
    await ready(w);
    assert.deepEqual([await sessionsOf(w), await fixOf(w), (await jobOf(w)).iteration, await readFile(join(w.dir, SNAPSHOT_FILE), 'utf8')], [[`${STEP} 1`, 'review 2'], fixText(asked(STEP, NAME)), 2, saved]);
    assert.equal((await readFile(join(w.env.state, STATE_VERSION_FILE), 'utf8')).trim(), String(STATE_VERSION));
  }));

  // ---------- Read by Codex ----------

  // The same step read by Codex. gates: its sessions and those of the gate, in one order.
  const codexStep = (lines: string[] = [], more: string[] = []): string => overlay(lines, more).replace('executor: claude', 'executor: codex');
  const readBy = (name: string, gates: Fields[], work: (w: World) => Promise<void>, more: Partial<Setup> = {}): Promise<void> => flow(`codex-${name}`, { turns: [FIRST, PREPARED], reviews: [CLEAN], gates, own: codexStep(), ...more }, work);
  const readings = async (w: World) => (await codexLog(w.env).catch(() => [])).filter(({ prompt }) => prompt.startsWith(`Step ${STEP} of ticket`));
  const TOLD = { input: 1000, cached_input: 200, output: 100 };
  // The Codex tokens of the run: 1,100 of each session that told them, the gate's too.
  const tokensOf = async (w: World) => (await checkpointOf(w)).usage.codex_tokens;
  const toldIn = async (w: World): Promise<unknown[]> => (await ownEvents(w)).map((event) => [event.executor, event.tokens, event.ignored]);
  const BROKEN = { ...answer(CHANGE), exitCode: 3 };

  test('Codex reads after Implement: the patch and its own tools sentence in the prompt, one Fix, then the round; the gate stays as it is', TIMEOUT, () => readBy('fix', [answer(CHANGE), CLEAN], async (w) => {
    await ready(w);
    assert.deepEqual([await sessionsOf(w), (await jobOf(w)).iteration], [['review 2'], 2]);
    assert.equal(await fixOf(w), `## Fix 1\n\nThe step ${STEP} read iteration 1 and asks for these changes:\n- \`README.md:1\`: Greet the reader by name.\n`);
    const [reading, gate, ...more] = await codexLog(w.env);
    assert.deepEqual([more, reading!.cwd, reading!.images], [[], worktreeOf(w.env, T), []]);
    const [opening, tools, ...rest] = reading!.prompt.split('\n');
    assert.match(opening!, new RegExp(`^Step ${STEP} of ticket ${T}, iteration 1: the Implementer has just ended this version`));
    // There is no folder of earlier files here.
    assert.equal(tools, "The current directory is the job's worktree: it holds the change, not committed. Take each line number from the Patch below (its + side), not from the files. You work read-only and have no network: you may run read-only commands (`rg`, `git log`, `git show`, reading files) in this directory. Read nothing else, and no credentials (`.env*` files, keys, `~/.ssh`, `~/.config`).");
    assert.equal(rest.filter((line) => line.includes('Your tools are Read, Grep and Glob; nothing else is available.')).length, 1, 'the Task keeps the sentence that it quotes');
    assert.match(reading!.prompt, /<skill name="human-review">[\s\S]*<patch>[\s\S]*\+hello world[\s\S]*<\/patch>/);
    assert.ok(!reading!.env.includes('SF_FILES'), reading!.env.join(' '));
    assert.deepEqual([reading!, gate!].map(({ argv }) => [argv.includes('--ignore-rules'), argv.includes('web_search="disabled"')]), [[true, true], [false, false]]);
    // The gate counts its own session alone. The run counts both, each once, and no dollars for them.
    assert.deepEqual([(await jobOf(w)).gate_tokens, await tokensOf(w)], [1100, { total: 2200, complete: true }]);
    await charged(w, 1, REST);
    const { result } = (await resultsOf(w))[0]!;
    assert.deepEqual([result.metrics.executor, result.metrics.cost_usd, result.metrics.tokens], ['codex', null, TOLD]);
    assert.deepEqual(await toldIn(w), [['codex', TOLD, undefined]]);
    assert.deepEqual((await shownOf(w) as Array<OwnStepShown & { who?: string }>).map(({ who, executor, tokens }) => [who, executor, tokens]), [['codex', 'codex', TOLD]]);
  }, { turns: [FIRST, FIXED, PREPARED], task: 'Your tools are Read, Grep and Glob; nothing else is available.' }));

  test('Codex reads with findings: comments where the workflow switches its own gate off: the comments stay on the page, and the round follows', TIMEOUT, () => readBy('comments', [answer(CHANGE)], async (w) => {
    await ready(w);
    assert.deepEqual([(await readings(w)).length, (await codexLog(w.env)).length, await sessionsOf(w), await fixOf(w)], [1, 1, ['review 1'], undefined]);
    assert.deepEqual((await shownOf(w)).map(({ to_fix, findings }) => [to_fix, findings.map(({ text }) => text)]), [[0, ['[change] Greet the reader by name.']]]);
  }, { own: codexStep(['findings: comments'], ['steps:', '  codex_gate: {enabled: false}']) }));

  test('a Codex session that fails stops the job with its tokens told, and Retry review reads again in a new attempt', TIMEOUT, () => readBy('failed', [BROKEN, NOTHING, CLEAN], async (w) => {
    await inState(w, 'needs_human', 'review_failed');
    assert.match((await jobOf(w)).error!.message, new RegExp(`^The step ${STEP} failed: [\\s\\S]*\\nRetry review runs it again\\.`));
    assert.deepEqual([await toldIn(w), await tokensOf(w), await fixOf(w)], [[['codex', TOLD, undefined]], { total: 1100, complete: true }, undefined]);
    await done(w, 'review');
    await ready(w);
    assert.deepEqual([(await readings(w)).length, await sessionsOf(w)], [2, ['review 1']]);
    assert.deepEqual(attemptsOf(await checkpointOf(w)).map((each) => [each.disposition, each.settled_sessions?.length]), [['completed', 1], ['completed', 1]]);
    assert.deepEqual(await tokensOf(w), { total: 3300, complete: true });
  }));

  test('SF_GATE=off: the Codex step fails with that reason and starts nothing', TIMEOUT, () => readBy('off', [], async (w) => {
    await inState(w, 'needs_human', 'review_failed');
    assert.match((await jobOf(w)).error!.message, /The session could not start: Codex is not available \(SF_GATE=/);
    assert.deepEqual([await readings(w), await sessionsOf(w)], [[], []]);
  }, { extra: { SF_GATE: 'off' } }));

  const INFRA = ['bindings:', '  decisions:', '    infra: { category_handler: infrastructure_error, mode: human, rule_version: v1, actions: { retry: retry, stop: stop } }'];

  // The refusal of the held step stands for its reader alone. With any other role or vendor in its place
  // it holds nothing, and the saved proof of the request, whose digest fits, proves nothing.
  async function onlyItsReader(w: World, bound: boolean, vendor: 'claude' | 'codex'): Promise<void> {
    const [name] = await readdir(join(w.dir, 'agent-refusals'));
    const path = join(w.dir, 'agent-refusals', name!);
    const saved = await readFile(path, 'utf8');
    const { schema_version: _version, reason, launch_id, refused_at, ...context } = JSON.parse(saved) as SandboxRefusal['context'] & Omit<SandboxRefusal, 'context'> & { schema_version: 1 };
    assert.deepEqual([context.step_id, context.executor, context.role], [STEP, { handler: 'skill', vendor }, 'last_review']);
    const job = await jobOf(w);
    const ports = { store: { jobs: w.jobs }, settings: { config: { stateDir: w.env.state } } } as unknown as WorkflowPorts;
    const checkpoint = await checkpointOf(w);
    const request = bound ? Object.values(checkpoint.decision_requests!)[0]!.request : undefined;
    const accepts = async (role: AgentRole, by: 'claude' | 'codex' | undefined): Promise<boolean> => {
      const refused = { ...context, executor: { handler: 'skill', vendor: by }, role };
      if (request === undefined) {
        return (await sandboxHold(ports, job, { kind: 'needs_human', code: 'sandbox_unavailable', message: 'refused', refusal: { reason, launch_id, refused_at, context: refused as SandboxRefusal['context'] } })) !== undefined;
      }
      const bytes = JSON.stringify({ schema_version: 1, reason, launch_id, refused_at, ...refused });
      await writeFile(path, bytes);
      return refusalProved(w.dir, { ...request, evidence: request.evidence.map((item) => ({ ...item, sha256: createHash('sha256').update(bytes).digest('hex') })) });
    };
    const accepted: unknown[] = [];
    for (const role of AGENT_ROLES) {
      for (const by of ['claude', 'codex', undefined] as const) {
        accepted.push(...(await accepts(role, by) ? [[role, by]] : []));
      }
    }
    await writeFile(path, saved);
    assert.deepEqual(accepted, [['last_review', vendor]]);
  }

  for (const bound of [false, true]) {
    test(`the refusal of a step that Claude reads stands for that reader alone, ${bound ? 'as a saved proof' : 'as a live hold'}`, TIMEOUT, async () => {
      const name = `refused-claude-${bound}`;
      await flow(name, { turns: [{ ...FIRST, startFile: 'refuse' }], reviews: [], own: overlay([], bound ? INFRA : []), extra: await refusing(name) }, async (w) => {
        await inState(w, 'needs_human', bound ? 'decision_requested' : 'sandbox_unavailable');
        await runnerGone(w);
        await onlyItsReader(w, bound, 'claude');
      });
    });
  }

  for (const [what, bound] of [['sandbox', false], ['sandbox', true], ['list', false], ['list', true]] as const) {
    test(`${what === 'sandbox' ? 'a sandbox that refuses Codex' : 'a failed list of the MCP servers of Codex'} after Implement: ${bound ? 'the request that the workflow binds' : 'the factory\'s own stop'}, no result and no usage, and Retry reads`, TIMEOUT, async () => {
      const name = `refused-${what}-${bound}`;
      await readBy(name, [NOTHING, CLEAN], async (w) => {
        await inState(w, 'needs_human', bound ? 'decision_requested' : 'sandbox_unavailable');
        await runnerGone(w);
        assert.deepEqual([await readings(w), await resultsOf(w), await ownEvents(w), await tokensOf(w)], [[], [], [], { total: 0, complete: true }]);
        const checkpoint = await checkpointOf(w);
        assert.deepEqual(attemptsOf(checkpoint).map((each) => [each.disposition, each.own_launch, each.settled_sessions ?? []]), [['active', undefined, []]]);
        await onlyItsReader(w, bound, 'codex');
        await unlink(home(w, 'refuse'));
        if (bound) {
          const [request, { request: asked }] = Object.entries(checkpoint.decision_requests!)[0]!;
          assert.deepEqual([asked.stop_code, asked.origin.step_id], ['sandbox_unavailable', STEP]);
          const { code, stderr } = await runCli(w.env, ['decision', 'resolve', 'app', T, request, 'none', 'retry', 'none', 'Again.']);
          assert.equal(code, 0, stderr);
        } else {
          await done(w, 'retry');
        }
        await eventually('the job to be ready', w, async () => (await jobOf(w)).state === 'ready_for_human_review');
        assert.deepEqual([(await readings(w)).length, await sessionsOf(w), await tokensOf(w)], [1, ['review 1'], { total: 2200, complete: true }]);
      }, { turns: [{ ...FIRST, startFile: 'refuse' }, PREPARED], own: codexStep([], bound ? INFRA : []), ...(what === 'sandbox' ? { extra: await refusing(name) } : {}) });
    });
  }

  test('an expired sign-in of Codex and Go on', TIMEOUT, () => readBy('sign-in', [{ error: 'unexpected status 401 Unauthorized', noOutput: true, exitCode: 1 }, NOTHING, CLEAN], async (w) => {
    await inState(w, 'needs_human', 'workflow_auth_refresh_required');
    await runnerGone(w);
    await done(w, 'say', 'Go on.');
    await ready(w);
    assert.deepEqual([(await readings(w)).length, await sessionsOf(w)], [2, ['review 1']]);
  }));

  test('a usage limit of Codex and Resume', TIMEOUT, () => readBy('limit', [{ error: "You've hit your usage limit. Try again in 40 minutes.", noOutput: true, exitCode: 1 }, NOTHING, CLEAN], async (w) => {
    await inState(w, 'waiting_limit');
    await runnerGone(w);
    assert.equal((await jobOf(w)).limit?.provider, 'codex');
    await done(w, 'resume');
    await ready(w);
    assert.deepEqual([(await readings(w)).length, await tokensOf(w)], [2, { total: 3300, complete: true }]);
  }));

  test('Pause cuts Codex, whose answer decides nothing, and Resume reads again', TIMEOUT, () => readBy('pause', [{ ...answer(CHANGE), startFile: 'step', waitFile: 'never' }, NOTHING, CLEAN], async (w) => {
    await eventually('the step', w, () => exists(home(w, 'step')));
    await done(w, 'pause');
    await inState(w, 'paused');
    await done(w, 'resume');
    await ready(w);
    assert.deepEqual([(await readings(w)).length, await fixOf(w), await sessionsOf(w)], [2, undefined, ['review 1']]);
    // Nobody measured the session that was cut.
    assert.deepEqual([await toldIn(w), await tokensOf(w)], [[['codex', undefined, true], ['codex', TOLD, undefined]], { total: 2200, complete: false }]);
  }));

  test('a runner killed while Codex reads: that session has unknown usage, and the step reads again', TIMEOUT, () => readBy('killed', [{ ...answer(CHANGE), startFile: 'step', waitFile: 'never' }, NOTHING, CLEAN], async (w) => {
    await eventually('the step', w, () => exists(home(w, 'step')));
    const session = await markOf(w);
    await killed(w);
    await ready(w);
    assert.deepEqual([(await readings(w)).length, await fixOf(w), await tokensOf(w)], [2, undefined, { total: 2200, complete: false }]);
    await charged(w, 1, REST, [session]);
  }));

  // After Implement no event is written again. The checkpoint counts the saved answer once.
  for (const write of ['event', 'bound', 'completed', 'applied'] as const) {
    test(`a runner killed ${write === 'event' ? 'before the event' : `once the attempt was ${write}`} of a step that Codex read: the saved answer is followed and counted once`, TIMEOUT, async () => {
      const name = `codex-cut-${write}`;
      await flow(name, { turns: [FIRST, FIXED, PREPARED], reviews: [CLEAN], gates: [answer(CHANGE), CLEAN], own: codexStep(), extra: { NODE_OPTIONS: await (write === 'event' ? cutBeforeEvent(name) : cutAfter(name, write)) } }, async (w) => {
        await servedAgain(w, name);
        await ready(w);
        assert.deepEqual([(await readings(w)).length, (await jobOf(w)).iteration, await tokensOf(w)], [1, 2, { total: 2200, complete: true }]);
        assert.match((await fixOf(w))!, /Greet the reader by name\./);
        await charged(w, 1, REST);
        assert.deepEqual(await toldIn(w), write === 'event' ? [] : [['codex', TOLD, undefined]]);
      });
    });
  }
});
