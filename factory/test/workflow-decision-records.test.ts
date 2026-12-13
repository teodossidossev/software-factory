// A workflow job's decision requests and resolutions (src/workflow-decision-records.ts) through the
// checkpoint store (src/workflow-checkpoint.ts): staging once, the user's answer with its reason
// redacted, one winner per head, exact repeats as receipts, a correction before consumption
// replacing the head and one after it kept as history only, consumption with its continuation in
// one replacement, the evidence refused once linked or changed, and every refusal leaving the bytes.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { FactoryError } from '../src/errors.js';
import { type HeldLock, tryLock } from '../src/pid-lock.js';
import { Redactor } from '../src/redact.js';
import { lockPath } from '../src/runner.js';
import { buildWorkflow, type EffectiveWorkflow } from '../src/workflow.js';
import { WorkflowCheckpointStore } from '../src/workflow-checkpoint.js';
import { CHECKPOINT_FILE, type WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import { evidenceIntact, pendingRequests, requestId, resolutionId, type WorkflowDecisionRequestV1 } from '../src/workflow-decision-records.js';
import { workflowSnapshotDigest, type WorkflowSnapshotV1, writeWorkflowSnapshot } from '../src/workflow-snapshot.js';

const root = await mkdtemp(join(tmpdir(), 'sf-decision-records-'));
after(() => rm(root, { recursive: true, force: true }));

function mini(): EffectiveWorkflow {
  const template = {
    schema_version: 1, id: 'mini', limits: { iterations: null, cost_usd: null, codex_tokens: null },
    bindings: { executors: { claude: { kind: 'agent', handler: 'claude' } }, actions: { think: { executor: 'claude', handler: 'think' } } },
    flow: { id: 'root', kind: 'sequential', children: [{ id: 'a', executor: 'claude', action: 'think' }] },
  };
  return buildWorkflow('mini', JSON.stringify(template)).workflow;
}

const JOB = { workspace: 'app', ticket: 'T-1', created_at: '2026-12-12T09:00:00.000Z' };
// A value the redactor is told to hide (plain text, nothing credential-shaped).
const SECRET = 'redaction-probe-value-0001';
const scrub = new Redactor({ cwd: '/work/app', env: {}, secrets: [SECRET] });
const usage = { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } };

let jobs = 0;
// A job folder with a snapshot and an initialized checkpoint, its first attempt completed.
async function job(): Promise<{ dir: string; store: WorkflowCheckpointStore; checkpoint: WorkflowCheckpointV1 }> {
  jobs += 1;
  const dir = join(root, `job-${jobs}`);
  const workflow = mini();
  const payload: WorkflowSnapshotV1 = { schema_version: 1, template_id: 'mini', workflow, required_check_ids: [], floor_gaps: [], command_fingerprints: {} };
  await writeWorkflowSnapshot(dir, Buffer.from(`${JSON.stringify({ digest: workflowSnapshotDigest(payload), payload }, null, 2)}\n`));
  const store = new WorkflowCheckpointStore(dir, JOB, scrub);
  const checkpoint = await asRunner(dir, async () => {
    await store.initialize({ stepId: 'a', attempt: null, iterations: 0, edgeUses: {} }, { facts: {}, results: {}, usage, now: 0, edgeCapSettings: {} });
    return store.load();
  });
  return { dir, store, checkpoint: checkpoint! };
}

async function asRunner<T>(dir: string, work: () => Promise<T>): Promise<T> {
  const taken = await tryLock(lockPath(dir));
  assert.ok('held' in taken);
  const held: HeldLock = taken.held;
  try {
    return await work();
  } finally {
    await held.release();
  }
}

async function refuses(promise: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(promise, (error: unknown) => error instanceof FactoryError && error.code === code);
}

// A reviewer_dispute request of the run over two ledger IDs, its evidence the given files.
function request(checkpoint: WorkflowCheckpointV1, evidence: { path: string; sha256: string }[] = []): WorkflowDecisionRequestV1 {
  const fields = {
    workspace: JOB.workspace, ticket: JOB.ticket, created_at: JOB.created_at, snapshot_digest: checkpoint.snapshot_digest,
    origin: { step_id: 'a', attempt: null, iterations: 0 }, cause: { kind: 'dispute' as const, code: 'escalated' as const, ledger_ids: ['R1', 'R2'] },
  };
  return {
    schema_version: 1, id: requestId(fields), ...fields, category: 'reviewer_dispute', binding: 'disputes', mode: 'human',
    offers: [
      { action: 'settle_findings', handler: 'settle_findings', payload: { type: 'array', required_ids: ['R1', 'R2'], choices: ['accept_risk', 'must_fix'] } },
      { action: 'rerun_review', handler: 'rerun_review', payload: { type: 'null' } },
    ],
    evidence, requested_at: '2026-12-12T10:00:00.000Z', stop_code: 'escalated',
  };
}

const SETTLE = [{ id: 'R2', choice: 'must_fix' }, { id: 'R1', choice: 'accept_risk' }];
const answer = (requestIdValue: string, priorHead: string | null, extra: Partial<{ action: string; payload: unknown; reason: string; actor: string; at: string }> = {}) => ({
  requestId: requestIdValue, priorHead, action: 'settle_findings', payload: SETTLE, actor: 'user', at: '2026-12-12T10:05:00.000Z', reason: 'R1 is a rare edge.', ...extra,
});

test('a request is staged once under its derived ID; the same again is inert; it lists as pending; a legacy checkpoint lists none', async () => {
  const { dir, store, checkpoint } = await job();
  assert.deepEqual(pendingRequests(checkpoint.decision_requests), []);
  const made = request(checkpoint);
  await asRunner(dir, async () => {
    const staged = await store.stageDecisionRequest(made);
    assert.deepEqual(staged.decision_requests?.[made.id], { request: made, head: null, consumed: null, resolutions: [], continued: false });
    const bytes = await readFile(join(dir, CHECKPOINT_FILE));
    await store.stageDecisionRequest(made);
    assert.deepEqual(await readFile(join(dir, CHECKPOINT_FILE)), bytes);
    // Another request under the same ID (a changed offer) conflicts; one of another run mismatches.
    await refuses(store.stageDecisionRequest({ ...made, mode: 'propose' }), 'checkpoint_conflict');
    await refuses(store.stageDecisionRequest({ ...made, created_at: '2026-12-12T09:00:01.000Z' }), 'checkpoint_mismatch');
    // An ID that is not derived from the request is malformed.
    await refuses(store.stageDecisionRequest({ ...made, id: '0'.repeat(64) }), 'checkpoint_malformed');
    assert.deepEqual(await readFile(join(dir, CHECKPOINT_FILE)), bytes);
    assert.deepEqual(pendingRequests((await store.load())!.decision_requests).map((entry) => entry.request.id), [made.id]);
  });
});

test('resolution: only the trusted user; the reason redacted; the payload normalized; refused answers leave the bytes', async () => {
  const { dir, store, checkpoint } = await job();
  const made = request(checkpoint);
  await asRunner(dir, async () => {
    await store.stageDecisionRequest(made);
    const bytes = await readFile(join(dir, CHECKPOINT_FILE));
    await refuses(store.resolveDecisionRequest(answer(made.id, null, { actor: 'arbiter' })), 'decision_authority_required');
    await refuses(store.resolveDecisionRequest(answer('f'.repeat(64), null)), 'decision_request_unknown');
    await refuses(store.resolveDecisionRequest(answer(made.id, null, { action: 'accept' })), 'decision_action_unknown');
    for (const payload of [null, [], [{ id: 'R1', choice: 'accept_risk' }], [...SETTLE, { id: 'R1', choice: 'must_fix' }], [{ id: 'R1', choice: 'maybe' }, { id: 'R2', choice: 'must_fix' }],
      [{ id: 'R1', choice: 'accept_risk', note: 'x' }, { id: 'R2', choice: 'must_fix' }], [{ id: 'R9', choice: 'must_fix' }, ...SETTLE]]) {
      await refuses(store.resolveDecisionRequest(answer(made.id, null, { payload })), 'decision_payload_invalid');
    }
    await refuses(store.resolveDecisionRequest(answer(made.id, null, { action: 'rerun_review', payload: [] })), 'decision_payload_invalid');
    assert.deepEqual(await readFile(join(dir, CHECKPOINT_FILE)), bytes);
    const { resolution, receipt } = await store.resolveDecisionRequest(answer(made.id, null, { reason: `It leaks ${SECRET} otherwise.` }));
    assert.equal(receipt, false);
    assert.equal(resolution.reason.includes(SECRET), false);
    assert.deepEqual(resolution.payload, [{ id: 'R1', choice: 'accept_risk' }, { id: 'R2', choice: 'must_fix' }]);
    assert.equal(resolution.id, resolutionId(resolution));
    assert.equal(resolution.actor, 'user');
    assert.equal((await readFile(join(dir, CHECKPOINT_FILE), 'utf8')).includes(SECRET), false);
  });
});

test('one winner per head: an exact repeat is a receipt; a stale head conflicts and keeps the bytes; a correction before consumption replaces the head', async () => {
  const { dir, store, checkpoint } = await job();
  const made = request(checkpoint);
  await asRunner(dir, async () => {
    await store.stageDecisionRequest(made);
    // Two answers race on the same head: the first wins, the second conflicts.
    const [first, second] = await Promise.allSettled([
      store.resolveDecisionRequest(answer(made.id, null)),
      store.resolveDecisionRequest(answer(made.id, null, { action: 'rerun_review', payload: null })),
    ]);
    assert.equal(first.status, 'fulfilled');
    assert.ok(second.status === 'rejected' && (second.reason as FactoryError).code === 'decision_head_conflict');
    const winner = (first as PromiseFulfilledResult<Awaited<ReturnType<WorkflowCheckpointStore['resolveDecisionRequest']>>>).value.resolution;
    const bytes = await readFile(join(dir, CHECKPOINT_FILE));
    const repeat = await store.resolveDecisionRequest(answer(made.id, null, { at: '2026-12-12T11:00:00.000Z' }));
    assert.equal(repeat.receipt, true);
    assert.deepEqual(repeat.resolution, winner);
    assert.deepEqual(await readFile(join(dir, CHECKPOINT_FILE)), bytes);
    await refuses(store.resolveDecisionRequest(answer(made.id, null, { action: 'rerun_review', payload: null })), 'decision_head_conflict');
    assert.deepEqual(await readFile(join(dir, CHECKPOINT_FILE)), bytes);
    const corrected = await store.resolveDecisionRequest(answer(made.id, winner.id, { action: 'rerun_review', payload: null, reason: 'Run the review again.' }));
    const entry = corrected.checkpoint.decision_requests![made.id]!;
    assert.equal(entry.head, corrected.resolution.id);
    assert.equal(corrected.resolution.superseded, winner.id);
    assert.equal(entry.resolutions.length, 2);
  });
});

test('consumption stages the continuation in the same replacement; again is inert; a correction afterwards is history only', async () => {
  const { dir, store, checkpoint } = await job();
  const made = request(checkpoint);
  await asRunner(dir, async () => {
    await store.stageDecisionRequest(made);
    const { resolution } = await store.resolveDecisionRequest(answer(made.id, null, { action: 'rerun_review', payload: null }));
    const continuation = { source: { stepId: 'a', attempt: null, iterations: 0, edgeUses: {} }, findings: [], iterationDelta: 0 as const, kind: 'advance' as const, to: 'a', rule: { kind: 'sequential' as const } };
    // Only the head is consumed.
    await refuses(store.consumeDecisionResolution(made.id, '1'.repeat(64)), 'checkpoint_conflict');
    const consumed = await store.consumeDecisionResolution(made.id, resolution.id, continuation);
    assert.equal(consumed.decision_requests![made.id]!.consumed, resolution.id);
    assert.equal(consumed.decisions.pending?.id, `decision:${resolution.id}`);
    const bytes = await readFile(join(dir, CHECKPOINT_FILE));
    await store.consumeDecisionResolution(made.id, resolution.id, continuation);
    assert.deepEqual(await readFile(join(dir, CHECKPOINT_FILE)), bytes);
    assert.deepEqual(pendingRequests(consumed.decision_requests), []);
    const late = await store.resolveDecisionRequest(answer(made.id, resolution.id, { reason: 'Changed my mind.' }));
    const entry = late.checkpoint.decision_requests![made.id]!;
    assert.equal(entry.head, resolution.id);
    assert.equal(entry.consumed, resolution.id);
    assert.equal(late.resolution.superseded, null);
    assert.equal(entry.resolutions.length, 2);
    assert.equal((await store.markDecisionContinued(made.id)).decision_requests![made.id]!.continued, true);
    await refuses(store.consumeDecisionResolution(made.id, late.resolution.id), 'checkpoint_conflict');
  });
});

test('evidence holds only while its bytes are those recorded: a changed, symbolically linked or hard-linked file, or a linked folder, is refused', async () => {
  const dir = join(root, 'evidence-job');
  await mkdir(join(dir, 'evidence', 'tests'), { recursive: true });
  const bytes = Buffer.from('{"ok":true}\n');
  const digest = createHash('sha256').update(bytes).digest('hex');
  await writeFile(join(dir, 'evidence', 'tests', 'with space.json'), bytes);
  assert.equal(await evidenceIntact(dir, [{ path: 'evidence/tests/with space.json', sha256: digest }]), true);
  assert.equal(await evidenceIntact(dir, []), true);
  assert.equal(await evidenceIntact(dir, [{ path: '../evidence-job/evidence/tests/with space.json', sha256: digest }]), false);
  await writeFile(join(dir, 'changed.json'), Buffer.from('{"ok":false}\n'));
  assert.equal(await evidenceIntact(dir, [{ path: 'changed.json', sha256: digest }]), false);
  await symlink(join(dir, 'evidence', 'tests', 'with space.json'), join(dir, 'linked.json'));
  assert.equal(await evidenceIntact(dir, [{ path: 'linked.json', sha256: digest }]), false);
  await symlink(join(dir, 'evidence'), join(dir, 'folder'));
  assert.equal(await evidenceIntact(dir, [{ path: 'folder/tests/with space.json', sha256: digest }]), false);
  await link(join(dir, 'evidence', 'tests', 'with space.json'), join(dir, 'hard.json'));
  assert.equal(await evidenceIntact(dir, [{ path: 'evidence/tests/with space.json', sha256: digest }]), false);
  assert.equal(await evidenceIntact(dir, [{ path: 'missing.json', sha256: digest }]), false);
});

test('a checkpoint whose request breaks its rules is malformed: a foreign run, an ID not derived, a head never recorded', async () => {
  const { dir, store, checkpoint } = await job();
  const made = request(checkpoint);
  await asRunner(dir, () => store.stageDecisionRequest(made));
  const original = await readFile(join(dir, CHECKPOINT_FILE), 'utf8');
  const edits: Array<(value: Record<string, any>) => void> = [
    (value) => { value.decision_requests[made.id].request.ticket = 'T-2'; },
    (value) => { value.decision_requests['0'.repeat(64)] = value.decision_requests[made.id]; },
    (value) => { value.decision_requests[made.id].head = '2'.repeat(64); },
    (value) => { value.decision_requests[made.id].continued = true; },
  ];
  for (const edit of edits) {
    const value = JSON.parse(original) as Record<string, any>;
    edit(value);
    await writeFile(join(dir, CHECKPOINT_FILE), JSON.stringify(value));
    await refuses(store.load(), 'checkpoint_malformed');
  }
});
