// A change the user asks for in a finished job (ready for the user's review, or handed over to the
// checkout) of the workflow engine, through the real sf serve, runner, CLI and dashboard with the fake
// Claude: the message enters a new Fix attempt on the run's frozen workflow, and the review, MR
// preparation, commit and hand-over follow again (src/execution/workflow-command.ts). Its refusals, each
// before the job's first write; the review rounds' caps; the last review and its triage; the runner
// killed at each cut of the message's delivery, during Ask for changes too, which sf serve's start picks
// up alone; an Ask for changes that cannot be finished; a hand-over before it that was refused or cut
// off; and the runs that keep the classic way.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, readFile, readlink, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { type Job, JobStore } from '../src/jobs.js';
import { SENDING_FILE } from '../src/last-review-choices.js';
import { type HeldLock, tryLock } from '../src/pid-lock.js';
import { noteSha256 } from '../src/planner.js';
import { saveRegistry } from '../src/registry.js';
import { lockPath } from '../src/runner.js';
import { CHECKPOINT_FILE, type ContinuationRecord, type WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import { isCommandEdge } from '../src/workflow-evaluator.js';
import { SNAPSHOT_FILE, workflowSnapshotDigest, type WorkflowSnapshotV1 } from '../src/workflow-snapshot.js';
import { act } from './support/dashboard-client.js';
import { eventsOf, exists, mrText, until, worktreeOf } from './support/gate.js';
import { call, type Env, fakeLog, git, newEnv, newRepo, processEnv, putTask, reviewLog, reviewScript, runCli, script, serve, type Served, stop, waitFor } from './support/harness.js';

const TIMEOUT = { timeout: 240_000 };
// Cases that share nothing (each its own environment and repository), some at a time.
const PARALLEL = { concurrency: 4 };
const T = 'E-1';
const TITLE = 'Greet the reader';
const BRANCH = 'E-1-greet-the-reader';
const CLEAN = { output: { verdict: 'clean', summary: 'Looks right.', items: [], accepted_sensitive: [] } };
const FINDING = { output: { verdict: 'fix', summary: 'Unchecked.', items: [{ path: 'README.md', problem: 'It greets anyone.', expected: 'Check the reader first.', severity: 'major' }], accepted_sensitive: [] } };
const turn = (name: string): Record<string, unknown> => ({ write: { 'README.md': `hello ${name}\n` }, text: `Report of ${name}` });
const FIRST = turn('reader');
const PREPARED = { write: { [`.software-factory/${T}.mr.md`]: mrText(`feat(${T}): ${TITLE}`) }, text: 'prepared' };
// A turn that tells it started (<name>.started) and waits for the test (<name>.go), then changes the README.
const held = (name: string): Record<string, unknown> => ({ ...turn(name), startFile: `${name}.started`, waitFile: `${name}.go` });

type Finished = 'ready_for_human_review' | 'handed_over';
interface World { env: Env; repo: string; jobs: JobStore; dir: string; served: Served }
interface Options {
  // The turns and reviews after the first delivery's own.
  turns?: unknown[];
  reviews?: unknown[];
  // The first delivery's, in place of one turn, one clean review and the MR text; its last iteration.
  first?: { turns: unknown[]; reviews: unknown[]; iteration: number };
  extra?: Record<string, string>;
  overlay?: string;
  command?: string;
  lastReview?: boolean;
  engine?: 'classic';
  // What main has before the job starts, beside the repository's own files.
  prepare?: (env: Env, repo: string) => Promise<void>;
}

// A job of workspace app brought to its first finished state by a workflow claim (a classic one, with
// engine), its runner ended.
async function finished(name: string, state: Finished, options: Options = {}): Promise<World> {
  const env = await newEnv(name, { SF_REVIEW: 'on', SF_HANDOFF: state === 'handed_over' ? 'checkout' : 'off', ...options.extra });
  if (options.engine === undefined) {
    const engines = join(env.state, 'workspace-engines');
    await mkdir(engines, { recursive: true, mode: 0o700 });
    const history = [{ mode: 'workflow', revision: 1, at: '2026-12-14T10:00:00.000Z', actor: 'user', via: 'cli', canaries: ['C-1@2026-12-12T10:00:00.000Z', 'C-2@2026-12-12T10:00:00.000Z'] }];
    await writeFile(join(engines, 'app.json'), JSON.stringify({ schema_version: 1, workspace: 'app', mode: 'workflow', revision: 1, history }), { mode: 0o600 });
  }
  const repo = await newRepo(env, `${name}-repo`, false);
  await options.prepare?.(env, repo);
  const skill = join(env.home, 'team-review');
  if (options.lastReview === true) {
    await mkdir(skill);
    await writeFile(join(skill, 'SKILL.md'), '---\nname: team-review\ndescription: How the team reads a change.\n---\n# Team review\n\nRead every changed line.\n');
  }
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: options.command ?? 'echo all tests passed', ...(options.lastReview === true ? { last_review_skill: skill } : {}) } } }, env.config);
  if (options.overlay !== undefined) {
    await saveOverlay(env, options.overlay);
  }
  await putTask(env, repo, T, TITLE);
  const first = options.first ?? { turns: [FIRST, PREPARED], reviews: [CLEAN], iteration: 1 };
  await script(env, [...first.turns, ...(options.turns ?? [held('fix'), PREPARED])]);
  await reviewScript(env, [...first.reviews, ...(options.reviews ?? [CLEAN])]);
  const jobs = new JobStore(env.state);
  const w: World = { env, repo, jobs, dir: jobs.dir('app', T), served: await serve(env) };
  try {
    await call(w.served, 'start', { workspace: 'app', ticket: T });
    await reach(w, state, first.iteration);
    assert.equal((await jobOf(w)).engine, options.engine === undefined ? 'workflow' : 'classic');
  } catch (error) {
    await stop(w.served);
    throw error;
  }
  return w;
}

async function saveOverlay(env: Env, overlay: string): Promise<void> {
  await mkdir(join(env.config, 'workflows'), { recursive: true });
  await writeFile(join(env.config, 'workflows', 'app.yaml'), overlay);
}

const jobOf = async (w: World): Promise<Job> => (await w.jobs.read('app', T))!;
const checkpointOf = async (w: World): Promise<WorkflowCheckpointV1> => JSON.parse(await readFile(join(w.dir, CHECKPOINT_FILE), 'utf8')) as WorkflowCheckpointV1;
const workflowOf = async (w: World): Promise<WorkflowSnapshotV1['workflow']> => (JSON.parse(await readFile(join(w.dir, SNAPSHOT_FILE), 'utf8')) as { payload: WorkflowSnapshotV1 }).payload.workflow;
const runnerGone = (w: World): Promise<void> => until('the runner to end', async () => !(await exists(lockPath(w.dir))));
const started = (w: World, name: string): Promise<void> => until(`${name} to start`, () => exists(join(w.env.home, `${name}.started`)));
const release = (w: World, name: string): Promise<void> => writeFile(join(w.env.home, `${name}.go`), '');
async function reach(w: World, state: Finished, iteration: number): Promise<void> {
  await waitFor(w.served, T, state, iteration);
  await runnerGone(w);
}
const say = (w: World, message: string): Promise<{ code: number | null; stdout: string; stderr: string }> => runCli(w.env, ['say', 'app', T, message]);
async function told(w: World, message: string): Promise<void> {
  const said = await say(w, message);
  assert.equal(said.code, 0, said.stdout + said.stderr);
}
// sf serve stopped, and started again with these variables beside the job's own.
async function restart(w: World, extra: Record<string, string> = {}): Promise<void> {
  await stop(w.served);
  w.env.extra = { ...w.env.extra, ...extra };
  w.served = await serve(w.env);
}

// What the run was in its finished state, before a message.
interface At { job: Job; checkpoint: WorkflowCheckpointV1; snapshot: Buffer }
const atOf = async (w: World): Promise<At> => ({ job: await jobOf(w), checkpoint: await checkpointOf(w), snapshot: await readFile(join(w.dir, SNAPSHOT_FILE)) });
const FLOW = ['implement', 'fix', 'review_round', 'mr_prep', 'mr_text', 'last_review', 'last_review_triage', 'commit', 'handover'];
const begunSince = (before: WorkflowCheckpointV1, after: WorkflowCheckpointV1): string[] =>
  Object.keys(after.attempts).sort().filter((id) => before.attempts[id] === undefined).map((id) => after.attempts[id]!.stepId).filter((step) => FLOW.includes(step));

// The entry a message in the finished state took: the run unpinned, its snapshot as it was, one
// continuation of the delivery's attempt with the entry's decision into fix and the job's state as its
// stop, and every earlier attempt with its result and evidence as it was. atEntry: read while its turn waits,
// so the checkpoint is what the entry left: fix_due, no result of the finished delivery, and no use of an
// edge a setting caps, every other use kept.
async function assertEntry(w: World, at: At, atEntry: boolean): Promise<void> {
  const { job, checkpoint, snapshot } = await atOf(w);
  assert.deepEqual([job.workflow_superseded, checkpoint.superseded], [undefined, undefined], 'no pin');
  assert.deepEqual(snapshot, at.snapshot, 'the frozen snapshot unchanged');
  const { stepId, attempt } = at.checkpoint.position;
  assert.equal(stepId, Object.values(at.checkpoint.attempts).some((each) => each.stepId === 'handover') ? 'handover' : 'commit', 'the end of the delivery');
  const record = checkpoint.continuations![`command:say:${attempt}`]!;
  assert.ok(record.route === 'workflow');
  assert.deepEqual([record.action, record.original_stop.code, record.intent?.iteration], ['say', at.job.state, at.job.iteration]);
  assert.deepEqual(record.decision, { source: { stepId, attempt, ...at.checkpoint.counters }, findings: [], iterationDelta: 0, kind: 'back', to: 'fix', rule: { kind: 'entry' } });
  for (const [id, was] of Object.entries(at.checkpoint.attempts)) {
    assert.deepEqual(checkpoint.attempts[id], was, `${was.stepId} ${id}`);
  }
  if (atEntry) {
    assert.deepEqual([checkpoint.position, checkpoint.attempts[record.destination_attempt!]!.disposition], [{ stepId: 'fix', attempt: record.destination_attempt }, 'active']);
    assert.equal(checkpoint.context.facts.fix_due, true);
    assert.deepEqual(['tests', 'mr_text', 'last_review', 'evidence'].filter((step) => checkpoint.results[step] !== undefined), []);
    assert.equal(checkpoint.counters.iterations, at.checkpoint.counters.iterations);
    const { transitions } = await workflowOf(w);
    const kept = Object.entries(at.checkpoint.counters.edgeUses).map(([index, uses]) => [index, typeof transitions![Number(index)]!.cap === 'number' ? uses : 0]);
    assert.deepEqual(checkpoint.counters.edgeUses, Object.fromEntries(kept));
  }
}

// Every message told so far carried out once: its continuation finalized with every effect done, its
// request retired, one user_action and one prompt of its own.
async function assertToldOnce(w: World, messages: number): Promise<void> {
  const says = Object.values((await checkpointOf(w)).continuations ?? {}).filter((record) => record.action === 'say');
  assert.deepEqual(says.map((record) => [typeof record.continued_at, record.intent?.effects.filter((effect) => !effect.done)]), Array(messages).fill(['string', []]), JSON.stringify(says));
  assert.deepEqual((await readdir(join(w.dir, 'queue'))).sort(), says.map((record) => `.said-${record.input!.request_id}.json`).sort());
  const events = await eventsOf(w.env, T);
  assert.deepEqual(says.map(({ input }) => events.filter((event) => typeof event.prompt === 'string' && String(event.say).startsWith(`say: ${input!.request_id} `)).length), Array(messages).fill(1), 'one prompt of each message');
  assert.equal(events.filter((event) => event.type === 'user_action' && event.action === 'say').length, messages);
}

// The job's frozen workflow changed as another version could have frozen it, its checkpoint bound to it.
async function refreeze(w: World, change: (workflow: WorkflowSnapshotV1['workflow']) => void): Promise<void> {
  let lock: HeldLock | undefined;
  await until('the runner\'s lock', async () => {
    const taken = await tryLock(lockPath(w.dir));
    lock = 'held' in taken ? taken.held : undefined;
    return lock !== undefined;
  });
  const { payload } = JSON.parse(await readFile(join(w.dir, SNAPSHOT_FILE), 'utf8')) as { payload: WorkflowSnapshotV1 };
  change(payload.workflow);
  const digest = workflowSnapshotDigest(payload);
  await writeFile(join(w.dir, SNAPSHOT_FILE), `${JSON.stringify({ digest, payload }, null, 2)}\n`);
  await writeFile(join(w.dir, CHECKPOINT_FILE), `${JSON.stringify({ ...await checkpointOf(w), snapshot_digest: digest }, null, 2)}\n`);
  await lock!.release();
}

// A git first on the PATH of the sf processes, which runs the shell lines before Git (its arguments in
// $*), then the machine's own Git with them ($real).
async function ownGit(w: World, lines: string): Promise<Record<string, string>> {
  const bin = join(w.env.home, 'own-git');
  await mkdir(bin);
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  await writeFile(join(bin, 'git'), `#!/bin/sh\nreal='${real}'\n${lines}\nexec "$real" "$@"\n`);
  await chmod(join(bin, 'git'), 0o755);
  return { PATH: `${bin}:${processEnv(w.env).PATH}` };
}

describe('a change asked for in a finished job', PARALLEL, () => {
  test('ready for human review: a message starts one Fix attempt with the frozen model on the frozen workflow, a fresh review of its iteration, MR preparation and the commit; a second message does it again under its own key', TIMEOUT, async () => {
    const overlay = (model: string): string => `schema_version: 1\nextends: classic\nsteps:\n  fix:\n    model: ${model}\n`;
    const w = await finished('change-ready', 'ready_for_human_review', { overlay: overlay('own-fix'), turns: [held('fix'), PREPARED, held('again'), PREPARED], reviews: [CLEAN, CLEAN] });
    try {
      await saveOverlay(w.env, overlay('other-fix'));
      for (const [index, name] of ['fix', 'again'].entries()) {
        const at = await atOf(w);
        await told(w, `Change ${name}.`);
        await started(w, name);
        await assertEntry(w, at, true);
        assert.deepEqual([(await jobOf(w)).state, (await jobOf(w)).prepared_commit], ['working', null]);
        await release(w, name);
        await reach(w, 'ready_for_human_review', index + 2);
        await assertEntry(w, at, false);
        assert.deepEqual(begunSince(at.checkpoint, await checkpointOf(w)), ['fix', 'review_round', 'mr_prep', 'mr_text', 'commit']);
        assert.equal((await reviewLog(w.env)).length, index + 2);
        const argv = (await fakeLog(w.env))[2 + 2 * index]!.argv.join(' ');
        assert.deepEqual([argv.includes('own-fix'), argv.includes('other-fix')], [true, false]);
        const { prepared_commit: commit } = await jobOf(w);
        assert.equal(git(w.repo, 'show', `${commit}:README.md`), `hello ${name}\n`);
        await assertToldOnce(w, index + 1);
      }
      assert.equal(new Set(Object.keys((await checkpointOf(w)).continuations!)).size, 2);
    } finally {
      await stop(w.served);
    }
  });

  test('handed over: the user\'s edits are in the worktree before the turn, and the job is handed over again', TIMEOUT, async () => {
    const w = await finished('change-handed', 'handed_over');
    try {
      const at = await atOf(w);
      assert.equal(git(w.repo, 'symbolic-ref', '--short', 'HEAD').trim(), BRANCH);
      await writeFile(join(w.repo, 'notes.txt'), 'mine\n');
      await told(w, 'Keep my notes.');
      await started(w, 'fix');
      assert.equal(await readFile(join(worktreeOf(w.env, T), 'notes.txt'), 'utf8'), 'mine\n');
      assert.deepEqual([git(w.repo, 'symbolic-ref', '--short', 'HEAD').trim(), await exists(join(w.repo, 'notes.txt')), (await jobOf(w)).handover], ['main', false, undefined]);
      await assertEntry(w, at, true);
      await release(w, 'fix');
      await reach(w, 'handed_over', 2);
      await assertEntry(w, at, false);
      assert.deepEqual(begunSince(at.checkpoint, await checkpointOf(w)), ['fix', 'review_round', 'mr_prep', 'mr_text', 'commit', 'handover']);
      assert.deepEqual([git(w.repo, 'symbolic-ref', '--short', 'HEAD').trim(), await readFile(join(w.repo, 'notes.txt'), 'utf8'), await readFile(join(w.repo, 'README.md'), 'utf8')], [BRANCH, 'mine\n', 'hello fix\n']);
      await assertToldOnce(w, 1);
    } finally {
      await stop(w.served);
    }
  });

  test('a first delivery that used up the review rounds\' cap and one Tests Fix: a finding of the new review takes review_fix again, from no use, and tests_fix keeps its use', TIMEOUT, async () => {
    const first = { turns: [turn('one'), turn('two'), turn('three'), FIRST, PREPARED], reviews: [FINDING, FINDING, CLEAN, CLEAN], iteration: 4 };
    const w = await finished('change-caps', 'ready_for_human_review', { first, command: 'grep -q reader README.md', extra: { SF_MAX_ITERATIONS: '2' }, turns: [held('reader first'), turn('reader last'), PREPARED], reviews: [FINDING, CLEAN] });
    try {
      const at = await atOf(w);
      const ids = (await workflowOf(w)).transitions!.map((transition) => transition.id);
      const uses = async (): Promise<Array<number | undefined>> => {
        const { edgeUses } = (await checkpointOf(w)).counters;
        return ['review_fix', 'tests_fix'].map((id) => edgeUses[ids.indexOf(id)]);
      };
      assert.deepEqual([await uses(), at.checkpoint.context.edgeCapSettings.SF_MAX_ITERATIONS], [[2, 1], 2]);
      await told(w, 'Greet the reader first.');
      await started(w, 'reader first');
      await assertEntry(w, at, true);
      assert.deepEqual(await uses(), [0, 1]);
      await release(w, 'reader first');
      await reach(w, 'ready_for_human_review', 6);
      assert.deepEqual(await uses(), [1, 1]);
      assert.deepEqual(begunSince(at.checkpoint, await checkpointOf(w)), ['fix', 'review_round', 'fix', 'review_round', 'mr_prep', 'mr_text', 'commit']);
      await assertToldOnce(w, 1);
    } finally {
      await stop(w.served);
    }
  });

  const LAST = { output: { summary: 'One question.', comments: [{ path: './README.md', line: 1, text: 'Say which reader the greeting is for.', kind: 'question' }] } };
  const NOTHING = { output: { summary: 'Nothing to say.', comments: [] } };
  const TRIAGED = ['schema_version: 1', 'extends: classic', 'bindings:', '  decisions:',
    '    comments: {category_handler: last_review_comments, mode: human, rule_version: v1, actions: {select_comments: select_comments, dismiss_comments: dismiss_comments}}', ''].join('\n');

  test('a frozen workflow that binds the last review\'s comments: the first delivery\'s last review makes no triage due, and the new delivery runs its own', TIMEOUT, async () => {
    const first = { turns: [FIRST, PREPARED], reviews: [CLEAN, NOTHING], iteration: 1 };
    const w = await finished('change-triage', 'ready_for_human_review', { first, overlay: TRIAGED, lastReview: true, reviews: [CLEAN, NOTHING] });
    try {
      const at = await atOf(w);
      assert.deepEqual([at.checkpoint.results.last_review?.status, at.checkpoint.results.last_review_triage?.status], ['pass', 'pass']);
      await told(w, 'Name the reader.');
      await started(w, 'fix');
      await assertEntry(w, at, true);
      await release(w, 'fix');
      await reach(w, 'ready_for_human_review', 2);
      const checkpoint = await checkpointOf(w);
      assert.deepEqual(begunSince(at.checkpoint, checkpoint), ['fix', 'review_round', 'mr_prep', 'mr_text', 'last_review', 'last_review_triage', 'commit']);
      assert.equal(checkpoint.attempts[checkpoint.results.last_review!.attempt]!.resultRef!.iteration, 2);
      await assertToldOnce(w, 1);
    } finally {
      await stop(w.served);
    }
  });

  test('a Send of the last review\'s comments takes the same way; cut off with sf serve once the job works, its replay sends them once', TIMEOUT, async () => {
    const first = { turns: [FIRST, PREPARED], reviews: [CLEAN, LAST], iteration: 1 };
    const w = await finished('change-send', 'ready_for_human_review', { first, lastReview: true, turns: [turn('fix'), PREPARED], reviews: [CLEAN, NOTHING] });
    try {
      const at = await atOf(w);
      const { mark, extra } = await killedAfter('state:ready_for_human_review>working');
      await restart(w, extra);
      await act(w.served.dashboard!, `api/jobs/app/${T}/last-review-send`, { iteration: 1, ids: ['C1'], shown_ids: ['C1'] });
      assert.ok(await fired(mark), 'the runner was killed');
      await stop(w.served);
      const [request] = (await readdir(join(w.dir, 'queue'))).filter((name) => name.startsWith('.say-'));
      const { message } = JSON.parse(await readFile(join(w.dir, 'queue', request!), 'utf8')) as { message: string };
      assert.match(message, /Say which reader the greeting is for\./);
      // As an sf serve killed with its runner leaves it: the marker of the Send under way.
      await writeFile(join(w.dir, SENDING_FILE), JSON.stringify({ sha256: noteSha256(message), iteration: 1 }));
      w.served = await serve(w.env);
      await reach(w, 'ready_for_human_review', 2);
      await assertEntry(w, at, false);
      await assertToldOnce(w, 1);
    } finally {
      await stop(w.served);
    }
  });

  test('a frozen workflow without Say transitions takes the same way', TIMEOUT, async () => {
    const w = await finished('change-no-say', 'ready_for_human_review');
    try {
      await stop(w.served);
      await refreeze(w, (workflow) => void (workflow.transitions = (workflow.transitions ?? []).filter((transition) => !isCommandEdge(transition, 'say'))));
      w.served = await serve(w.env);
      const at = await atOf(w);
      await told(w, 'Name the reader.');
      await started(w, 'fix');
      await assertEntry(w, at, true);
      await release(w, 'fix');
      await reach(w, 'ready_for_human_review', 2);
      await assertToldOnce(w, 1);
    } finally {
      await stop(w.served);
    }
  });
});

// main goes on, in a worktree of its own, while the checkout is on the job's branch. change stages it.
async function onMain(w: World, change: (main: string) => Promise<void>): Promise<void> {
  const main = join(w.env.home, 'main');
  git(w.repo, 'worktree', 'add', '-q', main, 'main');
  await change(main);
  git(main, 'commit', '-q', '-m', 'main goes on');
  git(w.repo, 'worktree', 'remove', '--force', main);
}

describe('a change that is refused leaves the job and its run as they were', PARALLEL, () => {
  const refusals: Array<{ code: string; what: string; state: Finished; answer: RegExp; set: (w: World) => Promise<void> }> = [
    { code: 'checkout_moved', what: 'the checkout off the branch', state: 'handed_over', answer: /Your checkout is not on E-1-greet-the-reader/, set: async (w) => void git(w.repo, 'switch', '-q', 'main') },
    { code: 'checkout_busy', what: 'a merge in progress in the checkout', state: 'handed_over', answer: /a merge is in progress in your checkout/, set: (w) => writeFile(join(w.repo, '.git', 'MERGE_HEAD'), git(w.repo, 'rev-parse', 'HEAD')) },
    {
      code: 'checkout_changing', what: 'a file changed as the snapshot is saved', state: 'handed_over', answer: /A file in your checkout changed during Ask for changes/,
      set: async (w) => restart(w, await ownGit(w, `case "$*" in *"update-ref refs/factory/${T}-ask"*) echo changed > '${join(w.repo, 'notes.txt')}';; esac`)),
    },
    { code: 'branch_in_checkout', what: 'the job\'s branch checked out in the checkout', state: 'ready_for_human_review', answer: /the branch E-1-greet-the-reader is checked out in your checkout/, set: async (w) => void git(w.repo, 'checkout', '-q', '--ignore-other-worktrees', BRANCH) },
    { code: 'budget', what: 'the frozen budget below what the run cost', state: 'ready_for_human_review', answer: /Workflow cost limit reached for claude_usd/, set: (w) => refreeze(w, (workflow) => void (workflow.limits.cost_usd = 0.001)) },
  ];
  for (const { code, what, state, answer, set } of refusals) {
    test(`${code}: ${what}`, TIMEOUT, async () => {
      const w = await finished(`refused-${code.replaceAll('_', '-')}`, state);
      try {
        await set(w);
        const job = await readFile(join(w.dir, 'job.json'), 'utf8');
        const { position, counters, context, results } = await checkpointOf(w);
        const said = await say(w, 'Name the reader.');
        assert.equal(said.code, 1, said.stdout + said.stderr);
        assert.match(said.stderr, answer);
        await runnerGone(w);
        assert.equal(await readFile(join(w.dir, 'job.json'), 'utf8'), job);
        const after = await checkpointOf(w);
        assert.deepEqual({ position: after.position, counters: after.counters, context: after.context, results: after.results }, { position, counters, context, results });
        assert.deepEqual([after.continuations ?? {}, after.decisions.pending, after.superseded], [{}, null, undefined]);
        assert.equal((await fakeLog(w.env)).length, 2, 'no turn');
      } finally {
        await stop(w.served);
      }
    });
  }

  const inTheWay: Array<{ what: string; own: string[]; takeback: boolean; set: (w: World) => Promise<void> }> = [
    {
      what: 'a folder where the switch back would write a file main added', own: ['notes/todo.txt', 'notes/deep/my.log'], takeback: true,
      set: async (w) => {
        await onMain(w, async (main) => {
          await writeFile(join(main, 'notes'), 'of main\n');
          git(main, 'add', 'notes');
        });
        await mkdir(join(w.repo, 'notes', 'deep'), { recursive: true });
      },
    },
    {
      what: 'the place of a folder that the branch and main have', own: ['pages.log'], takeback: false,
      set: async (w) => {
        const page = async (root: string): Promise<void> => {
          await mkdir(join(root, 'pages.log'));
          await writeFile(join(root, 'pages.log', 'one.txt'), 'page one\n');
          git(root, 'add', '-f', 'pages.log/one.txt');
        };
        await onMain(w, page);
        await page(w.repo);
        git(w.repo, 'commit', '-q', '-m', 'page one', '--', 'pages.log/one.txt');
        await rm(join(w.repo, 'pages.log'), { recursive: true });
      },
    },
    {
      what: 'the place of a submodule main added', own: ['vendor.log'], takeback: true,
      set: (w) => onMain(w, async (main) => void git(main, 'update-index', '--add', '--cacheinfo', `160000,${git(main, 'rev-parse', 'HEAD').trim()},vendor.log`)),
    },
  ];
  inTheWay.forEach(({ what, own, takeback, set }, index) => {
    test(`handover_refused: ${what} holds ${own.join(' and ')}, which the snapshot leaves out: named, and left there; moved, the message is sent`, TIMEOUT, async () => {
      const w = await finished(`refused-in-the-way-${index}`, 'handed_over');
      try {
        await stop(w.served);
        await set(w);
        for (const file of own) {
          await writeFile(join(w.repo, file), 'mine alone\n');
        }
        // As the hand-over records the one that is not ignored: untracked in the checkout before it.
        const before = await jobOf(w);
        await w.jobs.write({ ...before, handover: { ...before.handover!, untracked: own.filter((file) => file.endsWith('.txt')) } });
        w.served = await serve(w.env);
        const job = await readFile(join(w.dir, 'job.json'), 'utf8');
        for (const refused of [await say(w, 'Name the reader.'), ...(takeback ? [await runCli(w.env, ['takeback', 'app', T])] : [])]) {
          assert.equal(refused.code, 1, refused.stdout + refused.stderr);
          assert.match(refused.stderr, /are in the way: .* The switch back would overwrite them; move them first\./);
          assert.ok(own.every((file) => refused.stderr.includes(file)), refused.stderr);
          await runnerGone(w);
          assert.equal(await readFile(join(w.dir, 'job.json'), 'utf8'), job);
          assert.equal(git(w.repo, 'symbolic-ref', '--short', 'HEAD').trim(), BRANCH);
          assert.deepEqual(await Promise.all(own.map((file) => readFile(join(w.repo, file), 'utf8'))), own.map(() => 'mine alone\n'));
        }
        for (const file of own) {
          await rm(join(w.repo, file));
        }
        await told(w, 'Name the reader.');
        await started(w, 'fix');
        assert.equal(git(w.repo, 'symbolic-ref', '--short', 'HEAD').trim(), 'main');
        await release(w, 'fix');
        await reach(w, 'handed_over', 2);
        assert.equal((await eventsOf(w.env, T)).filter((event) => event.say !== undefined).length, 1, 'one prompt');
      } finally {
        await stop(w.served);
      }
    });
  });

  test('not refused: a submodule that main has at another commit is no file in the way; the switch back leaves its folder alone, and the message is sent', TIMEOUT, async () => {
    const w = await finished('change-submodule', 'handed_over');
    try {
      const lib = join(w.repo, 'lib');
      await mkdir(lib);
      git(lib, 'init', '-q', '-b', 'main');
      for (const name of ['one', 'two']) {
        git(lib, 'commit', '-q', '--allow-empty', '-m', name);
      }
      git(w.repo, 'add', 'lib');
      git(w.repo, 'commit', '-q', '-m', 'lib', '--', 'lib');
      const older = git(lib, 'rev-parse', 'HEAD^').trim();
      await onMain(w, async (main) => void git(main, 'update-index', '--add', '--cacheinfo', `160000,${older},lib`));
      await writeFile(join(lib, 'work.txt'), 'work in lib\n');
      await told(w, 'Name the reader.');
      await started(w, 'fix');
      assert.deepEqual([git(w.repo, 'symbolic-ref', '--short', 'HEAD').trim(), await readFile(join(lib, 'work.txt'), 'utf8')], ['main', 'work in lib\n']);
      await release(w, 'fix');
      // Its folder, at the newer commit, is a change of main's checkout: no hand-over.
      await reach(w, 'ready_for_human_review', 2);
      await assertToldOnce(w, 1);
    } finally {
      await stop(w.served);
    }
  });
});

// The fault preload in kill mode for the sf processes of a run, and its marker.
async function killedAfter(writer: string): Promise<{ extra: Record<string, string>; mark: string }> {
  const mark = join(await mkdtemp(join(tmpdir(), 'sf-kill-')), 'fired');
  const preload = new URL('./support/fault.js', import.meta.url).href;
  return { mark, extra: { NODE_OPTIONS: `--import=${preload}`, SF_TEST_FAULT: writer, SF_TEST_FAULT_MARK: mark, SF_TEST_FAULT_TIMES: '1', SF_TEST_FAULT_MODE: 'kill' } };
}
const fired = async (mark: string): Promise<boolean> => (await readFile(mark, 'utf8').catch(() => '')).split('\n').some((line) => /^\d+$/.test(line));

// A preload that kills the runner once, at the last moment before the checkpoint write that applies the
// entry's decision, whichever of the store's changes makes it: what any write before it left stays.
async function killedBeforeApply(w: World): Promise<{ extra: Record<string, string>; mark: string }> {
  const mark = join(w.env.home, 'unapplied');
  const file = join(w.env.home, 'unapplied.mjs');
  await writeFile(file, `import { appendFileSync, existsSync } from 'node:fs';
import { WorkflowCheckpointStore } from ${JSON.stringify(new URL('../src/workflow-checkpoint.js', import.meta.url).href)};
const { amend, applyDecision } = WorkflowCheckpointStore.prototype;
const staged = (checkpoint) => checkpoint?.decisions.pending?.id.startsWith('command:say:') === true;
const cut = () => {
  if (!existsSync(${JSON.stringify(mark)})) {
    appendFileSync(${JSON.stringify(mark)}, process.pid + '\\n');
    process.kill(process.pid, 'SIGKILL');
  }
};
WorkflowCheckpointStore.prototype.amend = async function (apply) {
  const next = structuredClone(await this.load());
  if (staged(next) && apply(next) && !staged(next)) cut();
  return amend.call(this, apply);
};
WorkflowCheckpointStore.prototype.applyDecision = async function (id) {
  if (staged(await this.load())) cut();
  return applyDecision.call(this, id);
};
`);
  return { mark, extra: { NODE_OPTIONS: `--import=${pathToFileURL(file).href}` } };
}

// sf serve started again carries the message out alone, back to the finished state; a second start of
// sf serve adds nothing to the job's logs.
async function pickedUp(w: World, at: At): Promise<void> {
  w.served = await serve(w.env);
  await reach(w, at.job.state as Finished, 2);
  await assertEntry(w, at, false);
  await assertToldOnce(w, 1);
  assert.equal(begunSince(at.checkpoint, await checkpointOf(w)).filter((step) => step === 'commit').length, 1);
  const logs = async (): Promise<string[]> => [...await Promise.all(['events.jsonl', 'decisions.jsonl', CHECKPOINT_FILE].map((name) => readFile(join(w.dir, name), 'utf8'))), ...await readdir(join(w.dir, 'queue'))];
  const before = await logs();
  await restart(w);
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  assert.deepEqual(await logs(), before, 'a second pickup adds nothing');
}

describe('a change whose runner is killed', PARALLEL, () => {
  interface Cut { what: string; state: Finished; writer: string; left: string; applied: boolean; step?: 'asking' }
  const cuts: Cut[] = [
    { what: 'after it was staged', state: 'ready_for_human_review', writer: 'intent:say', left: 'ready_for_human_review', applied: false },
    { what: 'right before the write that applies its decision', state: 'ready_for_human_review', writer: 'unapplied', left: 'ready_for_human_review', applied: false },
    { what: 'after its decision was applied', state: 'ready_for_human_review', writer: 'apply:say', left: 'ready_for_human_review', applied: true },
    { what: 'after the job\'s first write', state: 'ready_for_human_review', writer: 'write:ready_for_human_review', left: 'ready_for_human_review', applied: true },
    { what: 'after the change to working, before the prompt', state: 'ready_for_human_review', writer: 'state:ready_for_human_review>working', left: 'working', applied: true },
    { what: 'after it was staged', state: 'handed_over', writer: 'intent:say', left: 'handed_over', applied: false },
    { what: 'right after Ask for changes wrote its record', state: 'handed_over', writer: 'write:handed_over', left: 'handed_over', applied: true, step: 'asking' },
    { what: 'after the change to working, before the prompt', state: 'handed_over', writer: 'state:handed_over>working', left: 'working', applied: true },
  ];
  cuts.forEach(({ what, state, writer, left, applied, step }, index) => {
    test(`${state === 'handed_over' ? 'handed over' : 'ready'}, ${what}: sf serve's start delivers it once, unpinned; a second start adds nothing`, TIMEOUT, async () => {
      const w = await finished(`change-kill-${index}`, state, { turns: [turn('fix'), PREPARED] });
      try {
        const at = await atOf(w);
        const { mark, extra } = writer === 'unapplied' ? await killedBeforeApply(w) : await killedAfter(writer);
        await restart(w, extra);
        await say(w, 'Name the reader.');
        assert.ok(await fired(mark), 'the runner was killed');
        await stop(w.served);
        const cut = await checkpointOf(w);
        const job = await jobOf(w);
        const key = `command:say:${at.checkpoint.position.attempt}`;
        assert.deepEqual([job.state, job.handover?.step ?? undefined, cut.decisions.applied.includes(key), cut.decisions.pending?.id], [left, step, applied, applied ? undefined : key]);
        assert.ok(!(await eventsOf(w.env, T)).some((event) => event.say !== undefined), 'no prompt yet');
        if (step === 'asking') {
          // A file changed in the checkout since the snapshot goes to the worktree too.
          await writeFile(join(w.repo, 'late.txt'), 'late\n');
        }
        await pickedUp(w, at);
        assert.equal((await fakeLog(w.env)).length, 4, 'the message\'s turn and the MR text\'s after the first delivery\'s two');
        if (step === 'asking') {
          assert.equal(git(w.repo, 'show', `${(await jobOf(w)).prepared_commit}:late.txt`), 'late\n');
        }
      } finally {
        await stop(w.served);
      }
    });
  });

  const refusedReplays: Array<{ code: string; state: Finished; set: (w: World) => unknown; back: (w: World) => unknown }> = [
    { code: 'checkout_moved', state: 'handed_over', set: (w) => git(w.repo, 'switch', '-q', 'main'), back: (w) => git(w.repo, 'switch', '-q', BRANCH) },
    { code: 'branch_in_checkout', state: 'ready_for_human_review', set: (w) => git(w.repo, 'checkout', '-q', '--ignore-other-worktrees', BRANCH), back: (w) => git(w.repo, 'switch', '-q', 'main') },
  ];
  for (const { code, state, set, back } of refusedReplays) {
    test(`right before its decision is applied, and its replay refused (${code}): the job and the finished delivery's checkpoint are as they were, no entry is left, and a later message takes the way`, TIMEOUT, async () => {
      const w = await finished(`change-kill-refused-${state === 'handed_over' ? 'handed' : 'ready'}`, state);
      try {
        const at = await atOf(w);
        const job = await readFile(join(w.dir, 'job.json'), 'utf8');
        const kept = async (): Promise<unknown> => {
          const { position, counters, context, results, attempts, usage } = await checkpointOf(w);
          return { position, counters, context, results, attempts, usage };
        };
        const was = await kept();
        const { mark, extra } = await killedBeforeApply(w);
        await restart(w, extra);
        await say(w, 'Name the reader.');
        assert.ok(await fired(mark), 'the runner was killed');
        await stop(w.served);
        assert.equal((await checkpointOf(w)).decisions.pending?.id, `command:say:${at.checkpoint.position.attempt}`);
        await set(w);
        w.served = await serve(w.env);
        await until('the refused message to be retired', async () => (await readdir(join(w.dir, 'queue'))).every((name) => name.startsWith('.said-')));
        await runnerGone(w);
        assert.equal(await readFile(join(w.dir, 'job.json'), 'utf8'), job);
        assert.deepEqual(await kept(), was);
        const { continuations, decisions, superseded } = await checkpointOf(w);
        assert.deepEqual([continuations ?? {}, decisions, superseded], [{}, at.checkpoint.decisions, undefined]);
        assert.equal((await fakeLog(w.env)).length, 2, 'no turn');
        await back(w);
        await told(w, 'Name the reader again.');
        await started(w, 'fix');
        await assertEntry(w, at, true);
        await release(w, 'fix');
        await reach(w, state, 2);
      } finally {
        await stop(w.served);
      }
    });
  }

  // The user's work in a handed-over checkout: an edit of the job's file, a new file and, with commit, a
  // commit of their own; each file with its content.
  const userEdits = async (w: World, commit: boolean): Promise<Record<string, string>> => {
    if (commit) {
      await writeFile(join(w.repo, 'mine.txt'), 'committed\n');
      git(w.repo, 'add', 'mine.txt');
      git(w.repo, 'commit', '-q', '-m', 'mine', '--', 'mine.txt');
    }
    await writeFile(join(w.repo, 'README.md'), 'hello edited\n');
    await writeFile(join(w.repo, 'notes.txt'), 'edited\n');
    return { 'README.md': 'hello edited\n', 'notes.txt': 'edited\n', ...(commit ? { 'mine.txt': 'committed\n' } : {}) };
  };
  // A message whose Ask for changes loses its runner once, right after the Git command that the shell
  // pattern matches, or right before it; sf serve stopped then. more: further lines of that git.
  const askCut = async (w: World, pattern: string, when: 'after' | 'before' = 'after', more = ''): Promise<void> => {
    const cut = join(w.env.home, 'cut');
    await restart(w, await ownGit(w, `${more}case "$*" in ${pattern}) if [ ! -e '${cut}' ]; then ${when === 'after' ? '"$real" "$@"; ' : ''}touch '${cut}'; kill -9 $PPID; exit 0; fi;; esac`));
    await say(w, 'Name the reader.');
    assert.ok(await exists(cut), 'the runner was killed');
    await stop(w.served);
    assert.equal((await jobOf(w)).handover?.step, 'asking');
  };
  // sf serve started, then the message sent (sentOnce).
  const carriedOut = async (w: World, at: At, edits: Record<string, string>): Promise<void> => {
    w.served = await serve(w.env);
    await sentOnce(w, at, edits);
  };
  // The message sent once, on the saved edits in the worktree at the base, and the job handed over again
  // with them (the turn itself changes the README).
  const sentOnce = async (w: World, at: At, edits: Record<string, string>): Promise<void> => {
    const worktree = worktreeOf(w.env, T);
    await started(w, 'fix');
    assert.deepEqual(await Promise.all(Object.keys(edits).map((file) => readFile(join(worktree, file), 'utf8'))), Object.values(edits));
    assert.deepEqual([git(worktree, 'rev-parse', 'HEAD').trim(), git(worktree, 'symbolic-ref', '--short', 'HEAD').trim()], [at.job.handover!.base, BRANCH]);
    await release(w, 'fix');
    await reach(w, 'handed_over', 2);
    await assertEntry(w, at, false);
    await assertToldOnce(w, 1);
    assert.equal((await fakeLog(w.env)).length, 4, 'the message\'s turn and the MR text\'s after the first delivery\'s two');
    const { prepared_commit: commit } = await jobOf(w);
    for (const [file, content] of Object.entries(edits).filter(([name]) => name !== 'README.md')) {
      assert.equal(git(w.repo, 'show', `${commit}:${file}`), content);
    }
  };
  const RESET = '*"reset -q --mixed"*';
  // Lines of the test's own git: once armed, the first Git command the shell pattern matches fails, once.
  const failsOnce = (w: World, pattern: string): string => `case "$*" in ${pattern}) if rm '${join(w.env.home, 'armed')}' 2>/dev/null; then echo 'fatal: failed by the test' >&2; exit 128; fi;; esac\n`;
  // A start of sf serve in which that command fails: the job stops, or stays, at ask_interrupted and sends
  // nothing, and the checkout's branch, its files and the saved ref are as they were.
  const stopsForFailedRead = async (w: World, at: At, command: string): Promise<void> => {
    const seen = (): string[] => [git(w.repo, 'symbolic-ref', '--short', 'HEAD'), git(w.repo, 'rev-parse', 'HEAD', `refs/factory/${T}-ask`), git(w.repo, 'status', '--porcelain'), git(w.repo, 'diff')];
    const was = seen();
    await writeFile(join(w.env.home, 'armed'), '');
    const log = await startedOnce(w);
    assert.equal(await exists(join(w.env.home, 'armed')), false, 'the read failed');
    assert.ok(log.includes(`git ${command} failed: fatal: failed by the test`), log);
    await assertInterrupted(w, at);
    assert.deepEqual(seen(), was);
  };
  // One start of sf serve until its pickup's runner ended, and stopped again; what the runner logged.
  const startedOnce = async (w: World): Promise<string> => {
    const log = (): Promise<string> => readFile(join(w.dir, 'runner.log'), 'utf8');
    const [before, { length }] = [await runnersEnded(w), await log()];
    w.served = await serve(w.env);
    await until('the pickup\'s runner to end', async () => (await runnersEnded(w)) > before);
    await stop(w.served);
    return (await log()).slice(length);
  };

  for (const [index, left] of ['as it was left', 'removed since'].entries()) {
    test(`during Ask for changes, right after the worktree was reset to the base below the user's own commit, the worktree ${left}: the commit and the edits reach the one turn`, TIMEOUT, async () => {
      const w = await finished(`change-kill-reset-${index}`, 'handed_over');
      try {
        const at = await atOf(w);
        const edits = await userEdits(w, true);
        await askCut(w, RESET);
        const { base } = at.job.handover!;
        const worktree = worktreeOf(w.env, T);
        assert.deepEqual([git(w.repo, 'rev-parse', BRANCH).trim(), await exists(worktree)], [base, true]);
        assert.notEqual(git(w.repo, 'rev-parse', `refs/factory/${T}-ask^`).trim(), base, 'the user\'s commit under the snapshot');
        if (index > 0) {
          git(w.repo, 'worktree', 'remove', '--force', worktree);
        }
        await carriedOut(w, at, edits);
      } finally {
        await stop(w.served);
      }
    });
  }

  for (const fails of [false, true]) {
    test(`during Ask for changes twice, the second time right after the checkout switched back with a newer snapshot${fails ? ', and the read of the ref that names it fails once: the job stops, and at the next start' : ':'} the file changed between them is in the worktree before the one turn`, TIMEOUT, async () => {
      const w = await finished(`change-kill-twice${fails ? '-unread' : ''}`, 'handed_over');
      try {
        const at = await atOf(w);
        const { mark, extra } = await killedAfter('write:handed_over');
        await restart(w, extra);
        await say(w, 'Name the reader.');
        assert.ok(await fired(mark), 'the runner was killed');
        await stop(w.served);
        const { snapshot } = (await jobOf(w)).handover!;
        await writeFile(join(w.repo, 'late.txt'), 'late\n');
        // The switch back made, the process that asked for it (the runner) is killed.
        const cut = join(w.env.home, 'switched');
        w.env.extra = { ...w.env.extra, ...await ownGit(w, `${failsOnce(w, `*"rev-parse --verify --quiet refs/factory/${T}-ask"`)}case "$*" in *switch*main*) if [ ! -e '${cut}' ]; then "$real" "$@"; touch '${cut}'; kill -9 $PPID; exit 0; fi;; esac`) };
        w.served = await serve(w.env);
        await until('the second cut', () => exists(cut));
        await until('the killed runner to be gone', async () => {
          const taken = await tryLock(lockPath(w.dir));
          if (!('held' in taken)) return false;
          await taken.held.release();
          return true;
        });
        assert.deepEqual([git(w.repo, 'symbolic-ref', '--short', 'HEAD').trim(), (await jobOf(w)).handover?.step, (await jobOf(w)).handover?.snapshot], ['main', 'asking', snapshot]);
        await stop(w.served);
        if (fails) {
          assert.notEqual(git(w.repo, 'rev-parse', `refs/factory/${T}-ask^{tree}`), git(w.repo, 'rev-parse', `${snapshot}^{tree}`), 'the record names an older snapshot');
          await stopsForFailedRead(w, at, 'rev-parse');
        }
        w.served = await serve(w.env);
        await started(w, 'fix');
        assert.equal(await readFile(join(worktreeOf(w.env, T), 'late.txt'), 'utf8'), 'late\n');
        await release(w, 'fix');
        await reach(w, 'handed_over', 2);
        await assertEntry(w, at, false);
        await assertToldOnce(w, 1);
      } finally {
        await stop(w.served);
      }
    });
  }

  // An Ask for changes that Git cannot finish: another process's lock on the checkout's index.
  const locked = async (name: string, turns: unknown[]): Promise<{ w: World; at: At; lock: string }> => {
    const w = await finished(name, 'handed_over', { turns });
    try {
      const at = await atOf(w);
      await writeFile(join(w.repo, 'notes.txt'), 'mine\n');
      const lock = join(w.repo, '.git', 'index.lock');
      await writeFile(lock, '');
      const said = await say(w, 'Keep my notes.');
      assert.equal(said.code, 1, said.stdout + said.stderr);
      assert.match(said.stderr, /Ask for changes failed after your checkout was saved as refs\/factory\/E-1-ask/);
      await runnerGone(w);
      return { w, at, lock };
    } catch (error) {
      await stop(w.served);
      throw error;
    }
  };
  // The job at that stop with its record, its message still owed; nothing sent, no pin.
  const assertInterrupted = async (w: World, at: At): Promise<string> => {
    const job = await jobOf(w);
    assert.deepEqual([job.state, job.error?.code, job.handover?.step, job.workflow_superseded], ['needs_human', 'ask_interrupted', 'asking', undefined]);
    const record: ContinuationRecord = (await checkpointOf(w)).continuations![`command:say:${at.checkpoint.position.attempt}`]!;
    assert.equal(record.continued_at, null);
    assert.ok((await readdir(join(w.dir, 'queue'))).includes(`.say-${record.input!.request_id}.json`));
    assert.equal((await fakeLog(w.env)).length, 2, 'no turn');
    return readFile(join(w.dir, 'job.json'), 'utf8');
  };
  const runnersEnded = async (w: World): Promise<number> => (await readFile(join(w.dir, 'runner.log'), 'utf8')).split(' ended\n').length;

  // Two starts of sf serve that cannot finish the Ask for changes: the job at that stop, whose message has
  // every one of the texts; the checkout's branch and the saved ref as they were.
  const stopsTwice = async (w: World, at: At, texts: string[]): Promise<void> => {
    const refs = (): string[] => [git(w.repo, 'symbolic-ref', '--short', 'HEAD'), git(w.repo, 'rev-parse', 'HEAD', `refs/factory/${T}-ask`)];
    const was = refs();
    for (const start of ['the first start', 'the second start']) {
      await startedOnce(w);
      await assertInterrupted(w, at);
      const { error } = await jobOf(w);
      assert.ok(texts.every((text) => error!.message.includes(text)), error!.message);
      assert.deepEqual(refs(), was, start);
    }
  };
  // A file made in the checkout since: named at the stop and left there; stashed, the message goes on
  // without it, and the stash still holds it.
  const stopsForNewFile = async (w: World, at: At, edits: Record<string, string>): Promise<void> => {
    await writeFile(join(w.repo, 'later.txt'), 'later\n');
    await stopsTwice(w, at, ['later.txt', 'git stash']);
    assert.equal(await readFile(join(w.repo, 'later.txt'), 'utf8'), 'later\n');
    git(w.repo, 'stash', 'push', '-q', '-u');
    await carriedOut(w, at, edits);
    assert.equal(git(w.repo, 'show', 'stash@{0}^3:later.txt'), 'later\n');
  };

  const SWITCH_BACK = '*"switch -q --discard-changes"*';
  const backOnBranch = [
    { at: 'the checkout switched back', pattern: SWITCH_BACK },
    { at: 'the branch moved to the snapshot', pattern: `*"update-ref refs/heads/${BRANCH} "*` },
    { at: 'the worktree was reset (and then removed)', pattern: RESET },
  ];
  for (const [index, { at: when, pattern }] of backOnBranch.entries()) {
    for (const commit of [false, true]) {
      for (const change of [false, true]) {
        test(`during Ask for changes, right after ${when}, ${commit ? 'with' : 'without'} a commit of the user's, and the checkout on the branch again ${change ? 'with a new file: the job stops and names it; stashed, the saved edits reach the one turn' : 'without a further change: the saved edits reach the one turn'}`, TIMEOUT, async () => {
          const w = await finished(`change-back-${index}-${commit ? 'commit' : 'plain'}-${change ? 'file' : 'same'}`, 'handed_over');
          try {
            const at = await atOf(w);
            const edits = await userEdits(w, commit);
            await askCut(w, pattern);
            const worktree = worktreeOf(w.env, T);
            assert.deepEqual([git(w.repo, 'symbolic-ref', '--short', 'HEAD').trim(), await exists(worktree)], ['main', pattern === RESET]);
            if (pattern === RESET) {
              git(w.repo, 'worktree', 'remove', '--force', worktree);
            }
            git(w.repo, 'switch', '-q', BRANCH);
            await (change ? stopsForNewFile(w, at, edits) : carriedOut(w, at, edits));
          } finally {
            await stop(w.served);
          }
        });
      }
    }
  }

  for (const later of ['no further change', 'a new file', 'a new commit'] as const) {
    test(`during Ask for changes, after the saved commit was marked and before the switch back, then ${later}: ${later === 'no further change' ? 'the next start goes on' : 'the job stops and names it; once it is kept elsewhere, the saved edits reach the one turn'}`, TIMEOUT, async () => {
      const w = await finished(`change-marked-${later.split(' ').at(-1)}`, 'handed_over');
      try {
        const at = await atOf(w);
        const edits = await userEdits(w, false);
        await askCut(w, SWITCH_BACK, 'before');
        assert.deepEqual([git(w.repo, 'symbolic-ref', '--short', 'HEAD').trim(), git(w.repo, 'log', '-1', '--format=%s', `refs/factory/${T}-ask`).trim()], [BRANCH, `${T}: your checkout at Ask for changes, given back`]);
        if (later === 'a new file') {
          await stopsForNewFile(w, at, edits);
        } else if (later === 'a new commit') {
          const tip = git(w.repo, 'rev-parse', 'HEAD').trim();
          await writeFile(join(w.repo, 'later.txt'), 'later\n');
          git(w.repo, 'add', 'later.txt');
          git(w.repo, 'commit', '-q', '-m', 'later', '--', 'later.txt');
          const way = `git reset --keep ${tip.slice(0, 12)}`;
          await stopsTwice(w, at, [git(w.repo, 'rev-parse', 'HEAD').slice(0, 12), way]);
          // The way on that the message names.
          git(w.repo, 'branch', 'own');
          git(w.repo, ...way.split(' ').slice(1));
          await carriedOut(w, at, edits);
          assert.equal(git(w.repo, 'show', 'own:later.txt'), 'later\n');
        } else {
          await carriedOut(w, at, edits);
        }
      } finally {
        await stop(w.served);
      }
    });
  }

  // Changes the user makes while the saved commit is marked, after its files were read: no runner is killed.
  const whileMarked: Array<{ what: string; lines: (w: World) => string; named: (w: World) => string[]; keep: (w: World) => void; kept: (w: World) => string }> = [
    {
      what: 'a tracked file is edited', lines: (w) => `echo 'hello later' > '${join(w.repo, 'README.md')}'`, named: () => ['README.md', 'git stash'],
      keep: (w) => void git(w.repo, 'stash', 'push', '-q'), kept: (w) => git(w.repo, 'show', 'stash@{0}:README.md'),
    },
    {
      what: 'a commit is made', lines: (w) => `echo 'hello later' > '${join(w.repo, 'later.txt')}'; "$real" add later.txt; "$real" -c user.name=t -c user.email=t@example.invalid commit -q -m later -- later.txt`,
      named: (w) => [git(w.repo, 'rev-parse', 'HEAD').slice(0, 12), 'git reset --keep'],
      keep: (w) => {
        git(w.repo, 'branch', 'own');
        git(w.repo, 'reset', '-q', '--keep', 'HEAD^');
      },
      kept: (w) => git(w.repo, 'show', 'own:later.txt'),
    },
  ];
  for (const { what, lines, named, keep, kept } of whileMarked) {
    test(`during Ask for changes, ${what} as the saved commit is marked: nothing is switched, the job stops and names it; once it is kept elsewhere, the saved edits reach the one turn`, TIMEOUT, async () => {
      const w = await finished(`change-while-marked-${what.split(' ')[1]}`, 'handed_over');
      try {
        const at = await atOf(w);
        const edits = await userEdits(w, false);
        const once = join(w.env.home, 'once');
        await restart(w, await ownGit(w, `case "$*" in *"update-ref refs/factory/${T}-ask "*) case "$("$real" log -1 --format=%s "\${*##* }")" in *', given back') if [ ! -e '${once}' ]; then touch '${once}'; ${lines(w)}; fi;; esac;; esac`));
        const said = await say(w, 'Name the reader.');
        assert.equal(said.code, 1, said.stdout + said.stderr);
        await runnerGone(w);
        await stop(w.served);
        assert.ok(await exists(once), 'the change was made');
        assert.equal(git(w.repo, 'symbolic-ref', '--short', 'HEAD').trim(), BRANCH);
        await assertInterrupted(w, at);
        await stopsTwice(w, at, named(w));
        keep(w);
        await carriedOut(w, at, edits);
        assert.equal(kept(w), 'hello later\n');
      } finally {
        await stop(w.served);
      }
    });
  }

  test('during Ask for changes, new files edited after the switch back, while the factory removes an earlier one from the checkout, the folder of one replaced by a link to the same file elsewhere: each edited one and the file elsewhere stay and are reported, the others go, and the saved edits reach the one turn', TIMEOUT, async () => {
    const w = await finished('change-while-removed', 'handed_over');
    try {
      const at = await atOf(w);
      const edits = { 'README.md': 'hello edited\n', 'a.txt': 'a\n', 'empty.txt': '', 'locked.txt': 'locked\n', 'notes*.txt': 'notes\n', 'notes-later.txt': 'edited\n', 'pages/one.txt': 'page one\n' };
      const pages = join(w.repo, 'pages');
      const elsewhere = join(w.env.home, 'pages');
      await mkdir(pages);
      for (const [file, content] of Object.entries(edits)) {
        await writeFile(join(w.repo, file), content);
      }
      await symlink('a.txt', join(w.repo, 'link'));
      await symlink('a.txt', join(w.repo, 'link-later'));
      // The user's edits at the moment the first of the files is removed.
      const file = join(w.env.home, 'while-removed.mjs');
      await writeFile(file, `import { chmodSync, promises, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const { rm } = promises;
promises.rm = async (path, options) => {
  if (path === ${JSON.stringify(join(w.repo, 'a.txt'))}) {
    writeFileSync(${JSON.stringify(join(w.repo, 'notes-later.txt'))}, 'later\\n');
    unlinkSync(${JSON.stringify(join(w.repo, 'link-later'))});
    symlinkSync('README.md', ${JSON.stringify(join(w.repo, 'link-later'))});
    chmodSync(${JSON.stringify(join(w.repo, 'locked.txt'))}, 0);
    renameSync(${JSON.stringify(pages)}, ${JSON.stringify(elsewhere)});
    symlinkSync(${JSON.stringify(elsewhere)}, ${JSON.stringify(pages)});
  }
  return rm(path, options);
};
syncBuiltinESMExports();
`);
      await restart(w, { NODE_OPTIONS: `--import=${pathToFileURL(file).href}` });
      await told(w, 'Name the reader.');
      await started(w, 'fix');
      assert.equal(git(w.repo, 'symbolic-ref', '--short', 'HEAD').trim(), 'main');
      assert.deepEqual(git(w.repo, 'ls-files', '-z', '--others', '--exclude-standard').split('\0').filter((path) => path !== ''), ['link-later', 'locked.txt', 'notes-later.txt', 'pages']);
      assert.deepEqual([await readFile(join(w.repo, 'notes-later.txt'), 'utf8'), await readlink(join(w.repo, 'link-later'))], ['later\n', 'README.md']);
      assert.deepEqual([await readlink(pages), await readFile(join(elsewhere, 'one.txt'), 'utf8')], [elsewhere, 'page one\n']);
      assert.ok(JSON.stringify(await eventsOf(w.env, T)).includes('left these files in your checkout, changed after the snapshot: link-later, locked.txt, notes-later.txt, pages/one.txt.'), 'reported');
      const worktree = worktreeOf(w.env, T);
      assert.deepEqual([await readlink(join(worktree, 'link')), await readlink(join(worktree, 'link-later'))], ['a.txt', 'a.txt']);
      // Moved and removed by the user: they would be in the way of the next hand-over.
      await rename(join(w.repo, 'notes-later.txt'), join(w.env.home, 'notes-later.txt'));
      for (const left of ['link-later', 'locked.txt', 'pages']) {
        await rm(join(w.repo, left));
      }
      await sentOnce(w, at, edits);
    } finally {
      await stop(w.served);
    }
  });

  test('during Ask for changes, right after the checkout switched back, then a new folder of the user\'s moved away with a link to it in its place: the link stays and is reported, and the saved edits reach the one turn', TIMEOUT, async () => {
    const w = await finished('change-folder-linked', 'handed_over');
    try {
      const at = await atOf(w);
      const folder = join(w.repo, 'pages');
      await mkdir(folder);
      await writeFile(join(folder, 'one.txt'), 'page one\n');
      await askCut(w, SWITCH_BACK);
      const elsewhere = join(w.env.home, 'pages');
      await rename(folder, elsewhere);
      await symlink(elsewhere, folder);
      w.served = await serve(w.env);
      await started(w, 'fix');
      assert.deepEqual([await readlink(folder), await readFile(join(elsewhere, 'one.txt'), 'utf8')], [elsewhere, 'page one\n']);
      assert.ok(JSON.stringify(await eventsOf(w.env, T)).includes('left these files in your checkout, changed after the snapshot: pages.'), 'reported');
      // Removed by the user: it would be in the way of the next hand-over.
      await rm(folder);
      await sentOnce(w, at, { 'pages/one.txt': 'page one\n' });
    } finally {
      await stop(w.served);
    }
  });

  // A message whose runner is killed right after Ask for changes wrote its record: the switch back is still to come.
  const recordCut = async (w: World): Promise<void> => {
    const { mark, extra } = await killedAfter('write:handed_over');
    await restart(w, extra);
    await say(w, 'Name the reader.');
    assert.ok(await fired(mark), 'the runner was killed');
    await stop(w.served);
    assert.deepEqual([(await jobOf(w)).handover?.step, git(w.repo, 'log', '-1', '--format=%s', `refs/factory/${T}-ask`).trim()], ['asking', `${T}: your checkout at Ask for changes`]);
  };

  test('during Ask for changes, right after its record was written, then a commit of the user\'s on the branch and the checkout on another one: the job stops and names the commit; the checkout on the branch again, the commit and the edits reach the one turn', TIMEOUT, async () => {
    const w = await finished('change-commit-off-branch', 'handed_over');
    try {
      const at = await atOf(w);
      await recordCut(w);
      const edits = await userEdits(w, false);
      git(w.repo, 'add', '-A');
      git(w.repo, 'commit', '-q', '-m', 'mine');
      git(w.repo, 'switch', '-q', 'main');
      await stopsTwice(w, at, [git(w.repo, 'rev-parse', BRANCH).slice(0, 12), `Switch your checkout to ${BRANCH}`]);
      git(w.repo, 'switch', '-q', BRANCH);
      await carriedOut(w, at, edits);
    } finally {
      await stop(w.served);
    }
  });

  test('during Ask for changes, right after its record was written, then a merge that conflicts in the checkout: the job stops and names the merge; aborted, the edits reach the one turn without its conflict markers', TIMEOUT, async () => {
    const w = await finished('change-merge-begun', 'handed_over');
    try {
      const at = await atOf(w);
      await recordCut(w);
      await writeFile(join(w.repo, 'README.md'), 'hello edited\n');
      git(w.repo, 'commit', '-q', '-m', 'mine', '--', 'README.md');
      const side = join(w.env.home, 'side');
      git(w.repo, 'worktree', 'add', '-q', '-b', 'side', side, at.job.handover!.base);
      await writeFile(join(side, 'README.md'), 'hello side\n');
      git(side, 'commit', '-q', '-am', 'side');
      assert.throws(() => git(w.repo, 'merge', '-q', 'side'));
      await stopsTwice(w, at, ['a merge is in progress in your checkout']);
      git(w.repo, 'merge', '--abort');
      await carriedOut(w, at, { 'README.md': 'hello edited\n' });
    } finally {
      await stop(w.served);
    }
  });

  test('an untracked file of the user\'s from before the hand-over, staged since and edited again, is in the worktree before the turn: the switch back removes it from the checkout only once it is saved', TIMEOUT, async () => {
    const w = await finished('change-own-staged', 'handed_over');
    try {
      const at = await atOf(w);
      await stop(w.served);
      // As the hand-over records one: untracked in the checkout before it.
      await writeFile(join(w.repo, 'todo.txt'), 'todo\n');
      await w.jobs.write({ ...at.job, handover: { ...at.job.handover!, untracked: ['todo.txt'] } });
      git(w.repo, 'add', 'todo.txt');
      await writeFile(join(w.repo, 'todo.txt'), 'todo edited\n');
      w.served = await serve(w.env);
      await told(w, 'Keep my list.');
      await sentOnce(w, at, { 'todo.txt': 'todo edited\n' });
    } finally {
      await stop(w.served);
    }
  });

  for (const linked of [false, true]) {
    test(`during Ask for changes, right after the worktree was made${linked ? ' in a folder reached by a symbolic link' : ''}: a file edited in it stops the job, which names both, and the edit stays; the file missing, it is made again and the saved edits reach the one turn`, TIMEOUT, async () => {
      const w = await finished(`change-worktree-edited${linked ? '-linked' : ''}`, 'handed_over');
      try {
        const at = await atOf(w);
        const edits = await userEdits(w, false);
        if (linked) {
          // The folder of the worktrees moved since the hand-over, with a link in its place: Git lists the real path.
          await rename(join(w.env.state, 'worktrees'), join(w.env.home, 'elsewhere'));
          await symlink(join(w.env.home, 'elsewhere'), join(w.env.state, 'worktrees'));
        }
        await askCut(w, '*"worktree add"*');
        const worktree = worktreeOf(w.env, T);
        const file = join(worktree, 'notes.txt');
        await writeFile(file, 'edited in the worktree\n');
        await stopsTwice(w, at, [worktree, 'notes.txt']);
        assert.equal(await readFile(file, 'utf8'), 'edited in the worktree\n');
        await rm(file);
        if (linked) {
          // The next hand-over does not find a worktree behind a link: the job stays ready.
          w.served = await serve(w.env);
          await started(w, 'fix');
          assert.deepEqual(await Promise.all(Object.keys(edits).map((name) => readFile(join(worktree, name), 'utf8'))), Object.values(edits));
          await release(w, 'fix');
          await reach(w, 'ready_for_human_review', 2);
          await assertToldOnce(w, 1);
        } else {
          await carriedOut(w, at, edits);
        }
      } finally {
        await stop(w.served);
      }
    });
  }

  // The one folder that the job's worktree was moved aside to, which runner.log names.
  const movedAside = async (w: World, worktree: string): Promise<string> => {
    const [name, ...more] = (await readdir(dirname(worktree))).filter((each) => each.startsWith(`${T}.left-`));
    assert.ok(name !== undefined && more.length === 0, 'one folder moved aside');
    const aside = join(dirname(worktree), name);
    assert.ok((await readFile(join(w.dir, 'runner.log'), 'utf8')).includes(aside), 'runner.log names it');
    return aside;
  };

  // What the comparison of the worktree's files with the snapshot cannot see, and the file that has it;
  // ready: made so, or checked to be so, after the cut.
  const unseen: Array<{ what: string; file: string; prepare?: Options['prepare']; ready: (w: World) => Promise<void> }> = [
    {
      what: 'a new file in its Task directory that Git does not ignore', file: '.software-factory/mine.txt',
      ready: async (w) => {
        await writeFile(join(w.repo, '.git', 'info', 'exclude'), '');
        assert.throws(() => git(worktreeOf(w.env, T), 'check-ignore', '-q', '.software-factory/mine.txt'), 'not ignored');
      },
    },
    {
      what: 'an edit inside a submodule of main', file: 'lib/lib.txt',
      prepare: async (env, repo) => {
        const config = join(env.home, '.gitconfig');
        await writeFile(config, `${await readFile(config, 'utf8')}[protocol "file"]\n\tallow = always\n`);
        const lib = join(env.home, 'lib');
        git(env.home, 'init', '-q', '-b', 'main', lib);
        await writeFile(join(lib, 'lib.txt'), 'of lib\n');
        git(lib, 'add', '.');
        git(lib, 'commit', '-q', '-m', 'lib');
        git(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'lib');
        git(repo, 'commit', '-q', '-m', 'lib');
      },
      ready: async (w) => assert.equal(await readFile(join(worktreeOf(w.env, T), 'lib', 'lib.txt'), 'utf8'), 'of lib\n', 'the submodule is initialized'),
    },
  ];
  unseen.forEach(({ what, file, prepare, ready }, index) => {
    test(`during Ask for changes, right after the worktree was reset, then a file of the snapshot missing from it and ${what}: it is moved aside whole and made again, the saved edits reach the one turn, and the folder moved aside, which runner.log names, still has it`, TIMEOUT, async () => {
      const w = await finished(`change-aside-${index}`, 'handed_over', { prepare });
      try {
        const at = await atOf(w);
        const edits = await userEdits(w, false);
        await askCut(w, RESET);
        const worktree = worktreeOf(w.env, T);
        await ready(w);
        await rm(join(worktree, 'notes.txt'));
        await mkdir(dirname(join(worktree, file)), { recursive: true });
        await writeFile(join(worktree, file), 'mine alone\n');
        await carriedOut(w, at, edits);
        assert.equal(await readFile(join(await movedAside(w, worktree), file), 'utf8'), 'mine alone\n');
        assert.ok(!git(w.repo, 'worktree', 'list', '--porcelain').includes('.left-'), 'no worktree of Git');
      } finally {
        await stop(w.served);
      }
    });
  });

  test('a file edited in the worktree right after it was made, and the next start\'s list of the worktrees fails once: the job stops and the edit stays; the start after it refuses for the edit; the file missing, the saved edits reach the one turn', TIMEOUT, async () => {
    const w = await finished('change-unread-worktrees', 'handed_over');
    try {
      const at = await atOf(w);
      const edits = await userEdits(w, false);
      await askCut(w, '*"worktree add"*', 'after', failsOnce(w, '*"worktree list --porcelain -z"'));
      const file = join(worktreeOf(w.env, T), 'notes.txt');
      await writeFile(file, 'edited in the worktree\n');
      await stopsForFailedRead(w, at, 'worktree');
      assert.equal(await readFile(file, 'utf8'), 'edited in the worktree\n');
      assert.match(await startedOnce(w), /has changes that are saved nowhere\. Move these files out of it: notes\.txt/);
      await assertInterrupted(w, at);
      assert.equal(await readFile(file, 'utf8'), 'edited in the worktree\n');
      await rm(file);
      await carriedOut(w, at, edits);
    } finally {
      await stop(w.served);
    }
  });

  test('the worktree\'s folder gone right after it was reset, and the next start\'s list of the worktrees fails once: the job stops, nothing is made or moved and no message is sent; the start after it makes the worktree again, and the edits reach the one turn', TIMEOUT, async () => {
    const w = await finished('change-unread-folder-gone', 'handed_over');
    try {
      const at = await atOf(w);
      const edits = await userEdits(w, false);
      await askCut(w, RESET, 'after', failsOnce(w, '*"worktree list --porcelain"*'));
      const worktree = worktreeOf(w.env, T);
      await rm(worktree, { recursive: true });
      const made = (): string[] => [git(w.repo, 'rev-parse', BRANCH), git(w.repo, 'worktree', 'list', '--porcelain')];
      const was = made();
      await stopsForFailedRead(w, at, 'worktree');
      assert.deepEqual([await exists(worktree), made()], [false, was]);
      await carriedOut(w, at, edits);
    } finally {
      await stop(w.served);
    }
  });

  test('the checkout back on the branch with a new edit of a tracked file, and the next start\'s first read of its branch fails once: the job stops and the edit stays; the start after it refuses for the edit; stashed, the saved edits reach the one turn', TIMEOUT, async () => {
    const w = await finished('change-unread-branch', 'handed_over');
    try {
      const at = await atOf(w);
      const edits = await userEdits(w, false);
      await askCut(w, SWITCH_BACK, 'after', failsOnce(w, '*"symbolic-ref -q HEAD"'));
      git(w.repo, 'switch', '-q', BRANCH);
      const file = join(w.repo, 'README.md');
      await writeFile(file, 'hello later\n');
      await stopsForFailedRead(w, at, 'symbolic-ref');
      assert.equal(await readFile(file, 'utf8'), 'hello later\n');
      assert.match(await startedOnce(w), /has changes made after it was saved\. .*: README\.md/);
      await assertInterrupted(w, at);
      assert.equal(await readFile(file, 'utf8'), 'hello later\n');
      git(w.repo, 'stash', 'push', '-q');
      await carriedOut(w, at, edits);
      assert.equal(git(w.repo, 'show', 'stash@{0}:README.md'), 'hello later\n');
    } finally {
      await stop(w.served);
    }
  });

  // The job's worktree as a removal that failed at the hand-over leaves it: detached at the job's commit,
  // its path still the job's. sf serve started again with these variables.
  const leftBehind = async (w: World, at: At, extra: Record<string, string> = {}): Promise<string> => {
    await stop(w.served);
    const worktree = worktreeOf(w.env, T);
    git(w.repo, 'worktree', 'add', '-q', '--detach', worktree, at.job.handover!.saved);
    await w.jobs.write({ ...at.job, worktree });
    await restart(w, extra);
    return worktree;
  };

  for (const fails of [false, true]) {
    test(`a worktree with the job's commit that the hand-over left behind: the first Ask for changes moves it aside and makes it again${fails ? ', also when the prune after the move fails once' : ''}, runner.log names the folder, and the edits reach the one turn`, TIMEOUT, async () => {
      const w = await finished(`change-worktree-left${fails ? '-unpruned' : ''}`, 'handed_over');
      try {
        const at = await atOf(w);
        const edits = await userEdits(w, false);
        const worktree = await leftBehind(w, at, fails ? await ownGit(w, failsOnce(w, '*"worktree prune"*')) : {});
        const armed = join(w.env.home, 'armed');
        if (fails) {
          await writeFile(armed, '');
        }
        await told(w, 'Name the reader.');
        await sentOnce(w, at, edits);
        assert.equal(await exists(armed), false, 'the prune failed');
        assert.equal(await readFile(join(await movedAside(w, worktree), 'README.md'), 'utf8'), 'hello reader\n');
      } finally {
        await stop(w.served);
      }
    });
  }

  test('Take it back with a worktree that the hand-over left behind, and the list of the worktrees fails once: the worktree is made again, and the job is ready with the checkout off the branch', TIMEOUT, async () => {
    const w = await finished('takeback-unread-worktrees', 'handed_over');
    try {
      const at = await atOf(w);
      const worktree = await leftBehind(w, at, await ownGit(w, failsOnce(w, '*"worktree list --porcelain"*')));
      // Gone afterwards: the failed list was the one Take it back reads the worktree by.
      await writeFile(join(worktree, 'left.txt'), 'left\n');
      await writeFile(join(w.env.home, 'armed'), '');
      const taken = await runCli(w.env, ['takeback', 'app', T]);
      assert.equal(taken.code, 0, taken.stdout + taken.stderr);
      assert.deepEqual([await exists(join(w.env.home, 'armed')), await exists(join(worktree, 'left.txt'))], [false, false]);
      const { state, handover, worktree: path, prepared_commit: commit } = await jobOf(w);
      assert.deepEqual([state, handover, path, commit], ['ready_for_human_review', undefined, worktree, at.job.handover!.saved]);
      assert.deepEqual([git(w.repo, 'symbolic-ref', '--short', 'HEAD').trim(), git(worktree, 'symbolic-ref', '--short', 'HEAD').trim(), git(worktree, 'rev-parse', 'HEAD').trim()], ['main', BRANCH, commit]);
    } finally {
      await stop(w.served);
    }
  });

  test('an Ask for changes that cannot be finished stops the job at ask_interrupted and sends nothing, after a restart of sf serve too; once it can be, the next start sends the message', TIMEOUT, async () => {
    const { w, at, lock } = await locked('change-locked', [turn('fix'), PREPARED]);
    try {
      const stopped = await assertInterrupted(w, at);
      const before = await runnersEnded(w);
      await restart(w);
      await until('the pickup\'s runner to end', async () => (await runnersEnded(w)) > before);
      assert.equal(await assertInterrupted(w, at), stopped);
      await rm(lock);
      await stop(w.served);
      await pickedUp(w, at);
      assert.equal(git(w.repo, 'show', `${(await jobOf(w)).prepared_commit}:notes.txt`), 'mine\n');
      assert.deepEqual([(await jobOf(w)).error, (await jobOf(w)).stalled_fixes], [undefined, 0]);
    } finally {
      await stop(w.served);
    }
  });

  test('files the snapshot leaves out, created after the record at paths the switch back would write (one ignored, one of the Task directory): the job stops at ask_interrupted, naming them, and nothing overwrites them; once they are moved the next start sends the message', TIMEOUT, async () => {
    const w = await finished('change-in-the-way', 'handed_over', { turns: [turn('fix'), PREPARED] });
    try {
      const at = await atOf(w);
      // main goes on meanwhile with two files the branch does not have.
      const files = ['secret.env', '.software-factory/E-9.md'];
      await onMain(w, async (main) => {
        await mkdir(join(main, '.software-factory'), { recursive: true });
        for (const file of files) {
          await writeFile(join(main, file), 'of main\n');
        }
        git(main, 'add', '-f', ...files);
      });
      const exclude = join(w.repo, '.git', 'info', 'exclude');
      await mkdir(join(w.repo, '.git', 'info'), { recursive: true });
      await writeFile(exclude, `${await readFile(exclude, 'utf8').catch(() => '')}\nsecret.env\n`);
      await writeFile(join(w.repo, 'notes.txt'), 'mine\n');
      const { mark, extra } = await killedAfter('write:handed_over');
      await restart(w, extra);
      await say(w, 'Keep my notes.');
      assert.ok(await fired(mark), 'the runner was killed');
      await stop(w.served);
      for (const file of files) {
        await writeFile(join(w.repo, file), 'mine alone\n');
      }
      for (const again of [false, true]) {
        await startedOnce(w);
        await assertInterrupted(w, at);
        const { error } = await jobOf(w);
        assert.ok(files.every((file) => error!.message.includes(file)), error!.message);
        assert.equal(git(w.repo, 'symbolic-ref', '--short', 'HEAD').trim(), BRANCH);
        assert.deepEqual(await Promise.all([...files, 'notes.txt'].map((file) => readFile(join(w.repo, file), 'utf8'))), ['mine alone\n', 'mine alone\n', 'mine\n'], again ? 'the second start' : 'the first start');
      }
      // Nor when the read of the branch the switch goes back to fails.
      w.env.extra = { ...w.env.extra, ...await ownGit(w, failsOnce(w, '*"rev-parse --verify --quiet refs/heads/main^{commit}"')) };
      await stopsForFailedRead(w, at, 'rev-parse');
      assert.deepEqual(await Promise.all(files.map((file) => readFile(join(w.repo, file), 'utf8'))), ['mine alone\n', 'mine alone\n']);
      for (const file of files) {
        await rm(join(w.repo, file));
      }
      await pickedUp(w, at);
      assert.equal(git(w.repo, 'show', `${(await jobOf(w)).prepared_commit}:notes.txt`), 'mine\n');
    } finally {
      await stop(w.served);
    }
  });

  test('another message at that stop is refused, the job as it was; once the change can be finished, the first message is sent, and one more goes into its turn while it works', TIMEOUT, async () => {
    const { w, at, lock } = await locked('change-locked-again', [{ ...held('fix'), messagesBeforeResult: 1 }, PREPARED]);
    try {
      const stopped = await assertInterrupted(w, at);
      const refused = await say(w, 'Name the reader.');
      assert.equal(refused.code, 1, refused.stdout + refused.stderr);
      assert.match(refused.stderr, /A command of this job is not carried out yet/);
      await runnerGone(w);
      assert.equal(await assertInterrupted(w, at), stopped);
      await rm(lock);
      const second = await say(w, 'Name the reader too.');
      assert.equal(second.code, 0, second.stdout + second.stderr);
      assert.match(second.stdout, /state: working[\s\S]*queued: false/);
      await started(w, 'fix');
      await release(w, 'fix');
      await waitFor(w.served, T, 'handed_over');
      await runnerGone(w);
      const [first, told, ...others] = (await eventsOf(w.env, T)).filter((event) => event.say !== undefined);
      assert.match(String(first!.prompt), /Keep my notes\./);
      assert.deepEqual([told!.prompt, told!.by, told!.attempt, others], ['Name the reader too.', 'user', first!.attempt, []]);
      assert.equal((await jobOf(w)).workflow_superseded, undefined);
      assert.equal(git(w.repo, 'show', `${(await jobOf(w)).prepared_commit}:notes.txt`), 'mine\n');
    } finally {
      await stop(w.served);
    }
  });
});

describe('a change asked for after a hand-over that did not succeed', PARALLEL, () => {
  test('refused, since the checkout has changes: the message takes the same way from the ready job, and the new iteration is handed over', TIMEOUT, async () => {
    const w = await finished('change-after-refused', 'ready_for_human_review', { extra: { SF_HANDOFF: 'checkout' }, prepare: (_env, repo) => writeFile(join(repo, 'README.md'), 'hello mine\n') });
    try {
      const at = await atOf(w);
      assert.equal(at.job.handoff_skipped?.code, 'checkout_dirty');
      git(w.repo, 'checkout', '--', 'README.md');
      await told(w, 'Name the reader.');
      await started(w, 'fix');
      await assertEntry(w, at, true);
      await release(w, 'fix');
      await reach(w, 'handed_over', 2);
      await assertEntry(w, at, false);
      await assertToldOnce(w, 1);
    } finally {
      await stop(w.served);
    }
  });

  // A job handed over once, its runner killed in the hand-over of its second iteration, right before the
  // checkout moves onto the branch; sf serve stopped then.
  async function handoverCut(name: string): Promise<World> {
    const w = await finished(name, 'handed_over', { turns: [turn('fix'), PREPARED, held('again'), PREPARED], reviews: [CLEAN, CLEAN] });
    try {
      const cut = join(w.env.home, 'cut');
      await restart(w, await ownGit(w, `case "$*" in *"symbolic-ref -m checkout: moving"*) if [ ! -e '${cut}' ]; then touch '${cut}'; kill -9 $PPID; exit 1; fi;; esac`));
      await told(w, 'Name the reader.');
      await until('the hand-over to be cut off', () => exists(cut));
      await stop(w.served);
      assert.deepEqual([(await jobOf(w)).iteration, (await jobOf(w)).handover?.step], [2, 'handing_over']);
      return w;
    } catch (error) {
      await stop(w.served);
      throw error;
    }
  }

  test('cut off, and undone at sf serve\'s start: the job is ready, the message takes the same way, and the new iteration is handed over', TIMEOUT, async () => {
    const w = await handoverCut('change-after-undone');
    try {
      w.served = await serve(w.env);
      await reach(w, 'ready_for_human_review', 2);
      const at = await atOf(w);
      assert.deepEqual([at.job.handoff_skipped?.code, at.checkpoint.attempts[at.checkpoint.position.attempt!]!.disposition], ['handover_interrupted', 'interrupted']);
      await told(w, 'Name the reader again.');
      await started(w, 'again');
      await assertEntry(w, at, true);
      await release(w, 'again');
      await reach(w, 'handed_over', 3);
      await assertEntry(w, at, false);
      await assertToldOnce(w, 2);
    } finally {
      await stop(w.served);
    }
  });

  test('cut off, and not undone, since the user edited the checkout meanwhile: the job stops, a message there goes on, and the edit stays', TIMEOUT, async () => {
    const w = await handoverCut('change-after-edited');
    try {
      await writeFile(join(w.repo, 'notes.txt'), 'mine\n');
      w.served = await serve(w.env);
      await waitFor(w.served, T, 'needs_human', 2);
      await runnerGone(w);
      const { job, checkpoint } = await atOf(w);
      assert.deepEqual([job.error?.code, job.workflow_superseded, checkpoint.superseded, checkpoint.position.stepId, checkpoint.attempts[checkpoint.position.attempt!]!.disposition], ['handover_interrupted', undefined, undefined, 'handover', 'interrupted']);
      await told(w, 'Name the reader again.');
      await release(w, 'again');
      await reach(w, 'handed_over', 3);
      assert.deepEqual([(await jobOf(w)).workflow_superseded, (await checkpointOf(w)).superseded, await readFile(join(w.repo, 'notes.txt'), 'utf8')], [undefined, undefined, 'mine\n']);
      await assertToldOnce(w, 2);
    } finally {
      await stop(w.served);
    }
  });
});

describe('the runs that keep the classic way', PARALLEL, () => {
  test('a classic claim, handed over: Ask for changes, the turn and the next hand-over, no checkpoint', TIMEOUT, async () => {
    const w = await finished('change-classic', 'handed_over', { engine: 'classic' });
    try {
      await writeFile(join(w.repo, 'notes.txt'), 'mine\n');
      await told(w, 'Keep my notes.');
      await started(w, 'fix');
      assert.equal(await readFile(join(worktreeOf(w.env, T), 'notes.txt'), 'utf8'), 'mine\n');
      await release(w, 'fix');
      await reach(w, 'handed_over', 2);
      assert.equal(await exists(join(w.dir, CHECKPOINT_FILE)), false);
    } finally {
      await stop(w.served);
    }
  });

  test('a run an earlier version pinned at a quick fix: a later message leaves the pin and the checkpoint\'s position, and no continuation', TIMEOUT, async () => {
    const w = await finished('change-pinned', 'ready_for_human_review', { turns: [turn('fix'), PREPARED] });
    try {
      const before = await checkpointOf(w);
      const { position } = before;
      await writeFile(join(w.dir, CHECKPOINT_FILE), `${JSON.stringify({ ...before, superseded: 'quick_fix' }, null, 2)}\n`);
      await w.jobs.write({ ...(await jobOf(w)), workflow_superseded: 'quick_fix' });
      await told(w, 'Name the reader.');
      await reach(w, 'ready_for_human_review', 2);
      const after = await checkpointOf(w);
      assert.deepEqual([(await jobOf(w)).workflow_superseded, after.superseded, after.position, after.continuations ?? {}], ['quick_fix', 'quick_fix', position, {}]);
    } finally {
      await stop(w.served);
    }
  });
});
