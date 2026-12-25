// The push and the landing of a workflow job recovered after its automatic landing's merge check failed
// (src/execution/auto-land-recovery.ts, src/execution/workflow-landing-recovery.ts), through the real job
// runners with the fake Claude and Codex, a bare origin and the fake GitHub (support/landing.ts): sf serve's
// own process killed at each cut of them, never pinned to classic; and the recovered revision's request
// closed, retargeted or merged by someone else on the way. The recovery itself is
// workflow-landing-recovery.test.ts's.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { before, describe, test as nodeTest } from 'node:test';
import type { Job } from '../src/jobs.js';
import { exists, until } from './support/gate.js';
import { newEnv, processEnv, runnerPids, useFakeBwrap } from './support/harness.js';
import { AGAIN, archivedJob, changes, dirOf, failOnce, inBare, jobOf, landingOf, mergedInBare, mergesIntoMain, moveMain, NEEDS_FIX, open, pins, quiet, reach, recordOf, register, release, restarted, started, T, withWorld, world, type World, WS } from './support/landing.js';
import { approve, refreshed, TIMEOUT } from './support/landing-recovery.js';

// The cases, run at the end of the file four at a time: each has its own environment, repository and
// host, and one after the other they would pass the test runner's time per file.
const cases: Array<[name: string, options: typeof TIMEOUT, run: () => Promise<void>]> = [];
const test = (...entry: (typeof cases)[number]): void => void cases.push(entry);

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
