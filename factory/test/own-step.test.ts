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
import type { WorkflowPorts } from '../src/execution/workflow-dispatch-recovery.js';
import { ownStepFailed, type OwnStepShown } from '../src/own-step-result.js';
import { type Job, JobStore } from '../src/jobs.js';
import { saveRegistry } from '../src/registry.js';
import { REVIEW_DENIED_TOOLS } from '../src/review.js';
import { metricsOf, parseResult, type ReviewResult, skillResult } from '../src/review-results.js';
import { lockPath } from '../src/runner.js';
import { type AttemptRecord, CHECKPOINT_FILE, type WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import { SNAPSHOT_FILE, workflowSnapshotDigest, type WorkflowSnapshotV1 } from '../src/workflow-snapshot.js';
import { killGroup } from './support/children.js';
import { fetchRaw } from './support/dashboard-client.js';
import { eventsOf, exists, gateEnv, mrText, worktreeOf } from './support/gate.js';
import {
  assertPathDenials, call, codexLog, codexScript, type Env, FAKE, FAKE_SKILLS, fakeBwrapBin, fakeCodex, fakeLog, newEnv, newRepo, putTask, reviewLog, reviewScript, runCli, runnerPids, script, serve, type Served, skillsSourceDir, stop, temp,
} from './support/harness.js';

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

// The frozen run given a cost cap (null: none), as another claim would have frozen it, while no turn or runner writes it.
async function capped(w: World, usd: number | null): Promise<void> {
  const { payload } = JSON.parse(await readFile(join(w.dir, SNAPSHOT_FILE), 'utf8')) as { payload: WorkflowSnapshotV1 };
  payload.workflow.limits.cost_usd = usd;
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
  async function cutBeforeEvent(name: string): Promise<string> {
    const path = join(temp, `own-${name}-cut.mjs`);
    await writeFile(path, `import { existsSync, writeFileSync } from 'node:fs';
import { JobStore } from ${JSON.stringify(new URL('../src/jobs.js', import.meta.url).href)};
const mark = ${JSON.stringify(join(temp, `own-${name}-fired`))};
const { appendEvent } = JobStore.prototype;
JobStore.prototype.appendEvent = function (...args) {
  if (args[2].type === 'own_step' && !existsSync(mark)) {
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
  async function cutAfter(name: string, write: keyof typeof WRITES): Promise<string> {
    const [method, matches] = WRITES[write];
    const path = join(temp, `own-${name}-cut.mjs`);
    await writeFile(path, `import { existsSync, writeFileSync } from 'node:fs';
import { WorkflowCheckpointStore } from ${JSON.stringify(new URL('../src/workflow-checkpoint.js', import.meta.url).href)};
const STEP = ${JSON.stringify(STEP)};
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
    bound: ['bindResult', '(args) => args[1].resultRef?.step === "skill"'], completed: ['completeAttempt', '(args) => args[0].stepId === STEP'], staged: ['stageDecision', '(args) => args[1].source.stepId === STEP && args[0].startsWith("result:")'],
    applied: ['applyDecision', '(args, now) => args[0].startsWith("result:") && now.decisions.pending?.decision.source.stepId === STEP'], begun: ['beginAttempt', '(args) => ["fix", "review_round"].includes(args[0].stepId)'],
  } as const;
  async function failsAt(name: string, write: keyof typeof FAILS, readable = false): Promise<string> {
    const [method, matches] = FAILS[write];
    const path = join(temp, `own-${name}-fails.mjs`);
    // A refusal of the store has a code of its own, any other failed write has none.
    await writeFile(path, `import { chmodSync, existsSync, writeFileSync } from 'node:fs';
import { FactoryError } from ${JSON.stringify(new URL('../src/errors.js', import.meta.url).href)};
import { WorkflowCheckpointStore } from ${JSON.stringify(new URL('../src/workflow-checkpoint.js', import.meta.url).href)};
const STEP = ${JSON.stringify(STEP)};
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

  // A bubblewrap that starts nothing while the file "refuse" stands in the home.
  async function refusing(name: string): Promise<Record<string, string>> {
    const bin = join(temp, `own-${name}-bwrap`);
    await mkdir(bin);
    await writeFile(join(bin, 'bwrap'), `#!/bin/sh\n[ -e "$HOME/refuse" ] && exit 1\nexec '${join(fakeBwrapBin, 'bwrap')}' "$@"\n`, { mode: 0o755 });
    return { PATH: `${bin}:${fakeBwrapBin}:${process.env.PATH ?? ''}` };
  }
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
