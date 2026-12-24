// A pushed workflow job whose automatic landing's merge check failed or timed out on its retry
// (src/execution/auto-land-recovery.ts, src/execution/workflow-landing-recovery.ts), through the real
// job runners with the fake Claude and Codex, a bare origin and the fake GitHub (support/landing.ts): the
// job goes back to its frozen Fix step on the workflow engine, to a fast-forward push of the same pull
// request and its landing; a recovery cut off, failing or refused before the job works; its request
// retargeted; its push and landing cut off, never pinned to classic; the session a push keeps for it; and
// the recoveries of a classic run. A merge conflict: workflow-landing-conflict.test.ts.
// The runner's or sf serve's own process is killed at each cut.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFile, chmod, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { before, describe, test as nodeTest } from 'node:test';
import { ownedImplementerSession } from '../src/agent-scratch.js';
import { landingId, type LandingRecord, writeLanding } from '../src/execution/auto-land.js';
import { keepsSession } from '../src/execution/workflow-landing-recovery.js';
import type { Job, JobAction } from '../src/jobs.js';
import { CHECKPOINT_FILE, type WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import { exists, until } from './support/gate.js';
import { fakeLog, git, newEnv, processEnv, reviewScript, runnerPids, useFakeBwrap } from './support/harness.js';
import { AGAIN, archivedJob, assertRecovered, capped, changes, checkpointOf, checkpointText, claimApart, dirOf, failOnce, held, inBare, inRepo, jobOf, kill, landingOf, mergedInBare, mergesIntoMain, moveMain, MR_TURN, NEEDS_FIX, open, parentsOf, PASSES, pins, quiet, reach, recordOf, register, release, restarted, resumed, started, STARTED, T, testsOf, turn, withWorld, world, type World, WS } from './support/landing.js';

const TIMEOUT = { timeout: 300_000 };
// The cases, run at the end of the file four at a time: each has its own environment, repository and
// host, and one after the other they would pass the test runner's time per file.
const cases: Array<[name: string, options: typeof TIMEOUT, run: () => Promise<void>]> = [];
const test = (...entry: (typeof cases)[number]): void => void cases.push(entry);
test('a merge check failed on its retry over a current target: the Fix resumes the original session on the workflow engine, its tests run fresh on a tree that passed before, and the same pull request is updated and lands', TIMEOUT, async () => {
  // The Fix changes nothing: the recovered tree is the first iteration's, whose pass of the same command is not taken over.
  const w = await world('landing-current', [turn('world'), MR_TURN, held('world'), MR_TURN], { command: PASSES });
  await withWorld(w, async () => {
    const id = await failOnce(w, () => register(w, 'false'));
    const before = { job: await jobOf(w), checkpoint: await checkpointOf(w), branch: inBare(w, 'rev-parse', 'L-1-greet-the-reader') };
    await w.land.pass();
    await started(w, 'world');
    const record = await recordOf(w, id);
    assert.deepEqual([record.status, record.retries, record.steps[STARTED]], ['finished', 1, 1], w.notes.join('\n'));
    // The change to working was published as the landing's decision.
    assert.equal((await jobOf(w)).workflow_decision, `landing-fix:${id}`);
    await register(w, PASSES);
    await release(w, 'world');
    await reach(w, 'ready_for_human_review', 2);
    assert.equal((await w.jobs.readMeta(WS, T, 2)).commit_tree, (await w.jobs.readMeta(WS, T, 1)).commit_tree);
    await assertRecovered(w, id, before, before.job.prepared_commit!, git(w.seed, 'rev-parse', 'main').trim());
  });
});

test('a merge check timed out on its retry over a moved target: main is merged in, the Fix goes on top as one commit on the merge, and the same pull request is updated and lands', TIMEOUT, async () => {
  const w = await world('landing-moved', [turn('world'), MR_TURN, turn('fixed reader'), MR_TURN], { command: `${NEEDS_FIX} || sleep 60`, env: { SF_TEST_TIMEOUT_MS: '2000' } });
  await withWorld(w, async () => {
    let main = '';
    const id = await failOnce(w, () => (main = moveMain(w, 'other.txt', 'other\n')));
    const before = { job: await jobOf(w), checkpoint: await checkpointOf(w), branch: inBare(w, 'rev-parse', 'L-1-greet-the-reader') };
    await w.land.pass();
    const record = await recordOf(w, id);
    assert.deepEqual([record.retries, record.steps[STARTED]], [1, 1], w.notes.join('\n'));
    const merge = (await reach(w, 'ready_for_human_review', 2)).landing_recovery!.fix_parent_sha!;
    assert.deepEqual(parentsOf(w, merge), [before.job.prepared_commit, main]);
    await assertRecovered(w, id, before, merge, main);
  });
});

for (const kept of [false, true]) test(`the last review's triage bound, last_review_skill ${kept ? 'still set' : 'removed'} once the first revision is pushed: the recovered iteration ${kept ? 'has a last review and a triage of its own' : 'has neither, the pushed one\'s last review making none due'}, and reaches its commit and lands`, TIMEOUT, async () => {
  const claude = { output: { verdict: 'clean', summary: 'Looks right.', items: [], accepted_sensitive: [] } };
  const last = { output: { summary: 'Nothing to say.', comments: [] } };
  const w = await world(`landing-triage-${kept ? 'kept' : 'removed'}`, AGAIN, { claim: async (site) => {
    const skill = join(site.env.home, 'team-review');
    await mkdir(skill);
    await writeFile(join(skill, 'SKILL.md'), '---\nname: team-review\ndescription: How the team reads a change.\n---\n# Team review\n\nRead every changed line.\n');
    await register(site, NEEDS_FIX, undefined, skill);
    await reviewScript(site.env, kept ? [claude, last, claude, last] : [claude, last, claude]);
    await claimApart(site, ['schema_version: 1', 'extends: classic', 'bindings:', '  decisions:',
      '    comments: {category_handler: last_review_comments, mode: human, rule_version: v1, actions: {select_comments: select_comments, dismiss_comments: dismiss_comments}}', ''].join('\n'));
  } });
  await withWorld(w, async () => {
    let main = '';
    const id = await failOnce(w, async () => {
      main = moveMain(w, 'other.txt', 'other\n');
      if (!kept) await register(w, NEEDS_FIX);
    });
    const before = { job: await jobOf(w), checkpoint: await checkpointOf(w), branch: inBare(w, 'rev-parse', 'L-1-greet-the-reader') };
    const of = (checkpoint: WorkflowCheckpointV1, step: string) => Object.entries(checkpoint.attempts).filter(([, attempt]) => attempt.stepId === step);
    assert.deepEqual(['last_review', 'last_review_triage'].map((step) => [before.checkpoint.results[step]?.status, of(before.checkpoint, step).length]), [['pass', 1], ['pass', 1]]);
    await w.land.pass();
    const merge = (await reach(w, 'ready_for_human_review', 2)).landing_recovery!.fix_parent_sha!;
    const checkpoint = await checkpointOf(w);
    // The first iteration's attempts stay as they were, their bound results with them.
    for (const [attempt, record] of Object.entries(before.checkpoint.attempts)) assert.deepEqual(checkpoint.attempts[attempt], record);
    // The current last review is the recovered iteration's own, or none.
    assert.deepEqual(['last_review', 'last_review_triage'].map((step) => of(checkpoint, step).length), kept ? [2, 2] : [1, 1]);
    const current = checkpoint.results.last_review;
    assert.equal(current === undefined ? undefined : checkpoint.attempts[current.attempt]!.resultRef!.iteration, kept ? 2 : undefined);
    await assertRecovered(w, id, before, merge, main, { reviews: kept ? 4 : 3 });
  });
});

test('a failure the user accepted before the landing gives the recovered iteration no credit: its tests run again', TIMEOUT, async () => {
  const w = await world('landing-waived', [turn('world'), turn('readers'), turn('all readers'), MR_TURN, turn('all readers'), turn('fixed reader'), MR_TURN], { command: 'grep -q fixed README.md' });
  await withWorld(w, async () => {
    await reach(w, 'needs_human', 3);
    await quiet(w);
    await w.execution.acceptGate(WS, T);
    const id = await failOnce(w, () => undefined, 3);
    assert.equal((await testsOf(w, 3)).outcome, 'accepted_failing');
    await w.land.pass();
    assert.equal((await recordOf(w, id)).steps[STARTED], 1, w.notes.join('\n'));
    await until('the tests of the recovered iteration', async () => (await w.jobs.readTests(WS, T, 4)) !== undefined && (await testsOf(w, 4)).outcome !== undefined);
    assert.equal((await testsOf(w, 4)).outcome, 'failed');
    assert.equal((await jobOf(w)).workflow_superseded, undefined);
  });
});

// The job, its checkpoint, the branch's tips and the worktree as they stand.
async function standing(w: World): Promise<unknown> {
  const job = await jobOf(w);
  const { updated_at: _at, ...rest } = job;
  return { job: rest, checkpoint: await checkpointText(w), local: inRepo(w, 'rev-parse', job.branch), remote: inBare(w, 'rev-parse', job.branch), worktree: job.worktree !== null && (await exists(job.worktree)) ? git(job.worktree, 'rev-parse', 'HEAD') + git(job.worktree, 'status', '--porcelain') : null };
}
// The landing as sf serve finds it after a restart before its dispatch was answered: recovering again.
async function redispatch(w: World, id: string): Promise<LandingRecord> {
  await writeLanding(w.env.state, id, { ...(await recordOf(w, id)), status: 'recovering', result: null });
  await w.land.pass();
  await quiet(w);
  return recordOf(w, id);
}

// Loaded in the runner before its program: the process is killed as it writes the job working.
const CUT = `import { JobStore } from ${JSON.stringify(new URL('../src/jobs.js', import.meta.url).href)};
const write = JobStore.prototype.write;
JobStore.prototype.write = function (job) {
  if (job.state === 'working' && job.landing_recovery !== undefined) process.kill(process.pid, 'SIGKILL');
  return write.call(this, job);
};
`;

// The request changed on the host and refreshed on the job (sf mr status).
async function refreshed(w: World, state: 'closed' | 'merged'): Promise<void> {
  w.fake.mrs[0]!.state = state;
  await w.execution.mergeRequestStatus(WS, T);
  assert.equal((await jobOf(w)).mr?.state, state);
}

for (const state of ['open', 'closed', 'merged'] as const) test(`a runner killed after the take-back and the applied decision, the job still pushed, its request ${state === 'open' ? 'open' : `then ${state} and refreshed on the job`}: every later dispatch is refused (workflow_recovery_invalid), the job, its checkpoint, branch and worktree as they were`, TIMEOUT, async () => {
  const w = await world(`landing-takeback-cut-${state}`, [turn('world'), MR_TURN]);
  await withWorld(w, async () => {
    const id = await failOnce(w, () => moveMain(w, 'other.txt', 'other\n'));
    const file = join(w.env.home, 'cut.mjs');
    await writeFile(file, CUT);
    const cut = open(w, { NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import ${file}`.trim() });
    await cut.land.pass();
    await quiet(w);
    const job = await jobOf(w);
    const checkpoint = await checkpointOf(w);
    assert.deepEqual([job.state, job.workflow_superseded, checkpoint.position.stepId, checkpoint.decisions.last?.id], ['pushed', undefined, 'fix', `landing-fix:${id}`], cut.notes.join('\n'));
    assert.equal((await recordOf(w, id)).steps[STARTED], 1);
    // The merge the cut left on the branch, never pushed.
    assert.notEqual(inRepo(w, 'rev-parse', job.branch), inBare(w, 'rev-parse', job.branch));
    if (state !== 'open') await refreshed(w, state);
    const before = await standing(w);
    const refused = await redispatch(open(w), id);
    assert.deepEqual([refused.status, refused.result?.code, refused.steps[STARTED]], ['finished', 'workflow_recovery_invalid', 1]);
    assert.deepEqual(await standing(w), before);
    assert.equal((await fakeLog(w.env)).length, 2);
  });
});

for (const pinned of [false, true]) test(`a recovery not begun yet, its request closed and refreshed on the job (${pinned ? 'pinned to classic' : 'on the workflow engine'}): refused for the request (invalid_state), nothing changed`, TIMEOUT, async () => {
  const w = await world(`landing-closed-${pinned ? 'pinned' : 'workflow'}`, [turn('world'), MR_TURN]);
  await withWorld(w, async () => {
    const id = await failOnce(w, () => moveMain(w, 'other.txt', 'other\n'));
    await refreshed(w, 'closed');
    if (pinned) await w.jobs.write({ ...(await jobOf(w)), workflow_superseded: 'quick_fix' });
    const before = await standing(w);
    const refused = await redispatch(w, id);
    assert.deepEqual([refused.status, refused.result?.code, refused.steps[STARTED]], ['finished', 'invalid_state', undefined], w.notes.join('\n'));
    assert.deepEqual(await standing(w), before);
  });
});

// A failure after the take-back began: once its worktree is checked out (Git refuses the submodules' update),
// before the merge (the base is gone from origin), or after the step was entered (the Fix has no Task file to go
// in). breaks causes it and returns what mends it.
for (const [name, title, code, breaks] of [
  ['attach', 'of the take-back itself, its worktree checked out already,', 'start_failed', async (w: World) => {
    git(w.repo, 'config', 'submodule.fetchJobs', '-1');
    return () => void git(w.repo, 'config', '--unset', 'submodule.fetchJobs');
  }],
  ['base', 'of the base\'s fetch, right after the take-back,', 'base_not_found', async (w: World) => {
    const main = inBare(w, 'rev-parse', 'main');
    // The runner's own look at the pull request comes before the take-back.
    w.fake.hold.push({ match: /^GET .*\/pulls\/1$/, run: async () => void inBare(w, 'update-ref', '-d', 'refs/heads/main') });
    return () => void inBare(w, 'update-ref', 'refs/heads/main', main);
  }],
  ['throw', 'between the applied decision and the working job', 'task_not_found', async (w: World) => {
    const path = join(w.repo, '.software-factory', `${T}.md`);
    const text = await readFile(path);
    await rm(path);
    return () => writeFile(path, text);
  }],
] as Array<[string, string, string, (w: World) => Promise<() => unknown>]>) {
  test(`a failure ${title} puts the branch, the job, its checkpoint and its removed worktree back and releases the landing with its code; a later dispatch is refused`, TIMEOUT, async () => {
    // A worktree with a .gitmodules has its submodules updated once it is checked out.
    const w = await world(`landing-${name}`, [turn('world'), MR_TURN], name !== 'attach' ? {} : {
      claim: async (at) => {
        moveMain(at, '.gitmodules', '# none\n');
        await at.execution.start(WS, T);
      },
    });
    await withWorld(w, async () => {
      const id = await failOnce(w, () => moveMain(w, 'other.txt', 'other\n'));
      const before = await jobOf(w);
      const checkpoint = await checkpointText(w);
      const mend = await breaks(w);
      await w.land.pass();
      await quiet(w);
      const record = await recordOf(w, id);
      assert.deepEqual([record.status, record.result?.code, record.steps[STARTED]], ['finished', code, 1], w.notes.join('\n'));
      const { updated_at: _after, ...after } = await jobOf(w);
      const { updated_at: _before, ...was } = before;
      assert.deepEqual([after, after.worktree], [was, null]);
      assert.deepEqual([inRepo(w, 'rev-parse', before.branch), await exists(worktreeOf(w)), inRepo(w, 'worktree', 'list', '--porcelain').includes(worktreeOf(w))], [before.prepared_commit, false, false]);
      assert.equal(await checkpointText(w), checkpoint);
      await mend();
      const now = await standing(w);
      assert.equal((await redispatch(w, id)).result?.code, 'workflow_recovery_invalid');
      assert.deepEqual(await standing(w), now);
    });
  });
}

// The job's worktree still there after the push: locked, so its removal fails (the job keeps its path).
const worktreeOf = (w: World): string => join(w.env.state, 'worktrees', WS, T);
const keepWorktree = (w: World): void => void git(w.repo, 'worktree', 'lock', worktreeOf(w));

for (const [name, title, text, change] of [
  ['edited', 'with edits of a tracked file', 'edited by hand\n', (worktree: string) => writeFile(join(worktree, 'README.md'), 'edited by hand\n')],
  ['switched', 'switched to another branch', 'hello world\n', (worktree: string) => git(worktree, 'switch', '-q', '-c', 'elsewhere')],
] as Array<[string, string, string, (worktree: string) => unknown]>) {
  test(`a worktree left from the push ${title} refuses the take-back before anything of it: that worktree, the job, its checkpoint and the branch stay as they were`, TIMEOUT, async () => {
    const w = await world(`landing-${name}`, [turn('world'), MR_TURN]);
    await withWorld(w, async () => {
      const id = await failOnce(w, () => moveMain(w, 'other.txt', 'other\n'), 1, () => keepWorktree(w));
      assert.equal((await jobOf(w)).worktree, worktreeOf(w));
      await change(worktreeOf(w));
      const on = git(worktreeOf(w), 'symbolic-ref', 'HEAD');
      const before = await standing(w);
      await w.land.pass();
      await quiet(w);
      const record = await recordOf(w, id);
      assert.deepEqual([record.status, record.result?.code, record.steps[STARTED]], ['finished', 'landing_worktree_changed', undefined], w.notes.join('\n'));
      assert.deepEqual(await standing(w), before);
      assert.deepEqual([git(worktreeOf(w), 'symbolic-ref', 'HEAD'), await readFile(join(worktreeOf(w), 'README.md'), 'utf8')], [on, text]);
    });
  });
}

// Loaded in the runner before its program: done as the take-back's merge is recorded, in the worktree.
const AT_MERGE = (worktree: string, then: string): string => `import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { JobStore } from ${JSON.stringify(new URL('../src/jobs.js', import.meta.url).href)};
const worktree = ${JSON.stringify(worktree)};
const append = JobStore.prototype.appendEvent;
JobStore.prototype.appendEvent = async function (workspace, ticket, record) {
  await append.call(this, workspace, ticket, record);
  if (record.type === 'base_preparation') { ${then} }
};
`;
async function openAtMerge(w: World, then: string): Promise<World> {
  const file = join(w.env.home, 'at-merge.mjs');
  await writeFile(file, AT_MERGE(worktreeOf(w), then));
  return open(w, { NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import ${file}`.trim() });
}

test('a merge Git refuses over files of a worktree left from the push, and an edit made meanwhile: both stay, that worktree detached as it was, the job is pushed as before and the landing ends with the merge\'s code', TIMEOUT, async () => {
  const w = await world('landing-refused', [turn('world'), MR_TURN]);
  await withWorld(w, async () => {
    const id = await failOnce(w, () => moveMain(w, 'other.txt', 'other\n'), 1, () => keepWorktree(w));
    git(worktreeOf(w), 'switch', '-q', '--detach');
    const was = await jobOf(w);
    const checkpoint = await checkpointText(w);
    await writeFile(join(worktreeOf(w), 'other.txt'), 'mine, not committed\n');
    const at = await openAtMerge(w, 'writeFileSync(`${worktree}/README.md`, "edited meanwhile\\n");');
    await at.land.pass();
    await quiet(w);
    const record = await recordOf(w, id);
    assert.deepEqual([record.status, record.result?.code, record.steps[STARTED]], ['finished', 'mr_merge_failed', 1], at.notes.join('\n'));
    assert.deepEqual([await readFile(join(worktreeOf(w), 'other.txt'), 'utf8'), await readFile(join(worktreeOf(w), 'README.md'), 'utf8')], ['mine, not committed\n', 'edited meanwhile\n']);
    const { updated_at: _after, ...after } = await jobOf(w);
    const { updated_at: _before, ...before } = was;
    assert.deepEqual(after, before);
    assert.deepEqual([inRepo(w, 'rev-parse', was.branch), await checkpointText(w)], [was.prepared_commit, checkpoint]);
    assert.deepEqual([git(worktreeOf(w), 'rev-parse', '--symbolic-full-name', 'HEAD').trim(), git(worktreeOf(w), 'rev-parse', 'HEAD').trim()], ['HEAD', was.prepared_commit]);
  });
});

test('an ignored file of a worktree left from the push, its path tracked on the base by now: the merge is refused, the file, that worktree, the job, its checkpoint and the branch stay as they were', TIMEOUT, async () => {
  const w = await world('landing-ignored', [turn('world'), MR_TURN]);
  await withWorld(w, async () => {
    const id = await failOnce(w, () => {
      moveMain(w, 'other.txt', 'other\n');
      moveMain(w, 'settings.local', 'the base\'s\n');
    }, 1, () => keepWorktree(w));
    await appendFile(join(w.repo, '.git', 'info', 'exclude'), '*.local\n');
    await writeFile(join(worktreeOf(w), 'settings.local'), 'mine, ignored\n');
    // Were the merge not refused, the Fix would fail after it: it has no Task file to go in.
    await rm(join(w.repo, '.software-factory', `${T}.md`));
    const before = await standing(w);
    await w.land.pass();
    await quiet(w);
    const record = await recordOf(w, id);
    assert.equal(await readFile(join(worktreeOf(w), 'settings.local'), 'utf8').catch(() => 'gone'), 'mine, ignored\n');
    assert.deepEqual([record.status, record.result?.code, record.steps[STARTED]], ['finished', 'mr_merge_failed', 1], w.notes.join('\n'));
    assert.deepEqual(await standing(w), before);
    assert.equal(git(worktreeOf(w), 'symbolic-ref', '--short', 'HEAD').trim(), (await jobOf(w)).branch);
  });
});

test('a rollback that fails is not taken for one: the landing ends with landing_rollback_failed, and the job, still pushed, says where its branch is', TIMEOUT, async () => {
  const w = await world('landing-stuck', [turn('world'), MR_TURN]);
  await withWorld(w, async () => {
    const id = await failOnce(w, () => moveMain(w, 'other.txt', 'other\n'));
    const was = await jobOf(w);
    const checkpoint = await checkpointText(w);
    await rm(join(w.repo, '.software-factory', `${T}.md`)); // the Fix fails: it has no Task file to go in
    // Another Git holds the worktree's index by then: the reset is refused.
    const at = await openAtMerge(w, 'writeFileSync(`${execFileSync("git", ["rev-parse", "--absolute-git-dir"], { cwd: worktree, encoding: "utf8" }).trim()}/index.lock`, "");');
    await at.land.pass();
    await quiet(w);
    const record = await recordOf(w, id);
    assert.deepEqual([record.status, record.result?.code], ['finished', 'landing_rollback_failed'], at.notes.join('\n'));
    const job = await jobOf(w);
    assert.deepEqual([job.state, job.workflow_superseded, job.worktree, job.error?.code], ['pushed', undefined, worktreeOf(w), 'landing_rollback_failed']);
    assert.match(job.error!.message, new RegExp(`${was.branch} could not be put back on the pushed ${was.prepared_commit}: .*index\\.lock`, 's'));
    assert.notEqual(inRepo(w, 'rev-parse', was.branch), was.prepared_commit);
    assert.deepEqual([inBare(w, 'rev-parse', was.branch), await checkpointText(w)], [was.prepared_commit, checkpoint]);
  });
});

// Work of someone else in the worktree the take-back made, before the Fix fails for want of its Task file.
for (const [name, title, then, why] of [
  ['kept', 'an edit, a new file and an ignored one', 'writeFileSync(`${worktree}/README.md`, "edited meanwhile\\n"); writeFileSync(`${worktree}/notes.txt`, "mine\\n"); writeFileSync(`${worktree}/mine.local`, "mine\\n");',
    /was not all undone: the worktree \S+ could not be put back: it has changes made meanwhile \(README\.md, notes\.txt, mine\.local\), so it was not removed\. Its worktree is \S+\.$/],
  ['committed', 'a commit', 'execFileSync("git", ["-c", "user.name=Me", "-c", "user.email=me@example.invalid", "commit", "-q", "--allow-empty", "-m", "mine"], { cwd: worktree });',
    /was not all undone: the branch \S+ could not be put back on the pushed [0-9a-f]+: the branch has a commit made meanwhile, [0-9a-f]+\. Its worktree is \S+\.$/],
] as const) {
  test(`${title} made meanwhile in the worktree the take-back made: a failure after it keeps that worktree and what is in it, and the job and the landing say so`, TIMEOUT, async () => {
    const w = await world(`landing-meanwhile-${name}`, [turn('world'), MR_TURN]);
    await withWorld(w, async () => {
      const id = await failOnce(w, () => moveMain(w, 'other.txt', 'other\n'));
      const was = await jobOf(w);
      const checkpoint = await checkpointText(w);
      assert.deepEqual([was.worktree, await exists(worktreeOf(w))], [null, false]);
      await appendFile(join(w.repo, '.git', 'info', 'exclude'), '*.local\n');
      await rm(join(w.repo, '.software-factory', `${T}.md`));
      const at = await openAtMerge(w, then);
      await at.land.pass();
      await quiet(w);
      const record = await recordOf(w, id);
      assert.deepEqual([record.status, record.result?.code, record.steps[STARTED]], ['finished', 'landing_rollback_failed', 1], at.notes.join('\n'));
      const job = await jobOf(w);
      assert.deepEqual([job.state, job.error?.code, job.worktree, job.prepared_commit, await checkpointText(w)], ['pushed', 'landing_rollback_failed', worktreeOf(w), was.prepared_commit, checkpoint]);
      assert.match(job.error!.message, why);
      if (name === 'kept') {
        assert.deepEqual(await Promise.all(['README.md', 'notes.txt', 'mine.local'].map((file) => readFile(join(worktreeOf(w), file), 'utf8'))), ['edited meanwhile\n', 'mine\n', 'mine\n']);
        assert.equal(inRepo(w, 'rev-parse', was.branch), was.prepared_commit);
      } else {
        assert.equal(inRepo(w, 'log', '-1', '--format=%s', was.branch), 'mine');
      }
    });
  });
}

for (const [name, title, late] of [
  ['retargeted','before the recovered push: nothing is pushed', false],
  ['retargeted-late', 'as the recovered branch is pushed: the push stands, nothing is merged', true],
] as const) {
  test(`a pull request retargeted ${title}, and none is opened in its place`, TIMEOUT, async () => {
    const w = await world(`landing-${name}`, [turn('world'), MR_TURN, held('fixed reader'), MR_TURN]);
    await withWorld(w, async () => {
      await failOnce(w, () => moveMain(w, 'other.txt', 'other\n'));
      const pushed = (await jobOf(w)).prepared_commit!;
      await w.land.pass();
      await started(w, 'fixed reader');
      const retarget = (): unknown => (w.fake.mrs[0]!.base = 'release');
      if (!late) retarget();
      await release(w, 'fixed reader');
      const ready = await reach(w, 'ready_for_human_review', 2);
      await quiet(w);
      w.fake.requests.length = 0;
      // Late: after the lookup before the push, before the one after it.
      if (late) w.fake.hold.push({ match: /^GET .*\/pulls$/, run: async () => undefined }, { match: /^GET .*\/pulls$/, run: async () => void retarget() });
      await w.land.pass();
      const record = await recordOf(w, landingId({ workspace: WS, ticket: T, created_at: ready.created_at, iteration: 2, sha: ready.prepared_commit! }));
      assert.deepEqual([record.status, record.result?.code], ['finished', 'landing_recovery_mismatch'], w.notes.join('\n'));
      assert.deepEqual([(await jobOf(w)).state, inBare(w, 'rev-parse', ready.branch)], late ? ['pushed', ready.prepared_commit] : ['ready_for_human_review', pushed]);
      assert.deepEqual(w.fake.requests.filter((request) => request.method !== 'GET'), []);
      assert.deepEqual(w.fake.mrs.map((mr) => [mr.number, mr.state]), [[1, 'open']]);
    });
  });
}

// An sf serve of its own process, killed at the cut (sends, check: no cut of its own, the test kills it): its landing's
// pass, or the user's approve. accepted: as the job is written pushed, origin holding the commit; saved: once it is.
// check: while the merge check runs. merged: as the job is written merged, the host having merged; merged-saved: once it is.
type Cut = 'sends' | 'accepted' | 'saved' | 'check' | 'merged' | 'merged-saved';
const SERVE = (cut: Cut, approve?: string): string => {
  const from = (path: string): string => JSON.stringify(new URL(`../src/${path}`, import.meta.url).href);
  return `import { loadConfig } from ${from('config.js')};
import { Execution } from ${from('execution.js')};
import { JobStore } from ${from('jobs.js')};
import { resolveWorkspace } from ${from('registry.js')};
import { runnerLauncher } from ${from('runner.js')};
const { write } = JobStore.prototype;
JobStore.prototype.write = async function (job) {
  const reached = job.state === 'pushed' && (${!cut.startsWith('merged')} || job.mr?.state === 'merged');
  if (${cut === 'accepted' || cut === 'merged'} && reached) process.kill(process.pid, 'SIGKILL');
  await write.call(this, job);
  if (${cut === 'saved' || cut === 'merged-saved'} && reached) process.kill(process.pid, 'SIGKILL');
};
const execution = new Execution(loadConfig(process.env), (name) => resolveWorkspace(name, process.env.SF_CONFIG_DIR), () => undefined, '', { launch: runnerLauncher(process.env) });
${approve !== undefined ? `await execution.approve('${WS}', '${T}', false, { commit: '${approve}' });` : `await execution.autoLand({
  dependencyStates: async (refs) => refs.map((ref) => ({ ...ref, state: 'merged' })), updating: () => false, queueHeld: async () => false, holdIfFree: async () => 'taken', releaseIfOwn: async () => false,
  replaceHoldIfOwn: async () => 'taken', holdReason: async () => null, plannerActivity: async () => undefined, spawnUpdater: () => undefined, updaterAlive: () => true, notify: () => undefined, archiveTask: async () => undefined,
}).pass();`}
`;
};
async function killedServe(w: World, cut: Cut, approve?: string): Promise<void> {
  const file = join(w.env.home, 'serve.mjs');
  await writeFile(file, SERVE(cut, approve));
  const own = processEnv({ ...w.env, extra: { ...w.env.extra, SF_GITHUB_TOKEN: 'github_pat_TEST', SF_GITHUB_API: w.fake.url } });
  const child = spawn(process.execPath, [file], { env: own, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
  // The first lookup of the request comes before the push.
  if (cut === 'sends') w.fake.hold.push({ match: /^GET .*\/pulls$/, run: async () => void child.kill('SIGKILL') });
  const closed = once(child, 'close') as Promise<[number | null, NodeJS.Signals | null]>;
  if (cut === 'check') {
    holdCheck(w);
    await started(w, 'check');
    child.kill('SIGKILL');
    // The command as it was, for the next serve; the cut one ends.
    await register(w, NEEDS_FIX);
    await release(w, 'check');
  }
  assert.equal((await closed)[1], 'SIGKILL', output);
}

// The next merge check's test command waits for the test: it tells it started (check.started), then waits for
// check.go. The command changes at the lookup after the push, the last before the check.
const holdCheck = (w: World): void => void w.fake.hold.push({ match: /^GET .*\/pulls$/, run: async () => undefined }, {
  match: /^GET .*\/pulls$/,
  run: () => register(w, `touch '${join(w.env.home, 'check.started')}'; while [ ! -e '${join(w.env.home, 'check.go')}' ]; do sleep 0.1; done`),
});

// The job recovered on the workflow engine and ready again, main moved meanwhile; what it was pushed as.
async function recovered(w: World): Promise<{ ready: Job; pushed: string }> {
  await failOnce(w, () => moveMain(w, 'other.txt', 'other\n'));
  const pushed = (await jobOf(w)).prepared_commit!;
  await w.land.pass();
  const ready = await reach(w, 'ready_for_human_review', 2);
  await quiet(w);
  assert.equal(ready.workflow_superseded, undefined);
  w.fake.requests.length = 0;
  return { ready, pushed };
}
for (const [name, title, cut, retargeted] of [
  ['before', 'before the recovered push', 'sends', false],
  ['saved', 'once the recovered push is saved', 'saved', false],
  ['check', 'during the merge check of the recovered push', 'check', false],
  ['before-moved', 'before the recovered push, its request retargeted meanwhile', 'sends', true],
  ['saved-moved', 'once the recovered push is saved, its request retargeted as it was pushed', 'saved', true],
] as const) {
  test(`sf serve killed ${title}: the next one ${retargeted ? 'neither merges nor opens another' : 'lands the same request'}, the run on the workflow engine still`, TIMEOUT, async () => {
    const w = await world(`landing-cut-${name}`, AGAIN);
    await withWorld(w, async () => {
      const { ready, pushed } = await recovered(w);
      const retarget = async (): Promise<void> => void (w.fake.mrs[0]!.base = 'release');
      // As it is pushed: after the lookup before the push, before the one after it.
      if (retargeted && cut === 'saved') w.fake.hold.push({ match: /^GET .*\/pulls$/, run: async () => undefined }, { match: /^GET .*\/pulls$/, run: retarget });
      await killedServe(w, cut);
      if (retargeted && cut === 'sends') await retarget();
      const left = await jobOf(w);
      assert.deepEqual([left.state, left.mr?.state, (await recordOf(w, landingOf(ready))).status, await pins(w)], [cut === 'sends' ? 'ready_for_human_review' : 'pushed', 'open', 'pending', [undefined, undefined]]);
      assert.equal(inBare(w, 'rev-parse', ready.branch), cut === 'sends' ? pushed : ready.prepared_commit);
      mergesIntoMain(w, ready.prepared_commit!);
      const later = await restarted(w);
      const record = await recordOf(w, landingOf(ready));
      assert.deepEqual([record.status, record.result?.code], ['finished', retargeted ? 'landing_recovery_mismatch' : 'auto_land_update_off'], later.notes.join('\n'));
      assert.deepEqual(changes(w), retargeted ? [] : ['PUT']);
      assert.deepEqual(w.fake.mrs.map((mr) => [mr.number, mr.state]), [[1, retargeted ? 'open' : 'merged']]);
      if (retargeted) {
        assert.deepEqual([await pins(w), inBare(w, 'rev-parse', ready.branch)], [[undefined, undefined], cut === 'saved' ? ready.prepared_commit : pushed]);
      } else {
        const { job, checkpoint } = await archivedJob(w, record);
        assert.deepEqual([job.workflow_superseded, checkpoint.superseded], [undefined, undefined]);
      }
    });
  });
}

// The results of the recovered iteration's pushes, as files of the job's directory.
const pushResults = async (w: World): Promise<string[]> => {
  const files = (await readdir(dirOf(w))).filter((name) => name.startsWith('job.result-')).map((name) => join(dirOf(w), name));
  const results = await Promise.all(files.map(async (file) => JSON.parse(await readFile(file, 'utf8')) as { step: string; status: string; iteration: number }));
  return files.filter((_file, index) => results[index]!.step === 'push' && results[index]!.status === 'pass' && results[index]!.iteration === 2);
};

// unrecorded: cut off before the push's result was written, so only origin's branch tells of it.
for (const [name, title, byHand, state, again, unrecorded] of [
  ['landing', 'the landing\'s push', false, 'open', 'land', false],
  ['approve', 'the user\'s approve', true, 'open', 'approve', false],
  ['approve-landed', 'the user\'s approve, not recorded', true, 'open', 'land', true],
  ['approve-unrecorded', 'the user\'s approve, not recorded', true, 'open', 'approve', true],
  ['create-unrecorded', 'the user\'s approve, not recorded', true, 'open', 'create', true],
  ['approve-closed', 'the user\'s approve, its request then closed and refreshed on the job', true, 'closed', 'approve', false],
  ['create-merged', 'the user\'s approve, its request then merged and refreshed on the job', true, 'merged', 'create', false],
  ['approve-merged-unrecorded', 'the user\'s approve, not recorded, its request then merged and refreshed on the job', true, 'merged', 'approve', true],
] as const) {
  const next = { land: 'the next landing', approve: 'the next approve', create: 'the next sf mr create' }[again];
  test(`sf serve killed after origin took the recovered commit in ${title}, the job not pushed yet: ${next} ${state === 'open' ? `finds the commit there and ${again === 'land' ? 'lands it' : 'records the push'}` : 'is refused, nothing merged'}, the run on the workflow engine still`, TIMEOUT, async () => {
    const w = await world(`landing-taken-${name}`, AGAIN);
    await withWorld(w, async () => {
      const { ready } = await recovered(w);
      await killedServe(w, 'accepted', byHand ? ready.prepared_commit! : undefined);
      assert.deepEqual([(await jobOf(w)).state, inBare(w, 'rev-parse', ready.branch), await pins(w)], ['ready_for_human_review', ready.prepared_commit, [undefined, undefined]]);
      const sent = await pushResults(w);
      assert.equal(sent.length, 1);
      if (unrecorded) await rm(sent[0]!);
      const later = open(w);
      await later.execution.recover();
      if (state !== 'open') await refreshed(later, state);
      const call = (): Promise<unknown> => (again === 'approve' ? approve(later, ready) : later.execution.createMergeRequest(WS, T, { commit: ready.prepared_commit! }));
      if (again === 'land') {
        mergesIntoMain(w, ready.prepared_commit!);
        await later.land.pass();
        const record = await recordOf(w, landingOf(ready));
        assert.deepEqual([record.status, record.result?.code], ['finished', 'auto_land_update_off'], later.notes.join('\n'));
        const { job, checkpoint } = await archivedJob(w, record);
        assert.deepEqual([job.workflow_superseded, checkpoint.superseded], [undefined, undefined]);
      } else {
        await (state === 'open' ? call() : assert.rejects(call(), { code: 'landing_recovery_mismatch' }));
        const job = await jobOf(w);
        assert.deepEqual([job.state, job.landing_recovery !== undefined, inBare(w, 'rev-parse', ready.branch), await pins(w)], [state === 'open' ? 'pushed' : 'ready_for_human_review', state !== 'open', ready.prepared_commit, [undefined, undefined]]);
      }
      assert.deepEqual([changes(w), w.fake.mrs.map((mr) => [mr.number, mr.state])], [again === 'land' ? ['PUT'] : [], [[1, again === 'land' ? 'merged' : state]]]);
    });
  });
}

// The job's state and pin as origin's branch is next asked for an update; undefined while it was not.
async function jobAtPush(w: World): Promise<() => Promise<unknown[] | undefined>> {
  const seen = join(w.env.home, 'job-at-push');
  const hook = join(w.bare, 'hooks', 'pre-receive');
  await writeFile(hook, `#!/bin/sh\ncat '${join(dirOf(w), 'job.json')}' >> '${seen}'\n`);
  await chmod(hook, 0o755);
  return async () => {
    if (!(await exists(seen))) return undefined;
    const job = JSON.parse(await readFile(seen, 'utf8')) as Job;
    return [job.state, job.workflow_superseded];
  };
}

for (const [name, title, again] of [
  ['land', 'the next landing', 'land'],
  ['approve', 'the next approve', 'approve'],
  ['create', 'the next sf mr create', 'create'],
] as const) {
  test(`sf serve killed after origin took the recovered commit in the user's approve, origin's branch then reset to the commit before it: ${title} pushes it again, the run on the workflow engine still`, TIMEOUT, async () => {
    const w = await world(`landing-rewound-${name}`, AGAIN);
    await withWorld(w, async () => {
      const { ready, pushed } = await recovered(w);
      await killedServe(w, 'accepted', ready.prepared_commit!);
      inBare(w, 'update-ref', `refs/heads/${ready.branch}`, pushed);
      const atPush = await jobAtPush(w);
      const later = open(w);
      await later.execution.recover();
      if (again === 'land') {
        mergesIntoMain(w, ready.prepared_commit!);
        await later.land.pass();
        const record = await recordOf(w, landingOf(ready));
        assert.deepEqual([record.status, record.result?.code], ['finished', 'auto_land_update_off'], later.notes.join('\n'));
        const { job, checkpoint } = await archivedJob(w, record);
        assert.deepEqual([job.workflow_superseded, checkpoint.superseded, changes(w)], [undefined, undefined, ['PUT']]);
      } else {
        await (again === 'approve' ? approve(later, ready) : later.execution.createMergeRequest(WS, T, { commit: ready.prepared_commit! }));
        assert.deepEqual([(await jobOf(w)).state, inBare(w, 'rev-parse', ready.branch), await pins(w), changes(w)], ['pushed', ready.prepared_commit, [undefined, undefined], []]);
      }
      assert.deepEqual(await atPush(), ['ready_for_human_review', undefined]);
      assert.equal(w.fake.mrs.length, 1);
    });
  });
}

test('sf serve killed after the recovered push reached another commit on origin\'s branch: the next landing and the next approve are refused, nothing pushed', TIMEOUT, async () => {
  const w = await world('landing-foreign', AGAIN);
  await withWorld(w, async () => {
    const { ready, pushed } = await recovered(w);
    await killedServe(w, 'accepted', ready.prepared_commit!);
    // Someone else's commit on the branch, over the one that was pushed first.
    const foreign = inBare(w, '-c', 'user.name=Other', '-c', 'user.email=other@example.invalid', 'commit-tree', `${pushed}^{tree}`, '-p', pushed, '-m', 'other');
    inBare(w, 'update-ref', `refs/heads/${ready.branch}`, foreign);
    const later = open(w);
    await later.execution.recover();
    await assert.rejects(approve(later, ready), { code: 'landing_recovery_mismatch' });
    await later.land.pass();
    const record = await recordOf(w, landingOf(ready));
    assert.deepEqual([record.status, record.result?.code, (await jobOf(w)).state, inBare(w, 'rev-parse', ready.branch), await pins(w), changes(w)], ['finished', 'landing_recovery_mismatch', 'ready_for_human_review', foreign, [undefined, undefined], []], later.notes.join('\n'));
  });
});

// A real runner loop of the job in a process of its own that runs nothing but advice (a screenshot judgement
// pending): it holds the job's lock, and a push counts it as settled, until the job is archived.
const ADVISORY = `const [runner, dir] = process.argv.slice(1);
const { runJob } = await import(runner);
await runJob(dir, { apply: async () => undefined, resume: async () => undefined, recover: async () => undefined, stop: async () => undefined, idle: false, advisory: true }, { pollMs: 10 });
`;
async function adviceRuns(w: World): Promise<{ holds: () => Promise<boolean>; ended: Promise<unknown[]> }> {
  const child = spawn(process.execPath, ['--input-type=module', '-e', ADVISORY, new URL('../src/runner.js', import.meta.url).href, dirOf(w)], { stdio: 'ignore' });
  const ended = once(child, 'close');
  const holds = async (): Promise<boolean> => (await runnerPids(dirOf(w))).includes(child.pid!) && (await readFile(join(dirOf(w), 'runner-advisory'), 'utf8').catch(() => '')).startsWith(`${child.pid} `);
  await until('the advisory runner', holds);
  return { holds, ended };
}

for (const [name, title, cut, byHand] of [
  ['sends', 'before the recovered push', 'sends', false],
  ['saved', 'once the recovered push is saved', 'saved', false],
  ['hand', 'after origin took the user\'s approve, origin\'s branch then reset', 'accepted', true],
] as const) {
  test(`sf serve killed ${title}, a runner's screenshot judgement pending across the restart: the next one lands the same request beside it`, TIMEOUT, async () => {
    const w = await world(`landing-advice-${name}`, AGAIN);
    await withWorld(w, async () => {
      const { ready, pushed } = await recovered(w);
      const advice = await adviceRuns(w);
      await killedServe(w, cut, byHand ? ready.prepared_commit! : undefined);
      if (byHand) inBare(w, 'update-ref', `refs/heads/${ready.branch}`, pushed);
      mergesIntoMain(w, ready.prepared_commit!);
      assert.equal(await advice.holds(), true);
      const later = await restarted(w);
      // The archive of the landed job ended the runner.
      await advice.ended;
      const record = await recordOf(w, landingOf(ready));
      assert.deepEqual([record.status, record.result?.code], ['finished', 'auto_land_update_off'], later.notes.join('\n'));
      const { job, checkpoint } = await archivedJob(w, record);
      assert.deepEqual([job.workflow_superseded, checkpoint.superseded, changes(w), w.fake.mrs.map((mr) => [mr.number, mr.state])], [undefined, undefined, ['PUT'], [[1, 'merged']]]);
    });
  });
}

for (const state of ['closed', 'merged'] as const) test(`a recovered push not begun yet, its request ${state} and refreshed on the job: approve and sf mr create are refused, nothing pushed and the run not pinned`, TIMEOUT, async () => {
  const w = await world(`landing-unpushed-${state}`, AGAIN);
  await withWorld(w, async () => {
    const { ready, pushed } = await recovered(w);
    await refreshed(w, state);
    const calls = [() => approve(w, ready), () => w.execution.createMergeRequest(WS, T, { commit: ready.prepared_commit! })];
    for (const call of calls) await assert.rejects(call(), { code: 'landing_recovery_mismatch' });
    assert.deepEqual([(await jobOf(w)).state, inBare(w, 'rev-parse', ready.branch), await pins(w), changes(w)], ['ready_for_human_review', pushed, [undefined, undefined], []]);
  });
});

test('a recovered branch the user pushed, its request retargeted by then: the landing of the pushed job looks it up too, and neither merges nor opens another', TIMEOUT, async () => {
  const w = await world('landing-by-hand', AGAIN);
  await withWorld(w, async () => {
    const { ready } = await recovered(w);
    await approve(w, ready);
    assert.deepEqual([(await jobOf(w)).state, (await jobOf(w)).landing_recovery], ['pushed', undefined]);
    w.fake.mrs[0]!.base = 'release';
    await w.land.pass();
    assert.equal((await recordOf(w, landingOf(ready))).result?.code, 'landing_recovery_mismatch', w.notes.join('\n'));
    assert.deepEqual([changes(w), w.fake.mrs.map((mr) => [mr.number, mr.state]), await pins(w)], [[], [[1, 'open']], [undefined, undefined]]);
  });
});

test('a recovered branch the user pushed, its request retargeted and another opened for it (sf mr create) before the landing claims it: the landing is bound to the recovery\'s request, and does not merge the other', TIMEOUT, async () => {
  const w = await world('landing-replaced', AGAIN);
  await withWorld(w, async () => {
    const { ready } = await recovered(w);
    await approve(w, ready);
    w.fake.mrs[0]!.base = 'release';
    await w.execution.createMergeRequest(WS, T, { commit: ready.prepared_commit! });
    assert.deepEqual([(await jobOf(w)).mr?.number, changes(w)], [2, ['POST']]);
    await w.land.pass();
    const record = await recordOf(w, landingOf(ready));
    assert.deepEqual([record.status, record.result?.code, record.mr], ['finished', 'landing_recovery_mismatch', ready.landing_recovery!.mr], w.notes.join('\n'));
    assert.deepEqual([(await jobOf(w)).state, changes(w), w.fake.mrs.map((mr) => [mr.number, mr.state]), await pins(w)], ['pushed', ['POST'], [[1, 'open'], [2, 'open']], [undefined, undefined]]);
  });
});

test('a recovered revision\'s request retargeted while its merge check runs: the check passes, and no merge is sent', TIMEOUT, async () => {
  const w = await world('landing-check-moved', AGAIN);
  await withWorld(w, async () => {
    const { ready } = await recovered(w);
    holdCheck(w);
    const passing = w.land.pass();
    await started(w, 'check');
    assert.equal((await jobOf(w)).state, 'pushed');
    w.fake.mrs[0]!.base = 'release';
    await release(w, 'check');
    await passing;
    const record = await recordOf(w, landingOf(ready));
    assert.deepEqual([record.status, record.result?.code], ['finished', 'landing_recovery_mismatch'], w.notes.join('\n'));
    const checks = (await readFile(w.jobs.eventsPath(WS, T), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>).filter((event) => event.type === 'merge_checked' && event.iteration === 2);
    assert.deepEqual(checks.map((event) => event.outcome), ['passed']);
    assert.deepEqual([(await jobOf(w)).state, changes(w), w.fake.mrs.map((mr) => [mr.number, mr.state])], ['pushed', [], [[1, 'open']]]);
  });
});

// The request merged on the host by someone else, into base.
const mergedOnHost = (w: World, base: string): void => void Object.assign(w.fake.mrs[0]!, { base, state: 'merged', merge_commit: 'a'.repeat(40), merged_at: new Date().toISOString() });
// The recovered landing as it ended: landed, its request the host's merged one; or refused, the job still pushed.
async function assertEnd(w: World, ready: Job, landed: boolean, sent: string[], code = 'landing_recovery_mismatch'): Promise<void> {
  const record = await recordOf(w, landingOf(ready));
  assert.deepEqual([record.status, record.result?.code, changes(w), w.fake.mrs.length], ['finished', landed ? 'auto_land_update_off' : code, sent, 1], w.notes.join('\n'));
  if (landed) {
    const { job, events } = await archivedJob(w, record);
    assert.deepEqual([job.mr?.state, job.mr?.merge_commit, record.merge_commit], ['merged', 'a'.repeat(40), 'a'.repeat(40)]);
    assert.equal(events.filter((event) => event.type === 'merged_on_target').length, 1);
  } else {
    assert.deepEqual([(await jobOf(w)).state, record.archive_dir], ['pushed', null]);
    assert.ok(!(await readFile(w.jobs.eventsPath(WS, T), 'utf8')).includes('"type":"merged_on_target"'));
  }
}

for (const [name, title, base, held, landed] of [
  ['elsewhere', 'into another base, whose own holds the commit', 'release', true, false],
  ['absent', 'into its base, which does not hold the commit', 'main', false, false],
  ['landed', 'into its base, which holds the commit', 'main', true, true],
] as const) {
  test(`a recovered request merged ${title}, and refreshed on the job while its check's retry waits: ${landed ? 'it lands, no merge sent' : 'not taken as landed'}`, TIMEOUT, async () => {
    const w = await world(`landing-refreshed-${name}`, AGAIN);
    await withWorld(w, async () => {
      const { ready } = await recovered(w);
      // The command changes at the lookup after the push, the last before the check, which then fails.
      w.fake.hold.push({ match: /^GET .*\/pulls$/, run: async () => undefined }, { match: /^GET .*\/pulls$/, run: () => register(w, 'false') });
      await w.land.pass();
      assert.equal((await recordOf(w, landingOf(ready))).status, 'retry_wait', w.notes.join('\n'));
      mergedOnHost(w, base);
      if (held) mergedInBare(w, ready.prepared_commit!);
      await w.execution.mergeRequestStatus(WS, T);
      assert.equal((await jobOf(w)).mr?.state, 'merged');
      await w.land.pass();
      await assertEnd(w, ready, landed, []);
      if (!landed) assert.deepEqual(await pins(w), [undefined, undefined]);
    });
  });
}

test('sf serve killed once the recovered push is saved, its request then merged into another base and refreshed on the job: the next one does not take it as landed, the run on the workflow engine still', TIMEOUT, async () => {
  const w = await world('landing-refreshed-cut', AGAIN);
  await withWorld(w, async () => {
    const { ready } = await recovered(w);
    await killedServe(w, 'saved');
    mergedOnHost(w, 'release');
    mergedInBare(w, ready.prepared_commit!);
    await w.execution.mergeRequestStatus(WS, T);
    assert.equal((await jobOf(w)).mr?.state, 'merged');
    await restarted(w);
    await assertEnd(w, ready, false, []);
    assert.deepEqual(await pins(w), [undefined, undefined]);
  });
});

// What becomes of the request once its check passed (the lookup right before the merge), the base holding the
// commit by then whatever became of it.
for (const [name, title, change, landed, sent, code] of [
  ['closed', 'closed', (w: World) => (w.fake.mrs[0]!.state = 'closed'), false, []],
  ['retargeted', 'retargeted', (w: World) => (w.fake.mrs[0]!.base = 'release'), false, []],
  ['elsewhere', 'merged into another base', (w: World) => mergedOnHost(w, 'release'), false, []],
  ['merged', 'merged into its base by someone else', (w: World) => mergedOnHost(w, 'main'), true, []],
  ['refused', 'still open and its merge refused', (w: World) => w.fake.fail.push({ match: /^PUT /, status: 405, body: { message: 'no' } }), false, ['PUT'], 'mr_not_mergeable'],
  ['unanswered', 'merged by a request whose answer is lost', (w: World) => {
    w.fake.hold.push({ match: /^PUT /, run: async () => mergedOnHost(w, 'main') });
    w.fake.fail.push({ match: /^PUT /, status: 502, body: {} });
  }, true, ['PUT']],
  // After the last lookup: the host answers that merge with a success, which names no base.
  ['sent', 'retargeted right as its merge is sent, which succeeds into the other base,', (w: World) => w.fake.hold.push({ match: /^PUT /, run: async () => void (w.fake.mrs[0]!.base = 'release') }), false, ['PUT']],
] as Array<[string, string, (w: World) => unknown, boolean, string[], string?]>) {
  test(`a recovered request ${title} as its merge check passes, the base holding the commit: ${landed ? 'it lands' : 'the base alone is no landing'}`, TIMEOUT, async () => {
    const w = await world(`landing-passed-${name}`, AGAIN);
    await withWorld(w, async () => {
      const { ready } = await recovered(w);
      const pass = async (): Promise<void> => undefined;
      // The lookups before the push and after it, then the one after the check.
      w.fake.hold.push({ match: /^GET .*\/pulls$/, run: pass }, { match: /^GET .*\/pulls$/, run: pass }, {
        match: /^GET .*\/pulls$/, run: async () => {
          mergedInBare(w, ready.prepared_commit!);
          change(w);
        },
      });
      await w.land.pass();
      assert.equal(inBare(w, 'merge-base', '--is-ancestor', ready.prepared_commit!, 'main'), '');
      const checks = (await readFile(landed ? join(w.env.state, (await recordOf(w, landingOf(ready))).archive_dir!, 'events.jsonl') : w.jobs.eventsPath(WS, T), 'utf8')).trim().split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>).filter((event) => event.type === 'merge_checked' && event.iteration === 2);
      assert.deepEqual(checks.map((event) => event.outcome), ['passed']);
      await assertEnd(w, ready, landed, sent, code);
    });
  });
}

test('a recovered request merged by its own landing, the base not holding the commit: not taken as landed', TIMEOUT, async () => {
  const w = await world('landing-sent-absent', AGAIN);
  await withWorld(w, async () => {
    const { ready } = await recovered(w);
    await w.land.pass();
    assert.equal(w.fake.mrs[0]!.state, 'merged');
    await assertEnd(w, ready, false, ['PUT']);
  });
});

for (const [name, title, cut] of [
  ['merged', 'after the host merged the recovered request, the job still open', 'merged'],
  ['merged-saved', 'once the merged job is saved, its landing still pending', 'merged-saved'],
] as const) {
  test(`sf serve killed ${title}: the next one marks the landing once and archives it, no second merge sent, the run on the workflow engine still`, TIMEOUT, async () => {
    const w = await world(`landing-cut-${name}`, AGAIN);
    await withWorld(w, async () => {
      const { ready } = await recovered(w);
      await killedServe(w, cut);
      const left = await jobOf(w);
      assert.deepEqual([left.state, left.mr?.state, w.fake.mrs[0]!.state, (await recordOf(w, landingOf(ready))).status, await pins(w)], ['pushed', cut === 'merged' ? 'open' : 'merged', 'merged', 'pending', [undefined, undefined]]);
      mergedInBare(w, ready.prepared_commit!);
      const later = await restarted(w);
      const record = await recordOf(w, landingOf(ready));
      assert.deepEqual([record.status, record.result?.code], ['finished', 'auto_land_update_off'], later.notes.join('\n'));
      const { job, checkpoint, events } = await archivedJob(w, record);
      assert.deepEqual([job.workflow_superseded, checkpoint.superseded, job.mr?.state, job.mr?.merge_commit], [undefined, undefined, 'merged', w.fake.mrs[0]!.merge_commit]);
      assert.equal(events.filter((event) => event.type === 'merged_on_target').length, 1);
      assert.deepEqual([changes(w), w.fake.mrs.length], [['PUT'], 1]);
    });
  });
}

for (const [name, title, change] of [
  ['absent', 'whose base does not hold the commit', () => undefined],
  ['elsewhere', 'merged into another base', (w: World) => (w.fake.mrs[0]!.base = 'release')],
  ['closed', 'closed instead', (w: World) => (w.fake.mrs[0]!.state = 'closed')],
] as const) {
  test(`a recovered request ${title} after sf serve was killed in its merge is not taken as landed: the job stays pushed, on the workflow engine`, TIMEOUT, async () => {
    const w = await world(`landing-merged-${name}`, AGAIN);
    await withWorld(w, async () => {
      const { ready } = await recovered(w);
      await killedServe(w, 'merged');
      change(w);
      const later = await restarted(w);
      const record = await recordOf(w, landingOf(ready));
      assert.deepEqual([record.status, record.result?.code, record.archive_dir], ['finished', 'landing_recovery_mismatch', null], later.notes.join('\n'));
      assert.deepEqual([(await jobOf(w)).state, (await jobOf(w)).mr?.state, await pins(w)], ['pushed', 'open', [undefined, undefined]]);
      assert.deepEqual([changes(w), w.fake.mrs.length], [['PUT'], 1]);
    });
  });
}

for (const cut of ['sends', 'saved'] as const) {
  test(`auto_land turned off after sf serve was killed ${cut === 'sends' ? 'before the recovered push' : 'once the recovered push is saved'}: the next one leaves the job to the user, on the workflow engine`, TIMEOUT, async () => {
    const w = await world(`landing-off-${cut}`, AGAIN);
    await withWorld(w, async () => {
      const { ready } = await recovered(w);
      await killedServe(w, cut);
      const left = await jobOf(w);
      await register(w, NEEDS_FIX, {});
      const later = await restarted(w);
      const record = await recordOf(w, landingOf(ready));
      assert.deepEqual([record.status, record.result?.code], ['finished', 'auto_land_off'], later.notes.join('\n'));
      assert.deepEqual([(await jobOf(w)).state, await pins(w), changes(w)], [left.state, [undefined, undefined], []]);
    });
  });
}

const owned = async (w: World): Promise<string | undefined> => ownedImplementerSession(dirOf(w), await jobOf(w));
const approve = (w: World, ready: Job): Promise<unknown> => w.execution.approve(WS, T, false, { commit: ready.prepared_commit! });

test('a branch approved without a pull request keeps its session: the landing opens the request, and the failed retry goes back to the Fix in the same session on the workflow engine', TIMEOUT, async () => {
  const w = await world('landing-approved', [turn('world'), MR_TURN, turn('fixed reader'), MR_TURN]);
  await withWorld(w, async () => {
    let main = '';
    const id = await failOnce(w, () => (main = moveMain(w, 'other.txt', 'other\n')), 1, async (ready) => {
      await approve(w, ready);
      const job = await jobOf(w);
      assert.deepEqual([job.state, job.mr, await owned(w)], ['pushed', null, job.session_id]);
    });
    const before = { job: await jobOf(w), checkpoint: await checkpointOf(w), branch: inBare(w, 'rev-parse', 'L-1-greet-the-reader') };
    await w.land.pass();
    const merge = (await reach(w, 'ready_for_human_review', 2)).landing_recovery!.fix_parent_sha!;
    await assertRecovered(w, id, before, merge, main);
  });
});

for (const [name, title, landing] of [
  ['product', 'a product workspace, which cannot land by itself', { product: true }],
  ['off', 'a workspace with auto_land off', {}],
] as const) {
  test(`a workflow push in ${title} releases the run's scratch, its request opened or not`, TIMEOUT, async () => {
    for (const request of [false, true]) {
      const w = await world(`landing-${name}-${request ? 'request' : 'push'}`, [turn('world'), MR_TURN]);
      await withWorld(w, async () => {
        const ready = await reach(w, 'ready_for_human_review', 1);
        await quiet(w);
        assert.equal(await owned(w), ready.session_id);
        await register(w, NEEDS_FIX, landing);
        await (request ? w.execution.createMergeRequest(WS, T, { commit: ready.prepared_commit! }) : approve(w, ready));
        const job = await jobOf(w);
        assert.deepEqual([job.state, job.mr?.state, await owned(w)], ['pushed', request ? 'open' : undefined, undefined]);
      });
    }
  });
}

test('the scratch stays only with a push the automatic landing may take', TIMEOUT, async () => {
  const job = { workspace: WS, state: 'pushed', mr: null, continues: null } as unknown as Job;
  const mr = { host: 'github', number: 1, url: 'u', state: 'open' } as const;
  const keeps = (change: Partial<Job> = {}, from: Job['state'] = 'ready_for_human_review', action: JobAction = 'push', resolve = async (): Promise<{ autoLand?: true }> => ({ autoLand: true })): Promise<boolean> => keepsSession(resolve, { ...job, ...change }, from, action);
  assert.deepEqual([await keeps(), await keeps({ mr }), await keeps({}, 'needs_human')], [true, true, true]);
  assert.deepEqual([
    await keeps({ workflow_superseded: 'delivery' }), await keeps({ mr: { ...mr, state: 'merged' } }), await keeps({ continues: 'L-0' } as unknown as Partial<Job>), await keeps({}, 'handed_over'),
    await keeps({}, 'ready_for_human_review', 'marked_done'), await keeps({ state: 'aborted' }, 'working', 'abort'), await keeps({}, 'ready_for_human_review', 'push', async () => ({})),
    await keeps({}, 'ready_for_human_review', 'push', () => Promise.reject(new Error('unreadable'))),
  ], Array(8).fill(false));
});

// answers: the provider's first words on the Fix are in the log by then, so the session is known to have it.
for (const answers of [true, false]) test(`a runner killed during the Fix, ${answers ? 'which Claude works on' : 'before Claude answered'}: the next serve's runner runs it again as a new attempt on the workflow engine, ${answers ? 'in the same session' : 'told whole in a new one'}, with no pin`, TIMEOUT, async () => {
  const w = await world(`landing-working-${answers ? 'answered' : 'silent'}`, [turn('world'), MR_TURN, answers ? turn('cut', { hangTool: {} }) : held('cut'), turn('fixed reader'), MR_TURN]);
  await withWorld(w, async () => {
    const id = await failOnce(w, () => moveMain(w, 'other.txt', 'other\n'));
    await w.land.pass();
    await (answers ? until('the Fix\'s first answer', async () => (await readFile(w.jobs.eventsPath(WS, T), 'utf8')).includes('"tool_progress"')) : started(w, 'cut'));
    assert.equal((await jobOf(w)).state, 'working');
    await kill(w);
    await quiet(w);
    const later = open(w);
    await later.execution.recover();
    const job = await reach(later, 'ready_for_human_review', 2);
    const checkpoint = await checkpointOf(w);
    assert.deepEqual([job.workflow_superseded, checkpoint.superseded, job.fixes, job.landing_recovery?.landing_id], [undefined, undefined, 1, id]);
    assert.deepEqual(Object.values(checkpoint.attempts).filter((attempt) => attempt.stepId === 'fix').map((attempt) => attempt.disposition), ['interrupted', 'completed']);
    assert.equal(checkpoint.decisions.applied.filter((each) => each === `landing-fix:${id}`).length, 1);
    // A turn killed as it waits leaves no log of its own.
    const turns = await fakeLog(w.env);
    const again = turns.at(-2)!;
    assert.deepEqual([turns.length, resumed(again), /^<fix_section n="1"/.test(again.prompt)], answers ? [5, turns[0]!.sessionId, false] : [4, undefined, true]);
  });
});

test('a recovery Fix whose turn stopped at needs_human is no push cut off: sf mr create is refused (invalid_state), and the run stays on the workflow engine with no pin', TIMEOUT, async () => {
  const w = await world('landing-fix-stopped', [turn('world'), MR_TURN, turn('half', { subtype: 'error_during_execution' })]);
  await withWorld(w, async () => {
    const id = await failOnce(w, () => moveMain(w, 'other.txt', 'other\n'));
    await w.land.pass();
    // Still the iteration its landing pushed, that push recorded as sent.
    const stopped = await reach(w, 'needs_human', 1);
    await quiet(w);
    assert.deepEqual([stopped.prepared_commit, stopped.landing_recovery?.landing_id, await pins(w)], [null, id, [undefined, undefined]]);
    const session = await owned(w);
    assert.equal(session, stopped.session_id);
    w.fake.requests.length = 0;
    await assert.rejects(w.execution.createMergeRequest(WS, T, { commit: inRepo(w, 'rev-parse', stopped.branch) }), { code: 'invalid_state', message: /^sf mr create needs pushed, or ready_for_human_review/ });
    assert.deepEqual([await jobOf(w), await pins(w), await owned(w), changes(w)], [stopped, [undefined, undefined], session, []]);
  });
});

test('a budget reached before the take-back releases the landing with its code: the job stays pushed and unpinned, Git and the checkpoint as they were', TIMEOUT, async () => {
  const w = await world('landing-budget', [turn('world'), MR_TURN]);
  await withWorld(w, async () => {
    const id = await failOnce(w, () => moveMain(w, 'other.txt', 'other\n'));
    await capped(w);
    const before = await standing(w);
    await w.land.pass();
    await quiet(w);
    const record = await recordOf(w, id);
    assert.deepEqual([record.status, record.result?.code, record.steps[STARTED]], ['finished', 'workflow_cost_cap', undefined], w.notes.join('\n'));
    assert.deepEqual(await standing(w), before);
    assert.deepEqual([(await jobOf(w)).state, (await jobOf(w)).workflow_superseded, await exists(join(w.env.state, 'worktrees', WS, T))], ['pushed', undefined, false]);
  });
});

// The recoveries of a classic run: how it became one.
for (const [name, title, options, pin] of [
  ['pinned', 'a run pinned by an earlier quick fix', {}, 'quick_fix'],
  ['classic', 'a classic job', { classic: true }, undefined],
] as const) {
  test(`${title} takes the classic recovery: the merge, the Fix and the recovered commit`, TIMEOUT, async () => {
    const w = await world(`landing-${name}`, AGAIN, options);
    await withWorld(w, async () => {
      let main = '';
      const id = await failOnce(w, () => (main = moveMain(w, 'other.txt', 'other\n')));
      if (pin !== undefined) await w.jobs.write({ ...(await jobOf(w)), workflow_superseded: pin });
      await w.land.pass();
      const record = await recordOf(w, id);
      assert.deepEqual([record.result?.code, record.steps[STARTED]], ['recovery', undefined], w.notes.join('\n'));
      const job = await reach(w, 'ready_for_human_review', 2);
      assert.deepEqual([job.workflow_superseded, job.fixes, job.landing_recovery?.base_sha], [pin, 1, main]);
      assert.deepEqual(parentsOf(w, job.prepared_commit!), [job.landing_recovery!.fix_parent_sha]);
      if (pin !== undefined) assert.ok(!(await checkpointOf(w)).decisions.applied.some((each) => each.startsWith('landing-fix:')));
      // Its push finds the request as every classic push does: one retargeted meanwhile is no longer the branch's, and another is opened.
      await quiet(w);
      w.fake.mrs[0]!.base = 'release';
      await w.land.pass();
      assert.deepEqual(w.fake.mrs.map((mr) => [mr.number, mr.base, mr.state]), [[1, 'release', 'open'], [2, 'main', 'merged']], w.notes.join('\n'));
    });
  });
}

// The cursor's attempt of the pushed job as another cut or stop would leave it.
const cursorIs = async (w: World, disposition: 'interrupted' | 'active'): Promise<void> => {
  const checkpoint = await checkpointOf(w);
  checkpoint.attempts[checkpoint.position.attempt!]!.disposition = disposition;
  await writeFile(join(dirOf(w), CHECKPOINT_FILE), `${JSON.stringify(checkpoint, null, 2)}\n`);
};

for (const [name, title, env, interrupted] of [
  ['fresh', 'a frozen Fix that starts a fresh session', { SF_FIX_SESSION: 'fresh' }, false],
  ['interrupted', 'a cursor whose attempt was interrupted (a hand-over cut off and undone)', {}, true],
] as const) {
  test(`${title} recovers on the workflow engine`, TIMEOUT, async () => {
    const w = await world(`landing-${name}`, AGAIN, { env });
    await withWorld(w, async () => {
      let main = '';
      const id = await failOnce(w, () => (main = moveMain(w, 'other.txt', 'other\n')));
      if (interrupted) await cursorIs(w, 'interrupted');
      const before = { job: await jobOf(w), checkpoint: await checkpointOf(w), branch: inBare(w, 'rev-parse', 'L-1-greet-the-reader') };
      await w.land.pass();
      const merge = (await reach(w, 'ready_for_human_review', 2)).landing_recovery!.fix_parent_sha!;
      await assertRecovered(w, id, before, merge, main, { fresh: !interrupted });
    });
  });
}

test('a frozen workflow with an Implementer step of its own before the stock Fix: the recovery goes back to that one', TIMEOUT, async () => {
  const w = await world('landing-own-fix', AGAIN, { claim: (site) => claimApart(site, ['schema_version: 1', 'extends: classic', 'insert_after:', '  - after: implement',
    '    step: {id: own_fix, executor: claude, action: fix, when: {fact: fix_due, equals: true}, session: {resume: implement}}', ''].join('\n')) });
  await withWorld(w, async () => {
    const id = await failOnce(w, () => moveMain(w, 'other.txt', 'other\n'));
    await w.land.pass();
    const ready = await reach(w, 'ready_for_human_review', 2);
    await quiet(w);
    const { attempts, decisions } = await checkpointOf(w);
    assert.deepEqual(Object.values(attempts).filter(({ stepId }) => ['own_fix', 'fix'].includes(stepId)).map(({ stepId, disposition }) => [stepId, disposition]), [['own_fix', 'completed']], w.notes.join('\n'));
    assert.ok(decisions.applied.includes(`landing-fix:${id}`));
    assert.deepEqual([ready.fixes, await pins(w)], [1, [undefined, undefined]]);
  });
});

test('a run with something outstanding at its cursor is not recovered (workflow_recovery_invalid): the job stays pushed, Git and the checkpoint as they were, and nothing is pinned', TIMEOUT, async () => {
  const w = await world('landing-outstanding', [turn('world'), MR_TURN]);
  await withWorld(w, async () => {
    const id = await failOnce(w, () => moveMain(w, 'other.txt', 'other\n'));
    await cursorIs(w, 'active');
    const before = await standing(w);
    await w.land.pass();
    await quiet(w);
    const record = await recordOf(w, id);
    assert.deepEqual([record.status, record.result?.code, record.steps[STARTED]], ['finished', 'workflow_recovery_invalid', undefined], w.notes.join('\n'));
    assert.deepEqual([await standing(w), (await jobOf(w)).state], [before, 'pushed']);
  });
});

describe('the workflow recovery of a failed landing', { concurrency: 4 }, () => {
  // This process's own home (a Git identity) and settings folder (empty), the same for every case.
  before(async () => {
    const shared = await newEnv('landing-shared');
    process.env.HOME = shared.home;
    process.env.SF_CONFIG_DIR = shared.config;
    useFakeBwrap();
  });
  cases.forEach((entry) => void nodeTest(...entry));
});
