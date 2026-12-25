// The user's settlement of a review_disputed stop on the workflow engine, with the real sf serve, runner
// and CLI, the fake Claude and the fake Codex: a runner killed at a write of the handoff, picked up by
// restarts of sf serve, the evidence or the ledger changed meanwhile; the round's own Fix and the user's
// sent as it was saved, a finding each reviewer disputes, the gate's level recorded once, and two requests
// at one stop. The settlement itself is workflow-dispute-settlement.test.ts's; the runner killed at each
// write of it, and a Fix that ended before its provider started, are workflow-dispute-kill.test.ts's. The
// jobs run eight at a time.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { IMPLEMENTER_SCRATCH_KEY, scratchRoot } from '../src/agent-scratch.js';
import { worktreeTree } from '../src/guard.js';
import { applyVerdict, type LedgerEntry } from '../src/ledger.js';
import { type ReviewItem, REVIEWER } from '../src/review.js';
import { CHECKPOINT_FILE, type WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import { requestId, resolveRequest, type WorkflowDecisionRequestV1 } from '../src/workflow-decision-records.js';
import { AGAIN, atStop, BOUND, built, checkpointOf, choices, CLEAN, cutAt, DISPUTE, disputed, DOCS_BLOCKED, entered, eventsOf, type Fields, fileOf, FIXED, fixesOf, fixText, fixTurns, FOUND, gateSince, isReady, item, jobOf, jsonOf, levelBesideFix, levelsOf, offerOf, one, onWorkflow, type Options, OVERLAY, preloaded, PREPARED, quiet, reached, recorded, reopened, REOPENED, requestOf, resolve, restarted, RULED, settle, settled, settlesOf, statuses, T, TIMEOUT, verdict, within, withoutFile, withoutRules, type World } from './support/dispute-world.js';
import { codexLog, fakeLog, reviewLog, runCli } from './support/harness.js';

// The stop's dispute request made two, one per finding, as two reviewers' own requests would be.
async function siblings(w: World): Promise<[string, string]> {
  const ids: string[] = [];
  await restarted(w, async () => {
    const checkpoint = await checkpointOf(w);
    const [entry] = Object.values(checkpoint.decision_requests!);
    const made = ['R1', 'R2'].map((id) => {
      const offers = entry!.request.offers.map((offer) => (offer.payload.type === 'array' ? { ...offer, payload: { ...offer.payload, required_ids: [id] } } : offer));
      const request = { ...entry!.request, offers, cause: { ...entry!.request.cause, ledger_ids: [id] } } as WorkflowDecisionRequestV1;
      return { ...entry!, request: { ...request, id: requestId(request) } };
    });
    ids.push(...made.map(({ request }) => request.id));
    await writeFile(fileOf(w, CHECKPOINT_FILE), JSON.stringify({ ...checkpoint, decision_requests: Object.fromEntries(made.map((each) => [each.request.id, each])) }));
  });
  return ids as [string, string];
}
const accepting = async (w: World): Promise<unknown> => resolve(w, await requestOf(w), choices('accept_risk', 'accept_risk'));
// A user's answer recorded as its request's head and nothing more (a runner cut right after it), then sf serve's pickup.
const recordedOnly = (w: World, request: string, payload: string): Promise<void> => restarted(w, async () => {
  const checkpoint = await checkpointOf(w);
  resolveRequest(checkpoint.decision_requests!, { requestId: request, priorHead: null, action: 'settle_findings', payload: JSON.parse(payload) as unknown, actor: 'user', at: new Date().toISOString(), reason: 'As agreed.' });
  await writeFile(fileOf(w, CHECKPOINT_FILE), JSON.stringify(checkpoint));
});
// Both siblings carried out once: R1 accepted, R2 the one Fix; the last answer the lead, the first consumed in place.
async function siblingsCarried(w: World, first: string, second: string): Promise<void> {
  await reached(w.jobs, isReady);
  const after = await onWorkflow(w);
  const requests = after.decision_requests!;
  assert.deepEqual([first, second].map((id) => [requests[id]!.consumed !== null && requests[id]!.consumed === requests[id]!.head, requests[id]!.continued, requests[id]!.resolutions.length]), [[true, true, 1], [true, true, 1]]);
  const leads = Object.keys(after.continuations!);
  assert.equal(leads.length, 1, 'one handoff');
  assert.ok([first, second].some((id) => leads[0] === `decision:${requests[id]!.consumed}`), leads[0]);
  assert.deepEqual([await statuses(w), (await settlesOf(w)).map((event) => event.id).toSorted()], [['R1:accepted_risk', 'R2:fixed'], ['R1', 'R2']]);
  const fix = await fixText(w, 2);
  assert.deepEqual([/\[R2, major\]/.test(fix), /\[R1,/.test(fix), await fixesOf(w), (await fixTurns(w)).sent.length], [true, false, [1, 2], 1], fix);
}

describe('a settlement\'s runner killed, or its Fix ended before the provider\'s start', { concurrency: 8 }, () => {
  // The runner killed once, right after the drop the settled round makes is written to review.json, before the round is captured again.
  const DROPPED = preloaded(`
    import { appendFileSync, existsSync } from 'node:fs';
    import { JobStore } from ${built('../../src/jobs.js')};
    const mark = process.env.SF_TEST_FAULT_MARK;
    const { writeReview } = JobStore.prototype;
    JobStore.prototype.writeReview = async function (...args) {
      await writeReview.apply(this, args);
      if (args[3]?.dropped?.length > 0 && !existsSync(mark)) {
        appendFileSync(mark, process.pid + '\\n');
        process.kill(process.pid, 'SIGKILL');
      }
    };
  `);
  const captures = async (w: World): Promise<string[]> => (await readdir(w.jobs.iterationDir('app', T, 2))).filter((name) => name.startsWith('review-round-'));
  const byteAt = (text: string, at: number): string => `${text.slice(0, at)}S${text.slice(at + 1)}`;
  for (const [index, [what, file, change]] of ([
    ['whole', '', (text) => text],
    ['a byte of the dropped finding in review.json changed', 'review.json', (text) => (text.lastIndexOf('still greets') === text.indexOf('still greets') ? text : byteAt(text, text.lastIndexOf('still greets')))],
    ['null beside the dropped finding in review.json', 'review.json', (text) => {
      const record = JSON.parse(text) as { dropped: unknown[] };
      return `${JSON.stringify({ ...record, dropped: [...record.dropped, null] }, null, 2)}\n`;
    }],
    ['a byte of gate.json changed', 'gate.json', (text) => byteAt(text, text.indexOf('still greets'))],
  ] as Array<[string, string, (text: string) => string]>).entries()) {
    test(`a reworded finding of both reviewers, only the gate naming the accepted entry, cut right after its drop was written, the records ${what}: ${file === '' ? 'on to Clean once, with no new review and no Fix' : 'workflow_recovery_invalid naming the record, never Clean'}`, TIMEOUT, async () => {
      const again = item('README.md', { problem: 'README.md still greets anyone.' });
      let before: { attempt: string; rounds: string[] } | undefined;
      const w = await cutAt(`dropped-${index}`, 'accept', ['dropped'], {
        options: {
          extra: DROPPED, turns: [DISPUTE[0], { write: { 'a.txt': 'a\n' }, text: '| R1 | contested | The reader is checked at README.md:1 |' }, PREPARED],
          reviews: [verdict([item('README.md')]), verdict([again])], codex: [CLEAN, verdict([{ ...again, reopens: 'R1' }])],
        },
        answer: async (each) => {
          before = { attempt: (await checkpointOf(each)).position.attempt!, rounds: await captures(each) };
          await settle(each, 'R1', 'accept');
        },
        between: async (cut) => {
          assert.deepEqual(await captures(cut), before!.rounds, 'cut before a new capture');
          if (file !== '') {
            const path = join(cut.jobs.iterationDir('app', T, 2), file);
            const text = await readFile(path, 'utf8');
            assert.ok(text.includes('still greets') && change(text) !== text);
            await writeFile(path, change(text));
          }
        },
      });
      await within(w, async () => {
        const job = await reached(w.jobs, file === '' ? isReady : atStop('workflow_recovery_invalid'));
        if (file === '') {
          assert.equal(entered(await onWorkflow(w), before!.attempt)[0], 'clean');
          const saved = await jsonOf<{ items: ReviewItem[]; dropped: ReviewItem[] }>(w, 'iterations/002/review.json');
          assert.deepEqual([saved.items.map(({ problem, reopens }) => [problem, reopens ?? '']), saved.dropped], [[[again.problem, '']], saved.items]);
        } else {
          assert.match(job.error!.message, new RegExp(`The settled review round \\(step review_round\\) changed before its outcome was applied: the \\w+ verdict \\(${file.replace('.', '\\.')}\\)`));
          assert.notEqual((await checkpointOf(w)).results.clean?.status, 'pass');
        }
        assert.deepEqual([await statuses(w), await fixesOf(w), (await reviewLog(w.env)).length, (await codexLog(w.env)).length], [['R1:accepted_risk'], [1], 2, 2]);
      });
    });
  }

  // The ledger lost or changed once the round was published, before its outcome was applied. before: the
  // ledger the last settlement was decided on.
  const LEFT_OPEN: Options = {
    turns: [DISPUTE[0], DISPUTE[1], PREPARED], reviews: [verdict([item('README.md'), item('guard.txt'), item('c.txt')]), REOPENED],
  };
  type Change = (w: World, before: string) => Promise<void>;
  const rewritten = (change: (ledger: LedgerEntry[]) => LedgerEntry[]): Change => async (w) => w.jobs.writeLedger('app', T, change(await w.jobs.readLedger('app', T)));
  const MISSING: Change = (w) => unlink(fileOf(w, 'ledger.json'));
  const REVERTED: Change = (w, before) => writeFile(fileOf(w, 'ledger.json'), before);
  const EDITED = rewritten((ledger) => ledger.map((entry) => (entry.id === 'R1' ? { ...entry, status: 'open', settled: null } : entry)));
  // What the round's own outcome writes first: the entry its clean verdict settles is fixed.
  const APPLIED = rewritten((ledger) => applyVerdict({ ledger, items: AGAIN as unknown as ReviewItem[], extra: [], reviewer: REVIEWER, iteration: 2, decides: true }).ledger);
  for (const [index, [what, how, writers, change, goesOn, options]] of ([
    ['missing', 'accept', ['intent:settle', 'write:awaiting_review'], MISSING, true, {}], ['missing', 'accept', ['final'], MISSING, true, {}],
    ['back at the one before', 'accept', ['intent:settle', 'write:awaiting_review'], REVERTED, true, {}], ['back at the one before', 'accept', ['final'], REVERTED, true, {}],
    ['back at the one before', 'decision', ['final'], REVERTED, true, {}], ['missing', 'accept', ['apply:settle'], MISSING, true, {}],
    ['written by the round\'s own outcome', 'accept', ['final'], APPLIED, true, LEFT_OPEN],
    ['another one', 'accept', ['intent:settle', 'write:awaiting_review'], EDITED, false, {}], ['another one', 'accept', ['final'], EDITED, false, {}],
    ['not readable', 'accept', ['final'], (w) => writeFile(fileOf(w, 'ledger.json'), '{'), false, {}],
  ] as Array<[string, 'accept' | 'decision', string[], Change, boolean, Options]>).entries()) {
    test(`${how}, all accepted, the ledger ${what} after ${writers.at(-1)}: ${goesOn ? 'the choices are kept and the round goes on to Clean once, with no new review' : 'workflow_recovery_invalid naming the round, that ledger left as it is, never Clean'}`, TIMEOUT, async () => {
      let before = '';
      let left = '';
      const w = await cutAt(`ledger-${index}`, how, writers, {
        options: { ...options, ...(how === 'decision' ? { overlay: BOUND, code: 'decision_requested', turns: [...DISPUTE, PREPARED] } : {}) },
        answer: async (each) => {
          await (how === 'decision' ? undefined : settled(each, 'R1', 'accept'));
          before = await readFile(fileOf(each, 'ledger.json'), 'utf8');
          await (how === 'decision' ? accepting(each) : settle(each, 'R2', 'accept'));
        },
        between: async (cut) => {
          await change(cut, before);
          left = await readFile(fileOf(cut, 'ledger.json'), 'utf8').catch(() => '');
        },
      });
      await within(w, async () => {
        const job = await reached(w.jobs, goesOn ? isReady : atStop('workflow_recovery_invalid'));
        if (goesOn) {
          await onWorkflow(w);
          assert.deepEqual(await statuses(w), ['R1:accepted_risk', 'R2:accepted_risk', ...(options === LEFT_OPEN ? ['R3:fixed'] : [])]);
          assert.deepEqual((await settlesOf(w)).map((event) => event.id), ['R1', 'R2']);
        } else {
          assert.match(job.error!.message, /The settled review round \(step review_round\) changed before its outcome was applied: the ledger is neither/);
          await restarted(w, async () => undefined);
          await quiet();
          assert.deepEqual([(await jobOf(w)).error, await readFile(fileOf(w, 'ledger.json'), 'utf8')], [job.error, left]);
          assert.notEqual((await checkpointOf(w)).results.clean?.status, 'pass');
        }
        assert.deepEqual([(await reviewLog(w.env)).length, await fixesOf(w)], [2, [1]]);
      });
    });
  }

  // Killed when the consumed decision would be marked carried out in a write of its own, its continuation marked before.
  const APART = preloaded(`import { WorkflowCheckpointStore } from ${built('../../src/workflow-checkpoint.js')}; WorkflowCheckpointStore.prototype.markDecisionContinued = () => process.kill(process.pid, 'SIGKILL');`);
  test('a decision\'s ambiguous Fix stopped: its continuation and its request are carried out in one write, complete after two pickups with no other answer', TIMEOUT, async () => {
    const w = await cutAt('released', 'decision', ['launched'], {
      options: { extra: APART },
      between: async (cut) => {
        const scratch = join(scratchRoot(cut.jobs.dir('app', T)), IMPLEMENTER_SCRATCH_KEY);
        await mkdir(scratch, { recursive: true, mode: 0o700 });
        await writeFile(join(scratch, 'lease'), '999999 1\n');
      },
    });
    await within(w, async () => {
      const job = await reached(w.jobs, atStop('workflow_recovery_invalid'));
      for (const pickup of ['first', 'second']) {
        await quiet();
        const checkpoint = await checkpointOf(w);
        const [entry] = Object.values(checkpoint.decision_requests!);
        assert.deepEqual([entry!.continued, entry!.resolutions.length, Object.values(checkpoint.continuations!).map((record) => typeof record.continued_at), (await jobOf(w)).error], [true, 1, ['string'], job.error], pickup);
        await restarted(w, async () => undefined);
      }
    });
  });

  // The round's own Fix of another blocker, both disputed findings accepted.
  const OWN_FIX: Options = {
    turns: [...DISPUTE, { write: { 'a.txt': 'b\n' }, text: '| R3 | fixed | Checked now. |' }, PREPARED], reviews: [FOUND, verdict([...AGAIN, item('a.txt', { severity: 'blocker' })]), CLEAN],
  };
  // The runner killed once, right after the settled round's number is in its edge's counter, its decision not applied yet.
  const COUNTED = preloaded(`
    import { appendFileSync, existsSync } from 'node:fs';
    import { WorkflowCheckpointStore } from ${built('../../src/workflow-checkpoint.js')};
    const mark = process.env.SF_TEST_FAULT_MARK;
    const { amend } = WorkflowCheckpointStore.prototype;
    WorkflowCheckpointStore.prototype.amend = async function (...args) {
      const next = await amend.apply(this, args);
      const { pending } = next.decisions;
      if (pending?.id.startsWith('command:settle:') && pending.decision.source.edgeUses[0] === 0 && !existsSync(mark)) {
        appendFileSync(mark, process.pid + '\\n');
        process.kill(process.pid, 'SIGKILL');
      }
      return next;
    };
  `);
  for (const [index, [how, writers, full, extra]] of ([
    ['accept', ['intent:settle', 'write:working', 'launched'], false], ['accept', ['apply:settle', 'task', 'record:launch', 'launched'], true], ['decision', ['intent:decision', 'attempt', 'write:working'], false],
    ['accept', ['counted'], false, COUNTED],
  ] as Array<['accept' | 'decision', string[], boolean, Record<string, string>?]>).entries()) {
    test(`${how}, all accepted beside another blocker, cut right after ${writers.join(', then ')}: the round's own Fix is sent once as saved, never a bare "continue", its edge's counter that of a round with progress`, TIMEOUT, async () => {
      const w = await cutAt(`own-fix-${index}`, how, writers, { options: { ...OWN_FIX, full, ...(extra === undefined ? {} : { extra }), ...(how === 'decision' ? { overlay: BOUND, code: 'decision_requested' } : {}) }, answer: async (each) => {
        await (how === 'decision' ? accepting(each) : settled(each, 'R1', 'accept').then(() => settle(each, 'R2', 'accept')));
      } });
      await within(w, async () => {
        await reached(w.jobs, isReady);
        const after = await onWorkflow(w);
        const fix = await fixText(w, 2);
        assert.deepEqual([/\[R3, blocker\]/.test(fix), /\[R[12],/.test(fix), /Review by Claude/.test(fix)], [true, false, true], fix);
        const { sent, sessions } = await fixTurns(w);
        assert.deepEqual([sent.length, sessions.length, sent[0]!.sessionId === sessions[1]], [1, 4, true]);
        assert.equal(/<fix_section n="2"[^>]*>([\s\S]*?)<\/fix_section>/.exec(sent[0]!.prompt)?.[1]?.trim(), full ? fix.trim() : undefined);
        assert.deepEqual([await fixesOf(w), await statuses(w), (await reviewLog(w.env)).length], [[1, 2], ['R1:accepted_risk', 'R2:accepted_risk', 'R3:fixed'], 3]);
        const uses = (checkpoint: WorkflowCheckpointV1): number => Object.values(checkpoint.counters.edgeUses).reduce<number>((sum, count) => sum + (count ?? 0), 0);
        assert.equal(uses(after), 1, 'the settled round made progress: 0, and its way back');
      });
    });
  }

  test('all accepted beside two other findings at the limit of rounds without progress, cut after the ledger, after the decision and after the stop was written: that stop once, with its counts; sf accept prepares the MR', TIMEOUT, async () => {
    const w = await cutAt('own-stop', 'accept', ['ledger', 'apply:settle', 'write:needs_human'], { options: {
      overlay: OVERLAY('limits: { stalled_review_rounds: 1 }'), reviews: [FOUND, verdict([...AGAIN, item('a.txt'), item('a.txt', { problem: 'a.txt names nobody.' })])],
    } });
    await within(w, async () => {
      const job = await reached(w.jobs, atStop('iteration_limit'));
      const stopped = await onWorkflow(w);
      assert.match(job.error!.message, /^1 of the job's review rounds made no progress, reaching the workflow's limit of 1 stalled review rounds/);
      assert.deepEqual([job.stalled_fixes, job.least_open, stopped.counters.edgeUses[0], stopped.results.review_round?.status, await statuses(w), await fixesOf(w)],
        [1, 2, 1, 'findings', ['R1:accepted_risk', 'R2:accepted_risk', 'R3:open', 'R4:open'], [1]]);
      // A pickup later finds the stop it holds and changes nothing.
      const before = await recorded(w);
      await restarted(w, quiet);
      await quiet();
      assert.deepEqual(await recorded(w), before);
      const accept = await runCli(w.env, ['accept', 'app', T]);
      assert.equal(accept.code, 0, accept.stdout + accept.stderr);
      await reached(w.jobs, isReady);
      assert.deepEqual([entered(await onWorkflow(w), stopped.position.attempt!)[0], (await reviewLog(w.env)).length], ['mr_prep', 2]);
    });
  });

  for (const [index, [what, how, writers, fresh, options]] of ([
    ['its prompt was recorded', 'fix', ['launched'], false, {}],
    ['a decision\'s prompt was recorded, twice', 'decision', ['launched', 'launched'], false, {}],
    ['its prompt was recorded, the Task file too full to show it', 'fix', ['launched'], false, { full: true }],
    ['its prompt was recorded, Fixes in new sessions, the Task file full', 'fix', ['launched'], true, { full: true, extra: { SF_FIX_SESSION: 'fresh' } }],
    ['its state change', 'fix', ['intent:settle', 'write:working'], false, {}],
    ['a decision\'s state change', 'decision', ['intent:decision', 'write:working'], false, {}],
    ['its state change, the Task file too full to show it', 'fix', ['intent:settle', 'write:working'], false, { full: true }],
    ['its state change, Fixes in new sessions', 'fix', ['intent:settle', 'write:working'], true, { extra: { SF_FIX_SESSION: 'fresh' } }],
    ['its state change and again the end of the old session, Fixes in new sessions, the Task file full', 'fix', ['intent:settle', 'write:working', 'write:working'], true, { full: true, extra: { SF_FIX_SESSION: 'fresh' } }],
  ] as Array<[string, 'fix' | 'decision', string[], boolean, Options]>).entries()) {
    test(`a Fix cut right after ${what} is sent once as saved: its command${options.full === true ? ', its whole text' : ''} and ${fresh ? 'a new session' : 'the Implementer\'s session'}, never a bare "continue"`, TIMEOUT, async () => {
      const w = await cutAt(`unsent-${index}`, how, writers, { options });
      await within(w, async () => {
        await reached(w.jobs, isReady);
        await onWorkflow(w);
        const { sent, sessions } = await fixTurns(w);
        assert.deepEqual([sent.length, sessions.length], [1, 4], 'the two turns before, the Fix and the MR text');
        assert.equal(sent[0]!.sessionId, sessions[2]);
        assert.equal(sessions[2] === sessions[1], !fresh);
        const block = /<fix_section n="2"[^>]*>([\s\S]*?)<\/fix_section>/.exec(sent[0]!.prompt)?.[1];
        assert.equal(block !== undefined, options.full === true);
        if (block !== undefined) {
          assert.equal(block.trim(), (await fixText(w, 2)).trim());
        }
        assert.deepEqual([await fixesOf(w), await statuses(w), (await settlesOf(w)).map((event) => event.id)], [[1, 2], ['R1:fixed', 'R2:fixed'], ['R1', 'R2']]);
      });
    });
  }

  const TREE = async (w: World): Promise<void> => writeFile(join((await jobOf(w)).worktree!, 'late.txt'), 'late\n');
  // Another tree, and meta.json naming it as the reviewed one.
  const BOTH = async (w: World): Promise<void> => {
    await TREE(w);
    const job = await jobOf(w);
    const meta = join(w.jobs.iterationDir('app', T, 2), 'meta.json');
    await writeFile(meta, `${JSON.stringify({ ...JSON.parse(await readFile(meta, 'utf8')) as Fields, commit_tree: await worktreeTree(job.worktree!, job.base_commit!) }, null, 2)}\n`);
  };
  const RECORD = async (w: World): Promise<void> => {
    const review = join(w.jobs.iterationDir('app', T, 2), 'review.json');
    await writeFile(review, `${JSON.stringify({ ...JSON.parse(await readFile(review, 'utf8')) as Fields, verdict: 'clean', items: [] }, null, 2)}\n`);
  };
  const NULLED = (w: World): Promise<void> => writeFile(join(w.jobs.iterationDir('app', T, 2), 'review.json'), 'null\n');
  for (const [index, [how, writers, what, change, options]] of ([
    ['accept', ['intent:settle'], 'the worktree and meta.json with it', BOTH], ['accept', ['final'], 'the worktree and meta.json with it', BOTH],
    ['accept', ['intent:settle'], 'the rule checks\' finding in meta.json', withoutRules, RULED], ['accept', ['intent:settle'], 'the judged files in meta.json', withoutFile, RULED],
    ['accept', ['intent:settle'], 'the worktree', TREE], ['accept', ['apply:settle'], 'review.json', RECORD], ['accept', ['intent:settle', 'write:awaiting_review'], 'the worktree', TREE],
    ['accept', ['final'], 'review.json', RECORD], ['decision', ['intent:decision'], 'review.json', RECORD], ['decision', ['final'], 'the worktree', TREE],
    ['accept', ['intent:settle'], 'review.json, now null,', NULLED],
  ] as Array<['accept' | 'decision', string[], string, (w: World) => Promise<void>, Options?]>).entries()) {
    test(`${how}, all accepted, ${what} changed after ${writers.at(-1)}: the pickup stops with workflow_recovery_invalid naming the round, the choices kept, never Clean; another pickup adds nothing`, TIMEOUT, async () => {
      let before = '';
      const w = await cutAt(`changed-${index}`, how, writers, { ...(options === undefined ? {} : { options }), between: change, answer: async (each) => {
        before = (await checkpointOf(each)).position.attempt!;
        await (how === 'decision' ? accepting(each) : settled(each, 'R1', 'accept').then(() => settle(each, 'R2', 'accept')));
      } });
      await within(w, async () => {
        const job = await reached(w.jobs, atStop('workflow_recovery_invalid'));
        assert.match(job.error!.message, /The settled review round \(step review_round\) changed before its outcome was applied/);
        for (const pickup of ['first', 'second']) {
          const checkpoint = await onWorkflow(w);
          assert.ok(checkpoint.continuations, `${pickup}: the checkpoint has its continuations`);
          assert.deepEqual([await statuses(w), (await settlesOf(w)).map((event) => event.id)], [['R1:accepted_risk', 'R2:accepted_risk'], ['R1', 'R2']], pickup);
          assert.deepEqual(entered(checkpoint, before).filter((step) => step !== 'clean'), [], pickup);
          assert.notEqual(checkpoint.results.clean?.status, 'pass', pickup);
          assert.deepEqual([(await fakeLog(w.env)).length, (await reviewLog(w.env)).length, (await jobOf(w)).error], [2, 2, job.error], pickup);
          await (pickup === 'first' ? restarted(w, async () => undefined).then(quiet) : undefined);
        }
      });
    });
  }

  for (const [index, writers] of [['intent:settle', 'event:user_action', 'record:job_write'], ['ledger', 'apply:settle', 'write:needs_human'], ['ledger', 'ledger', 'final']].entries()) {
    test(`a finding each reviewer disputes, the first one's settlement cut right after ${writers.join(', then ')}: the stop and the finding left to settle agree after two pickups; the last settlement then goes on to Clean`, TIMEOUT, async () => {
      const w = await cutAt(`joint-${index}`, 'accept', writers, {
        options: { reviews: [FOUND, verdict([AGAIN[0]!])], codex: [CLEAN, verdict([AGAIN[1]!])] },
        answer: (each) => settle(each, 'R1', 'accept'),
      });
      await within(w, async () => {
        for (const pickup of ['first', 'second']) {
          await reached(w.jobs, (job) => atStop('review_disputed')(job) && /R2/.test(job.error!.message) && !/R1/.test(job.error!.message));
          await quiet();
          assert.deepEqual([(await offerOf(w)).findings.map((finding) => finding.id), await statuses(w), (await settlesOf(w)).map((event) => event.id)], [['R2'], ['R1:accepted_risk', 'R2:contested'], ['R1']], pickup);
          await onWorkflow(w);
          await restarted(w, async () => undefined);
        }
        await settled(w, 'R2', 'accept');
        await reached(w.jobs, isReady);
        await onWorkflow(w);
        assert.deepEqual([await statuses(w), (await settlesOf(w)).map((event) => event.id), (await reviewLog(w.env)).length, (await codexLog(w.env)).length], [['R1:accepted_risk', 'R2:accepted_risk'], ['R1', 'R2'], 2, 2]);
      });
    });
  }

  for (const logged of [true, false]) {
    test(`the stored round's own Fix, its runner killed ${logged ? 'right after the event of the gate\'s level' : 'between the gate\'s level and its event'}: the pickup leaves the level recorded once, with its event, and sends the one Fix`, TIMEOUT, async () => {
      const w = await cutAt(`level-cut-${logged}`, 'accept', ['event:gate_level'], {
        options: DOCS_BLOCKED,
        answer: async (each) => {
          await gateSince(each, 'auto');
          await settled(each, 'R1', 'accept');
          await settle(each, 'R2', 'accept');
        },
        between: async (each) => {
          const log = await readFile(each.jobs.eventsPath('app', T), 'utf8');
          assert.ok(log.split('\n').at(-2)!.includes('"type":"gate_level"'), 'the last event before the cut');
          assert.deepEqual([(await jobOf(each)).state, await fixesOf(each), existsSync(fileOf(each, 'iterations/002/gate-level.json'))], ['needs_human', [1], true]);
          await (logged ? undefined : writeFile(each.jobs.eventsPath('app', T), log.split('\n').toSpliced(-2, 1).join('\n')));
        },
      });
      await within(w, () => levelBesideFix(w));
    });

    test(`the stored round applied on its way to Clean, its runner killed ${logged ? 'right after the event of the gate\'s level' : 'between the gate\'s level and its event'}: the pickup leaves the level recorded once, with its event, and goes on with no new review; another pickup adds nothing`, TIMEOUT, async () => {
      let written = '';
      const levelFile = (each: World): Promise<string> => readFile(fileOf(each, 'iterations/002/gate-level.json'), 'utf8');
      const w = await cutAt(`level-clean-cut-${logged}`, 'accept', ['event:gate_level'], {
        // The same documentation alone, with no other blocker; the third review would be a new one.
        options: { turns: [...DOCS_BLOCKED.turns!.slice(0, 2), PREPARED], reviews: [DOCS_BLOCKED.reviews![0], verdict([reopened('README.md', 'R1'), reopened('guide.md', 'R2')]), CLEAN] },
        answer: async (each) => {
          await gateSince(each, 'auto');
          await settled(each, 'R1', 'accept');
          await settle(each, 'R2', 'accept');
        },
        between: async (each) => {
          const log = await readFile(each.jobs.eventsPath('app', T), 'utf8');
          assert.ok(log.split('\n').at(-2)!.includes('"type":"gate_level"'), 'the last event before the cut');
          assert.equal((await jobOf(each)).state, 'awaiting_review');
          written = await levelFile(each);
          await (logged ? undefined : writeFile(each.jobs.eventsPath('app', T), log.split('\n').toSpliced(-2, 1).join('\n')));
        },
      });
      await within(w, async () => {
        for (const pickup of ['first', 'second']) {
          await reached(w.jobs, isReady);
          await onWorkflow(w);
          assert.deepEqual([await levelsOf(w), await levelFile(w), (await reviewLog(w.env)).length], [[[2, 'none', false]], written, 2], pickup);
          assert.deepEqual([(await eventsOf(w)).find((event) => event.type === 'gate_level')!.ts, await statuses(w), await fixesOf(w)], [(JSON.parse(written) as Fields).at, ['R1:accepted_risk', 'R2:accepted_risk'], [1]], pickup);
          await (pickup === 'first' ? restarted(w, async () => undefined).then(quiet) : undefined);
        }
      });
    });
  }

  test('a decision\'s answer recorded and nothing more: sf serve\'s restart carries it out once, no other answer needed', TIMEOUT, async () => {
    const w = await disputed('head-only', { overlay: BOUND, code: 'decision_requested', turns: [...DISPUTE, FIXED, PREPARED], reviews: [FOUND, REOPENED, CLEAN] });
    await within(w, async () => {
      const request = await requestOf(w);
      await recordedOnly(w, request, choices('must_fix', 'must_fix'));
      await reached(w.jobs, isReady);
      const after = await onWorkflow(w);
      assert.deepEqual([after.decision_requests![request]!.resolutions.length, after.decision_requests![request]!.continued, await statuses(w), (await settlesOf(w)).map((event) => event.id), await fixesOf(w)], [1, true, ['R1:fixed', 'R2:fixed'], ['R1', 'R2'], [1, 2]]);
    });
  });

  const SIBLINGS: Options = { overlay: BOUND, code: 'decision_requested', turns: [...DISPUTE, FIXED, PREPARED], reviews: [FOUND, REOPENED, CLEAN] };
  test('two requests at one stop answered by the user: the first held with nothing settled, the last leads both settlements on the frozen route', TIMEOUT, async () => {
    const w = await disputed('siblings', SIBLINGS);
    await within(w, async () => {
      const [first, second] = await siblings(w);
      // The first answer too is refused, nothing of it recorded, while the round's evidence is stale.
      const review = join(w.jobs.iterationDir('app', T, 2), 'review.json');
      const text = await readFile(review, 'utf8');
      await writeFile(review, text.replace(/("result_attempt":\s*\{[^}]*"id":\s*")[^"]*/, '$1another'));
      const saved = await recorded(w);
      const stale = await resolve(w, first, one('R1', 'accept_risk'));
      assert.deepEqual([stale.code, await recorded(w)], [1, saved]);
      assert.match(stale.stderr, /The settlement cannot go on: .*review\.json.*Nothing was changed\./);
      await writeFile(review, text);
      const held = await resolve(w, first, one('R1', 'accept_risk'));
      assert.equal(held.code, 0, held.stdout + held.stderr);
      assert.deepEqual([(await jobOf(w)).error?.code, await statuses(w), await settlesOf(w)], ['decision_requested', ['R1:contested', 'R2:contested'], []]);
      const last = await resolve(w, second, one('R2', 'must_fix'));
      assert.equal(last.code, 0, last.stdout + last.stderr);
      await siblingsCarried(w, first, second);
    });
  });

  test('a settlement by the user is held beside an answered Retry, which would lead, while another request is unanswered: it has the settlement\'s own route', TIMEOUT, async () => {
    const w = await disputed('siblings-retry', SIBLINGS);
    await within(w, async () => {
      const [first, second] = await siblings(w);
      await restarted(w, async () => {
        const checkpoint = await checkpointOf(w);
        const requests = checkpoint.decision_requests!;
        const offers = ['retry', 'stop'].map((handler) => ({ action: handler, handler, payload: { type: 'null' as const } }));
        const made = { ...requests[first]!.request, category: 'infrastructure_error', binding: 'infra', cause: { kind: 'infrastructure', code: 'tests_unavailable' }, offers, stop_code: 'tests_unavailable' } as WorkflowDecisionRequestV1;
        const infra = { ...made, id: requestId(made) };
        requests[infra.id] = { ...requests[first]!, request: infra, resolutions: [] };
        resolveRequest(requests, { requestId: infra.id, priorHead: null, action: 'retry', payload: null, actor: 'user', at: new Date().toISOString(), reason: 'Again.' });
        await writeFile(fileOf(w, CHECKPOINT_FILE), JSON.stringify(checkpoint));
      });
      const held = await resolve(w, first, one('R1', 'accept_risk'));
      assert.equal(held.code, 0, held.stdout + held.stderr);
      const requests = (await checkpointOf(w)).decision_requests!;
      assert.deepEqual([(await jobOf(w)).error?.code, [first, second].map((id) => [requests[id]!.head !== null, requests[id]!.consumed]), await statuses(w)], ['decision_requested', [[true, null], [false, null]], ['R1:contested', 'R2:contested']]);
    });
  });

  test('two requests at one stop, both answers recorded and nothing more: sf serve\'s restart carries both out once', TIMEOUT, async () => {
    const w = await disputed('siblings-head', SIBLINGS);
    await within(w, async () => {
      const [first, second] = await siblings(w);
      assert.equal((await resolve(w, first, one('R1', 'accept_risk'))).code, 0);
      await recordedOnly(w, second, one('R2', 'must_fix'));
      await siblingsCarried(w, first, second);
    });
  });

  for (const [index, writers] of [['intent:decision', 'ledger', 'event:user_action', 'apply:decision'], ['ledger', 'attempt', 'write:working']].entries()) {
    test(`two requests at one stop, the last answer's runner killed right after ${writers.join(', then ')}: both settlements carried out once`, TIMEOUT, async () => {
      let ids: [string, string] = ['', ''];
      const w = await cutAt(`siblings-cut-${index}`, 'decision', writers, { answer: async (each) => {
        ids = await siblings(each);
        assert.equal((await resolve(each, ids[0], one('R1', 'accept_risk'))).code, 0);
        await resolve(each, ids[1], one('R2', 'must_fix'));
      } });
      await within(w, () => siblingsCarried(w, ...ids));
    });
  }
});
