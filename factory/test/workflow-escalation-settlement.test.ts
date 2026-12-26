// The user's settlement of an escalation on the workflow engine
// (src/execution/workflow-escalation-settlement.ts, workflow-dispute-settlement.ts), with the real sf
// serve, runner and CLI and the fake Claude: a Fix turn whose Report asks the user about both findings
// of the first review, settled through sf settle, the dashboard's stop card and sf decision resolve.
// The run stays on its frozen workflow: every question accepted is one review round of the same
// iteration; one to fix is one Fix at the workflow's Fix step, then a review round. Then the refusals
// that write nothing (the turn's bound result missing or changed, a spent budget), a ledger changed
// after the settlement was staged, a runner killed at each write of the handoff and picked up again, a
// Fix that fails before its provider starts, and a pinned run, which keeps its path. Eight jobs at a time.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { escalationUnproved, roundDecision } from '../src/execution/workflow-escalation-settlement.js';
import { type Job, JobStore } from '../src/jobs.js';
import { saveRegistry } from '../src/registry.js';
import { findingFacts, stopFindings, type StopFindings } from '../src/stop-findings.js';
import { CHECKPOINT_FILE, type WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import { requestId, type WorkflowDecisionRequestV1 } from '../src/workflow-decision-records.js';
import { SNAPSHOT_FILE, workflowSnapshotDigest, type WorkflowSnapshotV1 } from '../src/workflow-snapshot.js';
import { killGroup } from './support/children.js';
import { act } from './support/dashboard-client.js';
import { rowWritten } from './support/decision-rows.js';
import { call, type Env, fakeLog, newEnv, newRepo, putTask, reviewLog, reviewScript, runCli, runnerPids, script, serve, type Served, stop } from './support/harness.js';

const TIMEOUT = { timeout: 240_000 };
const T = 'S-2';
type Fields = Record<string, unknown>;

const MR_TEXT = [
  `feat(${T}): Greet the reader`, '',
  '## What', 'x', '## Why', 'The ticket asks for it.', '## How', 'x', '## Why the change', 'x', '## Special things to note', '- None.',
  '## Change outline', 'x', '## Testing', 'x', '## Screenshots', 'N/A', '## Checklist', '- [x] Branch name', '',
].join('\n');
const PREPARED = { write: { [`.software-factory/${T}.mr.md`]: MR_TEXT }, text: 'prepared' };
const verdict = (items: Fields[]): Fields => ({ output: { verdict: items.length === 0 ? 'clean' : 'fix', summary: 'Read.', items, accepted_sensitive: [] } });
const item = (path: string, severity: string): Fields => ({ path, problem: `${path} greets anyone.`, expected: 'Check the reader first.', severity });
const REVIEWS = [verdict([item('README.md', 'major'), item('guard.txt', 'blocker')]), verdict([])];
// The first Fix turn asks the user about both findings.
const ESCALATES = [
  { write: { 'README.md': 'hello world\n', 'guard.txt': 'guard\n' }, text: 'Report of iteration 1' },
  { write: { 'a.txt': 'a\n' }, text: '| R1 | escalated | Which reader? |\n| R2 | escalated | Which guard? |' },
];
const FIXED = { write: { 'README.md': 'hello reader\n' }, text: '| R1 | fixed | Checked now. |' };

const BOUND = [
  'schema_version: 1', 'extends: classic', 'bindings:', '  decisions:',
  '    disputes: { category_handler: reviewer_dispute, mode: human, rule_version: v1, actions: { settle_findings: settle_findings, rerun_review: rerun_review } }', '',
].join('\n');

// The workspace switched to the workflow engine, as sf workflow engine writes it (src/workspace-engine.ts).
const SWITCHED = {
  schema_version: 1, workspace: 'app', mode: 'workflow', revision: 1,
  history: [{ mode: 'workflow', revision: 1, at: '2026-12-14T10:00:00.000Z', actor: 'user', via: 'cli', canaries: ['C-1@2026-12-12T10:00:00.000Z', 'C-2@2026-12-12T10:00:00.000Z'] }],
};

interface World { env: Env; jobs: JobStore; served: Served; frozen: Buffer }
interface Options { extra?: Record<string, string>; bound?: boolean; fix?: boolean; reviews?: Fields[] }

// A job of the real flow at its escalation's stop, or with bound at the decision request that holds it,
// sf serve running. fix: the Implementer has a turn for the user's Fix. reviews: the reviews' answers.
async function escalated(name: string, { extra, bound, fix, reviews = REVIEWS }: Options = {}): Promise<World> {
  const env = await newEnv(`escalation-${name}`, { SF_REVIEW: 'on', ...extra });
  await mkdir(join(env.state, 'workspace-engines'), { recursive: true, mode: 0o700 });
  await writeFile(join(env.state, 'workspace-engines', 'app.json'), JSON.stringify(SWITCHED), { mode: 0o600 });
  const repo = await newRepo(env, `escalation-${name}-repo`, false);
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, test_command: 'echo all tests passed' } } }, env.config);
  if (bound === true) {
    await mkdir(join(env.config, 'workflows'), { recursive: true, mode: 0o700 });
    await writeFile(join(env.config, 'workflows', 'app.yaml'), BOUND);
  }
  await putTask(env, repo, T, 'Greet the reader');
  await script(env, [...ESCALATES, ...(fix === true ? [FIXED] : []), PREPARED]);
  await reviewScript(env, reviews);
  const jobs = new JobStore(env.state);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: T });
    await reached(jobs, atStop(bound === true ? 'decision_requested' : 'escalated'));
  } catch (error) {
    await stop(served);
    throw error;
  }
  return { env, jobs, served, frozen: await readFile(join(jobs.dir('app', T), SNAPSHOT_FILE)) };
}

// Waits (polling) until the job meets the condition; fails after 60 s with the job as it is.
async function reached(jobs: JobStore, done: (job: Job) => boolean): Promise<Job> {
  for (const deadline = Date.now() + 60_000; ;) {
    const job = await jobs.read('app', T);
    if (job !== undefined && done(job)) {
      return job;
    }
    assert.ok(Date.now() < deadline, `timed out: ${JSON.stringify({ state: job?.state, iteration: job?.iteration, error: job?.error })}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
const isReady = (job: Job): boolean => job.state === 'ready_for_human_review';
const atStop = (code: string) => (job: Job): boolean => job.state === 'needs_human' && job.error?.code === code;
// The time a pickup that has nothing to do is given.
const quiet = (): Promise<void> => new Promise((done) => setTimeout(done, 1_500));

const jobOf = async (w: World): Promise<Job> => (await w.jobs.read('app', T))!;
const fileOf = (w: World, name: string): string => join(w.jobs.dir('app', T), name);
const jsonOf = async <V>(w: World, name: string): Promise<V> => JSON.parse(await readFile(fileOf(w, name), 'utf8')) as V;
const checkpointOf = (w: World): Promise<WorkflowCheckpointV1> => jsonOf<WorkflowCheckpointV1>(w, CHECKPOINT_FILE);
const payloadOf = async (w: World): Promise<WorkflowSnapshotV1> => (await jsonOf<{ payload: WorkflowSnapshotV1 }>(w, SNAPSHOT_FILE)).payload;
const eventsOf = async (w: World): Promise<Fields[]> => (await readFile(w.jobs.eventsPath('app', T), 'utf8')).split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as Fields);
const settlesOf = async (w: World): Promise<unknown[]> => (await eventsOf(w)).filter((event) => event.type === 'user_action' && event.action === 'settle').map((event) => event.id ?? event.offer_id);
const statuses = async (w: World): Promise<string[]> => (await w.jobs.readLedger('app', T)).map((entry) => `${entry.id}:${entry.status}`);
// The saved Fix sections, by the iteration each was sent at (src/fix-history.ts).
const fixesOf = async (w: World): Promise<number[]> => (await Promise.all([1, 2, 3, 4].map((n) => readFile(join(w.jobs.iterationDir('app', T, n), 'fix.md')).then(() => [n], () => [])))).flat();
// What a refused settlement must leave as it was.
async function recorded(w: World): Promise<string[]> {
  await rowWritten(w.jobs.dir('app', T));
  return Promise.all(['ledger.json', 'events.jsonl', CHECKPOINT_FILE, 'job.json', 'decisions.jsonl'].map((name) => readFile(fileOf(w, name), 'utf8')));
}
// The same but the log, to which a restart of sf serve adds its own events.
const carried = async (w: World): Promise<string[]> => (await recorded(w)).toSpliced(1, 1);

const settle = (w: World, id: string, decision: 'accept' | 'fix', ...note: string[]): ReturnType<typeof runCli> => runCli(w.env, ['settle', 'app', T, id, decision, ...note]);
async function settled(w: World, id: string, decision: 'accept' | 'fix', ...note: string[]): Promise<void> {
  const done = await settle(w, id, decision, ...note);
  assert.equal(done.code, 0, done.stdout + done.stderr);
}
const resolve = (w: World, request: string, payload: unknown): ReturnType<typeof runCli> => runCli(w.env, ['decision', 'resolve', 'app', T, request, 'none', 'settle_findings', JSON.stringify(payload), 'As agreed.']);
const choices = (one: string): unknown => [{ id: 'R1', choice: one }, { id: 'R2', choice: 'accept_risk' }];
const requestOf = async (w: World): Promise<string> => Object.keys((await checkpointOf(w)).decision_requests!)[0]!;
const offerOf = async (w: World): Promise<StopFindings> => stopFindings(await jobOf(w), await findingFacts(w.jobs, await jobOf(w), 'workflow', new Date()), new Date())!;
const post = async (w: World, selected: string[], note?: string): ReturnType<typeof act> => act(w.served.dashboard!, `api/jobs/app/${T}/settle`, { offer_id: (await offerOf(w)).offer_id, selected_ids: selected, ...(note === undefined ? {} : { note }) });

async function within(w: World, work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } finally {
    await stop(w.served);
  }
}

// sf serve and the job's runner stopped, the files changed, and sf serve started again.
async function restarted(w: World, change: () => Promise<void> = async () => undefined): Promise<void> {
  await stop(w.served);
  for (const pid of await runnerPids(w.env.state)) {
    assert.ok(await killGroup(pid));
  }
  await change();
  w.served = await serve(w.env);
}

// The checkpoint once every continuation is carried out: a pickup writes the job's stop first and
// carries out the rest after it. After 20 s, as it stands. unsent: a Fix's launch may stay open.
async function carriedOut(w: World, unsent: boolean): Promise<WorkflowCheckpointV1> {
  for (const deadline = Date.now() + 20_000; ;) {
    const checkpoint = await checkpointOf(w);
    if (Date.now() > deadline || Object.values(checkpoint.continuations ?? {}).every((record) => record.continued_at !== null && record.intent?.effects.every((effect) => effect.done || (unsent && effect.kind === 'launch')) !== false)) {
      return checkpoint;
    }
    await new Promise((done) => setTimeout(done, 50));
  }
}

// The run on its frozen workflow, as the settlement must leave it: neither pin field, the snapshot's
// bytes unchanged, every continuation carried out. unsent: but its Fix's launch, never made.
async function onWorkflow(w: World, unsent = false): Promise<WorkflowCheckpointV1> {
  const checkpoint = await carriedOut(w, unsent);
  const job = await jobOf(w);
  assert.deepEqual([job.engine, 'workflow_superseded' in job, 'superseded' in checkpoint], ['workflow', false, false]);
  assert.deepEqual(await readFile(fileOf(w, SNAPSHOT_FILE)), w.frozen, 'the frozen workflow is unchanged');
  for (const [key, record] of Object.entries(checkpoint.continuations ?? {})) {
    const open = record.intent!.effects.filter((effect) => !effect.done).map((effect) => effect.kind);
    assert.equal(typeof record.continued_at, 'string', key);
    assert.deepEqual(open, unsent ? ['launch'] : [], key);
  }
  return checkpoint;
}

// The ready job of a settlement: one handoff on the workflow with one write of the settled ledger, one
// event for each settlement (events: the stop card's one, by its offer), and then one review round of
// iteration 2 with no Implementer turn, or with fix one Fix of R1 alone and the review of iteration 3.
// further: the turns an interrupted Fix step went on with.
async function wentOn(w: World, stopped: WorkflowCheckpointV1, fix: boolean, { events = ['R1', 'R2'], further = 0, note }: { events?: unknown[]; further?: number; note?: string } = {}): Promise<void> {
  const job = await reached(w.jobs, isReady);
  const after = await onWorkflow(w);
  const [record, ...others] = Object.values(after.continuations!);
  assert.deepEqual([others.length, record!.original_stop.code, record!.intent!.effects.filter((effect) => effect.kind === 'ledger' && effect.selector === 'settle').length], [0, 'escalated', 1]);
  const ids = Object.keys(after.attempts);
  const steps = ids.slice(ids.indexOf(stopped.position.attempt!) + 1).map((id) => after.attempts[id]!.stepId).filter((step) => !['claude_review', 'codex_gate'].includes(step));
  const expected = [...(fix ? Array<string>(1 + further).fill('fix') : []), 'review_round', 'clean'];
  assert.deepEqual(steps.slice(0, expected.length), expected);
  assert.equal(steps.filter((step) => step === 'review_round').length, 1, 'one review round');
  assert.deepEqual([job.iteration, await statuses(w), await settlesOf(w), await fixesOf(w)], [fix ? 3 : 2, [fix ? 'R1:fixed' : 'R1:accepted_risk', 'R2:accepted_risk'], events, fix ? [1, 2] : [1]]);
  const turns = await fakeLog(w.env);
  assert.deepEqual([turns.length, turns.filter((turn) => turn.prompt.startsWith(`/implement .software-factory/${T}.md Fix 2`)).length], fix ? [4 + further, 1] : [3, 0]);
  assert.match((await reviewLog(w.env)).at(-1)!.prompt, new RegExp(`^Code review of iteration ${fix ? 3 : 2} of ticket`));
  const left = (await eventsOf(w)).flatMap((event) => ((event.state as { from?: string } | undefined)?.from === 'needs_human' ? [(event.state as { to: string }).to] : []));
  assert.deepEqual(left, [fix ? 'working' : 'awaiting_review']);
  if (fix) {
    const text = await readFile(join(w.jobs.iterationDir('app', T, 2), 'fix.md'), 'utf8');
    assert.deepEqual([/Review by the user: The user settled the stop \(escalated\): R1 to fix\./.test(text), /\[R1, major\]/.test(text), /\[R2,/.test(text), note === undefined || text.includes(note)], [true, true, false, true], text);
  }
}

describe('an escalation settled on the workflow engine', { concurrency: 8 }, () => {
  test('sf settle, both accepted: the first answer keeps the stop; the last brings one review round of the same iteration, no Implementer turn and no Fix', TIMEOUT, async () => {
    const w = await escalated('accept');
    await within(w, async () => {
      const [stopped, before] = [await jobOf(w), await checkpointOf(w)];
      await settled(w, 'R1', 'accept', 'Any reader.');
      assert.deepEqual([(await jobOf(w)).error, (await jobOf(w)).updated_at, await statuses(w), await settlesOf(w), (await checkpointOf(w)).continuations], [stopped.error, stopped.updated_at, ['R1:accepted_risk', 'R2:escalated'], ['R1'], undefined]);
      await settled(w, 'R2', 'accept');
      await wentOn(w, before, false);
      assert.deepEqual([(await reviewLog(w.env)).length, Object.keys((await checkpointOf(w)).continuations!)], [2, [`command:settle:${before.position.attempt}`]]);
    });
  });

  test('sf settle, one to fix with a note and the last accepted: one Fix at the Fix step with that finding alone, then a review round', TIMEOUT, async () => {
    const w = await escalated('fix', { fix: true });
    await within(w, async () => {
      const before = await checkpointOf(w);
      await settled(w, 'R1', 'fix', 'Greet in German.');
      assert.ok(atStop('escalated')(await jobOf(w)));
      await settled(w, 'R2', 'accept');
      await wentOn(w, before, true, { note: 'Greet in German.' });
      assert.equal((await reviewLog(w.env)).length, 2);
      assert.deepEqual((await checkpointOf(w)).counters.edgeUses, before.counters.edgeUses, 'the user\'s Fix uses no review_fix');
    });
  });

  for (const [name, choice] of [['accept', 'accept_risk'], ['fix', 'must_fix']] as const) {
    test(`sf decision resolve, ${name}: refused while the turn's bound result is missing; then one consumed answer leads to ${name === 'fix' ? 'one Fix and ' : ''}a review round`, TIMEOUT, async () => {
      const w = await escalated(`decision-${name}`, { bound: true, fix: name === 'fix' });
      await within(w, async () => {
        const [before, request] = [await checkpointOf(w), await requestOf(w)];
        const saved = await recorded(w);
        const result = fileOf(w, before.attempts[before.position.attempt!]!.resultRef!.path);
        await rename(result, `${result}.away`);
        const refusal = await resolve(w, request, choices(choice));
        assert.equal(refusal.code, 1, refusal.stdout);
        // The request's own check of its evidence comes first and refuses for the same file.
        assert.match(refusal.stderr, /The evidence the decision request was made on has changed\./);
        assert.deepEqual(await recorded(w), saved);
        await rename(`${result}.away`, result);
        const answered = await resolve(w, request, choices(choice));
        assert.equal(answered.code, 0, answered.stdout + answered.stderr);
        await wentOn(w, before, name === 'fix');
        const entry = (await checkpointOf(w)).decision_requests![request]!;
        assert.deepEqual([entry.continued, entry.resolutions.length, Object.keys((await checkpointOf(w)).continuations!)], [true, 1, [`decision:${entry.consumed}`]]);
      });
    });

    test(`two requests at one stop, ${name}: the first answer is held with nothing settled, the last leads both to ${name === 'fix' ? 'one Fix and ' : ''}a review round`, TIMEOUT, async () => {
      const w = await escalated(`siblings-${name}`, { bound: true, fix: name === 'fix' });
      await within(w, async () => {
        const before = await checkpointOf(w);
        // The stop's request made two, one per finding.
        const [entry] = Object.values(before.decision_requests!);
        const made = ['R1', 'R2'].map((id) => {
          const offers = entry!.request.offers.map((offer) => (offer.payload.type === 'array' ? { ...offer, payload: { ...offer.payload, required_ids: [id] } } : offer));
          const request = { ...entry!.request, offers, cause: { ...entry!.request.cause, ledger_ids: [id] } } as WorkflowDecisionRequestV1;
          return { ...entry!, request: { ...request, id: requestId(request) } };
        });
        await restarted(w, () => writeFile(fileOf(w, CHECKPOINT_FILE), JSON.stringify({ ...before, decision_requests: Object.fromEntries(made.map((each) => [each.request.id, each])) })));
        const [first, second] = made.map(({ request }) => request.id) as [string, string];
        const held = await resolve(w, first, [{ id: 'R1', choice }]);
        assert.equal(held.code, 0, held.stdout + held.stderr);
        assert.deepEqual([(await jobOf(w)).error?.code, await statuses(w), await settlesOf(w)], ['decision_requested', ['R1:escalated', 'R2:escalated'], []]);
        const last = await resolve(w, second, [{ id: 'R2', choice: 'accept_risk' }]);
        assert.equal(last.code, 0, last.stdout + last.stderr);
        await wentOn(w, before, name === 'fix');
        assert.deepEqual(Object.values((await checkpointOf(w)).decision_requests!).map((each) => [each.consumed !== null && each.consumed === each.head, each.continued]), [[true, true], [true, true]]);
      });
    });
  }

  test('the stop card without a tick: both risks accepted by one event, then one review round', TIMEOUT, async () => {
    const w = await escalated('card-accept');
    await within(w, async () => {
      const [before, offer] = [await checkpointOf(w), await offerOf(w)];
      assert.deepEqual(offer.findings.map((finding) => finding.id), ['R1', 'R2']);
      const done = await post(w, []);
      assert.deepEqual([done.status, JSON.parse(done.body)], [200, { ok: true, result: { state: 'awaiting_review' } }]);
      await wentOn(w, before, false, { events: [offer.offer_id] });
      assert.equal((await reviewLog(w.env)).length, 2);
    });
  });

  test('the stop card with one tick: one Fix of the ticked finding with the note, the other an accepted risk', TIMEOUT, async () => {
    const w = await escalated('card-fix', { fix: true });
    await within(w, async () => {
      const [before, offer] = [await checkpointOf(w), await offerOf(w)];
      const done = await post(w, ['R1'], 'Greet in German.');
      assert.deepEqual([done.status, JSON.parse(done.body)], [200, { ok: true, result: { state: 'working' } }]);
      await wentOn(w, before, true, { events: [offer.offer_id], note: 'Greet in German.' });
    });
  });

  test('one finding settled to fix by sf settle, then the stop card without a tick: the Fix decided before, not the review round', TIMEOUT, async () => {
    const w = await escalated('card-after', { fix: true });
    await within(w, async () => {
      const before = await checkpointOf(w);
      await settled(w, 'R1', 'fix', 'Greet in German.');
      const offer = await offerOf(w);
      assert.deepEqual(offer.findings.map((finding) => finding.id), ['R2']);
      const done = await post(w, []);
      assert.equal(done.status, 200, done.body);
      await wentOn(w, before, true, { events: ['R1', offer.offer_id], note: 'Greet in German.' });
    });
  });

  test('a frozen budget spent refuses the stop card without a tick and the last sf settle after their projection: the ledger, the events and the checkpoint byte for byte the same', TIMEOUT, async () => {
    const w = await escalated('budget');
    await within(w, async () => {
      // The run's workflow as another claim would have frozen it, its budget below what the run spent.
      await restarted(w, async () => {
        const payload = await payloadOf(w);
        payload.workflow.limits.cost_usd = 0.000001;
        const digest = workflowSnapshotDigest(payload);
        await writeFile(fileOf(w, SNAPSHOT_FILE), `${JSON.stringify({ digest, payload }, null, 2)}\n`);
        await writeFile(fileOf(w, CHECKPOINT_FILE), JSON.stringify({ ...(await checkpointOf(w)), snapshot_digest: digest }));
        w.frozen = await readFile(fileOf(w, SNAPSHOT_FILE));
      });
      const saved = await recorded(w);
      const refusal = await post(w, []);
      assert.equal(refusal.status, 409, refusal.body);
      assert.match(refusal.body, /cost/);
      assert.deepEqual(await recorded(w), saved);
      await settled(w, 'R1', 'accept');
      const held = await recorded(w);
      const last = await settle(w, 'R2', 'accept');
      assert.equal(last.code, 1, last.stdout);
      assert.deepEqual([await recorded(w), (await reviewLog(w.env)).length], [held, 1]);
      await onWorkflow(w);
    });
  });

  test('the turn\'s bound result missing, then changed: accept, fix and the stop card are refused with nothing written; whole again, it goes on. The rest of the proof and the way to the round, on this run\'s own records', TIMEOUT, async () => {
    const w = await escalated('stale');
    await within(w, async () => {
      const before = await checkpointOf(w);
      const attempt = before.position.attempt!;
      const result = fileOf(w, before.attempts[attempt]!.resultRef!.path);
      const text = await readFile(result, 'utf8');
      const refusedNow = async (what: string): Promise<void> => {
        const saved = await recorded(w);
        for (const decision of ['accept', 'fix'] as const) {
          const answer = await settle(w, 'R2', decision);
          assert.equal(answer.code, 1, what);
          assert.match(answer.stderr, /The settlement cannot go on: the result of the turn that asked the questions changed or is missing\. Nothing was changed\./, what);
        }
        for (const ticked of [[], ['R2']]) {
          assert.equal((await post(w, ticked)).status, 409, what);
        }
        assert.deepEqual(await recorded(w), saved, what);
      };
      await rename(result, `${result}.away`);
      await refusedNow('missing, the first answer');
      await writeFile(result, `${text.trimEnd()} \n`);
      await refusedNow('changed, the first answer');
      await rename(`${result}.away`, result);
      await settled(w, 'R1', 'accept');
      await rename(result, `${result}.away`);
      await refusedNow('missing, the last answer');
      await rename(`${result}.away`, result);

      const payload = await payloadOf(w);
      const unproved = (change: (checkpoint: WorkflowCheckpointV1) => void): Promise<string | undefined> => {
        const checkpoint = structuredClone(before);
        change(checkpoint);
        return escalationUnproved(w.jobs.dir('app', T), payload.workflow, checkpoint);
      };
      assert.equal(await unproved(() => undefined), undefined);
      const elsewhere = 'the workflow does not stand at the turn that asked the questions';
      assert.equal(await unproved((checkpoint) => void (checkpoint.position.stepId = 'review_round')), elsewhere, 'not an Implementer step');
      assert.equal(await unproved((checkpoint) => void (checkpoint.position.attempt = null)), elsewhere, 'no attempt');
      assert.equal(await unproved((checkpoint) => void (checkpoint.attempts[attempt]!.disposition = 'active')), elsewhere, 'the turn not completed');
      assert.equal(await unproved((checkpoint) => void (checkpoint.results.fix!.status = 'pass')), elsewhere, 'a turn that asked nothing');
      assert.equal(await unproved((checkpoint) => void (checkpoint.decisions.pending = checkpoint.decisions.last!)), 'another decision of the workflow is not applied yet');

      const way = roundDecision({ snapshot: { payload }, checkpoint: before });
      assert.deepEqual([way?.kind, way?.kind === 'advance' ? way.to : undefined], ['advance', 'review_round']);
      const other = structuredClone(payload);
      other.workflow.transitions!.push({ id: 'unreviewed', from: { node: 'fix', status: 'pass' }, to: 'clean' } as NonNullable<typeof other.workflow.transitions>[number]);
      assert.equal(roundDecision({ snapshot: { payload: other }, checkpoint: before }), undefined, 'a workflow that leads elsewhere');

      await settled(w, 'R2', 'accept');
      await wentOn(w, before, false);
    });
  });

  test('a run pinned to classic before keeps its path: both accepted runs the review, no settlement continuation', TIMEOUT, async () => {
    const w = await escalated('pinned');
    await within(w, async () => {
      await restarted(w, async () => writeFile(fileOf(w, 'job.json'), JSON.stringify({ ...(await jobOf(w)), workflow_superseded: 'command' })));
      await settled(w, 'R1', 'accept');
      await settled(w, 'R2', 'accept');
      await reached(w.jobs, isReady);
      assert.deepEqual([(await jobOf(w)).workflow_superseded, (await checkpointOf(w)).continuations, (await reviewLog(w.env)).length], ['command', undefined, 2]);
    });
  });
});

type How = 'accept' | 'decision' | 'fix';
const FAULT = `--import=${new URL('./support/fault.js', import.meta.url).href}`;

// An escalation whose last answer's runner is killed at a write (test/support/fault.ts), and each pickup
// of it at the next one; then sf serve started again, with between run before it. The checkpoint is the
// stop's.
async function cutAt(name: string, how: How, writers: readonly string[], between?: (w: World) => Promise<void>): Promise<{ w: World; before: WorkflowCheckpointV1 }> {
  const mark = join(await mkdtemp(join(tmpdir(), 'sf-kill-')), 'fired');
  const w = await escalated(name, { bound: how === 'decision', fix: how === 'fix', extra: { NODE_OPTIONS: FAULT, SF_TEST_FAULT: writers.join(','), SF_TEST_FAULT_MARK: mark, SF_TEST_FAULT_MODE: 'kill' } });
  let before: WorkflowCheckpointV1;
  try {
    before = await checkpointOf(w);
    if (how === 'decision') {
      await resolve(w, await requestOf(w), choices('accept_risk'));
    } else {
      await settled(w, 'R1', how);
      await settle(w, 'R2', 'accept');
    }
    for (const [index, writer] of writers.entries()) {
      if (index > 0) {
        await stop(w.served);
        w.served = await serve(w.env);
      }
      for (const deadline = Date.now() + 20_000; (await readFile(mark, 'utf8').catch(() => '')).split('\n').length < index + 2;) {
        assert.ok(Date.now() < deadline, `the runner was killed at ${writer}: ${JSON.stringify({ state: (await jobOf(w)).state, error: (await jobOf(w)).error })}`);
        await new Promise((done) => setTimeout(done, 100));
      }
    }
  } finally {
    await stop(w.served);
  }
  await between?.(w);
  w.served = await serve(w.env);
  return { w, before };
}

describe('an escalation\'s settlement cut off, changed or failed', { concurrency: 8 }, () => {
  // The staging, the ledger, the events, the decision, the destination's admission, the publication, the
  // launch, the finalization, and a write of the new round.
  for (const [index, [how, writers]] of ([
    ['accept', ['intent:settle', 'event:user_action', 'write:awaiting_review']], ['accept', ['ledger', 'apply:settle', 'final']], ['accept', ['attempt', 'join', 'final']],
    ['accept', ['final', 'event:review']],
    ['decision', ['intent:decision', 'event:user_action', 'apply:decision', 'write:awaiting_review']], ['decision', ['ledger', 'attempt', 'join', 'final']],
    ['fix', ['intent:settle', 'event:user_action', 'attempt', 'write:working', 'launched']], ['fix', ['ledger', 'apply:settle', 'task', 'record:launch', 'final']],
  ] as Array<[How, string[]]>).entries()) {
    test(`${how}: right after ${writers.join(', then ')}: the pickup carries it on once to ${how === 'fix' ? 'one Fix' : 'one review round'}; another pickup adds nothing`, TIMEOUT, async () => {
      const { w, before } = await cutAt(`cut-${index}`, how, writers);
      await within(w, async () => {
        // Cut at the finalization, the Fix's turn had run: the interrupted step goes on in one more turn.
        await wentOn(w, before, how === 'fix', { further: how === 'fix' && writers.at(-1) === 'final' ? 1 : 0 });
        // The ready job's own last records (its decision row) follow its state.
        await quiet();
        const [saved, reviews] = [await carried(w), (await reviewLog(w.env)).length];
        await restarted(w);
        await quiet();
        assert.deepEqual([await carried(w), await settlesOf(w), (await reviewLog(w.env)).length], [saved, ['R1', 'R2'], reviews], 'another pickup adds nothing');
      });
    });
  }

  // Before the handoff is published, and after it (to: the state it published): the round not started
  // yet, the Fix not sent yet. gone: the launch's saved input missing too.
  for (const [index, [how, writers, to, gone]] of ([
    ['accept', ['intent:settle']], ['accept', ['apply:settle']], ['decision', ['intent:decision']], ['fix', ['intent:settle']],
    ['accept', ['intent:settle', 'write:awaiting_review'], 'awaiting_review'], ['accept', ['final'], 'awaiting_review'],
    ['decision', ['intent:decision', 'write:awaiting_review'], 'awaiting_review'], ['decision', ['final'], 'awaiting_review'],
    ['fix', ['intent:settle', 'write:working'], 'working'], ['fix', ['launched'], 'working'], ['fix', ['intent:settle', 'write:working'], 'working', true],
  ] as Array<[How, string[], ('awaiting_review' | 'working')?, true?]>).entries()) {
    test(`${how}: the ledger changed after ${writers.at(-1)}${gone === true ? ', the launch\'s saved input missing' : ''}: workflow_recovery_invalid that names the settled questions, that ledger left as it is, no review and no Fix${to === undefined ? '' : `, the change into ${to} in the log once before that stop`}; another pickup adds nothing`, TIMEOUT, async () => {
      let left = '';
      const { w } = await cutAt(`ledger-${index}`, how, writers, async (cut) => {
        if (gone === true) {
          const [record] = Object.values((await checkpointOf(cut)).continuations!);
          const saved = fileOf(cut, join('continuation-inputs', `${record!.intent!.effects.find((effect) => effect.kind === 'launch')!.input_sha256}.json`));
          await rename(saved, `${saved}.away`);
        }
        await cut.jobs.writeLedger('app', T, (await cut.jobs.readLedger('app', T)).map((entry) => (entry.id === 'R1' ? { ...entry, status: 'open', settled: null } : entry)));
        left = await readFile(fileOf(cut, 'ledger.json'), 'utf8');
      });
      await within(w, async () => {
        const job = await reached(w.jobs, atStop('workflow_recovery_invalid'));
        assert.match(job.error!.message, /The settled questions changed before the job went on: the ledger is neither .*\. Nothing went on\.$/);
        assert.ok(!/review round|Fix turn/.test(job.error!.message), job.error!.message);
        await quiet();
        const saved = await carried(w);
        await restarted(w);
        await quiet();
        assert.deepEqual(await carried(w), saved, 'another pickup adds nothing');
        assert.deepEqual([(await jobOf(w)).error, await readFile(fileOf(w, 'ledger.json'), 'utf8'), (await reviewLog(w.env)).length, (await fakeLog(w.env)).length], [job.error, left, 1, 2]);
        await onWorkflow(w, to === 'working');
        // The job's state changes since its stop: none by a handoff never published, whose stop is replaced in place.
        const states = (await eventsOf(w)).flatMap((event) => (event.state === undefined ? [] : [event.state as { from: string; to: string }])).map((state) => `${state.from}>${state.to}`);
        const since = states.findIndex((state) => state.startsWith('needs_human>'));
        assert.deepEqual(since < 0 ? [] : states.slice(since), to === undefined ? [] : [`needs_human>${to}`, `${to}>needs_human`]);
      });
    });
  }

  for (const [index, how] of (['accept', 'decision'] as const).entries()) {
    test(`${how}: the settlement's ledger write lost after the handoff was closed: written again by the pickup, then one review round`, TIMEOUT, async () => {
      let settledLedger = '';
      const { w, before } = await cutAt(`lost-${index}`, how, ['final'], async (cut) => {
        settledLedger = await readFile(fileOf(cut, 'ledger.json'), 'utf8');
        // Back to the ledger the settlement was written from: a decision settled both, the last sf settle R2.
        const asked = how === 'decision' ? ['R1', 'R2'] : ['R2'];
        await cut.jobs.writeLedger('app', T, (await cut.jobs.readLedger('app', T)).map((entry) => (asked.includes(entry.id) ? { ...entry, status: 'escalated', settled: null } : entry)));
      });
      await within(w, async () => {
        await wentOn(w, before, false);
        assert.equal(await readFile(fileOf(w, 'ledger.json'), 'utf8'), settledLedger);
      });
    });
  }

  // Preloaded into every sf process: the runner is killed right after the new round wrote its own ledger
  // (its clean verdict settles R3, which the Report left open), its attempt still active.
  const OWN_LEDGER = `
    import { existsSync, writeFileSync } from 'node:fs';
    import { JobStore } from ${JSON.stringify(new URL('../src/jobs.js', import.meta.url).href)};
    const { writeLedger } = JobStore.prototype;
    JobStore.prototype.writeLedger = async function (...args) {
      await writeLedger.apply(this, args);
      if (args[2].some((entry) => entry.fixed_by_clean !== undefined) &&!existsSync(process.env.SF_TEST_FAULT_MARK)) {
        writeFileSync(process.env.SF_TEST_FAULT_MARK, '');
        process.kill(process.pid, 'SIGKILL');
      }
    };
  `;
  test('the runner killed right after the new round wrote its own ledger: that ledger is the round\'s, so the pickup goes on with it to ready', TIMEOUT, async () => {
    const mark = join(await mkdtemp(join(tmpdir(), 'sf-own-')), 'fired');
    const three = verdict([item('README.md', 'major'), item('guard.txt', 'blocker'), { ...item('README.md', 'major'), problem: 'The greeting has no full stop.' }]);
    const w = await escalated('own-ledger', { reviews: [three, REVIEWS[1]!], extra: { NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(OWN_LEDGER).replaceAll('\'', '%27')}`, SF_TEST_FAULT_MARK: mark } });
    await within(w, async () => {
      await settled(w, 'R1', 'accept');
      await settle(w, 'R2', 'accept');
      for (const deadline = Date.now() + 20_000; await readFile(mark).then(() => false, () => true);) {
        assert.ok(Date.now() < deadline, 'the runner is killed after the round\'s ledger');
        await new Promise((done) => setTimeout(done, 100));
      }
      const { position, attempts } = await checkpointOf(w);
      assert.deepEqual([(await jobOf(w)).state, position.stepId, attempts[position.attempt!]!.disposition, await statuses(w)], ['awaiting_review', 'review_round', 'active', ['R1:accepted_risk', 'R2:accepted_risk', 'R3:fixed']]);
      await restarted(w);
      await reached(w.jobs, isReady);
      await onWorkflow(w);
      assert.deepEqual([(await reviewLog(w.env)).length, (await fakeLog(w.env)).length, await statuses(w)], [2, 3, ['R1:accepted_risk', 'R2:accepted_risk', 'R3:fixed']]);
    });
  });

  test('a settle event that could not be appended after the first answer is written once by the pickup; the last answer then goes on', TIMEOUT, async () => {
    const mark = join(await mkdtemp(join(tmpdir(), 'sf-gap-')), 'fired');
    const w = await escalated('gap', { extra: { NODE_OPTIONS: FAULT, SF_TEST_FAULT: 'event:user_action', SF_TEST_FAULT_MARK: mark } });
    await within(w, async () => {
      const before = await checkpointOf(w);
      await settled(w, 'R1', 'accept');
      assert.deepEqual([await statuses(w), await settlesOf(w)], [['R1:accepted_risk', 'R2:escalated'], []]);
      await restarted(w);
      for (const deadline = Date.now() + 20_000; (await settlesOf(w)).length === 0;) {
        assert.ok(Date.now() < deadline, 'the event is appended by the pickup');
        await new Promise((done) => setTimeout(done, 100));
      }
      assert.ok(atStop('escalated')(await jobOf(w)));
      await settled(w, 'R2', 'accept');
      await wentOn(w, before, false);
    });
  });

  // Preloaded into every sf process: the Fix's turn fails once right after its keyed prompt was recorded,
  // before the provider's start.
  const PRELAUNCH = `
    import { existsSync, writeFileSync } from 'node:fs';
    import { JobStore } from ${JSON.stringify(new URL('../src/jobs.js', import.meta.url).href)};
    const failed = process.env.SF_TEST_FAULT_MARK + '.failed';
    const { appendEvent } = JobStore.prototype;
    JobStore.prototype.appendEvent = async function (...args) {
      const done = await appendEvent.apply(this, args);
      if (typeof args[2]?.prompt === 'string' && typeof args[2]?.launch === 'string' && !existsSync(failed)) {
        writeFileSync(failed, '');
        throw new Error('The provider could not be prepared.');
      }
      return done;
    };
  `;
  for (const how of ['fix', 'decision'] as const) {
    test(`${how}: a Fix that fails before its provider starts: its stop stays and the settlement is closed after a pickup; a second pickup changes nothing`, TIMEOUT, async () => {
      const mark = join(await mkdtemp(join(tmpdir(), 'sf-ended-')), 'fired');
      const w = await escalated(`ended-${how}`, { bound: how === 'decision', fix: true, extra: { NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(PRELAUNCH).replaceAll('\'', '%27')}`, SF_TEST_FAULT_MARK: mark } });
      await within(w, async () => {
        if (how === 'decision') {
          await resolve(w, await requestOf(w), choices('must_fix'));
        } else {
          await settled(w, 'R1', 'fix');
          await settled(w, 'R2', 'accept');
        }
        const stopped = await reached(w.jobs, atStop('session_failed'));
        assert.equal(stopped.error!.message, 'The provider could not be prepared.');
        let saved: string[] = [];
        for (const pickup of ['first', 'second']) {
          await restarted(w);
          for (const deadline = Date.now() + 20_000; Object.values((await checkpointOf(w)).continuations!).some((record) => record.continued_at === null);) {
            assert.ok(Date.now() < deadline, `the settlement is closed by the ${pickup} pickup`);
            await new Promise((done) => setTimeout(done, 100));
          }
          await quiet();
          const checkpoint = await onWorkflow(w);
          const job = await jobOf(w);
          assert.deepEqual([job.state, job.error, job.iteration, await statuses(w), (await fakeLog(w.env)).length], ['needs_human', stopped.error, stopped.iteration, ['R1:user_fix', 'R2:accepted_risk'], 2], pickup);
          assert.deepEqual(Object.values(checkpoint.decision_requests ?? {}).map((entry) => entry.continued), how === 'decision' ? [true] : [], pickup);
          if (pickup === 'second') {
            assert.deepEqual(await carried(w), saved, 'another pickup changes nothing');
          }
          saved = await carried(w);
        }
        const said = await runCli(w.env, ['say', 'app', T, 'Go on.']);
        assert.equal(said.code, 0, said.stdout + said.stderr);
        await reached(w.jobs, isReady);
        assert.match((await fakeLog(w.env))[2]!.prompt, /Go on\./);
      });
    });
  }
});
