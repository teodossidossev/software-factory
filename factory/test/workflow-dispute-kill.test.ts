// The user's settlement of a review_disputed stop on the workflow engine, with the real sf serve, runner
// and CLI, the fake Claude and the fake Codex: a runner killed at each write of the handoff, picked up by
// two restarts of sf serve, the user's Fix stopped at when it may have run or sent as it was saved when it
// ended before its provider started; and a Fix that ended at a published stop before its provider started,
// its settlement closed and the stop kept. The settlement itself is workflow-dispute-settlement.test.ts's;
// what changed meanwhile, the round's own Fix and two requests at one stop are
// workflow-dispute-recovery.test.ts's. The jobs run eight at a time.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { appendFile, link, mkdir, mkdtemp, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { IMPLEMENTER_SCRATCH_KEY, scratchRoot } from '../src/agent-scratch.js';
import { writeReceipt } from '../src/implementer-results.js';
import type { Job } from '../src/jobs.js';
import { attemptId } from '../src/review-results.js';
import { lockPath } from '../src/runner.js';
import { atStop, begun, BOUND, built, checkpointOf, choices, CLEAN, cutAt, CUTS, DISPUTE, disputed, DISPUTES, eventsOf, type Fields, fileOf, FIXED, fixesOf, fixTurns, FOUND, isReady, jobOf, jsonOf, onWorkflow, OVERLAY, preloaded, PREPARED, quiet, reached, recorded, REOPENED, requestOf, resolve, restarted, settled, settlesOf, statuses, T, TIMEOUT, within, type World } from './support/dispute-world.js';
import { fakeLog, reviewLog, runCli } from './support/harness.js';

describe('a settlement\'s runner killed, or its Fix ended before the provider\'s start', { concurrency: 8 }, () => {
  for (const [index, [how, writers]] of CUTS.entries()) {
    test(`${how}: right after ${writers.join(', then ')}: sf serve's restart carries it on once: one settlement, one handoff, no pin; another pickup adds nothing`, TIMEOUT, async () => {
      const w = await cutAt(`cut-${index}`, how, writers);
      await within(w, async () => {
        await reached(w.jobs, isReady);
        await onWorkflow(w);
        assert.deepEqual(await statuses(w), how === 'accept' ? ['R1:accepted_risk', 'R2:accepted_risk'] : ['R1:fixed', 'R2:fixed']);
        assert.deepEqual((await settlesOf(w)).map((event) => event.id), ['R1', 'R2']);
        assert.deepEqual([await fixesOf(w), (await reviewLog(w.env)).length], how === 'accept' ? [[1], 2] : [[1, 2], 3]);
        const { sent, sessions } = await fixTurns(w);
        // Cut at the finalization, the Fix's turn had run: the interrupted step goes on in one more turn.
        const goneOn = how !== 'accept' && writers.at(-1) === 'final' ? 1 : 0;
        assert.deepEqual([sent.length, sessions.length], how === 'accept' ? [0, 3] : [1, 4 + goneOn], 'the Fix\'s own command reached the provider, once');
        const handed = (await eventsOf(w)).filter((event) => (event.state as { from?: string } | undefined)?.from === 'needs_human');
        assert.deepEqual(handed.map((event) => (event.state as { to: string }).to), [how === 'accept' ? 'awaiting_review' : 'working']);
        // The ready job's own last records (its decision row) follow its state.
        await quiet();
        const saved = await recorded(w);
        await restarted(w, async () => undefined);
        await quiet();
        assert.deepEqual((await recorded(w)).toSpliced(1, 1), saved.toSpliced(1, 1), 'another pickup adds nothing');
      });
    });
  }

  for (const [how, input] of [['fix', 'kept'], ['fix', 'missing'], ['fix', 'corrupt'], ['decision', 'missing']] as const) {
    test(`${how}: a Fix whose turn may have run and left no record of its launch, the launch's saved input ${input}: workflow_recovery_invalid naming the step, once, the ledger, the worktree and the run's workflow kept, nothing sent again`, TIMEOUT, async () => {
      let launches = 0;
      const w = await cutAt(`ambiguous-${how}-${input}`, how, ['record:launch', 'write:working'], { between: async (cut) => {
        launches = (await fakeLog(cut.env)).length;
        const job = await jobOf(cut);
        const at = new Date().toISOString();
        await writeReceipt(cut.jobs.dir('app', T), { created_at: job.created_at, started_at: at, iteration: 3, attempt: attemptId(at), kind: 'implementation' });
        const [record] = Object.values((await checkpointOf(cut)).continuations!);
        const saved = fileOf(cut, join('continuation-inputs', `${record!.intent!.effects.find((effect) => effect.kind === 'launch')!.input_sha256}.json`));
        await (input === 'missing' ? rename(saved, `${saved}.away`) : input === 'corrupt' ? writeFile(saved, '{') : undefined);
      } });
      await within(w, async () => {
        const job = await reached(w.jobs, atStop('workflow_recovery_invalid'));
        assert.match(job.error!.message, /step fix/);
        const checkpoint = await checkpointOf(w);
        assert.deepEqual([job.workflow_superseded, checkpoint.superseded, await statuses(w)], [undefined, undefined, ['R1:user_fix', 'R2:user_fix']]);
        assert.equal(await readFile(join(job.worktree!, 'a.txt'), 'utf8'), 'a\n');
        await restarted(w, async () => undefined);
        await quiet();
        assert.deepEqual([(await fakeLog(w.env)).length, (await jobOf(w)).error], [launches, job.error]);
      });
    });
  }

  for (const [index, what] of (['the Implementer\'s scratch leased', 'the log cut off'] as const).entries()) {
    test(`a Fix cut after its prompt was recorded, ${what} since: the provider may have started: workflow_recovery_invalid naming the step, nothing sent again`, TIMEOUT, async () => {
      let launches = 0;
      const w = await cutAt(`started-${index}`, 'fix', ['launched'], { between: async (cut) => {
        launches = (await fakeLog(cut.env)).length;
        const scratch = join(scratchRoot(cut.jobs.dir('app', T)), IMPLEMENTER_SCRATCH_KEY);
        await mkdir(scratch, { recursive: true, mode: 0o700 });
        await (index === 0 ? writeFile(join(scratch, 'lease'), '999999 1\n') : appendFile(cut.jobs.eventsPath('app', T), '{"ts":"2026-12-14T10:00:00.000Z","iteration":3,"mess\n'));
      } });
      await within(w, async () => {
        const job = await reached(w.jobs, atStop('workflow_recovery_invalid'));
        assert.match(job.error!.message, /\(step fix\) may have run already and left no record of its launch/);
        await restarted(w, async () => undefined);
        await quiet();
        assert.deepEqual([(await fakeLog(w.env)).length, (await jobOf(w)).error, await statuses(w)], [launches, job.error, ['R1:user_fix', 'R2:user_fix']]);
      });
    });
  }

  test('a Fix whose provider ran when its runner was killed, no message of it recorded: its scratch was leased, so it is never sent again', TIMEOUT, async () => {
    const w = await disputed('leased', { turns: [...DISPUTE, { ...FIXED, startFile: 'fix-started', waitFile: 'fix-release' }, PREPARED], reviews: [FOUND, REOPENED, CLEAN] });
    await within(w, async () => {
      await settled(w, 'R1', 'fix');
      await settled(w, 'R2', 'fix');
      await begun(w.env, 'fix-started');
      await restarted(w, async () => {
        const events = await eventsOf(w);
        assert.equal(events.filter((event) => event.launch !== undefined).length, 1);
        await writeFile(join(w.env.home, 'fix-release'), ''); // another Fix turn would end and be logged; the killed one never is
        await writeFile(w.jobs.eventsPath('app', T), events.filter((event) => event.message === undefined || event.iteration !== 3).map((event) => `${JSON.stringify(event)}\n`).join(''));
      });
      const job = await reached(w.jobs, atStop('workflow_recovery_invalid'));
      assert.match(job.error!.message, /\(step fix\) may have run already and left no record of its launch/);
      await quiet();
      assert.equal((await fakeLog(w.env)).length, 2);
    });
  });

  // The Fix's turn fails once right after its keyed prompt was recorded, before the provider's start, and its
  // runner is killed once that failure is recorded as the turn's result.
  const PRELAUNCH = preloaded(`
    import { appendFileSync, existsSync, promises, writeFileSync } from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { JobStore } from ${built('../../src/jobs.js')};
    const mark = process.env.SF_TEST_FAULT_MARK;
    const failed = mark + '.failed';
    const { appendEvent } = JobStore.prototype;
    JobStore.prototype.appendEvent = async function (...args) {
      const done = await appendEvent.apply(this, args);
      if (typeof args[2]?.prompt === 'string' && typeof args[2]?.launch === 'string' && !existsSync(failed)) {
        writeFileSync(failed, '');
        throw new Error('The provider could not be prepared.');
      }
      return done;
    };
    const { link } = promises;
    promises.link = async (...args) => {
      await link(...args);
      if (existsSync(failed) && !existsSync(mark) && /implementer[.]result-[^/]+[.]json$/.test(String(args[1]))) {
        appendFileSync(mark, process.pid + '\\n');
        process.kill(process.pid, 'SIGKILL');
      }
    };
    syncBuiltinESMExports();
  `);
  // The recorded results of the job's turns of iteration 3 (the Fix's), by file.
  const fixResults = async (w: World): Promise<Array<{ file: string; record: { iteration: number; implementer?: { outcome: string } } }>> => {
    const names = (await readdir(w.jobs.dir('app', T))).filter((name) => name.startsWith('implementer.result-'));
    const all = await Promise.all(names.map(async (name) => ({ file: fileOf(w, name), record: await jsonOf<{ iteration: number; implementer?: { outcome: string } }>(w, name) })));
    return all.filter(({ record }) => record.iteration === 3);
  };
  for (const how of ['fix', 'decision'] as const) {
    test(`${how}: a Fix whose turn failed before the provider's start, cut once that failure was recorded: the saved command reaches the provider once, never a bare "continue"`, TIMEOUT, async () => {
      const w = await cutAt(`prelaunch-${how}`, how, ['prelaunch'], { options: { extra: PRELAUNCH }, between: async (cut) => {
        assert.deepEqual([(await fixResults(cut)).map(({ record }) => record.implementer?.outcome), (await fakeLog(cut.env)).length], [['execution_error'], 2], 'failed, no provider run');
      } });
      await within(w, async () => {
        await reached(w.jobs, isReady);
        await onWorkflow(w);
        const { sent, sessions } = await fixTurns(w);
        assert.deepEqual([sent.length, sessions.length, sent[0]!.sessionId === sessions[1]], [1, 4, true]);
        assert.deepEqual([await fixesOf(w), await statuses(w)], [[1, 2], ['R1:fixed', 'R2:fixed']]);
      });
    });
  }
  for (const [index, what] of (['its scratch leased since', 'the recorded result not valid', 'the recorded result of another attempt than its file names'] as const).entries()) {
    test(`a Fix whose turn failed, ${what}: whether the provider got it is uncertain: workflow_recovery_invalid naming the step, nothing sent again`, TIMEOUT, async () => {
      const w = await cutAt(`prelaunch-uncertain-${index}`, 'fix', ['prelaunch'], { options: { extra: PRELAUNCH }, between: async (cut) => {
        const [result] = await fixResults(cut);
        if (index === 0) {
          const scratch = join(scratchRoot(cut.jobs.dir('app', T)), IMPLEMENTER_SCRATCH_KEY);
          await mkdir(scratch, { recursive: true, mode: 0o700 });
          await writeFile(join(scratch, 'lease'), '999999 1\n');
        } else {
          const { implementer, ...rest } = result!.record;
          await writeFile(result!.file, JSON.stringify(index === 1 ? rest : { ...rest, implementer: { ...implementer, outcome: 'done' }, attempt: attemptId(new Date().toISOString()) }));
        }
      } });
      await within(w, async () => {
        const job = await reached(w.jobs, atStop('workflow_recovery_invalid'));
        assert.match(job.error!.message, /\(step fix\) may have run already and left no record of its launch/);
        await restarted(w, async () => undefined);
        await quiet();
        assert.deepEqual([(await fakeLog(w.env)).length, (await jobOf(w)).error, await statuses(w)], [2, job.error, ['R1:user_fix', 'R2:user_fix']]);
      });
    });
  }

  // The settlement's own change into working in the log, and the state rows after it.
  const sinceWorking = async (w: World): Promise<{ own: Fields; states: Fields[] }> => {
    const events = await eventsOf(w);
    const [key] = Object.keys((await checkpointOf(w)).continuations!);
    const at = events.findIndex((event) => event.continuation === key && event.effect === 'event:state/working/1');
    assert.ok(at >= 0, 'the settlement\'s own change into working is in the log');
    return { own: events[at]!, states: events.slice(at + 1).filter((event) => event.state !== undefined) };
  };
  // Two pickups of a job whose Fix ended at a published stop before its provider started: the stop as it
  // was published, the settlement and the request it consumed closed, the choices kept, no Fix sent, no
  // pin; the second pickup changes nothing.
  async function closedAt(w: World, stopped: Job): Promise<void> {
    let saved: string[] = [];
    for (const pickup of ['first', 'second']) {
      await restarted(w, async () => undefined);
      for (const deadline = Date.now() + 20_000; Object.values((await checkpointOf(w)).continuations!).some((record) => record.continued_at === null);) {
        assert.ok(Date.now() < deadline, `the settlement is closed by the ${pickup} pickup`);
        await new Promise((done) => setTimeout(done, 100));
      }
      await quiet();
      const checkpoint = await onWorkflow(w);
      const job = await jobOf(w);
      assert.deepEqual([job.state, job.error, job.iteration], ['needs_human', stopped.error, stopped.iteration], pickup);
      assert.deepEqual(Object.values(checkpoint.decision_requests ?? {}).filter((entry) => entry.consumed !== null).map((entry) => entry.continued), Object.keys(checkpoint.continuations!)[0]!.startsWith('decision:') ? [true] : [], pickup);
      assert.deepEqual([await statuses(w), (await fakeLog(w.env)).length], [['R1:user_fix', 'R2:user_fix'], 2], pickup);
      if (pickup === 'second') {
        assert.deepEqual((await recorded(w)).toSpliced(1, 1), saved.toSpliced(1, 1), 'another pickup changes nothing');
      }
      saved = await recorded(w);
    }
  }
  for (const how of ['fix', 'decision'] as const) {
    test(`${how}: a Fix that failed before the provider's start in a runner that lives on: its stop published and kept, the settlement closed after a pickup; Go on is then accepted and reaches the provider`, TIMEOUT, async () => {
      // The mark is there already: PRELAUNCH fails the turn and kills nothing.
      const mark = join(await mkdtemp(join(tmpdir(), 'sf-ended-')), 'fired');
      await writeFile(mark, '');
      const w = await disputed(`ended-${how}`, {
        turns: [...DISPUTE, FIXED, PREPARED], reviews: [FOUND, REOPENED, CLEAN], extra: { ...PRELAUNCH, SF_TEST_FAULT_MARK: mark }, ...(how === 'decision' ? { overlay: BOUND, code: 'decision_requested' } : {}),
      });
      await within(w, async () => {
        if (how === 'decision') {
          await resolve(w, await requestOf(w), choices('must_fix', 'must_fix'));
        } else {
          await settled(w, 'R1', 'fix');
          await settled(w, 'R2', 'fix');
        }
        const stopped = await reached(w.jobs, atStop('session_failed'));
        assert.equal(stopped.error!.message, 'The provider could not be prepared.');
        await closedAt(w, stopped);
        const said = await runCli(w.env, ['say', 'app', T, 'Go on.']);
        assert.equal(said.code, 0, said.stdout + said.stderr);
        await reached(w.jobs, isReady);
        assert.match((await fakeLog(w.env))[2]!.prompt, /Go on\./);
      });
    });
  }

  // Every agent scratch's .claude.json of the job given a second link, so the next guarded launch that
  // prepares that scratch is refused before its provider starts (src/agent-scratch.ts: scratch_unsafe).
  async function unsafeScratch(w: World): Promise<number> {
    const root = scratchRoot(w.jobs.dir('app', T));
    let linked = 0;
    for (const key of await readdir(root)) {
      const global = join(root, key, 'config', '.claude.json');
      if (existsSync(global)) {
        await link(global, join(w.env.home, `${key}.claude.json`));
        linked += 1;
      }
    }
    return linked;
  }
  const INFRA = '    infra: { category_handler: infrastructure_error, mode: human, rule_version: v1, actions: { retry: retry, stop: stop } }';
  for (const [name, overlay, code] of [['native', BOUND, 'sandbox_unavailable'], ['bound', OVERLAY('bindings:', '  decisions:', DISPUTES('human'), INFRA), 'decision_requested']] as const) {
    test(`a decision's Fix the sandbox refuses to start, its stop published as ${code}: the settlement and its consumed request closed after a pickup, the stop${name === 'bound' ? ' and the request it opened' : ''} kept`, TIMEOUT, async () => {
      const w = await disputed(`refused-${name}`, { overlay, code: 'decision_requested', turns: [...DISPUTE, FIXED, PREPARED], reviews: [FOUND, REOPENED, CLEAN] });
      await within(w, async () => {
        const request = await requestOf(w);
        assert.ok((await unsafeScratch(w)) > 0, 'a guarded launch made the job\'s agent scratch');
        await resolve(w, request, choices('must_fix', 'must_fix'));
        const stopped = await reached(w.jobs, (job) => job.state === 'needs_human' && /^The workflow agent sandbox could not start/.test(job.error?.message ?? ''));
        assert.equal(stopped.error!.code, code);
        // The stop's own row follows its write of job.json.
        for (const deadline = Date.now() + 20_000; (await sinceWorking(w)).states.length === 0;) {
          assert.ok(Date.now() < deadline, 'the stop is in the log');
          await new Promise((done) => setTimeout(done, 50));
        }
        const { own, states } = await sinceWorking(w);
        assert.deepEqual(states.map(({ iteration, state }) => [iteration, state]), [[own.iteration, { from: 'working', to: 'needs_human', error: stopped.error }]]);
        await closedAt(w, stopped);
        const open = Object.entries((await checkpointOf(w)).decision_requests!).filter(([, entry]) => entry.consumed === null);
        assert.deepEqual(open.map(([id, entry]) => [id === request, entry.request.category, entry.request.offers.map((offer) => offer.action)]), name === 'bound' ? [[false, 'infrastructure_error', ['retry', 'stop']]] : []);
      });
    });
  }

  test('a Fix\'s stop published and its runner killed before the settlement was closed: a log whose last state row is another change, whose stop has another code or iteration than it should, whose rows name no iteration, or with a line cut off since closes nothing; the log as it was does', TIMEOUT, async () => {
    // The mark made before the Fix: PRELAUNCH only fails the turn, and the kill comes after the stop's own row.
    let kept = '';
    let others: Array<[string, string]> = [];
    const w = await cutAt('ended-log', 'decision', ['state:working>needs_human'], {
      options: { extra: PRELAUNCH, meanwhile: (env) => writeFile(env.extra!.SF_TEST_FAULT_MARK!, '') },
      between: async (cut) => {
        kept = await readFile(cut.jobs.eventsPath('app', T), 'utf8');
        const lines = kept.trimEnd().split('\n');
        const at = lines.findLastIndex((line) => (JSON.parse(line) as Fields).state !== undefined);
        const row = JSON.parse(lines[at]!) as { iteration: number; state: Fields };
        assert.deepEqual([row.state.from, row.state.to], ['working', 'needs_human']);
        const instead = (other: Fields): string => `${lines.with(at, JSON.stringify({ ...row, ...other })).join('\n')}\n`;
        // The settlement's own row into working and the stop's, both with that iteration (undefined: without one).
        const working = lines.findLastIndex((line) => (JSON.parse(line) as Fields).effect === 'event:state/working/1');
        assert.ok(working >= 0 && working < at);
        const both = (iteration?: null): string => `${lines.map((line, index) => (index === at || index === working ? JSON.stringify({ ...JSON.parse(line) as Fields, iteration }) : line)).join('\n')}\n`;
        others = [
          ['another change last', `${kept}${JSON.stringify({ ts: new Date().toISOString(), iteration: row.iteration, state: { from: 'needs_human', to: 'awaiting_review' } })}\n`],
          ['another code', instead({ state: { ...row.state, error: { code: 'turn_failed', message: 'x' } } })],
          ['another iteration', instead({ iteration: row.iteration + 1 })],
          ['no iteration in either row', both()],
          ['a null iteration in both rows', both(null)],
          ['a line cut off', `${lines.toSpliced(at, 0, '{"ts":"2026-12-14T10:00:00.000Z","iteration":2,"sta').join('\n')}\n`],
        ];
        await writeFile(cut.jobs.eventsPath('app', T), others[0]![1]);
      },
    });
    await within(w, async () => {
      const stopped = await jobOf(w);
      assert.equal(stopped.error?.code, 'session_failed');
      const log = w.jobs.eventsPath('app', T);
      for (const [what, text] of others) {
        // A killed runner's stale lock: gone once the runner the pickup starts took it over and ended.
        await restarted(w, async () => {
          await writeFile(log, text);
          await writeFile(lockPath(w.jobs.dir('app', T)), '999999 1\n');
        });
        for (const deadline = Date.now() + 20_000; existsSync(lockPath(w.jobs.dir('app', T)));) {
          assert.ok(Date.now() < deadline, `${what}: the pickup's runner ran and ended`);
          await new Promise((done) => setTimeout(done, 50));
        }
        const checkpoint = await checkpointOf(w);
        assert.deepEqual([Object.values(checkpoint.continuations!).map((record) => record.continued_at), Object.values(checkpoint.decision_requests!).map((entry) => entry.continued), (await jobOf(w)).error, (await fakeLog(w.env)).length], [[null], [false], stopped.error, 2], what);
      }
      await restarted(w, () => writeFile(log, kept));
      await closedAt(w, stopped);
    });
  });
});
