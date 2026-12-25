// A merge conflict in the automatic landing of a workflow job (src/execution/auto-land-recovery.ts,
// src/execution/workflow-landing-recovery.ts), through the real job runners with the fake Claude and Codex,
// a bare origin and the fake GitHub (support/landing.ts): the conflict is resolved in a turn of the
// recovery's Fix step, the Fix follows it there, and the same pull request lands; that turn killed, held,
// parked, failed or without its session; the runner killed between the merge's commit and the start of the
// Fix's provider, or around the stop of a turn past the budget's cap; a Fix that cannot be kept meanwhile.
// No case pins a run on the workflow engine; a classic run and one pinned earlier recover the classic way.
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { before, describe, test as nodeTest } from 'node:test';
import { pathToFileURL } from 'node:url';
import { landingId } from '../src/execution/auto-land.js';
import type { Job } from '../src/jobs.js';
import type { WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import { assertRules, FAKE, fakeLog, git, newEnv, temp, useFakeBwrap } from './support/harness.js';
import { assertRecovered, capped, checkpointOf, claimApart, dirOf, failOnce, held, inBare, inRepo, jobOf, kill, landingOf, mergesIntoMain, moveMain, MR_TURN, NEEDS_FIX, open, parentsOf, pins, quiet, reach, recordOf, register, release, resumed, started, STARTED, T, turn, withWorld, type World, world, WS } from './support/landing.js';

const TIMEOUT = { timeout: 300_000 };
// The cases, run at the end of the file four at a time: each has its own environment, repository and host.
const cases: Array<[name: string, options: typeof TIMEOUT, run: () => Promise<void>]> = [];
const test = (...entry: (typeof cases)[number]): void => void cases.push(entry);
const UNPINNED = [undefined, undefined];
const RESOLVED = turn('fixed everyone');
const MARKERS = { 'README.md': '<<<<<<< HEAD\nhello world\n=======\nhello from main\n>>>>>>> main\n' };
const CONFLICT = /The factory's merge of origin\/main \([0-9a-f]{40}\) into the pushed branch of L-1 stopped with conflicts in these files:\n- README\.md\n/;

// The landing up to the merge conflict: at its first check (late false), or at the take-back of a retry that failed.
// What the job, its checkpoint and its branch were when it was pushed, and its landing's ID.
async function conflicting(w: World, late = false): Promise<{ id: string; before: { job: Job; checkpoint: WorkflowCheckpointV1; branch: string } }> {
  const moved = (): unknown => moveMain(w, 'README.md', 'hello from main\n');
  if (late) {
    await failOnce(w, () => moveMain(w, 'other.txt', 'other\n'));
    // The runner's own look at the pull request comes after the failed retry and before the take-back.
    w.fake.hold.push({ match: /^GET .*\/pulls\/1$/, run: async () => void moved() });
  } else {
    await reach(w, 'ready_for_human_review', 1);
    await quiet(w);
    w.fake.hold.push({ match: /^POST .*\/pulls$/, run: async () => void moved() });
  }
  const ready = await jobOf(w);
  const checkpoint = await checkpointOf(w);
  await w.land.pass();
  const id = landingId({ workspace: WS, ticket: T, created_at: ready.created_at, iteration: 1, sha: ready.prepared_commit! });
  return { id, before: { job: { ...ready, mr: (await jobOf(w)).mr }, checkpoint, branch: inBare(w, 'rev-parse', ready.branch) } };
}
const mainNow = (w: World): string => git(w.seed, 'rev-parse', 'main').trim();
const fixAttempts = async (w: World): Promise<string[]> => Object.values((await checkpointOf(w)).attempts).filter((attempt) => attempt.stepId === 'fix').map((attempt) => attempt.disposition);

for (const [name, title, late] of [
  ['conflict', 'a merge check that conflicts', false],
  ['takeback', 'a merge conflict during the take-back of a retry that failed', true],
] as const) {
  test(`${title} is resolved in a turn of the recovery's Fix step, in the job's session, then fixed ${late ? 'in a new one' : 'there'}, and the same pull request lands`, TIMEOUT, async () => {
    const w = await world(`landing-${name}`, [turn('world'), MR_TURN, held('fixed everyone'), turn('fixed reader'), MR_TURN], late ? { env: { SF_FIX_SESSION: 'fresh' } } : {});
    await withWorld(w, async () => {
      const { id, before } = await conflicting(w, late);
      await started(w, 'fixed everyone');
      // While the conflict turn runs: the Fix step's attempt, its base not merged yet.
      const job = await jobOf(w);
      const checkpoint = await checkpointOf(w);
      assert.deepEqual([job.state, job.workflow_decision, job.landing_recovery?.fix_parent_sha, await pins(w)], ['working', `landing-fix:${id}`, null, UNPINNED], w.notes.join('\n'));
      assert.deepEqual([checkpoint.position.stepId, await fixAttempts(w)], ['fix', ['active']]);
      await release(w, 'fixed everyone');
      const merge = (await reach(w, 'ready_for_human_review', 2)).landing_recovery!.fix_parent_sha!;
      assert.deepEqual([parentsOf(w, merge), inRepo(w, 'show', `${merge}:README.md`)], [[before.job.prepared_commit, mainNow(w)], 'hello fixed everyone']);
      await assertRecovered(w, id, before, merge, mainNow(w), { fresh: late, conflict: true });
    });
  });
}

test('a runner killed in the conflict turn: the next serve\'s runner gives the same session the conflict whole again, in a new attempt', TIMEOUT, async () => {
  const w = await world('landing-conflict-killed', [turn('world'), MR_TURN, held('cut'), RESOLVED, turn('fixed reader'), MR_TURN]);
  await withWorld(w, async () => {
    const { id, before } = await conflicting(w);
    await started(w, 'cut');
    await kill(w);
    await quiet(w);
    const later = open(w);
    await later.execution.recover();
    const merge = (await reach(later, 'ready_for_human_review', 2)).landing_recovery!.fix_parent_sha!;
    // The killed turn left no log of its own: the third is the conflict turn run again.
    await assertRecovered(later, id, before, merge, mainNow(w), { conflict: true, cut: true });
  });
});

// A serve whose runners load patch before their program: a line over JobStore.prototype's writers that kills the runner.
async function openCut(w: World, patch: string): Promise<World> {
  const file = join(w.env.home, 'cut.mjs');
  await writeFile(file, `import { JobStore } from ${JSON.stringify(new URL('../src/jobs.js', import.meta.url).href)};\nconst proto = JobStore.prototype;\nconst { appendEvent, write } = proto;\nconst kill = () => process.kill(process.pid, 'SIGKILL');\n${patch}\n`);
  return open(w, { NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import ${file}`.trim() });
}

// The runner killed between the merge's commit and the start of the Fix's provider.
const FIX_WRITTEN = `job.state === 'working' && job.landing_recovery?.fix_parent_sha`;
for (const [name, title, patch, fresh, env] of [
  ['merged', 'once the merge is committed and recorded', `proto.appendEvent = async function (w, t, event) { await appendEvent.call(this, w, t, event); if (event.type === 'base_preparation' && event.state === 'done') kill(); };`, false, {}],
  ['added', 'once the Fix is in the Task, not applied to the job', `proto.write = function (job) { if (${FIX_WRITTEN}) kill(); return write.call(this, job); };`, false, {}],
  // Its text is in no session: none is resumed.
  ['applied', 'once the Fix is applied, its prompt not sent', `proto.write = async function (job) { await write.call(this, job); if (${FIX_WRITTEN}) kill(); };`, true, {}],
  ['applied-fresh', 'once a Fix with a session of its own is applied, its prompt not sent', `proto.write = async function (job) { await write.call(this, job); if (${FIX_WRITTEN}) kill(); };`, true, { SF_FIX_SESSION: 'fresh' }],
  // Nothing in the log then divides the conflict turn, whose prompt Claude answered, from the Fix.
  ['applied-unrecorded', 'once the Fix is applied, its prompt not sent and the merge\'s event lost', `proto.appendEvent = async function (w, t, event) { if (event.type === 'base_preparation' && event.state === 'done') throw new Error('no space left'); await appendEvent.call(this, w, t, event); };
proto.write = async function (job) { await write.call(this, job); if (${FIX_WRITTEN}) kill(); };`, true, {}],
  // The conflict turn's prompt is logged in the same step and iteration; the Fix's names its section.
  ['applied-logged', 'once the Fix\'s prompt is logged, its provider not started', `proto.appendEvent = async function (w, t, event) { await appendEvent.call(this, w, t, event); if (typeof event.prompt === 'string' && event.prompt.includes('L-1.md Fix 1')) kill(); };`, true, {}],
] as const) {
  test(`a runner killed after the conflict turn, ${title}: the next serve's runner sends the Fix once, over the same merge, and it lands`, TIMEOUT, async () => {
    const w = await world(`landing-merge-${name}`, [turn('world'), MR_TURN, RESOLVED, turn('fixed reader'), MR_TURN], { env });
    await withWorld(w, async () => {
      const { id, before } = await conflicting(await openCut(w, patch));
      await quiet(w);
      const left = await jobOf(w);
      const merge = git(left.worktree!, 'rev-parse', 'HEAD').trim();
      assert.deepEqual([left.state, left.iteration, left.landing_recovery?.fix_parent_sha], ['working', 1, name.startsWith('applied') ? merge : null]);
      assert.deepEqual([parentsOf(w, merge), (await fakeLog(w.env)).length], [[before.job.prepared_commit, mainNow(w)], 3]);
      const merges = (await readFile(w.jobs.eventsPath(WS, T), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>).filter((event) => event.type === 'base_preparation' && event.method === 'merge');
      assert.deepEqual(merges.map((event) => event.state), name === 'applied-unrecorded' ? ['failed'] : ['failed', 'done']);
      const later = open(w);
      await later.execution.recover();
      assert.equal((await reach(later, 'ready_for_human_review', 2)).landing_recovery!.fix_parent_sha, merge);
      // Applied already, the pickup tells it whole (toldWhole); else it is sent as any Fix.
      assert.match((await fakeLog(w.env))[3]!.prompt, name.startsWith('applied') ? /^<fix_section n="1"/ : /L-1\.md, section "Fix 1"|Fix 1/);
      assert.equal((await readFile(join(w.repo, '.software-factory', `${T}.md`), 'utf8')).match(/^## Fix /gmu)?.length, 1);
      await assertRecovered(later, id, before, merge, mainNow(w), { fresh, conflict: true, cut: true });
    });
  });
}

test('a conflict turn that leaves markers stops the job (mr_conflict) with its branch back on the pushed commit; the user\'s message goes on from there, and the next landing\'s conflict is resolved', TIMEOUT, async () => {
  // The turn edits a file of the branch too that the merge does not touch: given up with the merge.
  const markers = { write: { ...MARKERS, 'kept.txt': 'edited in the turn\n' }, text: 'Report of markers' };
  const w = await world('landing-conflict-failed', [turn('world', { write: { 'README.md': 'hello world\n', 'kept.txt': 'kept\n' } }), MR_TURN, markers, turn('fixed world'), MR_TURN, RESOLVED, turn('fixed reader'), MR_TURN]);
  await withWorld(w, async () => {
    const { before } = await conflicting(w);
    const stopped = await reach(w, 'needs_human', 1);
    await quiet(w);
    const pushed = before.job.prepared_commit!;
    assert.deepEqual([stopped.error?.code, stopped.landing_recovery?.fix_parent_sha, inRepo(w, 'rev-parse', stopped.branch), git(stopped.worktree!, 'status', '--porcelain'), await pins(w)], ['mr_conflict', pushed, pushed, '', UNPINNED]);
    await w.execution.say(WS, T, 'Greet the world, fixed.');
    const again = await reach(w, 'ready_for_human_review', 2);
    await quiet(w);
    assert.deepEqual([parentsOf(w, again.prepared_commit!), await pins(w)], [[pushed], UNPINNED]);
    // The branch goes out again and still conflicts: a recovery of its own.
    await w.land.pass();
    const ready = await reach(w, 'ready_for_human_review', 3);
    await quiet(w);
    assert.deepEqual([ready.landing_recovery?.landing_id, ready.landing_recovery?.pushed_sha, parentsOf(w, ready.landing_recovery!.fix_parent_sha!)], [landingOf(again), again.prepared_commit, [again.prepared_commit, mainNow(w)]], w.notes.join('\n'));
    assert.equal((await checkpointOf(w)).decisions.applied.filter((each) => each.startsWith('landing-fix:')).length, 2);
    assert.deepEqual(await pins(w), UNPINNED);
    mergesIntoMain(w, ready.prepared_commit!);
    await w.land.pass();
    const record = await recordOf(w, landingOf(ready));
    assert.deepEqual([record.status, record.result?.code, w.fake.mrs.map((mr) => [mr.number, mr.state])], ['finished', 'landed', [[1, 'merged']]], w.notes.join('\n'));
  });
});

// The runner killed around the budget's stop: as job.json is about to be written with it, or once it is.
const STOPPED = `job.state === 'needs_human' && job.error?.code === 'workflow_cost_cap'`;
for (const [name, title, patch] of [
  ['shown', '', ''],
  ['due', ', its runner killed as that stop is written', `proto.write = function (job) { if (${STOPPED}) kill(); return write.call(this, job); };`],
  ['cut', ', its runner killed once that stop is written', `proto.write = async function (job) { await write.call(this, job); if (${STOPPED}) kill(); };`],
] as const) {
  test(`a conflict turn that leaves markers and reaches the budget's cap${title}: the budget's stop is shown, the branch back on the pushed commit; a message goes on from there once the budget allows it`, TIMEOUT, async () => {
    const w = await world(`landing-conflict-budget-${name}`, [turn('world'), MR_TURN, held('markers', { write: MARKERS }), turn('fixed world'), MR_TURN]);
    await withWorld(w, async () => {
      const { before } = await conflicting(await openCut(w, patch));
      await started(w, 'markers');
      await capped(w);
      await release(w, 'markers');
      if (name === 'due') {
        await quiet(w);
        assert.equal((await jobOf(w)).state, 'working');
      } else {
        await reach(w, 'needs_human', 1);
        await quiet(w);
      }
      const later = open(w);
      await later.execution.recover();
      const stopped = await reach(later, 'needs_human', 1);
      await quiet(w);
      const pushed = before.job.prepared_commit!;
      assert.deepEqual([stopped.error?.code, stopped.landing_recovery?.fix_parent_sha, inRepo(w, 'rev-parse', stopped.branch), git(stopped.worktree!, 'status', '--porcelain'), await pins(w)], ['workflow_cost_cap', pushed, pushed, '', UNPINNED]);
      await capped(w, 1000);
      await later.execution.say(WS, T, 'Greet the world, fixed.');
      const ready = await reach(later, 'ready_for_human_review', 2);
      assert.deepEqual([parentsOf(w, ready.prepared_commit!), await pins(w)], [[pushed], UNPINNED]);
    });
  });
}

test('a conflict whose Fix cannot be kept, nor what is in its place removed: the branch, the checkpoint, the job and its worktree are back all the same, and the job and the landing say what is not', TIMEOUT, async () => {
  const w = await world('landing-conflict-unkept', [turn('world'), MR_TURN]);
  await withWorld(w, async () => {
    await reach(w, 'ready_for_human_review', 1);
    const file = join(dirOf(w), 'landing-fix.md');
    await mkdir(file);
    const { id, before } = await conflicting(w);
    await quiet(w);
    const record = await recordOf(w, id);
    assert.deepEqual([record.status, record.result?.code, record.steps[STARTED]], ['finished', 'landing_rollback_failed', 1], w.notes.join('\n'));
    const { state, error, worktree, landing_recovery, workflow_decision, branch, prepared_commit } = await jobOf(w);
    assert.deepEqual([state, error?.code, worktree, landing_recovery, workflow_decision, prepared_commit], ['pushed', 'landing_rollback_failed', null, undefined, before.job.workflow_decision, before.job.prepared_commit]);
    assert.match(error!.message, /was not all undone: the file landing-fix\.md could not be removed: [^;]*$/);
    assert.deepEqual([await checkpointOf(w), inRepo(w, 'rev-parse', branch), inRepo(w, 'worktree', 'list', '--porcelain').includes(`refs/heads/${branch}`)], [before.checkpoint, before.job.prepared_commit, false]);
    assert.equal((await fakeLog(w.env)).length, 2);
  });
});

for (const [name, title, options, pin] of [
  ['pinned', 'a run pinned by an earlier quick fix', {}, 'quick_fix'],
  ['classic', 'a classic job', { classic: true }, undefined],
] as const) {
  test(`${title} resolves its conflict the classic way: the merge, the Fix and the recovered commit`, TIMEOUT, async () => {
    const w = await world(`landing-conflict-${name}`, [turn('world'), MR_TURN, RESOLVED, turn('fixed reader'), MR_TURN], options);
    await withWorld(w, async () => {
      const pushed = (await reach(w, 'ready_for_human_review', 1)).prepared_commit;
      await quiet(w);
      if (pin !== undefined) await w.jobs.write({ ...(await jobOf(w)), workflow_superseded: pin });
      w.fake.hold.push({ match: /^POST .*\/pulls$/, run: async () => void moveMain(w, 'README.md', 'hello from main\n') });
      await w.land.pass();
      const ready = await reach(w, 'ready_for_human_review', 2);
      const merge = ready.landing_recovery!.fix_parent_sha!;
      assert.deepEqual([ready.workflow_superseded, ready.fixes, parentsOf(w, merge), parentsOf(w, ready.prepared_commit!)], [pin, 1, [pushed, mainNow(w)], [merge]], w.notes.join('\n'));
      const turns = await fakeLog(w.env);
      assert.deepEqual([turns.length, CONFLICT.test(turns[2]!.prompt)], [5, true]);
      if (pin !== undefined) assert.ok(!(await checkpointOf(w)).decisions.applied.some((each) => each.startsWith('landing-fix:')));
    });
  });
}

// The fake Claude Code whose refused sign-in follows the assistant message Claude Code reports it with.
async function signInClaude(name: string): Promise<string> {
  const path = join(temp, `${name}-claude.mjs`);
  await writeFile(path, `#!/usr/bin/env node
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = (chunk, ...rest) => {
  const line = String(chunk);
  if (line.includes('"type":"result"') && line.includes('"api_error_status":401')) {
    const { session_id } = JSON.parse(line);
    write(JSON.stringify({ type: 'assistant', session_id, uuid: crypto.randomUUID(), parent_tool_use_id: null, error: 'authentication_failed', message: { role: 'assistant', content: [{ type: 'text', text: 'Please sign in.' }] } }) + '\\n');
  }
  return write(chunk, ...rest);
};
await import(${JSON.stringify(pathToFileURL(FAKE).href)});
`, { mode: 0o755 });
  return path;
}

for (const [name, title, cut, stop, resume] of [
  ['sign-in', 'held for the sign-in, then Go on', { loginExpired: {} }, ['needs_human', 'workflow_auth_refresh_required'], (w: World) => w.execution.say(WS, T, 'Go on.')],
  ['limit', 'parked at the usage limit, then Resume', { subtype: 'error_during_execution', errors: ["You've hit your limit · try again in 2 hours"] }, ['waiting_limit', undefined], (w: World) => w.execution.resumePaused(WS, T)],
] as const) {
  test(`a conflict turn ${title}: the merge stays in progress meanwhile, the same session is given the conflict whole again, and it lands`, TIMEOUT, async () => {
    const w = await world(`landing-conflict-${name}`, [turn('world'), MR_TURN, cut, RESOLVED, turn('fixed reader'), MR_TURN], { env: { SF_CLAUDE: await signInClaude(name) } });
    await withWorld(w, async () => {
      const { before } = await conflicting(w);
      const stopped = await reach(w, stop[0], 1);
      await quiet(w);
      assert.deepEqual([stopped.error?.code, stopped.landing_recovery?.fix_parent_sha, git(stopped.worktree!, 'rev-parse', 'MERGE_HEAD').trim(), await pins(w)], [stop[1], null, mainNow(w), UNPINNED]);
      await resume(w);
      const ready = await reach(w, 'ready_for_human_review', 2);
      await quiet(w);
      assert.deepEqual([parentsOf(w, ready.landing_recovery!.fix_parent_sha!), await pins(w)], [[before.job.prepared_commit, mainNow(w)], UNPINNED]);
      const turns = await fakeLog(w.env);
      assert.deepEqual([turns.length, resumed(turns[3]!), CONFLICT.test(turns[3]!.prompt)], [6, turns[0]!.sessionId, true]);
      mergesIntoMain(w, ready.prepared_commit!);
      await w.land.pass();
      assert.deepEqual([(await recordOf(w, landingOf(ready))).result?.code, w.fake.mrs.map((mr) => [mr.number, mr.state])], ['landed', [[1, 'merged']]], w.notes.join('\n'));
    });
  });
}

test('a conflict of a branch pushed by hand while auto_land was off, its session released: a new session is given the conflict and, as its system prompt, the job\'s rules, and the Fix one of its own', TIMEOUT, async () => {
  const w = await world('landing-conflict-released', [turn('world'), MR_TURN, RESOLVED, turn('fixed reader'), MR_TURN], { claim: async (site) => {
    await mkdir(join(site.env.config, 'rules'), { recursive: true });
    await writeFile(join(site.env.config, 'rules', `${WS}.md`), 'Greet politely.\n');
    await claimApart(site, 'schema_version: 1\nextends: classic\n');
  } });
  await withWorld(w, async () => {
    const pushed = await reach(w, 'ready_for_human_review', 1);
    await quiet(w);
    await register(w, NEEDS_FIX, {});
    await w.execution.createMergeRequest(WS, T, { commit: pushed.prepared_commit! });
    await register(w, NEEDS_FIX);
    moveMain(w, 'README.md', 'hello from main\n');
    await w.land.pass();
    const ready = await reach(w, 'ready_for_human_review', 2);
    assert.deepEqual([parentsOf(w, ready.landing_recovery!.fix_parent_sha!), await pins(w)], [[pushed.prepared_commit, mainNow(w)], UNPINNED], w.notes.join('\n'));
    const turns = await fakeLog(w.env);
    const [conflict, fix] = [turns[2]!, turns[3]!];
    assert.deepEqual([turns.length, resumed(conflict), resumed(fix), CONFLICT.test(conflict.prompt)], [5, undefined, undefined, true]);
    // Every turn has the stored rules as its system prompt; the MR text's turns resume the session before them.
    const rules = await readFile(join(dirOf(w), 'rules.md'), 'utf8');
    assert.ok(rules.includes('Greet politely.'), rules);
    turns.forEach((run) => assertRules(run, rules));
    assert.deepEqual([resumed(turns[1]!), resumed(turns[4]!)], [turns[0]!.sessionId, fix.sessionId]);
  });
});

describe('a merge conflict in the landing of a workflow job', { concurrency: 4 }, () => {
  // This process's own home (a Git identity) and settings folder (empty), the same for every case.
  before(async () => {
    const shared = await newEnv('landing-conflict-shared');
    process.env.HOME = shared.home;
    process.env.SF_CONFIG_DIR = shared.config;
    useFakeBwrap();
  });
  cases.forEach((entry) => void nodeTest(...entry));
});
