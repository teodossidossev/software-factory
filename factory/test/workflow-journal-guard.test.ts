// Guard Fixes and guard stops whose real runner is SIGKILLed right after one of their writes
// (test/support/fault.ts's kill mode), beside the journaled continuations in workflow-journal-kill.test.ts:
// a gate Accept's saved guard scan replayed; a Guard Fix's entry into its step, inside such a journal and
// after a clean round, which has none; and a review's own Fix cut as it published working. sf serve's
// restart completes each from its journal (or the saved Fix) with nothing given again, every write made
// once; a second pickup adds nothing. A Retry at a guard stop has no journal either: cut before its
// Guard Fix published working, it is given again. Kept apart so each file stays within the test
// runner's time per file.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { JobStore } from '../src/jobs.js';
import { liveOwner, tryLock } from '../src/pid-lock.js';
import { lockPath } from '../src/runner.js';
import { checkpointRedactor, WorkflowCheckpointStore } from '../src/workflow-checkpoint.js';
import { codexScript, fakeLog, runCli, script, serve, stop, wholeFlow } from './support/harness.js';
import { checkpointOf, CLEAN, type Env, eventsOf, eventually, finalized, FIX, FIX_ITEM, gated, killedAndPickedUp, logs, moves, PARALLEL, PREPARED, settled, startedWith, stoppedAt, TIMEOUT } from './support/journal-world.js';

wholeFlow();

// The prepare branch the Accept's journal saved: its choice and the guard scan it was chosen on.
async function savedPrepare(jobs: JobStore): Promise<{ choice: string; inputs?: { hits: Array<{ where: string; match: string }>; failed: { code: string; message: string } | null } }> {
  const record = Object.values((await checkpointOf(jobs)).continuations ?? {}).find((each) => each.action === 'accept');
  const entry = record?.intent?.effects.find((effect) => effect.kind === 'branch' && effect.selector === 'prepare');
  assert.ok(entry !== undefined, JSON.stringify(record));
  return (JSON.parse(await readFile(join(jobs.dir('app', 'K-1'), 'continuation-inputs', `${entry.input_sha256}.json`), 'utf8')) as { payload: Awaited<ReturnType<typeof savedPrepare>> }).payload;
}

// A gate Accept (Codex's gate failed) on a guarded workspace whose runner is SIGKILLed right after
// its prepare branch was saved, the guard's result changed before the pickup: the saved branch
// replays with the saved scan, the guard not scanned again.
const ZEBRA = [{ write: { 'README.md': 'hello zebra\n' }, text: 'iteration 1' }];
test('a gate Accept whose saved guard_fix is replayed after the guard\'s list became invalid: the Guard Fix names the saved hit, the new scan\'s failure is not its stop', TIMEOUT, async () => {
  const { env, jobs, repo, mark, served } = await stoppedAt('kill-guard-fix', 'record:branch', { test_command: 'echo all tests passed', guard: true }, ZEBRA, [CLEAN], 'gate_failed', gated(), 0,
    (_repo, at) => codexScript(at, [{ error: 'Codex broke.' }]));
  await writeFile(join(env.config, 'guard-terms.txt'), 'zebra\n');
  try {
    await runCli(env, ['accept', 'app', 'K-1']);
    assert.ok((await stat(mark)).isFile(), 'the runner was killed');
  } finally {
    await stop(served);
  }
  const saved = await savedPrepare(jobs);
  assert.deepEqual([saved.choice, saved.inputs?.hits.map((hit) => [hit.where, hit.match]), saved.inputs?.failed], ['guard_fix', [['README.md:1:7', '*****']], null]);
  // A new scan would fail now.
  await writeFile(join(env.config, 'guard-terms.txt'), 'zebra\nre:(unclosed\n');
  // The pickup until the Accept is carried out (its Guard Fix's turn launched).
  const restarted = await serve(env);
  try {
    await eventually('the Accept carried out', async () => Object.values((await checkpointOf(jobs)).continuations ?? {}).some((each) => each.action === 'accept' && typeof each.continued_at === 'string'));
  } finally {
    await stop(restarted);
  }
  const task = await readFile(join(repo, '.software-factory', 'K-1.md'), 'utf8');
  assert.match(task, /## Fix \d+: Guard\n[\s\S]*- G1: README\.md:1:7 \(5 characters, [^)]+\)/);
  // The Accept's own transitions: to the Guard Fix's turn, never to a stop.
  const key = await finalized(jobs, 'accept');
  const own = (await eventsOf(jobs)).filter((event) => event.continuation === key && event.state !== undefined).map((event) => (event.state as { to?: string }).to);
  assert.deepEqual(own, ['working']);
  await enteredOnce(jobs, 1);
});

test('a gate Accept whose saved guard_stop is replayed after the guard\'s error is gone: the original stop, with its code and message', TIMEOUT, async () => {
  const { env, jobs, mark, served } = await stoppedAt('kill-guard-stop', 'record:branch', { test_command: 'echo all tests passed', guard: true }, ZEBRA, [CLEAN], 'gate_failed', gated(), 0,
    (_repo, at) => codexScript(at, [{ error: 'Codex broke.' }]));
  await writeFile(join(env.config, 'guard-terms.txt'), 'zebra\nre:(unclosed\n');
  let message = '';
  await killedAndPickedUp(env, jobs, served, mark, ['accept', 'app', 'K-1'], (job) => job.state === 'needs_human' && job.error?.code !== 'gate_failed', 1, async () => {
    const saved = await savedPrepare(jobs);
    assert.deepEqual([saved.choice, saved.inputs?.hits, saved.inputs?.failed?.code], ['guard_stop', [], 'guard_terms_invalid']);
    message = saved.inputs!.failed!.message;
    // The error is gone, and no hit either: a new scan would let the preparation go on.
    await writeFile(join(env.config, 'guard-terms.txt'), 'nothing-here\n');
  });
  const job = (await jobs.read('app', 'K-1'))!;
  assert.deepEqual([job.state, job.error], ['needs_human', { code: 'guard_terms_invalid', message }]);
  assert.equal(moves(await eventsOf(jobs), 'needs_human', 'preparing_mr'), 0);
});

// The run on its frozen workflow, its Guard Fix of the iteration entered once: pinned on neither record,
// one decision of it applied.
async function enteredOnce(jobs: JobStore, iteration: number): Promise<void> {
  const checkpoint = await checkpointOf(jobs);
  assert.deepEqual([(await jobs.read('app', 'K-1'))!.workflow_superseded, checkpoint.superseded], [undefined, undefined]);
  assert.deepEqual(checkpoint.decisions.applied.filter((id) => id.startsWith('guard-fix:')), [`guard-fix:${iteration}`]);
}

// The whole text of a Fix in a prompt, by its number and its heading's end.
const wholeFix = (n: number, title = ''): RegExp => new RegExp(`<fix_section n="${n}"[^>]*>\\n## Fix ${n}${title}\\n`);

// The job ready after its one Guard Fix, of the iteration before its last: the run on its workflow
// (enteredOnce), one Guard section in the Task file, one change to working for it, one prompt of its
// iteration, which names the Fix, one review of it by each reviewer. whole: that prompt holds the whole
// Fix and opened a session of its own.
async function guardFixed(env: Env, jobs: JobStore, repo: string, reviewers: string[], from: string, whole: boolean): Promise<void> {
  const job = (await jobs.read('app', 'K-1'))!;
  assert.equal(job.state, 'ready_for_human_review');
  const n = job.iteration - 1;
  await enteredOnce(jobs, n);
  assert.equal((await readFile(join(repo, '.software-factory', 'K-1.md'), 'utf8')).match(/^## Fix \d+: Guard$/gm)?.length, 1);
  const events = await eventsOf(jobs);
  assert.deepEqual([moves(events, from, 'working'), moves(events, 'working', 'needs_human')], [1, 0]);
  const prompt = await promptedOnce(env, jobs, job.iteration, whole);
  assert.match(prompt, whole ? wholeFix(n, ': Guard') : new RegExp(`K-1\\.md Fix ${n}\\n`));
  assert.ok(!whole || prompt.includes('- G1: z.txt:1:1'), prompt);
  assert.deepEqual(events.filter((event) => event.type === 'review' && event.iteration === job.iteration).map((event) => event.reviewer).sort(), reviewers);
}

const resumedBy = ({ argv }: { argv: string[] }): string | undefined => argv.find((arg) => arg.startsWith('--resume='))?.slice('--resume='.length) ?? (argv.includes('--resume') ? argv[argv.indexOf('--resume') + 1] : undefined);

// The one prompt of the iteration, as the log and the one session it reached have it; opens: in a new
// session, which no earlier turn had.
async function promptedOnce(env: Env, jobs: JobStore, iteration: number, opens: boolean): Promise<string> {
  const prompts = (await eventsOf(jobs)).filter((event) => typeof event.prompt === 'string' && event.iteration === iteration).map((event) => event.prompt as string);
  assert.equal(prompts.length, 1, prompts.join('\n---\n'));
  const turns = await fakeLog(env);
  const at = turns.findIndex((turn) => turn.prompt === prompts[0]);
  assert.ok(at > 0, 'the prompt reached a session');
  if (opens) {
    assert.equal(resumedBy(turns[at]!), undefined);
    assert.ok(!turns.slice(0, at).some((turn) => turn.sessionId === turns[at]!.sessionId));
  }
  return prompts[0]!;
}

// An Accept at review_churn (accept_review_churn to mr_prep) whose worktree scan finds a term of the
// guard: its Guard Fix enters the frozen workflow's Fix step. The runner is SIGKILLed right after each
// part of that entry (fault.ts's guard), right after the Fix's launch was staged, and right after the Fix
// published working (its turn not queued). The restart completes the Accept once (one Guard Fix, one
// turn, one review of its iteration, the journal finalized) and the run reaches ready.
const CAUSED = { output: { verdict: 'fix', summary: 'The fix broke b.', items: [{ path: 'b.txt', problem: 'The fix broke b.', expected: 'b works.', severity: 'major', caused_by: 'R1' }], accepted_sensitive: [] } };
const GUARDED_TURNS = [
  { write: { 'README.md': 'hello world\n', 'z.txt': 'zebra\n' }, text: 'iteration 1' },
  { write: { 'README.md': 'hello reader\n' }, text: '| R1 | fixed | Done. |' },
  { write: { 'z.txt': 'gone\n' }, text: 'Guard fixed.' },
  PREPARED,
];
const ENTRY = ['guard:closed', 'guard:facts', 'guard:staged', 'guard:applied', 'guard:begun'];
describe('a Guard Fix of an Accept at review_churn, killed', PARALLEL, () => [...ENTRY, 'record:launch', 'state:needs_human>working'].forEach((writer, index) => {
  test(`an Accept at review_churn whose Guard Fix's runner is SIGKILLed right after ${writer}: no pin, one Guard Fix entered once, its turn and review once, ready; a second pickup adds nothing`, TIMEOUT, async () => {
    const { env, jobs, repo, mark, served } = await stoppedAt(`kill-guard-entry-${index}`, writer, { test_command: 'echo all tests passed', guard: true }, GUARDED_TURNS, [CLEAN, CLEAN, CLEAN], 'review_churn', gated(), 0,
      async (_repo, at) => {
        await codexScript(at, [FIX, CAUSED, CLEAN]);
        await writeFile(join(at.config, 'guard-terms.txt'), 'zebra\n');
      });
    const guarded = async (): Promise<string[]> => (await checkpointOf(jobs)).decisions.applied.filter((id) => id.startsWith('guard-fix:'));
    await killedAndPickedUp(env, jobs, served, mark, ['accept', 'app', 'K-1'], (job) => job.state === 'ready_for_human_review', 1, async () => {
      // The cut came in the entry or after it: the Fix saved, its facts and its decision there from their part on.
      assert.match((await jobs.readFix('app', 'K-1', { kind: 'iteration', n: 2 }))!, /^## Fix 2: Guard$/m);
      assert.deepEqual(await guarded(), ['guard:closed', 'guard:facts', 'guard:staged'].includes(writer) ? [] : ['guard-fix:2']);
      assert.equal((await checkpointOf(jobs)).context.facts.fix_due === true, writer !== 'guard:closed');
      // The change to working publishes the decision.
      assert.equal((await jobs.read('app', 'K-1'))!.workflow_decision === 'guard-fix:2', writer.startsWith('state:'));
    });
    const key = await finalized(jobs, 'accept');
    assert.equal((await readFile(join(repo, '.software-factory', 'K-1.md'), 'utf8')).split('\n').filter((line) => line === `<!-- continuation: ${key} -->`).length, 1);
    assert.equal((await jobs.read('app', 'K-1'))!.iteration, 3);
    await guardFixed(env, jobs, repo, ['claude', 'codex'], 'needs_human', writer.startsWith('state:'));
  });
}));

// The same Fix found at Clean after a clean round, with no command and so no journal: cut once its
// entry's decision was staged, and once it published working.
describe('a Guard Fix of a clean round, killed', PARALLEL, () => ['guard:staged', 'state:awaiting_review>working'].forEach((writer, index) => {
  test(`a clean round whose Guard Fix's runner is SIGKILLed right after ${writer}: no pin, one Guard Fix entered once, its turn and review once, ready; a second pickup adds nothing`, TIMEOUT, async () => {
    const { env, jobs, repo, mark, served } = await startedWith(`kill-guard-clean-${index}`, writer, { test_command: 'echo all tests passed', guard: true },
      [{ write: { 'z.txt': 'zebra\n' }, text: 'iteration 1' }, { write: { 'z.txt': 'gone\n' }, text: 'Guard fixed.' }, PREPARED], [CLEAN, CLEAN], {}, 0,
      (_repo, at) => writeFile(join(at.config, 'guard-terms.txt'), 'zebra\n'));
    await killedAndPickedUp(env, jobs, served, mark, undefined, (job) => job.state === 'ready_for_human_review');
    assert.equal((await jobs.read('app', 'K-1'))!.iteration, 2);
    await guardFixed(env, jobs, repo, ['claude'], 'awaiting_review', writer.startsWith('state:'));
  });
}));

// A review's own Fix, in a workspace without the guard, cut once it published working: no session knows
// it, so the restart tells it whole to a new one, although the claim's Fix step resumes the
// Implementer's session.
test('a Fix of a review whose runner is SIGKILLed right after its change to working: one prompt of its iteration, in a new session, with the whole Fix, ready; a second pickup adds nothing', TIMEOUT, async () => {
  const { env, jobs, mark, served } = await startedWith('kill-review-fix', 'state:awaiting_review>working', { test_command: 'echo all tests passed' },
    [{ write: { 'README.md': 'hello world\n' }, text: 'iteration 1' }, { write: { 'README.md': 'hello reader\n' }, text: '| R1 | fixed | Done. |' }, PREPARED], [FIX, CLEAN]);
  await killedAndPickedUp(env, jobs, served, mark, undefined, (job) => job.state === 'ready_for_human_review');
  const job = (await jobs.read('app', 'K-1'))!;
  assert.deepEqual([job.iteration, job.workflow_superseded, (await checkpointOf(jobs)).superseded], [2, undefined, undefined]);
  const prompt = await promptedOnce(env, jobs, 2, true);
  assert.match(prompt, wholeFix(1));
  assert.ok(prompt.includes(FIX_ITEM.expected), prompt);
});

// A user's decision (Skip at the simplification's offer) whose command's Guard Fix published
// working, its turn never queued: the restart settles both journals, and the Fix step owes the turn.
test('a Skip decision whose Guard Fix\'s runner is SIGKILLed before the turn is queued: the turn sent once, to a new session told the whole Fix, the request and both journals finalized, ready; a second pickup adds nothing', TIMEOUT, async () => {
  const suggestion = { path: 'guard.txt', what: 'The second guard.', why: 'The first one covers it.', saves_lines: 3, ledger_ids: [] };
  const { env, jobs, repo, mark, served } = await stoppedAt('kill-decision-guard', 'state:needs_human>working', { test_command: 'echo all tests passed', guard: true }, [
    { write: { 'README.md': 'hello world\n' }, text: 'iteration 1' }, { write: { 'README.md': 'hello reader\n', 'guard.txt': 'guard\nguard again\n', 'z.txt': 'zebra\n' }, text: '| R1 | fixed | Checked now. |' },
    { write: { 'z.txt': 'gone\n' }, text: 'Guard fixed.' }, PREPARED,
  ], [FIX, CLEAN, { output: { summary: 'One guard too many.', suggestions: [suggestion] } }, CLEAN, { output: { summary: 'Nothing.', suggestions: [] } }], 'decision_requested', { SF_SIMPLIFY: 'on' }, 0, async (_repo, at) => {
    await writeFile(join(at.config, 'guard-terms.txt'), 'zebra\n');
    await mkdir(join(at.config, 'workflows'), { recursive: true, mode: 0o700 });
    await writeFile(join(at.config, 'workflows', 'app.yaml'), ['schema_version: 1', 'extends: classic', 'bindings:', '  decisions:',
      '    offers: { category_handler: simplify_offered, mode: human, rule_version: v1, actions: { skip: skip, simplify: simplify } }', ''].join('\n'));
  });
  const [request] = Object.keys((await checkpointOf(jobs)).decision_requests!);
  await killedAndPickedUp(env, jobs, served, mark, ['decision', 'resolve', 'app', 'K-1', request!, 'none', 'skip', 'none', 'Not now.'], (job) => job.state === 'ready_for_human_review');
  assert.match(await finalized(jobs, 'skip'), /^decision:/);
  const checkpoint = await checkpointOf(jobs);
  const entry = checkpoint.decision_requests![request!]!;
  const key = `command:accept:${entry.request.origin.attempt}`;
  assert.deepEqual([entry.continued, typeof checkpoint.continuations![key]?.continued_at, checkpoint.continuations![key]!.intent!.effects.filter((effect) => !effect.done)], [true, 'string', []]);
  await guardFixed(env, jobs, repo, ['claude'], 'needs_human', true);
});

// The Accept's Guard Fix cut once its turn's keyed prompt was recorded, its journal not finalized: the
// turn was cut off as any other, and goes on in the session the Fix was sent to (the claim's Fix step
// resumes the Implementer's one).
test('a Guard Fix\'s turn cut after its keyed prompt: the turn goes on in its session, the journal finalized, ready; a second pickup adds nothing', TIMEOUT, async () => {
  const { env, jobs, mark, served } = await stoppedAt('kill-guard-prompted', 'launched', { test_command: 'echo all tests passed', guard: true }, GUARDED_TURNS, [CLEAN, CLEAN, CLEAN], 'review_churn', gated(), 0,
    async (_repo, at) => {
      await codexScript(at, [FIX, CAUSED, CLEAN]);
      await writeFile(join(at.config, 'guard-terms.txt'), 'zebra\n');
    });
  await killedAndPickedUp(env, jobs, served, mark, ['accept', 'app', 'K-1'], (job) => job.state === 'ready_for_human_review' || job.error?.code === 'serve_restarted', 1, async () => {
    assert.equal((await jobs.read('app', 'K-1'))!.state, 'working');
    // The turns from here on, whether or not the turn cut off had taken its own.
    await script(env, GUARDED_TURNS.slice(2));
  });
  await finalized(jobs, 'accept');
  assert.equal((await jobs.read('app', 'K-1'))!.state, 'ready_for_human_review');
  await enteredOnce(jobs, 2);
  const events = await eventsOf(jobs);
  assert.equal(moves(events, 'working', 'needs_human'), 0);
  const prompts = events.filter((event) => typeof event.prompt === 'string' && event.iteration === 3).map((event) => event.prompt as string);
  assert.equal(prompts.length, 2);
  assert.match(prompts[0]!, /K-1\.md Fix 2\n/);
  assert.match(prompts[1]!, /Continue where you stopped\./);
  const turns = await fakeLog(env);
  const again = turns.find((turn) => turn.prompt === prompts[1]);
  assert.ok(again !== undefined, 'the prompt reached a session');
  assert.equal(resumedBy(again), turns[0]!.sessionId);
});

// The Accept's Guard Fix cut after working, sf serve's own look at the owed turn failing once while the
// runner it started is still coming up (fault.ts's probe): an unreadable record is no proof that no
// turn is owed.
test('a Guard Fix\'s owed turn whose checkpoint sf serve\'s pickup cannot read once, its runner not up yet: no serve_restarted, the turn sent once, ready', TIMEOUT, async () => {
  const { env, jobs, mark, served } = await stoppedAt('kill-guard-probe', 'state:needs_human>working', { test_command: 'echo all tests passed', guard: true }, GUARDED_TURNS, [CLEAN, CLEAN, CLEAN], 'review_churn', gated(), 0,
    async (_repo, at) => {
      await codexScript(at, [FIX, CAUSED, CLEAN]);
      await writeFile(join(at.config, 'guard-terms.txt'), 'zebra\n');
    });
  const probeMark = `${mark}.probe`;
  await killedAndPickedUp(env, jobs, served, mark, ['accept', 'app', 'K-1'], (job) => job.state === 'ready_for_human_review' || job.error?.code === 'serve_restarted', 1, async () => {
    Object.assign(env.extra!, { SF_TEST_FAULT_MODE: 'probe', SF_TEST_FAULT_MARK: probeMark });
  });
  assert.ok((await stat(probeMark)).isFile(), 'the read failed once');
  assert.equal((await jobs.read('app', 'K-1'))!.state, 'ready_for_human_review');
  await finalized(jobs, 'accept');
  const events = await eventsOf(jobs);
  assert.equal(events.filter((event) => typeof event.prompt === 'string' && event.iteration === 3).length, 1);
  assert.equal(moves(events, 'working', 'needs_human'), 0);
});

// An arbiter's Skip goes through the workflow's own stock edge, so its decision and the stock command
// each hold a journal. The arbiter's resolution is recorded and consumed here as its runner leaves it
// (no session runs outside the factory's own workspace); sf serve's runner carries it to the edge and
// is SIGKILLed right after the Guard Fix's decision was staged; the restart completes both journals.
test('an arbiter\'s Skip through the stock edge whose Guard Fix\'s runner is SIGKILLed right after its decision was staged: the stock command replayed under its decision, one Guard Fix turn, both journals finalized, ready; a second pickup adds nothing', TIMEOUT, async () => {
  const suggestion = { path: 'guard.txt', what: 'The second guard.', why: 'The first one covers it.', saves_lines: 3, ledger_ids: [] };
  const { env, jobs, repo, mark, served } = await stoppedAt('kill-arbiter-guard', 'guard:staged', { test_command: 'echo all tests passed', guard: true }, [
    { write: { 'README.md': 'hello world\n' }, text: 'iteration 1' }, { write: { 'README.md': 'hello reader\n', 'guard.txt': 'guard\nguard again\n', 'z.txt': 'zebra\n' }, text: '| R1 | fixed | Checked now. |' },
    { write: { 'z.txt': 'gone\n' }, text: 'Guard fixed.' }, PREPARED,
  ], [FIX, CLEAN, { output: { summary: 'One guard too many.', suggestions: [suggestion] } }, CLEAN, { output: { summary: 'Nothing.', suggestions: [] } }], 'decision_requested', { SF_SIMPLIFY: 'on' }, 0, async (_repo, at) => {
    await writeFile(join(at.config, 'guard-terms.txt'), 'zebra\n');
    await mkdir(join(at.config, 'workflows'), { recursive: true, mode: 0o700 });
    await writeFile(join(at.config, 'workflows', 'app.yaml'), ['schema_version: 1', 'extends: classic', 'bindings:', '  decisions:',
      '    offers: { category_handler: simplify_offered, mode: human, rule_version: v1, actions: { skip: skip, simplify: simplify } }', ''].join('\n'));
  });
  await stop(served);
  const dir = jobs.dir('app', 'K-1');
  await eventually('the first runner to let go', async () => (await liveOwner(lockPath(dir))) === undefined);
  const { request } = Object.values((await checkpointOf(jobs)).decision_requests!)[0]!;
  const taken = await tryLock(lockPath(dir));
  assert.ok('held' in taken);
  try {
    const job = (await jobs.read('app', 'K-1'))!;
    const store = new WorkflowCheckpointStore(dir, job, await checkpointRedactor({ worktree: job.worktree!, stateDir: env.state }));
    const { resolution } = await store.resolveDecisionRequest({ requestId: request.id, priorHead: null, action: 'skip', payload: null, actor: 'arbiter', at: new Date().toISOString(), reason: 'Not now.' });
    await store.consumeDecisionResolution(request.id, resolution.id, undefined, { action: 'skip', original_stop: { code: request.stop_code, message: request.stop_message ?? 'Offered.' }, continued_at: null, intent: { iteration: 2, effects: [] }, route: 'classic' });
  } finally {
    await taken.held.release();
  }
  const cut = await serve(env);
  try {
    await eventually('the runner killed at the entry', async () => existsSync(mark));
  } finally {
    await stop(cut);
  }
  const open = Object.entries((await checkpointOf(jobs)).continuations!).filter(([, record]) => record.continued_at === null).map(([key]) => key.split(':')[0]).sort();
  assert.deepEqual([open, (await checkpointOf(jobs)).decisions.pending?.id, (await jobs.read('app', 'K-1'))!.state], [['command', 'decision'], 'guard-fix:2', 'needs_human']);
  const restarted = await serve(env);
  try {
    await settled(jobs, (job) => job.state === 'ready_for_human_review');
  } finally {
    await stop(restarted);
  }
  await eventually('both journals finalized', async () => Object.values((await checkpointOf(jobs)).continuations!).every((record) => typeof record.continued_at === 'string' && record.intent!.effects.every((effect) => effect.done)));
  const checkpoint = await checkpointOf(jobs);
  assert.equal(checkpoint.decision_requests![request.id]!.continued, true);
  const command = Object.keys(checkpoint.continuations!).filter((key) => key.startsWith('command:'));
  assert.equal(command.length, 1);
  assert.deepEqual((await eventsOf(jobs)).filter((event) => typeof event.prompt === 'string' && event.iteration === 3).map((event) => event.launch), command);
  await guardFixed(env, jobs, repo, ['claude'], 'needs_human', false);
  const before = await logs(jobs);
  const again = await serve(env);
  try {
    await new Promise((resolve) => setTimeout(resolve, 1_500));
  } finally {
    await stop(again);
  }
  assert.deepEqual(await logs(jobs), before, 'a second pickup adds nothing');
});

// Loaded into every sf process instead of fault.ts: the first read of the checkpoint inside a Guard Fix's
// admission (WorkflowSteps.takesGuardFix) fails, once across the processes (the marker file). The guarded
// Clean before it reads the checkpoint too: those reads pass.
async function unreadAtAdmission(env: Env): Promise<void> {
  const preload = join(env.home, 'unread-admission.mjs');
  const source = (path: string): string => JSON.stringify(new URL(`../src/${path}`, import.meta.url).href);
  await writeFile(preload, `import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, writeFileSync } from 'node:fs';
import { FactoryError } from ${source('errors.js')};
import { WorkflowSteps } from ${source('execution/workflow-dispatch-steps.js')};
import { WorkflowCheckpointStore } from ${source('workflow-checkpoint.js')};
const mark = process.env.SF_TEST_FAULT_MARK;
const admission = new AsyncLocalStorage();
const { takesGuardFix } = WorkflowSteps.prototype;
WorkflowSteps.prototype.takesGuardFix = function (...args) {
  return admission.run(true, () => takesGuardFix.apply(this, args));
};
const { load } = WorkflowCheckpointStore.prototype;
WorkflowCheckpointStore.prototype.load = async function () {
  if (admission.getStore() === true && !existsSync(mark)) {
    writeFileSync(mark, '');
    throw new FactoryError('checkpoint_unreadable', 'injected fault');
  }
  return load.apply(this);
};
`);
  Object.assign(env.extra!, { NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` });
}

// The checkpoint's read of the Guard Fix's admission fails once: no Fix, the job at its stop; the
// pickup's replay of the Accept then admits the Fix and goes on.
test('a Guard Fix whose checkpoint cannot be read at its admission: nothing pinned, no Fix written; the Accept replayed at the restart enters the Fix step and reaches ready, never pinned', TIMEOUT, async () => {
  const { env, jobs, repo, mark, served } = await stoppedAt('unread-guard-entry', 'none', { test_command: 'echo all tests passed', guard: true }, GUARDED_TURNS, [CLEAN, CLEAN, CLEAN], 'review_churn', gated(), 0,
    async (_repo, at) => {
      await unreadAtAdmission(at);
      await codexScript(at, [FIX, CAUSED, CLEAN]);
      await writeFile(join(at.config, 'guard-terms.txt'), 'zebra\n');
    });
  await killedAndPickedUp(env, jobs, served, mark, ['accept', 'app', 'K-1'], (job) => job.state === 'ready_for_human_review', 1, async () => {
    // Clean ended with the guard's scan saved, its choice the Guard Fix that was then not admitted.
    assert.equal((await savedPrepare(jobs)).choice, 'guard_fix');
    const job = (await jobs.read('app', 'K-1'))!;
    assert.deepEqual([job.state, job.error?.code, job.workflow_superseded, (await checkpointOf(jobs)).superseded], ['needs_human', 'review_churn', undefined, undefined]);
    assert.doesNotMatch(await readFile(join(repo, '.software-factory', 'K-1.md'), 'utf8'), /: Guard/);
    assert.equal(await jobs.readFix('app', 'K-1', { kind: 'iteration', n: 2 }), undefined);
    // The Accept is still open, for the pickup to carry out.
    assert.deepEqual(Object.values((await checkpointOf(jobs)).continuations!).filter((each) => each.action === 'accept').map((each) => each.continued_at), [null]);
  });
  await finalized(jobs, 'accept');
  await guardFixed(env, jobs, repo, ['claude', 'codex'], 'needs_human', false);
});

// A job whose guarded Clean was refused, its infrastructure decision answered with Retry: the Retry's
// Guard Fix cut right after its decision was applied, the cursor off the step the Retry holds. The saved
// Fix goes on before that step is looked for.
test('a consumed Retry of a refused Clean builtin whose runner is SIGKILLed right after its Guard Fix\'s decision was applied: the first pickup completes the decision and the job reaches ready, never pinned; a second pickup adds nothing', TIMEOUT, async () => {
  const { env, jobs, repo, mark, served } = await stoppedAt('kill-refused-clean', 'guard:applied', { test_command: 'echo all tests passed', guard: true }, [{ write: { 'z.txt': 'zebra\n' }, text: 'iteration 1' }, { write: { 'z.txt': 'gone\n' }, text: 'Guard fixed.' }, PREPARED], [CLEAN, CLEAN], 'decision_requested', { SF_TEST_FAULT_REFUSE: 'clean' }, 0,
    async (_repo, at) => {
      await writeFile(join(at.config, 'guard-terms.txt'), 'zebra\n');
      await mkdir(join(at.config, 'workflows'), { recursive: true, mode: 0o700 });
      await writeFile(join(at.config, 'workflows', 'app.yaml'), ['schema_version: 1', 'extends: classic', 'bindings:', '  decisions:',
        '    infra: { category_handler: infrastructure_error, mode: human, rule_version: v1, actions: { retry: retry, stop: stop } }', ''].join('\n'));
    });
  const [request, entry] = Object.entries((await checkpointOf(jobs)).decision_requests!)[0]!;
  assert.equal(entry.request.stop_code, 'builtin_unavailable');
  await killedAndPickedUp(env, jobs, served, mark, ['decision', 'resolve', 'app', 'K-1', request, 'none', 'retry', 'none', 'Again.'], (job) => job.state === 'ready_for_human_review', 1, async () => {
    const { position, superseded } = await checkpointOf(jobs);
    assert.deepEqual([(await jobs.read('app', 'K-1'))!.state, position.stepId, superseded], ['needs_human', 'fix', undefined]);
  });
  await finalized(jobs, 'retry');
  assert.equal((await checkpointOf(jobs)).decision_requests![request]!.continued, true);
  const job = (await jobs.read('app', 'K-1'))!;
  assert.deepEqual([job.engine, job.workflow_superseded, job.iteration], ['workflow', undefined, 2]);
  await guardFixed(env, jobs, repo, ['claude'], 'needs_human', false);
});

// A Retry outside a command journal (no edge at the guard's stop) cut right after each part of its Guard
// Fix's entry: the job stays at its stop, over a restart of sf serve too, and the Retry given again (to
// the next runner) goes on to ready with that one Fix. Cut right after the change to working, the job goes
// on by itself at the restart.
const PUBLISHED = 'state:needs_human>working';
for (const restart of [true, false]) {
  const writers = restart ? [...ENTRY, PUBLISHED] : ENTRY;
  describe(`a Retry at a guard stop, killed in its Guard Fix's entry, ${restart ? 'sf serve restarted' : 'the same sf serve'}`, PARALLEL, () => writers.forEach((writer, index) => {
    test(`a Retry at a guard stop whose runner is SIGKILLed right after ${writer}, ${restart ? 'sf serve restarted' : 'the same sf serve'}: ${writer === PUBLISHED ? 'the job goes on by itself' : 'the stop is kept, and the Retry again goes on'}, never pinned, one Guard Fix and one prompt that names it, ready`, TIMEOUT, async () => {
      const { env, jobs, repo, mark, served } = await stoppedAt(`kill-held-entry-${restart}-${index}`, writer, { test_command: 'echo all tests passed', guard: true }, [{ write: { 'z.txt': 'zebra\n' }, text: 'iteration 1' }, { write: { 'z.txt': 'gone\n' }, text: 'Guard fixed.' }, PREPARED], [CLEAN, CLEAN], 'guard_terms_invalid', {}, 0,
        (_repo, at) => writeFile(join(at.config, 'guard-terms.txt'), 're:(unclosed\n'));
      let now = served;
      try {
        const stopped = (await jobs.read('app', 'K-1'))!;
        const atStop = async (): Promise<void> => {
          const job = (await jobs.read('app', 'K-1'))!;
          assert.deepEqual([job.state, job.error, job.workflow_superseded, (await checkpointOf(jobs)).superseded], ['needs_human', stopped.error, undefined, undefined]);
        };
        await writeFile(join(env.config, 'guard-terms.txt'), 'zebra\n');
        await runCli(env, ['retry', 'app', 'K-1']);
        assert.ok((await stat(mark)).isFile(), 'the runner was killed');
        if (writer !== PUBLISHED) {
          await atStop();
        }
        if (restart) {
          await stop(now);
          now = await serve(env);
        }
        if (writer !== PUBLISHED) {
          if (restart) {
            await new Promise((resolve) => setTimeout(resolve, 1_500));
            await atStop();
          }
          const again = await runCli(env, ['retry', 'app', 'K-1']);
          assert.equal(again.code, 0, again.stdout + again.stderr);
        }
        assert.equal((await settled(jobs, (job) => job.state === 'ready_for_human_review')).iteration, 2);
        await guardFixed(env, jobs, repo, ['claude'], 'needs_human', writer === PUBLISHED);
      } finally {
        await stop(now);
      }
    });
  }));
}
