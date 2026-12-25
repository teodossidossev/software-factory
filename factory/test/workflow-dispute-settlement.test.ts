// The user's settlement of a review_disputed stop on the workflow engine
// (src/execution/workflow-dispute-settlement.ts), with the real sf serve, runner and CLI, the fake
// Claude and the fake Codex: two contested findings the review reopens, settled through sf settle, the
// dashboard's Settle and sf decision resolve. The run stays on its frozen workflow: every finding
// accepted goes on to Clean with no new review; one to fix is one Fix in the Implementer's session,
// then a fresh review, the tests and the E2E run. Then the paths that stay as they were (a round without
// the gate's verdict, a batch's Yes, a workflow without the stock routes, its own command_settle,
// classic and pinned runs), the refusals that write nothing (stale evidence, a spent budget), the stale
// checks and the withheld approval that keep the change from delivery. A runner killed at each write of the
// handoff is workflow-dispute-kill.test.ts's; what its pickup finds changed, and what else it carries on,
// workflow-dispute-recovery.test.ts's. The jobs run eight at a time.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { noAnswerRoute } from '../src/execution/workflow-decision-continue.js';
import { disputeRoutes } from '../src/execution/workflow-dispute-settlement.js';
import { userActionsOf } from '../src/goals.js';
import { GoalsRecords } from '../src/goals-records.js';
import { ARBITER_RULES_VERSION } from '../src/workflow-arbiter.js';
import { CHECKPOINT_FILE, type WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import { type ArbitrationRecordV1, requestId } from '../src/workflow-decision-records.js';
import { SNAPSHOT_FILE, workflowSnapshotDigest, type WorkflowSnapshotV1 } from '../src/workflow-snapshot.js';
import { act } from './support/dashboard-client.js';
import { AGAIN, atStop, begun, BOUND, changedMeta, checkpointOf, choices, CLEAN, DISPUTE, disputed, DISPUTES, DOCS_BLOCKED, entered, eventsOf, type Fields, fileOf, FIXED, fixesOf, fixText, FOUND, gateSince, isReady, item, jobOf, jsonOf, levelBesideFix, levelsOf, type Meta, offerOf, one, onWorkflow, type Options, OVERLAY, PREPARED, reached, recorded, reopened, REOPENED, requestOf, resolve, restarted, RULED, settle, settled, settlesOf, statuses, T, TIMEOUT, verdict, within, withoutFile, withoutRules, type World } from './support/dispute-world.js';
import { codexLog, codexScript, type Env, fakeCodex, fakeLog, git, reviewLog, runCli } from './support/harness.js';

// The bound result of the stopped round's Claude review.
const claudeResult = (checkpoint: WorkflowCheckpointV1): string => checkpoint.attempts[checkpoint.joins![checkpoint.position.attempt!]!.childAttempts.claude_review!]!.resultRef!.path;

// The settlement with nothing to go on from: refused, the finding open and the run untouched; the message its refusal names goes on.
async function refusedThenTold(w: World, id: string, decision: 'accept' | 'fix' = 'accept'): Promise<void> {
  const before = await recorded(w);
  const refused = await settle(w, id, decision);
  assert.equal(refused.code, 1, refused.stdout);
  assert.ok((refused.stdout + refused.stderr).includes(`The workflow engine has no route for Settle here. Nothing was changed. Send a message that says what to do next, or start again with the files: sf restart app ${T} --keep-files.`), refused.stdout + refused.stderr);
  assert.deepEqual([await recorded(w), (await statuses(w)).find((each) => each.startsWith(`${id}:`))], [before, `${id}:contested`]);
  const told = await runCli(w.env, ['say', 'app', T, 'Keep it as it is.']);
  assert.equal(told.code, 0, told.stdout + told.stderr);
}

// The run's frozen workflow as another claim would have frozen it: its payload changed, the digest
// computed again and the checkpoint's with it.
async function refrozen(w: World, change: (payload: WorkflowSnapshotV1) => void): Promise<void> {
  await restarted(w, async () => {
    const { payload } = await jsonOf<{ payload: WorkflowSnapshotV1 }>(w, SNAPSHOT_FILE);
    change(payload);
    const digest = workflowSnapshotDigest(payload);
    await writeFile(fileOf(w, SNAPSHOT_FILE), `${JSON.stringify({ digest, payload }, null, 2)}\n`);
    await writeFile(fileOf(w, CHECKPOINT_FILE), JSON.stringify({ ...(await checkpointOf(w)), snapshot_digest: digest }));
    w.frozen = await readFile(fileOf(w, SNAPSHOT_FILE));
  });
}

const post = (w: World, body: unknown): ReturnType<typeof act> => act(w.served.dashboard!, `api/jobs/app/${T}/settle`, body);

// The rule's file in the first iteration's list too, so a delta since then does not judge it.
async function otherDelta(w: World): Promise<void> {
  const { files } = await jsonOf<Meta>(w, 'iterations/002/meta.json');
  await writeFile(fileOf(w, 'iterations/001/meta.json'), JSON.stringify({ ...(await jsonOf<Meta>(w, 'iterations/001/meta.json')), files }));
  await changedMeta(w, (saved) => ({ delta: { from: 1, from_tree: saved.commit_tree, files: [] } }));
}

describe('a dispute settled on the workflow engine', { concurrency: 8 }, () => {
  test('sf settle, all accepted: the first choice keeps the stop with the other due; the last goes on to Clean with no new review, unpinned, its usage carried; nothing is pushed while the user\'s Approve is withheld, and the approved commit is',TIMEOUT, async () => {
    const w = await disputed('accept', { reviews: [FOUND, REOPENED, CLEAN], origin: true });
    await within(w, async () => {
      const stopped = await jobOf(w);
      const before = await checkpointOf(w);
      const bound = await readFile(fileOf(w, claudeResult(before)));
      await settled(w, 'R1', 'accept', 'Rare.');
      const held = await jobOf(w);
      assert.deepEqual([held.state, held.error, held.updated_at], ['needs_human', stopped.error, stopped.updated_at], 'the original stop');
      assert.deepEqual(await statuses(w), ['R1:accepted_risk', 'R2:contested']);
      assert.deepEqual((await settlesOf(w)).map((event) => event.id), ['R1']);
      assert.equal((await checkpointOf(w)).continuations, undefined);
      assert.deepEqual((await offerOf(w)).findings.map((finding) => finding.id), ['R2']);
      const again = await settle(w, 'R1', 'fix');
      assert.deepEqual([again.code, /R1/.test(again.stderr)], [1, true], again.stdout + again.stderr);

      await settled(w, 'R2', 'accept', 'Rare', 'too.');
      const ready = await reached(w.jobs, isReady);
      const after = await onWorkflow(w);
      assert.deepEqual(await statuses(w), ['R1:accepted_risk', 'R2:accepted_risk']);
      assert.deepEqual((await settlesOf(w)).map((event) => [event.id, event.decision]), [['R1', 'accept'], ['R2', 'accept']]);
      assert.equal((await reviewLog(w.env)).length, 2, 'no new review');
      assert.equal(entered(after, before.position.attempt!)[0], 'clean');
      assert.deepEqual(Object.keys(after.continuations!), [`command:settle:${before.position.attempt}`]);
      assert.deepEqual(after.attempts[before.position.attempt!], before.attempts[before.position.attempt!], 'the stopped attempt is kept');
      assert.ok(after.usage.claude_usd.total >= before.usage.claude_usd.total && before.usage.claude_usd.total > 0, 'the usage is carried');
      assert.deepEqual(await readFile(fileOf(w, claudeResult(before))), bound, 'the reviewer\'s result is kept');
      assert.equal(await w.jobs.readGateOverride('app', T, 2), undefined);
      assert.deepEqual([await fixesOf(w), ready.mr], [[1], null]);
      // Nothing is pushed while the Approve is withheld, another pickup included; given, the same job is pushed.
      const pushed = (): string => git(w.repo, 'ls-remote', 'origin', `refs/heads/${ready.branch}`).trim();
      await restarted(w, async () => undefined);
      await new Promise((done) => setTimeout(done, 1_500));
      assert.deepEqual([(await jobOf(w)).state, pushed()], ['ready_for_human_review', '']);
      const unnamed = await runCli(w.env, ['approve', 'app', T]);
      assert.equal(unnamed.code, 1, unnamed.stdout);
      const commit = /needs your approval of this run and of the commit it sends \(([0-9a-f]{40})\)/.exec(unnamed.stderr)?.[1];
      assert.deepEqual([typeof commit, (await jobOf(w)).state, pushed()], ['string', 'ready_for_human_review', ''], unnamed.stderr);
      const approved = await runCli(w.env, ['approve', '--commit', commit!, 'app', T]);
      assert.equal(approved.code, 0, approved.stdout + approved.stderr);
      const done = await reached(w.jobs, (job) => job.state === 'pushed');
      assert.equal(pushed().split(/\s/u)[0], done.prepared_commit);
    });
  });

  // The MR text turn is held while the evidence of the checks, which ran before it, is made stale.
  const HELD_TEXT = { ...PREPARED, startFile: 'text-started', waitFile: 'text-release' };
  const beforeTheFloor = async (w: World, change: () => Promise<void>): Promise<void> => {
    await settled(w, 'R1', 'accept');
    await settled(w, 'R2', 'accept');
    await begun(w.env, 'text-started');
    await change();
    await writeFile(join(w.env.home, 'text-release'), '');
  };
  for (const kind of ['tests', 'e2e'] as const) {
    test(`all accepted, the ${kind} evidence of another tree by the time of the quality floor: workflow_floor_unmet naming it, nothing committed or pushed, unpinned`, TIMEOUT, async () => {
      const w = await disputed(`floor-${kind}`, { turns: [...DISPUTE, HELD_TEXT], e2e: 'echo e2e passed', origin: true });
      await within(w, async () => {
        await beforeTheFloor(w, async () => {
          const record = await w.jobs.readTests('app', T, 2, kind);
          assert.equal(record?.outcome, 'passed');
          await w.jobs.writeTests('app', T, 2, { ...record!, tree: 'a'.repeat(40) }, kind);
        });
        const job = await reached(w.jobs, atStop('workflow_floor_unmet'));
        assert.match(job.error!.message, new RegExp(`The quality floor is not met before the commit \\(${kind}: no_reusable_pass`));
        assert.equal(job.prepared_commit ?? null, null);
        assert.equal(git(w.repo, 'ls-remote', 'origin', `refs/heads/${job.branch}`), '');
        const approved = await runCli(w.env, ['approve', 'app', T]);
        assert.equal(approved.code, 1, approved.stdout);
        await onWorkflow(w);
        assert.deepEqual(await statuses(w), ['R1:accepted_risk', 'R2:accepted_risk']);
      });
    });
  }

  test('all accepted, the worktree changed after its tests and E2E run: the review, the tests and the E2E run are done again on the new tree before the commit', TIMEOUT, async () => {
    const w = await disputed('floor-tree', { turns: [...DISPUTE, HELD_TEXT], reviews: [FOUND, REOPENED, CLEAN], e2e: 'echo e2e passed' });
    await within(w, async () => {
      const counted = async (): Promise<number[]> => {
        const events = await eventsOf(w);
        return [(await reviewLog(w.env)).length, ...['tests_started', 'e2e_started'].map((type) => events.filter((event) => event.type === type).length)];
      };
      await beforeTheFloor(w, async () => {
        assert.deepEqual(await counted(), [2, 1, 1], 'checked once, on the tree both reviews read');
        await writeFile(join((await jobOf(w)).worktree!, 'late.txt'), 'late\n');
      });
      await reached(w.jobs, isReady);
      assert.deepEqual(await counted(), [3, 2, 2]);
      // The delivery's own rebuild of a tree changed after its checks stays on the workflow.
      assert.deepEqual([(await jobOf(w)).workflow_superseded, Object.values((await checkpointOf(w)).continuations!).every((record) => record.continued_at !== null)], [undefined, true]);
    });
  });

  test('sf settle, all to fix, at a round limit of 1: the user\'s one Fix of both is sent in the same session with the frozen model, then a fresh review with its frozen model and hook, the tests and the E2E run', TIMEOUT, async () => {
    const hook = '#!/bin/sh\necho \'{"schema_version":1}\'\n';
    const w = await disputed('fix', {
      turns: [...DISPUTE, FIXED, PREPARED], reviews: [FOUND, REOPENED, CLEAN], e2e: 'echo e2e passed', extra: { SF_MAX_ITERATIONS: '1' }, hook,
      overlay: OVERLAY('bindings:', '  hooks:', `    lint: {script: lint, sha256: ${createHash('sha256').update(hook).digest('hex')}, timeout_ms: 30000}`, 'steps:', '  fix:', '    model: own-fix', '  claude_review:', '    model: own-review', '    hooks: {after: [lint]}'),
    });
    await within(w, async () => {
      const before = await checkpointOf(w);
      // The workspace's overlay changed since: the claim's frozen one stays.
      await writeFile(join(w.env.config, 'workflows', 'app.yaml'), OVERLAY('steps:', '  fix:', '    model: other-fix', '  claude_review:', '    model: other-review'));
      await settled(w, 'R1', 'fix', 'Check', 'it.');
      await settled(w, 'R2', 'fix');
      await reached(w.jobs, isReady);
      const after = await onWorkflow(w);
      assert.deepEqual(await fixesOf(w), [1, 2]);
      const fix = await fixText(w, 2);
      assert.match(fix, /Review by the user: .*R1, R2 to fix\./);
      assert.match(fix, /\[R1, major\].*Check it\./);
      assert.match(fix, /\[R2, major\]/);
      assert.deepEqual(await statuses(w), ['R1:fixed', 'R2:fixed']);
      assert.deepEqual(entered(after, before.position.attempt!).slice(0, 3), ['fix', 'review_round', 'clean']);
      const runs = await fakeLog(w.env);
      assert.equal(new Set(runs.map((run) => run.sessionId)).size, 1, 'the Implementer\'s session goes on');
      const reviews = await reviewLog(w.env);
      assert.deepEqual([reviews.length, runs[2]!.argv.join(' ').includes('own-fix'), reviews[2]!.argv.join(' ').includes('own-review')], [3, true, true]);
      assert.deepEqual((after.hook_receipts ?? []).map((receipt) => receipt.outcome), ['ok', 'ok', 'ok'], 'the hook ran after each review');
      assert.deepEqual([(await jsonOf<Fields>(w, 'tests-3.json')).outcome, (await jsonOf<Fields>(w, 'e2e-3.json')).outcome], ['passed', 'passed']);
      assert.deepEqual(after.counters.edgeUses, before.counters.edgeUses, 'the user\'s Fix uses no review_fix');
    });
  });

  test('sf settle, mixed, with the Codex gate deciding: the accepted risk stays out of the Fix and of the next gate\'s findings, which the fresh round reviews', TIMEOUT, async () => {
    const w = await disputed('mixed', { turns: [...DISPUTE, FIXED, PREPARED], reviews: [CLEAN, CLEAN, CLEAN], codex: [FOUND, REOPENED, verdict([reopened('README.md', 'R1')])] });
    await within(w, async () => {
      await settled(w, 'R1', 'accept', 'Rare.');
      await settled(w, 'R2', 'fix');
      await reached(w.jobs, isReady);
      await onWorkflow(w);
      const fix = await fixText(w, 2);
      assert.deepEqual([/\[R2, major\]/.test(fix), /\[R1,/.test(fix)], [true, false], fix);
      assert.deepEqual(await statuses(w), ['R1:accepted_risk', 'R2:fixed']);
      assert.deepEqual([(await reviewLog(w.env)).length, (await codexLog(w.env)).length], [3, 3]);
    });
  });

  test('sf settle, all accepted, the gate\'s verdict and the review\'s bound to this tree: Clean with neither run again and no gate override', TIMEOUT, async () => {
    const w = await disputed('gate-accept', { reviews: [CLEAN, CLEAN], codex: [FOUND, REOPENED] });
    await within(w, async () => {
      await settled(w, 'R1', 'accept');
      await settled(w, 'R2', 'accept');
      await reached(w.jobs, isReady);
      await onWorkflow(w);
      assert.deepEqual([(await reviewLog(w.env)).length, (await codexLog(w.env)).length, await w.jobs.readGateOverride('app', T, 2)], [2, 2, undefined]);
    });
  });

  test('sf settle, all accepted, another blocker open: it is the review\'s own Fix (review_fix used once), without the accepted risks; failed tests are a Tests Fix, never delivered', TIMEOUT, async () => {
    const w = await disputed('unrelated', {
      turns: [...DISPUTE, { write: { 'a.txt': 'b\n' }, text: '| R3 | fixed | Checked now. |' }, { write: { 'ok.txt': 'ok\n' }, text: 'Tests fixed.' }, PREPARED],
      reviews: [FOUND, verdict([...AGAIN, item('a.txt', { severity: 'blocker' })]), CLEAN, CLEAN], test: 'test -f ok.txt',
    });
    await within(w, async () => {
      const before = await checkpointOf(w);
      await settled(w, 'R1', 'accept');
      await settled(w, 'R2', 'accept');
      await reached(w.jobs, isReady);
      const after = await onWorkflow(w);
      const [fix, tests] = [await fixText(w, 2), await fixText(w, 3)];
      assert.deepEqual([/\[R3, blocker\]/.test(fix), /\[R[12],/.test(fix)], [true, false], fix);
      assert.ok(!/\[R[12],/.test(tests), tests);
      assert.deepEqual(await statuses(w), ['R1:accepted_risk', 'R2:accepted_risk', 'R3:fixed']);
      assert.deepEqual([(await jsonOf<Fields>(w, 'tests-3.json')).outcome, (await jsonOf<Fields>(w, 'tests-4.json')).outcome], ['failed', 'passed']);
      const uses = (checkpoint: WorkflowCheckpointV1): number => Object.values(checkpoint.counters.edgeUses).reduce<number>((sum, count) => sum + (count ?? 0), 0);
      assert.equal(entered(after, before.position.attempt!)[0], 'fix');
      assert.ok(uses(after) > uses(before));
    });
  });

  for (const [name, one, two, ledger] of [['accept', 'accept_risk', 'accept_risk', ['R1:accepted_risk', 'R2:accepted_risk']], ['fix', 'must_fix', 'must_fix', ['R1:fixed', 'R2:fixed']], ['mixed', 'accept_risk', 'must_fix', ['R1:accepted_risk', 'R2:fixed']]] as const) {
    test(`sf decision resolve, ${name}: one consumed resolution leads ${name === 'accept' ? 'to Clean with no new review' : 'to one Fix and a fresh review'}, one settle event per entry, unpinned`, TIMEOUT, async () => {
      const w = await disputed(`decision-${name}`, { overlay: BOUND, code: 'decision_requested', turns: [...DISPUTE, ...(name === 'accept' ? [] : [FIXED]), PREPARED], reviews: [FOUND, REOPENED, CLEAN] });
      await within(w, async () => {
        const before = await checkpointOf(w);
        const request = await requestOf(w);
        if (name === 'accept') {
          // Refused with nothing written: a stale head, a payload that leaves a finding out, then a reviewer's result changed since.
          const saved = await recorded(w);
          const stale = await resolve(w, request, choices(one, two), 'a'.repeat(64));
          assert.match(stale.stderr, /was answered meanwhile; list it again/);
          assert.equal((await resolve(w, request, JSON.stringify([{ id: 'R1', choice: one }]))).code, 1);
          const bound = fileOf(w, claudeResult(before));
          await rename(bound, `${bound}.away`);
          assert.equal((await resolve(w, request, choices(one, two))).code, 1);
          await rename(`${bound}.away`, bound);
          assert.deepEqual(await recorded(w), saved);
        }
        const answered = await resolve(w, request, choices(one, two));
        assert.equal(answered.code, 0, answered.stdout + answered.stderr);
        await reached(w.jobs, isReady);
        const after = await onWorkflow(w);
        const entry = after.decision_requests![request]!;
        assert.deepEqual([entry.continued, entry.resolutions.length, Object.keys(after.continuations!)], [true, 1, [`decision:${entry.consumed}`]]);
        assert.deepEqual(await statuses(w), ledger);
        assert.deepEqual((await settlesOf(w)).map((event) => event.id), ['R1', 'R2']);
        assert.equal(entered(after, before.position.attempt!)[0], name === 'accept' ? 'clean' : 'fix');
        assert.deepEqual([(await reviewLog(w.env)).length, await fixesOf(w)], name === 'accept' ? [2, [1]] : [3, [1, 2]]);
      });
    });
  }

  for (const [name, ticked, ledger] of [['fix', ['R1', 'R2'], ['R1:fixed', 'R2:fixed']], ['mixed', ['R2'], ['R1:accepted_risk', 'R2:fixed']]] as const) {
    test(`the dashboard's Settle, ${name}: the ticked findings are one Fix with the note, the others accepted risks; one Settle event and one on the Goals page, unpinned`, TIMEOUT, async () => {
      const w = await disputed(`batch-${name}`, { turns: [...DISPUTE, FIXED, PREPARED], reviews: [FOUND, REOPENED, CLEAN] });
      await within(w, async () => {
        const before = await checkpointOf(w);
        const offer = await offerOf(w);
        assert.deepEqual(offer.findings.map((finding) => finding.id), ['R1', 'R2']);
        const saved = await recorded(w);
        for (const [body, status, code] of [[{ offer_id: 'f'.repeat(24), selected_ids: ['R1'] }, 409, 'invalid_state'], [{ offer_id: offer.offer_id, selected_ids: ['R9'] }, 400, 'invalid_content'], [{ offer_id: offer.offer_id, selected_ids: [] }, 400, 'invalid_content']] as const) {
          const refusal = await post(w, body);
          assert.deepEqual([refusal.status, (JSON.parse(refusal.body) as { error: { code: string } }).error.code], [status, code], refusal.body);
        }
        assert.deepEqual(await recorded(w), saved);
        const done = await post(w, { offer_id: offer.offer_id, selected_ids: ticked, note: 'Greet in German.' });
        assert.deepEqual([done.status, JSON.parse(done.body)], [200, { ok: true, result: { state: 'working' } }]);
        await reached(w.jobs, isReady);
        const after = await onWorkflow(w);
        assert.deepEqual(await statuses(w), ledger);
        assert.deepEqual((await settlesOf(w)).map((event) => [event.id, event.offer_id]), [[undefined, offer.offer_id]]);
        const fix = await fixText(w, 2);
        assert.deepEqual([/\[R1, major\]/.test(fix), /\[R2, major\].*Greet in German\./.test(fix), await fixesOf(w)], [name === 'fix', true, [1, 2]], fix);
        assert.equal(entered(after, before.position.attempt!)[0], 'fix');
        assert.equal(userActionsOf(await new GoalsRecords(w.jobs).job({ workspace: 'app', name: T, archived: false, job: await jobOf(w) })).settle, 1);
      });
    });
  }

  test('one finding settled to fix by sf settle, then the other ticked in the dashboard: one Fix with both, each with its note', TIMEOUT, async () => {
    const w = await disputed('batch-after', { turns: [...DISPUTE, FIXED, PREPARED], reviews: [FOUND, REOPENED, CLEAN] });
    await within(w, async () => {
      await settled(w, 'R1', 'fix', 'Greet by name.');
      const offer = await offerOf(w);
      assert.deepEqual(offer.findings.map((finding) => finding.id), ['R2']);
      const done = await post(w, { offer_id: offer.offer_id, selected_ids: ['R2'], note: 'Greet in German.' });
      assert.deepEqual([done.status, JSON.parse(done.body)], [200, { ok: true, result: { state: 'working' } }]);
      assert.deepEqual((await w.jobs.readLedger('app', T)).map((entry) => [entry.status, entry.asked]), [['user_fix', 2], ['user_fix', 2]]);
      await reached(w.jobs, isReady);
      await onWorkflow(w);
      const fix = await fixText(w, 2);
      assert.deepEqual([/R1, R2 to fix\./.test(fix), /\[R1, major\].*Greet by name\./.test(fix), /\[R2, major\].*Greet in German\./.test(fix)], [true, true, true], fix);
      assert.deepEqual([await fixesOf(w), await statuses(w), (await settlesOf(w)).map((event) => event.id ?? event.offer_id)], [[1, 2], ['R1:fixed', 'R2:fixed'], ['R1', offer.offer_id]]);
    });
  });

  // The hook of the Claude review: it returns a blocker while a.txt holds the line the dispute's turn wrote.
  const BLOCKING_HOOK = '#!/bin/sh\nif grep -qx a a.txt 2>/dev/null; then echo \'{"schema_version":1,"findings":[{"severity":"blocker","path":"a.txt","line":1,"text":"a.txt greets nobody."}]}\'; else echo \'{"schema_version":1}\'; fi\n';
  const HOOKED: Options = {
    hook: BLOCKING_HOOK, turns: [...DISPUTE, { write: { 'a.txt': 'b\n' }, text: '| R3 | fixed | Checked now. |' }, PREPARED], reviews: [FOUND, REOPENED, CLEAN],
    overlay: OVERLAY('bindings:', '  hooks:', `    lint: {script: lint, sha256: ${createHash('sha256').update(BLOCKING_HOOK).digest('hex')}, timeout_ms: 30000}`, 'steps:', '  claude_review:', '    hooks: {after: [lint]}'),
  };
  test('all accepted beside a blocker the review\'s hook returned: never Clean on the review alone; the hook\'s finding is the round\'s own Fix, then a fresh review', TIMEOUT, async () => {
    const w = await disputed('hook-blocker', HOOKED);
    await within(w, async () => {
      const before = await checkpointOf(w);
      assert.deepEqual((before.hook_receipts ?? []).map((receipt) => receipt.additions?.findings.length), [0, 1]);
      await settled(w, 'R1', 'accept');
      await settled(w, 'R2', 'accept');
      await reached(w.jobs, isReady);
      const after = await onWorkflow(w);
      assert.deepEqual(entered(after, before.position.attempt!).slice(0, 3), ['fix', 'review_round', 'clean']);
      const fix = await fixText(w, 2);
      assert.match(fix, /\[R3, blocker\] `a\.txt:1`: a\.txt greets nobody\. Expected: The workflow's hook lint no longer returns it\./);
      assert.ok(!/\[R[12],/.test(fix), fix);
      assert.deepEqual([await statuses(w), (await reviewLog(w.env)).length], [['R1:accepted_risk', 'R2:accepted_risk', 'R3:fixed'], 3]);
    });
  });

  test('all accepted beside a finding of the rule checks: refused while meta.json no longer gives it (the finding, its judged file, or the delta changed); whole again, it is the round\'s own Fix', TIMEOUT, async () => {
    const w = await disputed('rule', RULED);
    await within(w, async () => {
      await settled(w, 'R1', 'accept');
      const meta = join(w.jobs.iterationDir('app', T, 2), 'meta.json');
      const text = await readFile(meta, 'utf8');
      const first = await readFile(fileOf(w, 'iterations/001/meta.json'), 'utf8');
      const saved = await recorded(w);
      for (const change of [withoutRules, withoutFile, otherDelta]) {
        await change(w);
        const answer = await settle(w, 'R2', 'accept');
        assert.equal(answer.code, 1, answer.stdout);
        assert.match(answer.stderr, /The settlement cannot go on: the iteration's meta\.json no longer gives the findings of the stopped round\. Nothing was changed\./);
        assert.deepEqual(await recorded(w), saved);
        await writeFile(meta, text);
        await writeFile(fileOf(w, 'iterations/001/meta.json'), first);
      }
      await settled(w, 'R2', 'accept');
      await reached(w.jobs, isReady);
      await onWorkflow(w);
      assert.match(await fixText(w, 2), /\[R3, major\] `a\.txt`: Breaks the workspace's rule no-a\./);
      assert.deepEqual(await statuses(w), ['R1:accepted_risk', 'R2:accepted_risk', 'R3:fixed']);
    });
  });

  test('a decision\'s answer beside a finding of the rule checks: refused, not recorded, while its file is no longer among meta.json\'s judged ones', TIMEOUT, async () => {
    const w = await disputed('decision-rule', { ...RULED, overlay: BOUND, code: 'decision_requested' });
    await within(w, async () => {
      const request = await requestOf(w);
      await withoutFile(w);
      const saved = await recorded(w);
      const answer = await resolve(w, request, choices('accept_risk', 'accept_risk'));
      assert.equal(answer.code, 1, answer.stdout);
      assert.match(answer.stderr, /meta\.json no longer gives the findings of the stopped round\. Nothing was changed\./);
      assert.deepEqual(await recorded(w), saved);
    });
  });

  test('all accepted, a rule finding of the first Fix left open by an iteration whose rules could not run: the round\'s own Fix, never Clean with it open', TIMEOUT, async () => {
    const rules = [{ id: 'no-a', message: 'No bare a.', added_line: '^a$' }];
    const checks = (env: Env, app: unknown[]): Promise<void> => writeFile(join(env.config, 'checks.json'), JSON.stringify({ version: 1, workspaces: { app } }));
    const w = await disputed('rule-open', {
      checks: rules, reviews: [FOUND, REOPENED, CLEAN],
      turns: [
        { ...DISPUTE[0]!, write: { ...DISPUTE[0]!.write, 'a.txt': 'a\n' } }, { ...DISPUTE[1]!, write: { 'b.txt': 'b\n' }, startFile: 'contest-started', waitFile: 'contest-release' },
        { write: { 'a.txt': 'b\n' }, text: '| R3 | fixed | Changed now. |' }, PREPARED,
      ],
      meanwhile: async (env) => {
        await begun(env, 'contest-started');
        await checks(env, []);
        await writeFile(join(env.home, 'contest-release'), '');
      },
    });
    await within(w, async () => {
      assert.deepEqual(await statuses(w), ['R1:contested', 'R2:contested', 'R3:open']);
      await checks(w.env, rules);
      const before = await checkpointOf(w);
      await settled(w, 'R1', 'accept');
      await settled(w, 'R2', 'accept');
      await reached(w.jobs, isReady);
      assert.deepEqual(entered(await onWorkflow(w), before.position.attempt!).slice(0, 3), ['fix', 'review_round', 'clean']);
      const fix = await fixText(w, 2);
      assert.deepEqual([/\[R3, major\] `a\.txt`: Breaks the workspace's rule no-a\./.test(fix), /\[R[12],/.test(fix)], [true, false], fix);
      assert.deepEqual([await statuses(w), (await reviewLog(w.env)).length], [['R1:accepted_risk', 'R2:accepted_risk', 'R3:fixed'], 3]);
    });
  });

  test('the dashboard\'s offer showing a finding of a gate.json that took no part in the round: refused, ticked or not, the ledger unchanged; without that file the reloaded offer is settled', TIMEOUT, async () => {
    const w = await disputed('batch-stray', { turns: [...DISPUTE, FIXED, PREPARED], reviews: [FOUND, REOPENED, CLEAN] });
    await within(w, async () => {
      const gate = join(w.jobs.iterationDir('app', T, 2), 'gate.json');
      await writeFile(gate, `${JSON.stringify({
        reviewer: 'codex', verdict: 'fix', summary: 'Read.', items: [item('a.txt')], accepted_sensitive: [], tokens: { input: 1, cached_input: 0, output: 1 }, started_at: '2026-12-14T10:00:00.000Z', ended_at: '2026-12-14T10:01:00.000Z',
        result_attempt: { id: '20261214T100000000Z-00000000', path: 'iterations/002/gate.result-20261214T100000000Z-00000000.json' },
      }, null, 2)}\n`);
      const shown = await offerOf(w);
      const stray = shown.findings.find((finding) => finding.path === 'a.txt')!.id;
      const saved = await recorded(w);
      for (const ids of [['R1', 'R2', stray], ['R1', 'R2']]) {
        const refusal = await post(w, { offer_id: shown.offer_id, selected_ids: ids });
        const { error } = JSON.parse(refusal.body) as { error: { code: string; message: string } };
        assert.deepEqual([refusal.status, error.code], [409, 'invalid_state'], refusal.body);
        assert.match(error.message, /a reviewer that took no part in the stopped round/);
        assert.deepEqual(await recorded(w), saved);
      }
      await unlink(gate);
      const done = await post(w, { offer_id: (await offerOf(w)).offer_id, selected_ids: ['R1', 'R2'] });
      assert.equal(done.status, 200, done.body);
      await reached(w.jobs, isReady);
      await onWorkflow(w);
      assert.deepEqual(await statuses(w), ['R1:fixed', 'R2:fixed']);
    });
  });

  test('a supported route without its proof is refused (invalid_state, the reason named) with nothing written: a reviewer\'s result missing or changed, the round\'s own record, an interrupted read of review.json, a digest the stop did not record; whole again, it goes on', TIMEOUT, async () => {
    const w = await disputed('stale', {});
    await within(w, async () => {
      await settled(w, 'R1', 'accept');
      const result = fileOf(w, claudeResult(await checkpointOf(w)));
      const review = join(w.jobs.iterationDir('app', T, 2), 'review.json');
      const refusedNow = async (what: string): Promise<void> => {
        const saved = await recorded(w);
        for (const decision of ['accept', 'fix'] as const) {
          const answer = await settle(w, 'R2', decision);
          assert.equal(answer.code, 1, what);
          assert.match(answer.stderr, /The settlement cannot go on: .*Nothing was changed\./, what);
        }
        assert.deepEqual(await recorded(w), saved, what);
      };
      await rename(result, `${result}.away`);
      await refusedNow('the result missing');
      await writeFile(result, (await readFile(`${result}.away`, 'utf8')).replace('still greets', 'never greets'));
      await refusedNow('the result changed');
      await rename(`${result}.away`, result);
      const text = await readFile(review, 'utf8');
      await writeFile(review, text.slice(0, 20));
      await refusedNow('review.json cut off');
      await writeFile(review, text.replace(/("result_attempt":\s*\{[^}]*"id":\s*")[^"]*/, '$1another'));
      await refusedNow('review.json of another attempt');
      // Its attempt kept, what it says changed: a finding left out, and a sensitive path accepted that the review did not.
      type Saved = { items: unknown[]; accepted_sensitive: unknown[] };
      const rewrite = (change: (record: Saved) => Partial<Saved>): Promise<void> => {
        const record = JSON.parse(text) as Saved;
        return writeFile(review, `${JSON.stringify({ ...record, ...change(record) }, null, 2)}\n`);
      };
      await rewrite((record) => ({ items: record.items.slice(1) }));
      await refusedNow('a finding of review.json left out');
      await rewrite(() => ({ accepted_sensitive: [{ path: 'package.json', reason: 'Fine.' }] }));
      await refusedNow('an accepted path added to review.json');
      // The stop's row without a file's digest: a changed `reopens`, which no result keeps, is no longer seen; refused with the file changed or not.
      type Row = { to: string; results?: Array<{ path: string }> };
      const logged = await readFile(fileOf(w, 'decisions.jsonl'), 'utf8');
      const rows = logged.trim().split('\n').map((line) => JSON.parse(line) as Row);
      const last = rows.findLastIndex((row) => row.to === 'needs_human');
      const unnamed = (name: string): Promise<void> => writeFile(fileOf(w, 'decisions.jsonl'),
        rows.map((row, index) => `${JSON.stringify(index !== last ? row : { ...row, results: row.results!.filter(({ path }) => !path.includes(name)) })}\n`).join(''));
      await unnamed('/review.json');
      await rewrite((record) => ({ items: (record.items as Fields[]).map(({ reopens: _reopens, ...rest }) => rest) }));
      await refusedNow('no digest of review.json, its reopens left out');
      await writeFile(review, text);
      await refusedNow('no digest of review.json');
      await unnamed('review-round-');
      await refusedNow('no digest of the capture');
      await writeFile(fileOf(w, 'decisions.jsonl'), logged);
      // The round's capture itself, which the stop's decision row names.
      const capture = fileOf(w, rows.findLast((row) => row.to === 'needs_human')!.results!.find(({ path }) => path.includes('review-round-'))!.path);
      const round = await readFile(capture, 'utf8');
      await writeFile(capture, `${round.trimEnd()} \n`);
      await refusedNow('the capture changed');
      await writeFile(capture, round);
      await settled(w, 'R2', 'accept');
      await reached(w.jobs, isReady);
      await onWorkflow(w);
    });
  });

  test('a frozen budget spent refuses the last settlement: the user\'s Fix is not sent, the run keeps its workflow', TIMEOUT, async () => {
    const w = await disputed('budget', {});
    await within(w, async () => {
      await refrozen(w, (payload) => {
        payload.workflow.limits.cost_usd = 0.000001;
      });
      await settled(w, 'R1', 'fix');
      const saved = await statuses(w);
      const refusal = await settle(w, 'R2', 'fix');
      assert.equal(refusal.code, 1, refusal.stdout);
      assert.deepEqual([await statuses(w), await fixesOf(w), (await fakeLog(w.env)).length], [saved, [1], 2], refusal.stderr);
      await onWorkflow(w);
    });
  });

  test('a frozen budget spent refuses a decision\'s Fix before its answer is recorded', TIMEOUT, async () => {
    const w = await disputed('decision-budget', { overlay: BOUND, code: 'decision_requested' });
    await within(w, async () => {
      await refrozen(w, (payload) => {
        payload.workflow.limits.cost_usd = 0.000001;
      });
      // The request as made on that frozen workflow.
      await restarted(w, async () => {
        const checkpoint = await checkpointOf(w);
        const [entry] = Object.values(checkpoint.decision_requests!);
        const made = { ...entry!.request, snapshot_digest: checkpoint.snapshot_digest };
        const id = requestId(made);
        await writeFile(fileOf(w, CHECKPOINT_FILE), JSON.stringify({ ...checkpoint, decision_requests: { [id]: { ...entry!, request: { ...made, id } } } }));
      });
      const request = await requestOf(w);
      const saved = await recorded(w);
      const refusal = await resolve(w, request, choices('must_fix', 'must_fix'));
      assert.equal(refusal.code, 1, refusal.stdout);
      assert.match(refusal.stderr, /The settlement cannot go on: .*cost.*Nothing was changed\./i);
      assert.deepEqual(await recorded(w), saved);
    });
  });

  // An answer without a route: refused with its text, and the job's records as they were, no gate level decided for the iteration.
  async function unrouted(w: World, request: string, payload: string, iteration: number): Promise<void> {
    const files = async (): Promise<unknown[]> => [await recorded(w), (await readdir(w.jobs.iterationDir('app', T, iteration))).toSorted(), await readFile(join(w.jobs.iterationDir('app', T, iteration), 'meta.json'), 'utf8')];
    const saved = await files();
    const refusal = await resolve(w, request, payload);
    assert.equal(refusal.code, 1, refusal.stdout);
    assert.ok(refusal.stderr.includes(noAnswerRoute({ workspace: 'app', ticket: T }, 'settle_findings').message), refusal.stderr);
    assert.deepEqual(await files(), saved);
    assert.equal(await requestOf(w), request, 'still to answer');
  }
  const again = (w: World, request: string): ReturnType<typeof runCli> => runCli(w.env, ['decision', 'resolve', 'app', T, request, 'none', 'rerun_review', 'null', 'Look again.']);

  test('a decision\'s answer that accepts all, the gate turned on since the stop: refused with no gate level recorded while the gate would have to run; a new review then runs both', TIMEOUT, async () => {
    const w = await disputed('gate-since', { overlay: BOUND, code: 'decision_requested', reviews: [FOUND, REOPENED, CLEAN] });
    await within(w, async () => {
      await gateSince(w, 'full');
      const request = await requestOf(w);
      await unrouted(w, request, choices('accept_risk', 'accept_risk'), 2);
      const other = await again(w, request);
      assert.equal(other.code, 0, other.stdout + other.stderr);
      await reached(w.jobs, isReady);
      await onWorkflow(w);
      assert.deepEqual([await levelsOf(w), (await reviewLog(w.env)).length, (await codexLog(w.env)).length], [[[2, 'full', true]], 3, 1]);
    });
  });

  test('a decision\'s answer that accepts all, the gate turned on since the stop at a level that skips it: on to Clean on the review alone, the level recorded once by the round', TIMEOUT, async () => {
    const turns = [
      { write: { 'README.md': 'hello world\n', 'guide.md': 'guard\n' }, text: 'Report of iteration 1' },
      { write: { 'notes.md': 'a\n' }, text: '| R1 | contested | The reader is checked at README.md:1 |\n| R2 | contested | The guard is at guide.md:1 |' }, PREPARED,
    ];
    const w = await disputed('gate-skipped', { overlay: BOUND, code: 'decision_requested', turns, reviews: [verdict([item('README.md'), item('guide.md')]), verdict([reopened('README.md', 'R1'), reopened('guide.md', 'R2')])] });
    await within(w, async () => {
      await gateSince(w, 'auto');
      const answered = await resolve(w, await requestOf(w), choices('accept_risk', 'accept_risk'));
      assert.equal(answered.code, 0, answered.stdout + answered.stderr);
      await reached(w.jobs, isReady);
      await onWorkflow(w);
      assert.deepEqual([await statuses(w), await levelsOf(w), (await reviewLog(w.env)).length, await codexLog(w.env).catch(() => 'never ran')], [['R1:accepted_risk', 'R2:accepted_risk'], [[2, 'none', false]], 2, 'never ran']);
    });
  });

  test('a dispute settled all accepted beside another blocker, the gate turned on since the stop at a level that skips it: the stored round is its own Fix, and the level of its iteration is recorded once, with its event', TIMEOUT, async () => {
    const w = await disputed('gate-skipped-fix', DOCS_BLOCKED);
    await within(w, async () => {
      await gateSince(w, 'auto');
      await settled(w, 'R1', 'accept');
      await settled(w, 'R2', 'accept');
      await levelBesideFix(w);
    });
  });

  test('a decision\'s answer to an escalation that leaves the contests of an earlier dispute unsettled: refused with nothing recorded, whatever its choice; a new review then goes on', TIMEOUT, async () => {
    // The dispute answered by a new review, which raises another finding; its Fix turn asks the user about that one.
    const w = await disputed('left-over', { overlay: BOUND, code: 'decision_requested', turns: [...DISPUTE, { text: '| R3 | escalated | Which reader? |' }, PREPARED], reviews: [FOUND, REOPENED, verdict([item('a.txt')]), CLEAN] });
    await within(w, async () => {
      const first = await again(w, await requestOf(w));
      assert.equal(first.code, 0, first.stdout + first.stderr);
      await reached(w.jobs, (job) => job.iteration === 3 && atStop('decision_requested')(job));
      const request = await requestOf(w);
      const entry = (await checkpointOf(w)).decision_requests![request]!;
      assert.deepEqual([entry.request.cause, await statuses(w)], [{ kind: 'dispute', code: 'escalated', ledger_ids: ['R3'] }, ['R1:contested', 'R2:contested', 'R3:escalated']]);
      for (const choice of ['accept_risk', 'must_fix']) {
        await unrouted(w, request, one('R3', choice), 3);
      }
      const other = await again(w, request);
      assert.equal(other.code, 0, other.stdout + other.stderr);
      await reached(w.jobs, isReady);
      await onWorkflow(w);
    });
  });

  test('all accepted without a verdict of the gate the round needs, or on a worktree changed since the reviews, is refused, the finding open: a message goes on, and the whole round runs', { timeout: 300_000 }, async () => {
    const gate = await disputed('no-gate', { turns: [...DISPUTE, FIXED, PREPARED], reviews: [FOUND, REOPENED, CLEAN] });
    await within(gate, async () => {
      // The gate turned on since the stop: the round has no verdict of it.
      await restarted(gate, async () => {
        await codexScript(gate.env, [CLEAN]);
        Object.assign(gate.env.extra!, { SF_GATE: 'codex', SF_GATE_LEVEL: 'full', SF_CODEX: fakeCodex });
      });
      await settled(gate, 'R1', 'accept');
      await refusedThenTold(gate, 'R2');
      await reached(gate.jobs, isReady);
      await onWorkflow(gate);
      assert.equal((await codexLog(gate.env)).length, 1);
    });
    // A gate.json of the iteration no round of this run cites: never the gate's verdict of this tree, nor its accepted paths.
    const foreign = (w: World): Promise<void> => writeFile(join(w.jobs.iterationDir('app', T, 2), 'gate.json'), `${JSON.stringify({
      reviewer: 'codex', verdict: 'clean', summary: 'Read.', items: [], accepted_sensitive: ['package.json'], tokens: { input: 1, cached_input: 0, output: 1 }, started_at: '2026-12-14T10:00:00.000Z', ended_at: '2026-12-14T10:01:00.000Z',
      result_attempt: { id: '20261214T100000000Z-00000000', path: 'iterations/002/gate.result-20261214T100000000Z-00000000.json' },
    }, null, 2)}\n`);
    const stray = await disputed('stray-gate', { turns: [...DISPUTE, FIXED, PREPARED], reviews: [FOUND, REOPENED, CLEAN] });
    await within(stray, async () => {
      await restarted(stray, async () => {
        await foreign(stray);
        await codexScript(stray.env, [CLEAN]);
        Object.assign(stray.env.extra!, { SF_GATE: 'codex', SF_GATE_LEVEL: 'full', SF_CODEX: fakeCodex });
      });
      await settled(stray, 'R1', 'accept');
      await refusedThenTold(stray, 'R2');
      await reached(stray.jobs, isReady);
      await onWorkflow(stray);
      assert.equal((await codexLog(stray.env)).length, 1, 'the gate runs on this tree');
    });
    const off = await disputed('stray-off', {});
    await within(off, async () => {
      await foreign(off);
      await settled(off, 'R1', 'accept');
      await settled(off, 'R2', 'accept');
      await reached(off.jobs, isReady);
      await onWorkflow(off);
      const capture = JSON.parse(await readFile(join(off.jobs.iterationDir('app', T, 2), (await readdir(off.jobs.iterationDir('app', T, 2))).filter((name) => name.startsWith('review-round-')).toSorted().at(-1)!), 'utf8')) as { place: string };
      assert.deepEqual([capture.place, (await reviewLog(off.env)).length], ['off', 2], 'Clean on the review alone, the stray record left out');
    });
    const tree = await disputed('other-tree', { turns: [...DISPUTE, FIXED, PREPARED], reviews: [FOUND, REOPENED, CLEAN] });
    await within(tree, async () => {
      await writeFile(join((await jobOf(tree)).worktree!, 'mine.txt'), 'mine\n');
      await settled(tree, 'R1', 'accept');
      await refusedThenTold(tree, 'R2');
      await reached(tree.jobs, isReady);
      await onWorkflow(tree);
      assert.ok((await reviewLog(tree.env)).length > 2, 'reviewed again');
    });
  });

  test('a finding each reviewer disputes: both are settled at the workflow\'s own stop, one after the other, then Clean on the round both judged', TIMEOUT, async () => {
    const w = await disputed('both', { reviews: [FOUND, verdict([AGAIN[0]!])], codex: [CLEAN, verdict([AGAIN[1]!])] });
    await within(w, async () => {
      await settled(w, 'R1', 'accept');
      assert.ok(atStop('review_disputed')(await jobOf(w)));
      assert.deepEqual((await offerOf(w)).findings.map((finding) => finding.id), ['R2']);
      await settled(w, 'R2', 'accept');
      await reached(w.jobs, isReady);
      await onWorkflow(w);
      assert.deepEqual([await statuses(w), (await reviewLog(w.env)).length, (await codexLog(w.env)).length], [['R1:accepted_risk', 'R2:accepted_risk'], 2, 2]);
      assert.deepEqual((await settlesOf(w)).map((event) => event.id), ['R1', 'R2']);
    });
  });

  test('a joint dispute with another blocker of the gate\'s, the gate turned off since: the blocker is the Fix, never Clean on Claude\'s verdict alone', TIMEOUT, async () => {
    const w = await disputed('gate-off', {
      turns: [...DISPUTE, { write: { 'a.txt': 'b\n' }, text: '| R3 | fixed | Checked now. |' }, PREPARED],
      reviews: [FOUND, verdict([AGAIN[0]!]), CLEAN], codex: [CLEAN, verdict([AGAIN[1]!, item('a.txt', { severity: 'blocker' })])],
    });
    await within(w, async () => {
      const before = await checkpointOf(w);
      await restarted(w, async () => void Object.assign(w.env.extra!, { SF_GATE: 'off' }));
      await settled(w, 'R1', 'accept');
      await settled(w, 'R2', 'accept');
      await reached(w.jobs, isReady);
      assert.equal(entered(await onWorkflow(w), before.position.attempt!)[0], 'fix');
      const fix = await fixText(w, 2);
      assert.deepEqual([/\[R3, blocker\]/.test(fix), /\[R[12],/.test(fix)], [true, false], fix);
      assert.deepEqual(await statuses(w), ['R1:accepted_risk', 'R2:accepted_risk', 'R3:fixed']);
      assert.deepEqual([(await reviewLog(w.env)).length, (await codexLog(w.env)).length], [3, 2], 'the gate stays off for the new round');
    });
  });

  test('two other findings at the review_fix cap once both are accepted: the stop and the actions of an ordinary round at that cap; its accept prepares the MR', TIMEOUT, async () => {
    const caps = OVERLAY('limits: { stalled_review_rounds: 1 }', 'bindings:', '  decisions:', '    caps: { category_handler: cap_reached, mode: human, rule_version: v1, actions: { stop: stop, accept: accept } }');
    // As many as the first review found: the round makes no progress.
    const others = [item('a.txt', { severity: 'blocker' }), item('a.txt', { problem: 'a.txt names nobody.' })];
    const shown = async (w: World): Promise<unknown> => {
      const job = await jobOf(w);
      const pending = Object.values((await checkpointOf(w)).decision_requests ?? {}).filter((entry) => entry.consumed === null);
      return [job.state, job.error, pending.map(({ request }) => [request.category, request.cause, request.offers, request.stop_code, request.stop_message])];
    };
    const plain = await disputed('cap-round', { overlay: caps, code: 'decision_requested', reviews: [FOUND, verdict(others)] });
    let ordinary: unknown;
    await within(plain, async () => {
      ordinary = await shown(plain);
    });
    const w = await disputed('cap-settled', { overlay: caps, reviews: [FOUND, verdict([...AGAIN, ...others])] });
    await within(w, async () => {
      await settled(w, 'R1', 'accept');
      await settled(w, 'R2', 'accept');
      const { stalled_fixes: stalled, least_open: least } = await reached(w.jobs, atStop('decision_requested'));
      assert.deepEqual([stalled, least], [1, 2]);
      assert.deepEqual(await shown(w), ordinary);
      assert.deepEqual((ordinary as [string, unknown, Array<[string, { code: string }, Array<{ action: string }>]>])[2].map(([category, cause, offers]) => [category, cause.code, offers.map((offer) => offer.action).toSorted()]), [['cap_reached', 'iteration_limit', ['accept', 'stop']]]);
      assert.deepEqual([await statuses(w), await fixesOf(w)], [['R1:accepted_risk', 'R2:accepted_risk', 'R3:open', 'R4:open'], [1]]);
      const stopped = await onWorkflow(w);
      // The round's result is its open findings, which the ways on from this stop leave it on.
      assert.deepEqual([stopped.results.review_round?.status, stopped.results.review_round?.findings.length], ['findings', 2]);
      const accept = await runCli(w.env, ['decision', 'resolve', 'app', T, await requestOf(w), 'none', 'accept', 'none', 'As agreed.']);
      assert.equal(accept.code, 0, accept.stdout + accept.stderr);
      await reached(w.jobs, isReady);
      assert.deepEqual([entered(await onWorkflow(w), stopped.position.attempt!)[0], (await reviewLog(w.env)).length], ['mr_prep', 2]);
    });
  });

  test('a settle event that could not be appended is written once from the settled ledger by sf serve\'s restart, with no other request; the last settlement then goes on', TIMEOUT, async () => {
    const mark = join(await mkdtemp(join(tmpdir(), 'sf-gap-')), 'fired');
    const w = await disputed('gap', { extra: { NODE_OPTIONS: `--import=${new URL('./support/fault.js', import.meta.url).href}`, SF_TEST_FAULT: 'event:user_action', SF_TEST_FAULT_MARK: mark } });
    await within(w, async () => {
      await settled(w, 'R1', 'accept', 'Rare.');
      assert.deepEqual([await statuses(w), await settlesOf(w)], [['R1:accepted_risk', 'R2:contested'], []]);
      const stopped = await jobOf(w);
      for (const pickup of ['first', 'second']) {
        await restarted(w, async () => undefined);
        for (const deadline = Date.now() + 20_000; (await settlesOf(w)).length === 0;) {
          assert.ok(Date.now() < deadline, `the event is appended by the ${pickup} pickup`);
          await new Promise((done) => setTimeout(done, 100));
        }
        await new Promise((done) => setTimeout(done, 1_000));
        assert.deepEqual([(await settlesOf(w)).map((event) => event.id), (await jobOf(w)).state, (await jobOf(w)).error, await statuses(w)], [['R1'], stopped.state, stopped.error, ['R1:accepted_risk', 'R2:contested']], pickup);
      }
      await settled(w, 'R2', 'accept');
      await reached(w.jobs, isReady);
      await onWorkflow(w);
      const at = Object.fromEntries((await w.jobs.readLedger('app', T)).map((entry) => [entry.id, entry.settled!.at]));
      assert.deepEqual((await settlesOf(w)).map((event) => [event.id, event.ts]), [['R1', at.R1], ['R2', at.R2]]);
    });
  });

  test('events.jsonl unreadable at a pickup after a partial settlement: no event is recorded again; readable at the next ones, exactly one stays', TIMEOUT, async () => {
    const w = await disputed('unread-log', {});
    await within(w, async () => {
      const log = w.jobs.eventsPath('app', T);
      await settled(w, 'R1', 'accept', 'Rare.');
      // Appended to, but not read.
      await restarted(w, () => chmod(log, 0o200));
      await new Promise((done) => setTimeout(done, 4_000));
      await chmod(log, 0o600);
      for (const pickup of ['the unreadable', 'the next', 'another']) {
        assert.deepEqual([(await settlesOf(w)).map((event) => event.id), await statuses(w)], [['R1'], ['R1:accepted_risk', 'R2:contested']], `${pickup} pickup`);
        await restarted(w, async () => undefined);
        await new Promise((done) => setTimeout(done, 1_500));
      }
      await settled(w, 'R2', 'accept');
      await reached(w.jobs, isReady);
      assert.deepEqual((await settlesOf(w)).map((event) => event.id), ['R1', 'R2']);
    });
  });

  test('a run pinned already and a classic run keep today\'s path: all accepted runs the review again; no settlement continuation', TIMEOUT, async () => {
    const pinned = await disputed('pinned', { reviews: [FOUND, REOPENED, CLEAN] });
    await within(pinned, async () => {
      await restarted(pinned, async () => writeFile(fileOf(pinned, 'job.json'), JSON.stringify({ ...(await jobOf(pinned)), workflow_superseded: 'command' })));
      await settled(pinned, 'R1', 'accept');
      await settled(pinned, 'R2', 'accept');
      await reached(pinned.jobs, isReady);
      assert.deepEqual([(await jobOf(pinned)).workflow_superseded, (await checkpointOf(pinned)).continuations, (await reviewLog(pinned.env)).length], ['command', undefined, 3]);
    });
    const classic = await disputed('classic', { classic: true, reviews: [FOUND, REOPENED, CLEAN] });
    await within(classic, async () => {
      await settled(classic, 'R1', 'accept');
      await settled(classic, 'R2', 'accept');
      await reached(classic.jobs, isReady);
      assert.deepEqual([(await jobOf(classic)).engine, (await reviewLog(classic.env)).length], ['classic', 3]);
    });
  });

  test('a frozen workflow without the stock review_fix route refuses a settlement; one with its own command_settle edge keeps it', TIMEOUT, async () => {
    const without = await disputed('no-route', { turns: [...DISPUTE, FIXED, PREPARED], reviews: [FOUND, REOPENED, CLEAN] });
    await within(without, async () => {
      const { payload } = await jsonOf<{ payload: WorkflowSnapshotV1 }>(without, SNAPSHOT_FILE);
      assert.equal(disputeRoutes(payload), true);
      assert.equal(disputeRoutes({ ...payload, template_id: 'mini' }), false);
      // Each name kept, what it stands for changed.
      const edge = (frozen: WorkflowSnapshotV1) => frozen.workflow.transitions!.find((each) => each.id === 'review_fix')!;
      const round = (frozen: WorkflowSnapshotV1) => frozen.workflow.flow.children.find((node) => node.id === 'review_round') as unknown as { join: string; children: Array<{ when?: unknown }> };
      for (const [what, change] of [
        ['another edge ID', (frozen) => void (edge(frozen).id = 'other_fix')],
        ['the edge of a failed round', (frozen) => void (edge(frozen).from.status = 'fail')],
        ['the edge on a condition', (frozen) => void (edge(frozen).when = { fact: 'fix_due', equals: true })],
        ['the edge to another step', (frozen) => void (edge(frozen).to = 'clean')],
        ['one reviewer only', (frozen) => void round(frozen).children.pop()],
        ['another join', (frozen) => void (round(frozen).join = 'any_pass')],
        ['a reviewer with no condition', (frozen) => void delete round(frozen).children[0]!.when],
      ] as Array<[string, (frozen: WorkflowSnapshotV1) => void]>) {
        const frozen = structuredClone(payload);
        change(frozen);
        assert.equal(disputeRoutes(frozen), false, what);
      }
      await refrozen(without, (frozen) => {
        edge(frozen).from.status = 'fail';
      });
      await refusedThenTold(without, 'R1', 'fix');
      await reached(without.jobs, isReady);
      await onWorkflow(without);
    });
    const own = await disputed('own-edge', { turns: [...DISPUTE, FIXED, PREPARED], reviews: [FOUND, REOPENED, CLEAN] });
    await within(own, async () => {
      const attempt = (await checkpointOf(own)).position.attempt;
      await refrozen(own, (frozen) => {
        frozen.workflow.facts = [...new Set([...(frozen.workflow.facts ?? []), 'command_settle' as const])];
        frozen.workflow.transitions!.push({ id: 'own_settle', from: { node: 'review_round', status: 'needs_human' }, to: 'fix', when: { fact: 'command_settle', equals: true }, cap: 9 });
        assert.equal(disputeRoutes(frozen), false);
      });
      // The declared edge is taken at the command, as for any declared command: its decision applied, no handoff staged.
      await settled(own, 'R1', 'fix');
      const checkpoint = await checkpointOf(own);
      assert.deepEqual([checkpoint.decisions.applied.includes(`command:settle:${attempt}`), checkpoint.position.stepId, checkpoint.continuations, (await jobOf(own)).workflow_superseded], [true, 'fix', undefined, undefined]);
    });
  });

  test('the user\'s own answer to a request the arbiter left to them: refused with nothing recorded while the round\'s evidence is stale; on the same head it then goes on, unpinned', TIMEOUT, async () => {
    const w = await disputed('arbiter-left', { overlay: OVERLAY('bindings:', '  decisions:', DISPUTES('arbiter')), code: 'decision_requested', turns: [...DISPUTE, FIXED, PREPARED], reviews: [CLEAN, CLEAN, CLEAN], codex: [FOUND, REOPENED, CLEAN] });
    await within(w, async () => {
      const request = await requestOf(w);
      for (const deadline = Date.now() + 30_000; (await checkpointOf(w)).arbitrations?.[request]?.attempts.at(-1)?.outcome !== 'refused';) {
        assert.ok(Date.now() < deadline, 'the arbiter, its vendor unavailable, leaves the request');
        await new Promise((done) => setTimeout(done, 100));
      }
      const before = await checkpointOf(w);
      assert.equal(before.decision_requests![request]!.request.mode, 'arbiter');
      const saved = await recorded(w);
      const refusedNow = async (what: string, reason: RegExp): Promise<void> => {
        for (const choice of ['accept_risk', 'must_fix']) {
          const answer = await resolve(w, request, choices(choice, choice));
          assert.equal(answer.code, 1, what);
          assert.match(answer.stderr, reason, what);
        }
        assert.deepEqual(await recorded(w), saved, what);
      };
      const child = (step: string): string => fileOf(w, before.attempts[before.joins![before.position.attempt!]!.childAttempts[step]!]!.resultRef!.path);
      await rename(child('codex_gate'), `${child('codex_gate')}.away`);
      await refusedNow('the gate\'s result moved away', /./);
      await rename(`${child('codex_gate')}.away`, child('codex_gate'));
      const review = join(w.jobs.iterationDir('app', T, 2), 'review.json');
      const text = await readFile(review, 'utf8');
      await writeFile(review, text.replace(/("result_attempt":\s*\{[^}]*"id":\s*")[^"]*/, '$1another'));
      await refusedNow('review.json of another attempt', /The settlement cannot go on: the claude_review verdict \(review\.json\) is not the one of the stopped round\. Nothing was changed\./);
      await writeFile(review, text);
      const answered = await resolve(w, request, choices('must_fix', 'must_fix'));
      assert.equal(answered.code, 0, answered.stdout + answered.stderr);
      await reached(w.jobs, isReady);
      const after = await onWorkflow(w);
      assert.deepEqual([entered(after, before.position.attempt!)[0], after.decision_requests![request]!.resolutions.length, await statuses(w)], ['fix', 1, ['R1:fixed', 'R2:fixed']]);
    });
  });

  test('a proposed settlement, which no edge takes, is frozen as a manual batch: a Yes to it is refused with nothing changed, and the user\'s own answer goes by the settlement\'s route', TIMEOUT, async () => {
    const w = await disputed('batch-yes', { overlay: OVERLAY('bindings:', '  decisions:', DISPUTES('propose')), code: 'decision_requested', turns: [...DISPUTE, FIXED, PREPARED], reviews: [CLEAN, CLEAN, CLEAN], codex: [FOUND, REOPENED, CLEAN] });
    await within(w, async () => {
      const request = await requestOf(w);
      // The arbiter's proposal as its attempt saves it (no session here); sf serve's start freezes the batch.
      await restarted(w, async () => {
        const checkpoint = await checkpointOf(w);
        const at = new Date().toISOString();
        const reason = 'Both are real defects.';
        const candidate = { decision: 'resolve' as const, action: 'settle_findings', payload: JSON.parse(choices('must_fix', 'must_fix')) as [], reason, assessments: [] };
        const proposal: ArbitrationRecordV1 = { schema_version: 1, request_id: request, attempts: [{
          n: 1, version: ARBITER_RULES_VERSION, receipt: { created_at: checkpoint.created_at, request_id: request, snapshot_digest: checkpoint.snapshot_digest, head: null, vendor: 'codex' }, model: null, effort: null,
          started_at: at, ended_at: at, outcome: 'proposed', candidate, reason, usage: { codex_tokens: 7 }, resolution: null,
        }] };
        await writeFile(fileOf(w, CHECKPOINT_FILE), JSON.stringify({ ...checkpoint, arbitrations: { [request]: proposal }, decision_batches: undefined }));
      });
      let selector: string | undefined;
      for (const deadline = Date.now() + 30_000; selector === undefined;) {
        const listed = await runCli(w.env, ['decision', 'list', 'app', T]);
        selector = /batch (\S+) ordinary manual/.exec(listed.stdout)?.[1];
        assert.ok(Date.now() < deadline, listed.stdout + listed.stderr);
      }
      const before = await recorded(w);
      const yes = await runCli(w.env, ['decide', selector, 'yes']);
      assert.equal(yes.code, 1, yes.stdout + yes.stderr);
      assert.match(yes.stderr, /show them again and answer anew/);
      assert.deepEqual(await recorded(w), before);
      const own = await resolve(w, request, choices('must_fix', 'must_fix'));
      assert.equal(own.code, 0, own.stdout + own.stderr);
      await reached(w.jobs, isReady);
      await onWorkflow(w);
      assert.deepEqual(await statuses(w), ['R1:fixed', 'R2:fixed']);
    });
  });
});
