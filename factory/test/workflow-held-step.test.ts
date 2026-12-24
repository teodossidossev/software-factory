// Go on and Retry at an agent's sign-in or sandbox hold of a workflow run (WorkflowRecovery.heldStep),
// through the real sf serve, runner and CLI with the fake Claude and Codex: the held step alone runs
// again, on the frozen workflow. A reviewer, the simplification pass, the MR text turn, the last review
// and an Implementer's turn whose sign-in failed or whose sandbox refused to start (with a decision bound
// for it and without), refused a second time too; the prompt no session has seen, sent as it was; a
// message whose turn the sandbox refused; the runner killed around the state change and around the
// answer; sf serve restarted while the round runs; and the refusals, which change nothing. Every
// accepted case ends ready, unpinned, with nothing open and nothing for another start to do.
import assert from 'node:assert/strict';
import { link, mkdir, readdir, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { scratchRoot } from '../src/agent-scratch.js';
import type { DecisionRow } from '../src/decision-records.js';
import { HELD_PHASE_UNKNOWN } from '../src/execution/agent-holds.js';
import { type Job, JobStore } from '../src/jobs.js';
import { saveRegistry } from '../src/registry.js';
import { lockPath } from '../src/runner.js';
import { CHECKPOINT_FILE, type WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import { SNAPSHOT_FILE, workflowSnapshotDigest, type WorkflowSnapshotV1 } from '../src/workflow-snapshot.js';
import { eventsOf, exists, gateEnv, mrText, until } from './support/gate.js';
import { call, codexLog, codexScript, type Env, FAKE, fakeLog, newEnv, newRepo, putTask, reviewLog, reviewScript, runCli, script, serve, type Served, stop, temp } from './support/harness.js';

const TIMEOUT = { timeout: 240_000 };
// Cases that share nothing (each its own environment and repository), some at a time.
const groups: Array<() => void> = [];
const group = (name: string, cases: () => void): void => void groups.push(() => describe(name, { concurrency: 3 }, cases));
const T = 'H-1';
const TITLE = 'Greet the reader';
const SIGN_IN = 'workflow_auth_refresh_required';
const SANDBOX = 'sandbox_unavailable';
const REQUESTED = 'decision_requested';

type Fields = Record<string, unknown>;
const item = (extra: Fields = {}): Fields => ({ path: 'README.md', problem: 'It greets anyone.', expected: 'Check the reader first.', severity: 'major', ...extra });
const verdict = (items: Fields[]): Fields => ({ output: { verdict: items.length === 0 ? 'clean' : 'fix', summary: 'Read.', items, accepted_sensitive: [] } });
const CLEAN = verdict([]);
const FIX = verdict([item()]);
// A run whose provider refuses the sign-in: a turn, a review session (signInClaude) and the gate's.
const SIGN_IN_TURN = { loginExpired: {} };
const SIGN_IN_REVIEW = { subtype: 'error_during_execution', errors: ['The sign-in failed.'] };
const SIGN_IN_GATE = { error: 'unexpected status 401 Unauthorized' };
const FIRST = { write: { 'README.md': 'hello world\n' }, text: 'Report of iteration 1' };
const FIXED = { write: { 'README.md': 'hello reader\n' }, text: '| R1 | fixed | Checked now. |' };
const PREPARED = { write: { [`.software-factory/${T}.mr.md`]: mrText(`feat(${T}): ${TITLE}`) }, text: 'prepared' };
const NO_SUGGESTIONS = { output: { summary: 'Everything is needed.', suggestions: [] } };
const COMMENTS = { output: { summary: 'Fine.', comments: [] } };
// A run that writes <name>.started as it starts and waits for <name>.go (meanwhile).
const waits = (name: string, run: Fields): Fields => ({ ...run, startFile: `${name}.started`, waitFile: `${name}.go` });

const overlay = (...decisions: string[]): string => ['schema_version: 1', 'extends: classic', 'bindings:', '  decisions:', ...decisions, ''].join('\n');
const INFRA = overlay('    infra: { category_handler: infrastructure_error, mode: human, rule_version: v1, actions: { retry: retry, stop: stop } }');
const DISPUTES = overlay('    disputes: { category_handler: reviewer_dispute, mode: human, rule_version: v1, actions: { settle_findings: settle_findings, rerun_review: rerun_review } }');

interface World { env: Env; jobs: JobStore; dir: string; served: Served }
interface Options {
  turns: unknown[]; reviews?: unknown[]; gates?: unknown[]; extra?: Record<string, string>; overlay?: string;
  // The workspace has a last_review_skill.
  lastReview?: boolean;
}

// A job of workspace app claimed on the workflow engine and started. gates: the Codex gate on, with its runs.
async function started(name: string, options: Options): Promise<World> {
  const env = await newEnv(name, { SF_REVIEW: 'on', ...(options.gates === undefined ? {} : gateEnv()), SF_CLAUDE: await signInClaude(name), ...options.extra });
  await mkdir(join(env.state, 'workspace-engines'), { recursive: true, mode: 0o700 });
  const history = [{ mode: 'workflow', revision: 1, at: '2026-12-14T10:00:00.000Z', actor: 'user', via: 'cli', canaries: ['C-1@2026-12-12T10:00:00.000Z', 'C-2@2026-12-12T10:00:00.000Z'] }];
  await writeFile(join(env.state, 'workspace-engines', 'app.json'), JSON.stringify({ schema_version: 1, workspace: 'app', mode: 'workflow', revision: 1, history }), { mode: 0o600 });
  const repo = await newRepo(env, `${name}-repo`, false);
  const skill = join(env.home, 'team-review');
  if (options.lastReview === true) {
    await mkdir(skill);
    await writeFile(join(skill, 'SKILL.md'), '---\nname: team-review\ndescription: How the team reads a change.\n---\n# Team review\n\nRead every changed line.\n');
  }
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: 'echo all tests passed', ...(options.lastReview === true ? { last_review_skill: skill } : {}) } } }, env.config);
  if (options.overlay !== undefined) {
    await mkdir(join(env.config, 'workflows'), { recursive: true, mode: 0o700 });
    await writeFile(join(env.config, 'workflows', 'app.yaml'), options.overlay);
  }
  await putTask(env, repo, T, TITLE);
  await script(env, options.turns);
  await reviewScript(env, options.reviews ?? []);
  await (options.gates === undefined ? undefined : codexScript(env, options.gates));
  const jobs = new JobStore(env.state);
  const world: World = { env, jobs, dir: jobs.dir('app', T), served: await serve(env) };
  try {
    await call(world.served, 'start', { workspace: 'app', ticket: T });
    assert.equal((await jobOf(world)).engine, 'workflow');
  } catch (error) {
    await stop(world.served);
    throw error;
  }
  return world;
}

// The fake Claude Code whose result of a refused sign-in, a turn's or a review session's, follows the
// assistant message Claude Code reports it with (error authentication_failed), as the factory reads one.
async function signInClaude(name: string): Promise<string> {
  const path = join(temp, `${name}-claude.mjs`);
  await writeFile(path, `#!/usr/bin/env node
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = (chunk, ...rest) => {
  const line = String(chunk);
  if (line.includes('"type":"result"') && (line.includes('"api_error_status":401') || line.includes('The sign-in failed.'))) {
    const { session_id } = JSON.parse(line);
    write(JSON.stringify({ type: 'assistant', session_id, uuid: crypto.randomUUID(), parent_tool_use_id: null, error: 'authentication_failed', message: { role: 'assistant', content: [{ type: 'text', text: 'Please sign in.' }] } }) + '\\n');
  }
  return write(chunk, ...rest);
};
await import(${JSON.stringify(pathToFileURL(FAKE).href)});
`, { mode: 0o755 });
  return path;
}

const jobOf = async (w: World): Promise<Job> => (await w.jobs.read('app', T))!;
const checkpointOf = async (w: World): Promise<WorkflowCheckpointV1> => JSON.parse(await readFile(join(w.dir, CHECKPOINT_FILE), 'utf8')) as WorkflowCheckpointV1;
const runnerGone = (w: World): Promise<void> => until('the runner to end', async () => !(await exists(lockPath(w.dir))));
const promptsOf = async (w: World): Promise<Fields[]> => (await eventsOf(w.env, T)).filter((event) => typeof event.prompt === 'string');
const queueOf = async (w: World): Promise<string[]> => (await readdir(join(w.dir, 'queue')).catch(() => [] as string[])).sort();
const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

// Polls longer than until (20 s), as a case runs beside others.
async function eventually(what: string, w: World, condition: () => Promise<boolean>): Promise<void> {
  for (const deadline = Date.now() + 90_000; !(await condition()); await pause(100)) {
    if (Date.now() > deadline) {
      const { state, iteration, error } = await jobOf(w);
      assert.fail(`timed out waiting for ${what}: ${JSON.stringify({ state, iteration, error })}`);
    }
  }
}

// Does the change while the named run (waits) waits, then lets it go.
async function meanwhile(w: World, name: string, change: () => Promise<void>): Promise<void> {
  await eventually(`${name} to start`, w, () => exists(join(w.env.home, `${name}.started`)));
  await change();
  await writeFile(join(w.env.home, `${name}.go`), '');
}

async function within(w: World, work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } finally {
    await stop(w.served);
  }
}

// sf serve stopped and started again (extra: with these settings more), its runner of the job, if it
// starts one, done.
async function restarted(w: World, extra: Record<string, string> = {}): Promise<void> {
  await stop(w.served);
  await runnerGone(w);
  w.env.extra = { ...w.env.extra, ...extra };
  w.served = await serve(w.env);
  await pause(1_000);
  await runnerGone(w);
}

// The runs the providers got so far.
interface Runs { turns: number; reviews: number; gates: number }
const runsOf = async (w: World): Promise<Runs> => ({ turns: (await fakeLog(w.env)).length, reviews: (await reviewLog(w.env).catch(() => [])).length, gates: (await codexLog(w.env).catch(() => [])).length });
const begunRuns = (then: Runs, now: Runs): Runs => ({ turns: now.turns - then.turns, reviews: now.reviews - then.reviews, gates: now.gates - then.gates });

const stopsOf = async (w: World): Promise<Fields[]> => (await eventsOf(w.env, T)).filter((event) => (event.state as { to?: string } | undefined)?.to === 'needs_human');

// What the run is at a stop.
interface Hold { job: Job; checkpoint: WorkflowCheckpointV1; snapshot: Buffer; runs: Runs; stops: number; rows: number }
async function holdOf(w: World): Promise<Hold> {
  return { job: await jobOf(w), checkpoint: await checkpointOf(w), snapshot: await readFile(join(w.dir, SNAPSHOT_FILE)), runs: await runsOf(w), stops: (await stopsOf(w)).length, rows: (await rowsOf(w)).length };
}
const rowsOf = async (w: World): Promise<DecisionRow[]> => (await readFile(join(w.dir, 'decisions.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as DecisionRow);

// The job's next stop after the number given, its code, its runner gone.
async function heldWith(w: World, code: string, after = 0): Promise<Hold> {
  await eventually(`stop ${after + 1}`, w, async () => (await stopsOf(w).catch(() => [])).length > after);
  await runnerGone(w);
  const at = await holdOf(w);
  assert.deepEqual([at.job.state, at.job.error?.code, at.stops], ['needs_human', code, after + 1], JSON.stringify(at.job.error));
  if (code !== SIGN_IN) {
    assert.match(at.job.error!.message, /^The workflow agent sandbox could not start/);
  }
  assert.deepEqual([at.job.workflow_superseded, at.checkpoint.superseded], [undefined, undefined]);
  return at;
}

// Every agent scratch's .claude.json of the job given a second link, so the next guarded launch that
// prepares that scratch is refused before its provider starts (src/agent-scratch.ts: scratch_unsafe);
// the answer removes the links, which lets the next launch pass.
async function unsafeScratch(w: World): Promise<() => Promise<void>> {
  const root = scratchRoot(w.dir);
  const links: string[] = [];
  for (const key of await readdir(root)) {
    const global = join(root, key, 'config', '.claude.json');
    if (await exists(global)) {
      links.push(join(w.env.home, `${key}.claude.json`));
      await link(global, links.at(-1)!);
    }
  }
  assert.ok(links.length > 0, 'a guarded launch made an agent scratch');
  return async () => {
    await Promise.all(links.map((path) => unlink(path)));
  };
}

// go_on: sf say "Go on."; retry: sf retry; answer: the user's Retry of the open request.
type Command = 'go_on' | 'retry' | 'answer';
async function openRequest(w: World): Promise<string> {
  const open = Object.entries((await checkpointOf(w)).decision_requests ?? {}).filter(([, entry]) => entry.consumed === null);
  assert.equal(open.length, 1, JSON.stringify(open));
  return open[0]![0];
}
const answer = (request: string): string[] => ['decision', 'resolve', 'app', T, request, 'none', 'retry', 'none', 'Again.'];
const argsOf = async (w: World, how: Command): Promise<string[]> => (how === 'go_on' ? ['say', 'app', T, 'Go on.'] : how === 'retry' ? ['retry', 'app', T] : answer(await openRequest(w)));
async function send(w: World, how: Command): Promise<void> {
  const sent = await runCli(w.env, await argsOf(w, how));
  assert.equal(sent.code, 0, sent.stdout + sent.stderr);
}

// Every file of the job's directory but the queue, the replies, the agents' scratch, the stop's
// explanation (sf serve's, its temporary file too) and what a runner keeps of itself.
async function filesOf(w: World): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const entry of await readdir(w.dir, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name).slice(w.dir.length + 1);
    if (entry.isFile() && !/^(queue|replies|agent-scratch)\/|^runner\.|^explanation\.json$|^\.explanation\.json\.[0-9a-f-]{36}\.tmp$/.test(path)) {
      files[path] = (await readFile(join(w.dir, path))).toString('base64');
    }
  }
  return files;
}

// The end of every accepted case: the job ready, unpinned, its snapshot and the attempts completed at
// the hold as they were, no continuation or consumed request open and no message owed; the providers'
// runs since the hold; and a restart of sf serve starts nothing.
async function assertReady(w: World, at: Hold, runs: Partial<Runs>): Promise<WorkflowCheckpointV1> {
  await eventually('the job to be ready', w, async () => (await jobOf(w)).state === 'ready_for_human_review');
  await runnerGone(w);
  const { job, checkpoint, snapshot, runs: now } = await holdOf(w);
  assert.deepEqual([job.error, job.workflow_superseded, checkpoint.superseded], [undefined, undefined, undefined]);
  assert.deepEqual(snapshot, at.snapshot, 'the frozen snapshot unchanged');
  for (const [key, record] of Object.entries(checkpoint.continuations ?? {})) {
    assert.deepEqual([typeof record.continued_at, record.intent?.effects.filter((effect) => !effect.done)], ['string', []], key);
  }
  assert.deepEqual(Object.values(checkpoint.decision_requests ?? {}).filter((entry) => entry.consumed !== null && entry.continued !== true), []);
  assert.deepEqual((await queueOf(w)).filter((name) => !name.startsWith('.said-')), []);
  for (const [id, was] of Object.entries(at.checkpoint.attempts)) {
    if (was.disposition === 'completed') {
      assert.deepEqual(checkpoint.attempts[id], was, `${was.stepId} ${id}`);
    }
  }
  assert.deepEqual(begunRuns(at.runs, now), { turns: 0, reviews: 0, gates: 0, ...runs }, 'the runs since the hold');
  const before = await filesOf(w);
  await restarted(w);
  assert.deepEqual(await filesOf(w), before, 'another start changes nothing');
  assert.deepEqual(await runsOf(w), now);
  return checkpoint;
}

// assertReady after these commands: each one change off the hold that names it, Go on with its own
// request retired and one user_action of the change's time; no prompt with the words of Go on.
async function assertDone(w: World, at: Hold, commands: Command[], runs: Partial<Runs>): Promise<WorkflowCheckpointV1> {
  const checkpoint = await assertReady(w, at, runs);
  const taken = (await rowsOf(w)).slice(at.rows).filter((row) => row.from === 'needs_human');
  assert.deepEqual(taken.map((row) => [row.decided_by, row.command, row.actor]), commands.map((how) => (how === 'go_on' ? ['command', 'say', 'user'] : ['command', 'retry', 'unknown'])));
  const since = (await eventsOf(w.env, T)).filter((event) => String(event.ts) >= at.job.updated_at);
  const said = since.filter((event) => event.type === 'user_action' && event.action === 'say');
  assert.deepEqual(said.map((event) => event.ts), taken.filter((row) => row.command === 'say').map((row) => row.ts));
  for (const { request } of said) {
    assert.ok((await queueOf(w)).includes(`.said-${String(request)}.json`), 'the request of Go on is retired');
  }
  assert.ok(![...await fakeLog(w.env), ...await promptsOf(w)].some(({ prompt }) => String(prompt).includes('Go on.')), 'no prompt has the words of Go on');
  return checkpoint;
}

// The steps begun since the hold, in their order, of those named.
const begunSince = (at: Hold, now: WorkflowCheckpointV1, steps: readonly string[]): string[] =>
  Object.keys(now.attempts).sort().filter((id) => at.checkpoint.attempts[id] === undefined).map((id) => now.attempts[id]!.stepId).filter((step) => steps.includes(step));
const ROUND = ['review_round', 'claude_review', 'codex_gate'];
const lastAttempt = (at: Hold, step: string): string => Object.keys(at.checkpoint.attempts).sort().filter((id) => at.checkpoint.attempts[id]!.stepId === step).at(-1)!;

const file = async (path: string): Promise<string | undefined> => readFile(path, 'utf8').catch(() => undefined);
const iterationFile = (w: World, iteration: number, name: string): string => join(w.jobs.iterationDir('app', T, iteration), name);

group('a failed sign-in', () => {
  for (const how of ['go_on', 'retry'] as const) {
    for (const held of ['claude_review', 'codex_gate'] as const) {
      test(`of the ${held} while the other reviewer stores its verdict, ${how}: only the held reviewer runs again, and the round passes with both results`, TIMEOUT, async () => {
        const claude = held === 'claude_review';
        const w = await started(`held-${held}-${how}`, { turns: [FIRST, PREPARED], reviews: claude ? [SIGN_IN_REVIEW, CLEAN] : [CLEAN], gates: claude ? [CLEAN] : [SIGN_IN_GATE, CLEAN] });
        await within(w, async () => {
          const at = await heldWith(w, SIGN_IN);
          const other = iterationFile(w, 1, claude ? 'gate.json' : 'review.json');
          const stored = await file(other);
          assert.ok(stored !== undefined, 'the other reviewer stored its verdict');
          await send(w, how);
          const checkpoint = await assertDone(w, at, [how], { turns: 1, ...(claude ? { reviews: 1 } : { gates: 1 }) });
          assert.equal(await file(other), stored);
          assert.deepEqual([await exists(iterationFile(w, 1, 'review.json')), await exists(iterationFile(w, 1, 'gate.json'))], [true, true]);
          const round = at.checkpoint.position.attempt!;
          assert.equal(checkpoint.attempts[round]!.disposition, 'completed', 'the same round');
          assert.deepEqual(begunSince(at, checkpoint, ['implement', 'fix', 'review_round']), []);
          assert.deepEqual(checkpoint.counters, at.checkpoint.counters);
        });
      });
    }

    test(`of the simplification pass, ${how}: the pass runs again without a new review round`, TIMEOUT, async () => {
      const w = await started(`held-simplify-${how}`, { turns: [FIRST, FIXED, PREPARED], reviews: [FIX, CLEAN, SIGN_IN_REVIEW, NO_SUGGESTIONS], gates: [CLEAN, CLEAN], extra: { SF_SIMPLIFY: 'on' } });
      await within(w, async () => {
        const at = await heldWith(w, SIGN_IN);
        assert.deepEqual([at.job.iteration, at.runs], [2, { turns: 2, reviews: 3, gates: 2 }]);
        await send(w, how);
        const checkpoint = await assertDone(w, at, [how], { turns: 1, reviews: 1 });
        assert.deepEqual(begunSince(at, checkpoint, ROUND), []);
        assert.equal((JSON.parse((await file(iterationFile(w, 2, 'simplify.json')))!) as { suggestions: unknown[] }).suggestions.length, 0);
      });
    });

    test(`of the MR text turn, ${how}: the turn runs again without a new run of the tests`, TIMEOUT, async () => {
      const w = await started(`held-mr-text-${how}`, { turns: [FIRST, SIGN_IN_TURN, PREPARED], reviews: [CLEAN] });
      await within(w, async () => {
        const at = await heldWith(w, SIGN_IN);
        const tests = await file(join(w.dir, 'tests-1.json'));
        assert.ok(tests !== undefined);
        await send(w, how);
        const checkpoint = await assertDone(w, at, [how], { turns: 1 });
        assert.deepEqual([begunSince(at, checkpoint, ['tests', ...ROUND]), await file(join(w.dir, 'tests-1.json'))], [[], tests]);
      });
    });

    test(`of the last review, ${how}: it runs again without a new run of the tests or another MR text`, TIMEOUT, async () => {
      const w = await started(`held-last-${how}`, { turns: [FIRST, PREPARED], reviews: [CLEAN, SIGN_IN_REVIEW, COMMENTS], lastReview: true });
      await within(w, async () => {
        const at = await heldWith(w, SIGN_IN);
        const tests = await file(join(w.dir, 'tests-1.json'));
        assert.ok(tests !== undefined);
        await send(w, how);
        const checkpoint = await assertDone(w, at, [how], { reviews: 1 });
        assert.deepEqual([begunSince(at, checkpoint, ['tests', 'mr_text', ...ROUND]), await file(join(w.dir, 'tests-1.json'))], [[], tests]);
        assert.deepEqual((JSON.parse((await file(iterationFile(w, 1, 'last-review.json')))!) as { comments: unknown[] }).comments, []);
      });
    });

    for (const step of ['implement', 'fix'] as const) {
      test(`of ${step === 'implement' ? 'the first turn' : 'a Fix\'s turn'}, ${how}: the turn is sent again in a new attempt`, TIMEOUT, async () => {
        const fix = step === 'fix';
        const w = await started(`held-${step}-${how}`, fix ? { turns: [FIRST, SIGN_IN_TURN, FIXED, PREPARED], reviews: [FIX, CLEAN] } : { turns: [SIGN_IN_TURN, FIRST, PREPARED], reviews: [CLEAN] });
        await within(w, async () => {
          const at = await heldWith(w, SIGN_IN);
          assert.deepEqual([at.job.iteration, at.checkpoint.position.stepId], [fix ? 1 : 0, step]);
          await send(w, how);
          const checkpoint = await assertDone(w, at, [how], { turns: 2, reviews: 1 });
          assert.deepEqual([checkpoint.attempts[at.checkpoint.position.attempt!]!.disposition, begunSince(at, checkpoint, ['implement', 'fix'])], ['interrupted', [step]]);
          assert.match((await fakeLog(w.env))[at.runs.turns]!.prompt, /^Continue where you stopped\./, 'its session has seen the prompt');
        });
      });
    }
  }
});

// The steps a sandbox refuses: the job up to that hold, its scratch linked while the run before it waits.
const REFUSED = {
  claude_review: { options: { turns: [FIRST, waits('before', FIXED), PREPARED], reviews: [FIX, CLEAN], gates: [CLEAN, CLEAN] }, runs: { turns: 1, reviews: 1 } },
  mr_text: { options: { turns: [FIRST, PREPARED], reviews: [waits('before', CLEAN)] }, runs: { turns: 1 } },
  fix: { options: { turns: [FIRST, FIXED, PREPARED], reviews: [waits('before', FIX), CLEAN] }, runs: { turns: 2, reviews: 1 } },
} as const satisfies Record<string, { options: Options; runs: Partial<Runs> }>;

async function refusedAt(name: string, options: Options, code: string): Promise<{ w: World; at: Hold; allow: () => Promise<void> }> {
  const w = await started(name, options);
  try {
    let allow = async (): Promise<void> => undefined;
    await meanwhile(w, 'before', async () => {
      allow = await unsafeScratch(w);
    });
    return { w, at: await heldWith(w, code), allow };
  } catch (error) {
    await stop(w.served);
    throw error;
  }
}

group('a sandbox that refuses to start', () => {
  // Each pair: the command at the first refusal, whose run is refused again, and the one at the second.
  for (const [bound, commands] of [[true, ['answer', 'retry']], [false, ['retry', 'go_on']], [false, ['go_on', 'retry']]] as const) {
    for (const [step, { options, runs }] of Object.entries(REFUSED) as Array<[keyof typeof REFUSED, { options: Options; runs: Partial<Runs> }]>) {
      test(`the ${step}, ${bound ? 'its stop a request' : 'no decision bound'}, ${commands[0]}: the step runs again; refused again, ${step === 'fix' ? `a new attempt stops${bound ? ' with a request of its own' : ''}` : 'the same attempt stops natively'}, and its Retry runs it once more`, TIMEOUT, async () => {
        const { w, at, allow } = await refusedAt(`refused-${step}-${commands[0]}`, { ...options, ...(bound ? { overlay: INFRA } : {}) }, bound ? REQUESTED : SANDBOX);
        await within(w, async () => {
          const refused = (await promptsOf(w)).at(-1)!;
          await send(w, commands[0]);
          const renewed = step === 'fix';
          const again = await heldWith(w, bound && renewed ? REQUESTED : SANDBOX, at.stops);
          assert.deepEqual(again.runs, at.runs, 'no provider started');
          assert.deepEqual(again.checkpoint.counters, at.checkpoint.counters);
          assert.equal(lastAttempt(again, step) === lastAttempt(at, step), !renewed, 'whether the refused step keeps its attempt');
          assert.equal(again.checkpoint.position.stepId, at.checkpoint.position.stepId);
          await allow();
          const last = bound && renewed ? 'answer' : commands[1];
          await send(w, last);
          await assertDone(w, at, [commands[0], last], runs);
          if (renewed) {
            assert.equal((await fakeLog(w.env))[at.runs.turns]!.prompt, refused.prompt, 'the refused prompt, as it was');
          }
        });
      });
    }
  }

  const DISPUTE: Options = {
    turns: [FIRST, { write: { 'a.txt': 'a\n' }, text: '| R1 | contested | The reader is checked at README.md:1 |' }, FIXED, PREPARED],
    reviews: [FIX, verdict([item({ problem: 'It still greets anyone.', reopens: 'R1' })]), CLEAN],
  };
  for (const session of ['fresh', 'resume'] as const) {
    for (const route of ['settle', 'decision'] as const) {
      test(`the Fix's turn of ${route === 'settle' ? 'a settled dispute' : 'an answered decision'}, its session ${session}, Retry: the provider gets one prompt, byte for byte the refused one`, TIMEOUT, async () => {
        const w = await started(`refused-${route}-${session}`, { ...DISPUTE, extra: { SF_FIX_SESSION: session }, ...(route === 'decision' ? { overlay: DISPUTES } : {}) });
        await within(w, async () => {
          await eventually('the dispute', w, async () => (await jobOf(w)).error?.code === (route === 'settle' ? 'review_disputed' : REQUESTED));
          await runnerGone(w);
          const allow = await unsafeScratch(w);
          const settled = await runCli(w.env, route === 'settle' ? ['settle', 'app', T, 'R1', 'fix'] : ['decision', 'resolve', 'app', T, await openRequest(w), 'none', 'settle_findings', JSON.stringify([{ id: 'R1', choice: 'must_fix' }]), 'As agreed.']);
          assert.equal(settled.code, 0, settled.stdout + settled.stderr);
          const at = await heldWith(w, SANDBOX, 1);
          const refused = (await promptsOf(w)).at(-1)!;
          assert.equal(at.runs.turns, 2, 'the refused turn never reached the provider');
          await allow();
          await send(w, 'retry');
          await assertDone(w, at, ['retry'], { turns: 2, reviews: 1 });
          const prompts = (await fakeLog(w.env)).map(({ prompt }) => prompt);
          assert.equal(prompts[2], refused.prompt);
          assert.equal(prompts.filter((prompt) => prompt === refused.prompt).length, 1);
        });
      });
    }
  }
});

const MESSAGE = 'Name the reader.';
const OTHER = 'Name the writer too.';
const TOLD: Options = { turns: [FIRST, { text: 'no draft' }, FIXED, PREPARED], reviews: [CLEAN, CLEAN] };
const toldWith = async (w: World, message: string): Promise<number> => (await fakeLog(w.env)).filter(({ prompt }) => prompt.includes(message)).length;

// A job whose message at mr_text_missing started a Fix that the sandbox refused.
async function toldAt(name: string, bound: boolean): Promise<{ w: World; at: Hold; allow: () => Promise<void> }> {
  const w = await started(name, { ...TOLD, ...(bound ? { overlay: INFRA } : {}) });
  try {
    await eventually('the missing MR text', w, async () => (await jobOf(w)).error?.code === 'mr_text_missing');
    await runnerGone(w);
    const allow = await unsafeScratch(w);
    const said = await runCli(w.env, ['say', 'app', T, MESSAGE]);
    assert.equal(said.code, 0, said.stdout + said.stderr);
    const at = await heldWith(w, bound ? REQUESTED : SANDBOX, 1);
    assert.deepEqual([at.runs.turns, (await queueOf(w)).filter((name) => name.startsWith('.say-')).length], [2, 1], 'the message is held');
    return { w, at, allow };
  } catch (error) {
    await stop(w.served);
    throw error;
  }
}

group('a message whose turn the sandbox refused', () => {
  for (const how of ['answer', 'retry', 'go_on'] as const) {
    for (const restart of [false, true]) {
      test(`${how}${restart ? ', after a restart of sf serve that sends nothing' : ''}: the message reaches the provider once`, TIMEOUT, async () => {
        const { w, at, allow } = await toldAt(`told-${how}-${restart}`, how === 'answer');
        await within(w, async () => {
          await allow();
          if (restart) {
            const before = await filesOf(w);
            const queue = await queueOf(w);
            await restarted(w);
            assert.deepEqual([await filesOf(w), await queueOf(w), await runsOf(w)], [before, queue, at.runs]);
          }
          await send(w, how);
          await assertDone(w, at, [how], { turns: 2, reviews: 1 });
          assert.equal(await toldWith(w, MESSAGE), 1);
          assert.equal((await eventsOf(w.env, T)).filter((event) => event.type === 'user_action' && event.action === 'say').length, how === 'go_on' ? 2 : 1);
        });
      });
    }
  }

  for (const bound of [true, false]) {
    test(`refused again after its ${bound ? 'request\'s ' : ''}Retry: the message waits at the second stop as at the first, and the next Retry brings it to the provider once`, TIMEOUT, async () => {
      const { w, at, allow } = await toldAt(`told-again-${bound}`, bound);
      await within(w, async () => {
        const first: Command = bound ? 'answer' : 'retry';
        await send(w, first);
        // The message's own attempt goes on, its request consumed: a native stop.
        const again = await heldWith(w, SANDBOX, at.stops);
        assert.equal(lastAttempt(again, 'fix'), lastAttempt(at, 'fix'));
        await allow();
        await restarted(w);
        assert.deepEqual(await runsOf(w), at.runs, 'no provider started');
        await send(w, 'retry');
        await assertDone(w, at, [first, 'retry'], { turns: 2, reviews: 1 });
        assert.equal(await toldWith(w, MESSAGE), 1);
      });
    });
  }

  test('another message at the native stop: both reach the provider, each once', TIMEOUT, async () => {
    const { w, at, allow } = await toldAt('told-other', false);
    await within(w, async () => {
      await allow();
      const said = await runCli(w.env, ['say', 'app', T, OTHER]);
      assert.equal(said.code, 0, said.stdout + said.stderr);
      await eventually('both messages to be sent', w, async () => (await toldWith(w, OTHER)) > 0);
      await eventually('the job to be ready', w, async () => (await jobOf(w)).state === 'ready_for_human_review');
      await runnerGone(w);
      assert.deepEqual([await toldWith(w, MESSAGE), await toldWith(w, OTHER)], [1, 1]);
      await assertReady(w, at, { turns: 3, reviews: 1 });
    });
  });
});

// The settings of a fault (test/support/fault.ts) with a mark file of its own, for a restart of sf serve.
function faulty(w: World, name: string, fault: string, options: Record<string, string> = {}): { mark: string; extra: Record<string, string> } {
  const mark = join(w.env.home, `${name}.fired`);
  const preload = new URL('./support/fault.js', import.meta.url).href;
  return { mark, extra: { NODE_OPTIONS: `--import=${preload}`, SF_TEST_FAULT: fault, SF_TEST_FAULT_MARK: mark, SF_TEST_FAULT_TIMES: '1', SF_TEST_FAULT_MODE: '', ...options } };
}
const firedOf = async (mark: string): Promise<number> => ((await file(mark)) ?? '').split('\n').filter((line) => line !== '').length;

// The command given (or sf's arguments), its runner killed at the cut, then sf serve stopped and started again.
async function cutAt(w: World, how: Command | string[], writer: string, atCut: () => Promise<void>, restart = true): Promise<void> {
  const { mark, extra } = faulty(w, 'cut', writer, { SF_TEST_FAULT_MODE: 'kill' });
  await restarted(w, extra);
  assert.equal(await firedOf(mark), 0, 'the pickup at the hold meets no cut');
  await runCli(w.env, typeof how === 'string' ? await argsOf(w, how) : how);
  await eventually('the runner to be killed', w, async () => (await firedOf(mark)) === 1);
  await atCut();
  if (restart) {
    await stop(w.served);
    w.served = await serve(w.env);
  }
}

group('a cut', () => {
  const phases = [
    { to: 'working', options: { turns: [FIRST, SIGN_IN_TURN, FIXED, PREPARED], reviews: [FIX, CLEAN] }, runs: { turns: 2, reviews: 1 } },
    { to: 'awaiting_review', options: { turns: [FIRST, PREPARED], reviews: [SIGN_IN_REVIEW, CLEAN], gates: [CLEAN] }, runs: { turns: 1, reviews: 1 } },
    { to: 'preparing_mr', options: { turns: [FIRST, SIGN_IN_TURN, PREPARED], reviews: [CLEAN] }, runs: { turns: 1 } },
  ];
  for (const { to, options, runs } of phases) {
    for (const how of ['retry', 'go_on'] as const) {
      // write: job.json holds the change, its state event does not follow; state: the event too, no decision row yet.
      for (const writer of [`write:${to}`, `state:needs_human>${to}`]) {
        test(`of ${how} right after ${writer}: the restarted sf serve goes on with the held step, once${how === 'go_on' ? ', and the change has its one user_action' : ''}`, TIMEOUT, async () => {
          const w = await started(`cut-${how}-${writer.split(':')[0]}-${to}`, options);
          await within(w, async () => {
            const at = await heldWith(w, SIGN_IN);
            await cutAt(w, how, writer, async () => {
              assert.deepEqual([(await jobOf(w)).state, await runsOf(w)], [to, at.runs]);
            });
            await assertDone(w, at, [how], runs);
          });
        });
      }
    }
  }

  test('of Go on right before its state change, its action recorded: the stop stays, and the next Go on runs the held step, its change with its own user_action', TIMEOUT, async () => {
    const w = await started('cut-before', phases[1]!.options);
    await within(w, async () => {
      const at = await heldWith(w, SIGN_IN);
      const saysOf = async (): Promise<unknown[]> => (await eventsOf(w.env, T)).filter((event) => event.type === 'user_action' && event.action === 'say').map((event) => event.ts);
      await cutAt(w, 'go_on', 'event:user_action', async () => undefined, false);
      await rm(lockPath(w.dir), { force: true }); // the killed runner's
      await restarted(w);
      assert.deepEqual([(await jobOf(w)).updated_at, (await jobOf(w)).error?.code, (await rowsOf(w)).length, await runsOf(w)], [at.job.updated_at, SIGN_IN, at.rows, at.runs], 'the stop as it was, nothing started');
      const [first, ...none] = await saysOf();
      assert.deepEqual([typeof first, none], ['string', []]);
      await send(w, 'go_on');
      await assertReady(w, at, phases[1]!.runs);
      const taken = (await rowsOf(w)).slice(at.rows).filter((row) => row.from === 'needs_human');
      assert.deepEqual([taken.length, await saysOf()], [1, [first, taken[0]!.ts]], 'each Go on the user sent recorded once');
    });
  });

  for (const step of ['claude_review', 'mr_text', 'fix'] as const) {
    test(`right before the state change of a consumed Retry of the ${step}, its native stop restored: the restarted sf serve carries it out, once`, TIMEOUT, async () => {
      const { w, at, allow } = await refusedAt(`cut-consumed-${step}`, { ...REFUSED[step].options, overlay: INFRA }, REQUESTED);
      await within(w, async () => {
        await allow();
        await cutAt(w, 'answer', 'write:needs_human', async () => {
          assert.deepEqual([(await jobOf(w)).state, (await jobOf(w)).error?.code, await runsOf(w)], ['needs_human', SANDBOX, at.runs]);
        });
        await assertDone(w, at, ['answer'], REFUSED[step].runs);
      });
    });
  }

  test('right after a consumed Retry of a message\'s refused turn: the restarted sf serve sends the message, once', TIMEOUT, async () => {
    const { w, at, allow } = await toldAt('cut-told', true);
    await within(w, async () => {
      await allow();
      await cutAt(w, 'answer', 'intent:decision', async () => {
        assert.deepEqual([(await jobOf(w)).error?.code, await runsOf(w)], [REQUESTED, at.runs]);
      });
      await assertDone(w, at, ['answer'], { turns: 2, reviews: 1 });
      assert.equal(await toldWith(w, MESSAGE), 1);
    });
  });

  test('right after the runner consumed the Retry, and two pickups that fail to restore the stop: the reconcile before the same answer, given again, carries it out: one state change, one turn, and the answer gets its receipt', TIMEOUT, async () => {
    const { w, at, allow } = await refusedAt('cut-twice', { ...REFUSED.fix.options, overlay: INFRA }, REQUESTED);
    await within(w, async () => {
      await allow();
      const request = await openRequest(w);
      await cutAt(w, 'answer', 'intent:decision', async () => {
        assert.equal((await checkpointOf(w)).decision_requests![request]!.consumed !== null, true);
      }, false);
      const { mark, extra } = faulty(w, 'write', 'write:needs_human', { SF_TEST_FAULT_TIMES: '2' });
      await stop(w.served);
      await rm(lockPath(w.dir), { force: true }); // the killed runner's
      await restarted(w, extra);
      await eventually('the restart\'s pickup to fail', w, async () => (await firedOf(mark)) > 0);
      await runnerGone(w);
      assert.deepEqual([await firedOf(mark), (await jobOf(w)).error?.code, await runsOf(w)], [1, REQUESTED, at.runs]);
      const again = await runCli(w.env, answer(request));
      assert.equal(again.code, 0, again.stdout + again.stderr);
      assert.match(again.stdout, new RegExp(`^request_id: ${request}\\nresolution_id: [0-9a-f]{64}$`, 'm'), 'its receipt');
      assert.equal(await firedOf(mark), 2, 'the second pickup failed too');
      await assertDone(w, at, ['answer'], REFUSED.fix.runs);
    });
  });

  test('sf serve restarted while the round runs that Go on started: the round goes on by itself, once', TIMEOUT, async () => {
    const w = await started('cut-serve', { turns: [FIRST, PREPARED], reviews: [SIGN_IN_REVIEW, waits('again', CLEAN)], gates: [CLEAN] });
    await within(w, async () => {
      const at = await heldWith(w, SIGN_IN);
      await send(w, 'go_on');
      await meanwhile(w, 'again', async () => {
        await stop(w.served);
        w.served = await serve(w.env);
        await pause(1_000);
      });
      await assertDone(w, at, ['go_on'], { turns: 1, reviews: 1 });
    });
  });
});

group('a refusal changes nothing', () => {
  const refused = async (w: World, how: Command, reason: RegExp): Promise<void> => {
    const before = await filesOf(w);
    const queue = await queueOf(w);
    const runs = await runsOf(w);
    const sent = await runCli(w.env, await argsOf(w, how));
    assert.equal(sent.code, 1, sent.stdout);
    assert.match(sent.stderr, reason);
    await runnerGone(w);
    assert.deepEqual(await filesOf(w), before, how);
    // Only the refused command's own request is new in the queue, retired as every refused one's.
    assert.deepEqual((await queueOf(w)).filter((name) => !queue.includes(name) && !name.startsWith('.said-')), []);
    assert.deepEqual([queue.filter((name) => name.startsWith('.say-')), await runsOf(w)], [(await queueOf(w)).filter((name) => name.startsWith('.say-')), runs]);
  };

  test('over the frozen budget: Go on and Retry', TIMEOUT, async () => {
    const w = await started('refuse-budget', { turns: [FIRST, SIGN_IN_TURN], reviews: [CLEAN] });
    await within(w, async () => {
      await heldWith(w, SIGN_IN);
      // The run's frozen workflow as another claim would have frozen it, with a cost limit already spent.
      await stop(w.served);
      const { payload } = JSON.parse(await readFile(join(w.dir, SNAPSHOT_FILE), 'utf8')) as { payload: WorkflowSnapshotV1 };
      payload.workflow.limits.cost_usd = 0.000001;
      const digest = workflowSnapshotDigest(payload);
      await writeFile(join(w.dir, SNAPSHOT_FILE), `${JSON.stringify({ digest, payload }, null, 2)}\n`);
      await writeFile(join(w.dir, CHECKPOINT_FILE), JSON.stringify({ ...(await checkpointOf(w)), snapshot_digest: digest }));
      w.served = await serve(w.env);
      await pause(1_000);
      await runnerGone(w);
      await refused(w, 'go_on', /cost|budget/i);
      await refused(w, 'retry', /cost|budget/i);
    });
  });

  test('a log that names no phase, or only the phase of another step\'s hold: Go on and Retry', TIMEOUT, async () => {
    const w = await started('refuse-phase', { turns: [SIGN_IN_TURN], reviews: [] });
    await within(w, async () => {
      await heldWith(w, SIGN_IN);
      const path = w.jobs.eventsPath('app', T);
      const log = (await readFile(path, 'utf8')).split('\n');
      for (const other of [undefined, 'awaiting_review']) {
        await stop(w.served);
        await writeFile(path, log.flatMap((line) => (!line.includes('"to":"needs_human"') ? [line] : other === undefined ? [] : [line.replace('"from":"working"', `"from":"${other}"`)])).join('\n'));
        w.served = await serve(w.env);
        await pause(1_000);
        await runnerGone(w);
        const reason = new RegExp(HELD_PHASE_UNKNOWN.replaceAll('.', '\\.'));
        await refused(w, 'go_on', reason);
        await refused(w, 'retry', reason);
      }
    });
  });

  // The runner killed as a later hold of the same code is in job.json and not in the log, which then names the earlier hold's phase.
  for (const { earlier, now, options, command } of [
    { earlier: 'awaiting_review', now: 'preparing_mr', options: { turns: [FIRST, SIGN_IN_TURN, PREPARED], reviews: [SIGN_IN_REVIEW, CLEAN] }, command: ['retry', 'app', T] },
    { earlier: 'preparing_mr', now: 'awaiting_review', options: { turns: [FIRST, SIGN_IN_TURN, FIXED], reviews: [CLEAN, SIGN_IN_REVIEW, CLEAN] }, command: ['say', 'app', T, 'Name the reader.'] },
  ]) {
    test(`a hold of ${now} that a cut kept out of the log, an earlier one of ${earlier} in it: Go on and Retry`, TIMEOUT, async () => {
      const w = await started(`refuse-stale-${earlier}`, options);
      await within(w, async () => {
        await heldWith(w, SIGN_IN);
        await cutAt(w, command, 'write:needs_human', async () => undefined, false);
        await rm(lockPath(w.dir), { force: true }); // the killed runner's
        await restarted(w);
        const { state, error } = await jobOf(w);
        const logged = (await stopsOf(w)).map((event) => (event.state as { from: string }).from);
        const row = (await rowsOf(w)).at(-1)!;
        assert.deepEqual([state, error?.code, logged, row.from, row.to], ['needs_human', SIGN_IN, [earlier], now, 'needs_human']);
        const reason = new RegExp(HELD_PHASE_UNKNOWN.replaceAll('.', '\\.'));
        await refused(w, 'go_on', reason);
        await refused(w, 'retry', reason);
      });
    });
  }

  test('a held message whose request file is gone: Retry', TIMEOUT, async () => {
    const { w, allow } = await toldAt('refuse-lost', false);
    await within(w, async () => {
      await allow();
      const [held] = (await queueOf(w)).filter((name) => name.startsWith('.say-'));
      await rm(join(w.dir, 'queue', held!));
      await refused(w, 'retry', /The message sent to the job is missing or changed/);
    });
  });
});

describe('Go on and Retry at an agent\'s hold', { concurrency: 5 }, () => groups.forEach((cases) => cases()));
