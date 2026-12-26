// A workflow job's decision requests and resolutions (src/workflow-decision-records.ts) through the
// checkpoint store (src/workflow-checkpoint.ts): staging once, the user's answer with its reason
// redacted, one winner per head, exact repeats as receipts, a correction before consumption
// replacing the head and one after it kept as history only, consumption with its continuation in
// one replacement, the evidence refused once linked or changed, and every refusal leaving the bytes.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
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
import {
  batchId, confirmedResolution, evidenceIntact, pendingRequests, requestId, resolutionId, type WorkflowDecisionBatchV1, type WorkflowDecisionRequestV1, type WorkflowDecisionResolutionV2,
} from '../src/workflow-decision-records.js';
import { readWorkflowConfirmation, shownReason, type WorkflowConfirmationView } from '../src/workflow-confirmation.js';
import type { Job } from '../src/jobs.js';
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

test('resolution: only the user or the arbiter as actors; the reason redacted; the payload normalized; refused answers leave the bytes', async () => {
  const { dir, store, checkpoint } = await job();
  const made = request(checkpoint);
  await asRunner(dir, async () => {
    await store.stageDecisionRequest(made);
    const bytes = await readFile(join(dir, CHECKPOINT_FILE));
    for (const actor of ['robot', 'User', '', 'codex']) {
      await refuses(store.resolveDecisionRequest(answer(made.id, null, { actor })), 'decision_authority_required');
    }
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

test('version 2: every new resolution is tagged with its actor and the version in its ID; a receipt is the same actor\'s only', async () => {
  const { dir, store, checkpoint } = await job();
  const made = request(checkpoint);
  await asRunner(dir, async () => {
    await store.stageDecisionRequest(made);
    const arbiter = await store.resolveDecisionRequest(answer(made.id, null, { action: 'rerun_review', payload: null, actor: 'arbiter' }));
    assert.deepEqual([arbiter.resolution.actor, (arbiter.resolution as WorkflowDecisionResolutionV2).schema_version, arbiter.receipt], ['arbiter', 2, false]);
    assert.equal(arbiter.resolution.id, resolutionId(arbiter.resolution));
    // The same fields untagged (version 1's digest) give another ID: the version is in the ID.
    const { id: _id, schema_version: _version, ...fields } = arbiter.resolution as WorkflowDecisionResolutionV2;
    assert.notEqual(resolutionId({ ...fields, actor: 'user' }), resolutionId({ ...fields, actor: 'user', schema_version: 2 }));
    // The arbiter's exact repeat is its receipt; the user's same words on the same head are no
    // receipt of it: a stale head.
    const bytes = await readFile(join(dir, CHECKPOINT_FILE));
    assert.equal((await store.resolveDecisionRequest(answer(made.id, null, { action: 'rerun_review', payload: null, actor: 'arbiter', at: '2026-12-12T12:00:00.000Z' }))).receipt, true);
    assert.equal(await store.findReceipt(answer(made.id, null, { action: 'rerun_review', payload: null })), undefined);
    await refuses(store.resolveDecisionRequest(answer(made.id, null, { action: 'rerun_review', payload: null })), 'decision_head_conflict');
    assert.deepEqual(await readFile(join(dir, CHECKPOINT_FILE)), bytes);
    // The user answers the head the arbiter left: a version 2 record of the user's, superseding it.
    const user = await store.resolveDecisionRequest(answer(made.id, arbiter.resolution.id));
    assert.deepEqual([user.resolution.actor, (user.resolution as WorkflowDecisionResolutionV2).schema_version, user.resolution.superseded], ['user', 2, arbiter.resolution.id]);
  });
});

test('a version 1 history stays as written: its untagged record and ID load, its exact repeat is a receipt, a version 2 answer follows it, and a forged one is malformed', async () => {
  const { dir, store, checkpoint } = await job();
  const made = request(checkpoint);
  await asRunner(dir, () => store.stageDecisionRequest(made));
  // A version 1 record: no schema_version, the user's, its ID the untagged digest.
  const fields = { request_id: made.id, prior_head: null, action: 'rerun_review', payload: null, actor: 'user' as const, at: '2026-12-12T10:05:00.000Z', reason: 'Look again.', superseded: null };
  const v1 = { id: resolutionId(fields), ...fields };
  const value = JSON.parse(await readFile(join(dir, CHECKPOINT_FILE), 'utf8')) as Record<string, any>;
  value.decision_requests[made.id].resolutions = [v1];
  value.decision_requests[made.id].head = v1.id;
  await writeFile(join(dir, CHECKPOINT_FILE), JSON.stringify(value));
  const loaded = (await store.load())!.decision_requests![made.id]!;
  assert.deepEqual(loaded.resolutions, [v1]);
  await asRunner(dir, async () => {
    const repeat = await store.resolveDecisionRequest(answer(made.id, null, { action: 'rerun_review', payload: null, reason: 'Look again.' }));
    assert.deepEqual([repeat.receipt, repeat.resolution], [true, v1]);
    // The arbiter's same words are not the user's record's receipt.
    await refuses(store.resolveDecisionRequest(answer(made.id, null, { action: 'rerun_review', payload: null, reason: 'Look again.', actor: 'arbiter' })), 'decision_head_conflict');
    const next = await store.resolveDecisionRequest(answer(made.id, v1.id, { reason: 'Settle instead.' }));
    const entry = next.checkpoint.decision_requests![made.id]!;
    assert.deepEqual(entry.resolutions[0], v1);
    assert.equal('schema_version' in entry.resolutions[0]!, false);
    assert.equal((entry.resolutions[1] as WorkflowDecisionResolutionV2).schema_version, 2);
  });
  // Mixed history read back from the file; a version 1 record claiming the arbiter, or a version 2
  // record of an unknown version or actor, is malformed.
  const mixed = await readFile(join(dir, CHECKPOINT_FILE), 'utf8');
  assert.equal((await store.load())!.decision_requests![made.id]!.resolutions.length, 2);
  const forgeries: Array<(entry: Record<string, any>) => void> = [
    (entry) => { entry.resolutions[0].actor = 'arbiter'; },
    (entry) => { entry.resolutions[1].schema_version = 3; },
    (entry) => { entry.resolutions[1].actor = 'codex'; },
    (entry) => { delete entry.resolutions[1].schema_version; },
  ];
  for (const forge of forgeries) {
    const edited = JSON.parse(mixed) as Record<string, any>;
    forge(edited.decision_requests[made.id]);
    await writeFile(join(dir, CHECKPOINT_FILE), JSON.stringify(edited));
    await refuses(store.load(), 'checkpoint_malformed');
  }
  await writeFile(join(dir, CHECKPOINT_FILE), mixed);
});

test('the arbiter\'s notice is written in the same replacement as its resolution; notices and arbitrations hold together or the checkpoint is malformed', async () => {
  const { dir, store, checkpoint } = await job();
  const made = request(checkpoint);
  const notice = (resolution: string) => ({
    schema_version: 1 as const, resolution_id: resolution, request_id: made.id, workspace: 'app', ticket: 'T-1', category: 'reviewer_dispute' as const, action: 'rerun_review', waived_ids: [],
    reason: 'A fresh review settles the contest.', at: '2026-12-12T10:05:00.000Z', iteration: 1, event: 'pending' as const, channels: { desktop: 'pending' as const, ntfy: 'pending' as const },
  });
  const resolved = await asRunner(dir, async () => {
    await store.stageDecisionRequest(made);
    return store.resolveDecisionRequest(answer(made.id, null, { action: 'rerun_review', payload: null, actor: 'arbiter' }), (next, resolution) => {
      next.arbitration_notices = { [resolution.id]: notice(resolution.id) };
    });
  });
  assert.deepEqual((await store.load())!.arbitration_notices, { [resolved.resolution.id]: notice(resolved.resolution.id) });
  const original = await readFile(join(dir, CHECKPOINT_FILE), 'utf8');
  const attempt = {
    n: 1, version: 1, receipt: { created_at: JOB.created_at, request_id: made.id, snapshot_digest: checkpoint.snapshot_digest, head: null, vendor: 'codex' },
    model: null, effort: null, started_at: '2026-12-12T10:01:00.000Z', ended_at: '2026-12-12T10:02:00.000Z', outcome: 'resolved', candidate: null, reason: '', usage: { codex_tokens: 10 }, resolution: resolved.resolution.id,
  };
  const value = JSON.parse(original) as Record<string, any>;
  value.arbitrations = { [made.id]: { schema_version: 1, request_id: made.id, attempts: [attempt] } };
  await writeFile(join(dir, CHECKPOINT_FILE), JSON.stringify(value));
  assert.equal((await store.load())!.arbitrations![made.id]!.attempts[0]!.outcome, 'resolved');
  const edits: Array<(value: Record<string, any>) => void> = [
    // A notice of no arbiter resolution, under another key, or of another request.
    (edited) => { edited.arbitration_notices = { ['3'.repeat(64)]: notice('3'.repeat(64)) }; },
    (edited) => { edited.arbitration_notices[resolved.resolution.id].request_id = '4'.repeat(64); },
    // An arbitration of an unknown request, of another run, numbered out of order, or naming a resolution the arbiter did not record.
    (edited) => { edited.arbitrations = { ['5'.repeat(64)]: { ...edited.arbitrations[made.id], request_id: '5'.repeat(64) } }; },
    (edited) => { edited.arbitrations[made.id].attempts[0].receipt.created_at = '2026-12-12T09:00:01.000Z'; },
    (edited) => { edited.arbitrations[made.id].attempts[0].n = 2; },
    (edited) => { edited.arbitrations[made.id].attempts[0].resolution = '6'.repeat(64); },
    (edited) => { edited.arbitrations[made.id].attempts.push(attempt, attempt); },
  ];
  for (const edit of edits) {
    const edited = JSON.parse(JSON.stringify(value)) as Record<string, any>;
    edit(edited);
    await writeFile(join(dir, CHECKPOINT_FILE), JSON.stringify(edited));
    await refuses(store.load(), 'checkpoint_malformed');
  }
});

// Decision batches: two dispute requests of the run (their origins apart), each with the arbiter's
// proposal of a rerun for its head, frozen as one ordinary batch.
const PROPOSED_AT = '2026-12-12T10:02:00.000Z';
function disputed(checkpoint: WorkflowCheckpointV1, iterations: number, evidence: { path: string; sha256: string }[] = []): WorkflowDecisionRequestV1 {
  const base = request(checkpoint, evidence);
  const fields = { ...base, origin: { ...base.origin, iterations } };
  return { ...fields, id: requestId(fields) };
}

// The arbiter's proposal of a rerun for a request's head, as its attempt records it.
function propose(next: WorkflowCheckpointV1, id: string, head: string | null = null): boolean {
  const candidate = { decision: 'resolve' as const, action: 'rerun_review', payload: null, reason: 'A fresh review settles the contest.', assessments: [] };
  next.arbitrations = {
    ...next.arbitrations, [id]: {
      schema_version: 1, request_id: id, attempts: [{
        n: 1, version: 1, receipt: { created_at: JOB.created_at, request_id: id, snapshot_digest: next.snapshot_digest, head, vendor: 'codex' }, model: null, effort: null,
        started_at: PROPOSED_AT, ended_at: PROPOSED_AT, outcome: 'proposed', candidate, reason: candidate.reason, usage: { codex_tokens: 10 }, resolution: null,
      }],
    },
  };
  return true;
}

function batchOf(checkpoint: WorkflowCheckpointV1, requests: WorkflowDecisionRequestV1[], kind: 'ordinary' | 'urgent' = 'ordinary'): WorkflowDecisionBatchV1 {
  const members = requests.map((each) => ({ request_id: each.id, head: null, action: 'rerun_review', payload: null, reason: 'A fresh review settles the contest.', evidence: each.evidence, attempt: 1, vendor: 'codex' as const }))
    .sort((a, b) => (a.request_id < b.request_id ? -1 : 1));
  const fields = { workspace: JOB.workspace, ticket: JOB.ticket, created_at: JOB.created_at, snapshot_digest: checkpoint.snapshot_digest, kind, manual: false, members };
  return { schema_version: 1, id: batchId(fields), ...fields, frozen_at: '2026-12-12T10:03:00.000Z', receipt: null };
}

// A job with two proposed dispute requests; with evidence, the first one's evidence file.
async function batchJob(evidence = false): Promise<{ dir: string; store: WorkflowCheckpointStore; first: WorkflowDecisionRequestV1; second: WorkflowDecisionRequestV1; batch: WorkflowDecisionBatchV1 }> {
  const { dir, store, checkpoint } = await job();
  const bytes = Buffer.from('{"round":1}\n');
  if (evidence) {
    await mkdir(join(dir, 'evidence'), { recursive: true });
    await writeFile(join(dir, 'evidence', 'round 1.json'), bytes);
  }
  const first = disputed(checkpoint, 0, evidence ? [{ path: 'evidence/round 1.json', sha256: createHash('sha256').update(bytes).digest('hex') }] : []);
  const second = disputed(checkpoint, 1);
  await asRunner(dir, async () => {
    await store.stageDecisionRequest(first);
    await store.stageDecisionRequest(second);
    await store.amend((next) => propose(next, first.id) && propose(next, second.id));
  });
  return { dir, store, first, second, batch: batchOf(checkpoint, [first, second]) };
}

// The view of the job's batches; job: its record, by default a run on the workflow engine.
type BatchJobRecord = Pick<Job, 'workspace' | 'ticket' | 'created_at' | 'engine' | 'workflow_superseded'>;
const confirmation = (dir: string, job: BatchJobRecord = { ...JOB, engine: 'workflow' }): Promise<WorkflowConfirmationView | null> =>
  readWorkflowConfirmation({ dir: () => dir, root: join(root, 'jobs'), readLedger: async () => [] }, { ...job, worktree: null } as Job);

test('decision batches: a legacy checkpoint holds none and loads; a batch freezes once, its membership as frozen; a second ordinary batch, a broken or answered one, are refused without a byte changed', async () => {
  const { dir, store, first, second, batch } = await batchJob();
  assert.equal((await store.load())!.decision_batches, undefined);
  assert.deepEqual(await confirmation(dir), { batches: [], manual_follow_up: [] });
  await asRunner(dir, async () => {
    const frozen = await store.stageDecisionBatch(batch);
    assert.deepEqual(frozen.decision_batches, { [batch.id]: batch });
    const bytes = await readFile(join(dir, CHECKPOINT_FILE));
    // The same batch again (another time) is inert.
    await store.stageDecisionBatch({ ...batch, frozen_at: '2026-12-12T11:00:00.000Z' });
    assert.deepEqual(await readFile(join(dir, CHECKPOINT_FILE)), bytes);
    // The run's one ordinary batch: another one conflicts; an urgent one of a single member does not.
    const other = batchOf((await store.load())!, [first]);
    await refuses(store.stageDecisionBatch(other), 'checkpoint_conflict');
    // Not derived, out of request-ID order, an urgent batch of two, an answered one, another run's: malformed.
    const reversed = { ...batch, members: [...batch.members].reverse() };
    for (const broken of [{ ...batch, id: '0'.repeat(64) }, { ...reversed, id: batchId(reversed) }, batchOf((await store.load())!, [first, second], 'urgent'),
      { ...batch, receipt: { answer: 'yes' as const, answered_at: PROPOSED_AT } }, { ...batch, created_at: '2026-12-12T09:00:01.000Z', id: batchId({ ...batch, created_at: '2026-12-12T09:00:01.000Z' }) }]) {
      await refuses(store.stageDecisionBatch(broken), 'checkpoint_malformed');
    }
    assert.deepEqual(await readFile(join(dir, CHECKPOINT_FILE)), bytes);
  });
  const view = await confirmation(dir);
  assert.deepEqual(view?.batches.map((each) => [each.selector, each.kind, each.disposition, each.proposals.map((proposal) => proposal.request_id), each.receipt]),
    [[`app/T-1@${batch.id}`, 'ordinary', 'pending', batch.members.map((member) => member.request_id), null]]);
});

test('an old run\'s batches, of each kind: an automatic one without an answer reads stale, one by hand and one with a receipt read as before; a pin in the checkpoint alone changes no reading', async () => {
  // The disposition of the batch on the workflow engine and on an old run.
  for (const [open, disposition] of [['pending', 'stale'], ['manual', 'manual'], ['no', 'no']] as const) {
    const { dir, store, batch } = await batchJob();
    const fields = { ...batch, manual: disposition === 'manual' };
    const id = batchId(fields);
    await asRunner(dir, async () => {
      await store.stageDecisionBatch({ ...fields, id });
      if (disposition === 'no') {
        await store.answerDecisionBatch(id, 'no', PROPOSED_AT);
      }
    });
    const receipt = disposition === 'no' ? { batch_id: id, answer: 'no', answered_at: PROPOSED_AT } : null;
    const read = async (record?: BatchJobRecord): Promise<unknown> => (await confirmation(dir, record))?.batches.map((each) => [each.disposition, each.receipt]);
    assert.deepEqual(await read(), [[open, receipt]]);
    for (const old of [{}, { engine: 'classic' }, { engine: 'workflow', workflow_superseded: 'quick_fix' }] as const) {
      assert.deepEqual(await read({ ...JOB, ...old }), [[disposition, receipt]], JSON.stringify(old));
    }
    const file = join(dir, CHECKPOINT_FILE);
    await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, 'utf8')) as object, superseded: 'quick_fix' }));
    assert.equal((await store.load())!.superseded, 'quick_fix');
    assert.deepEqual(await read(), [[open, receipt]]);
  }
});

test('decision batches: Yes records every member\'s user resolution and the receipt in one write, nothing consumed; an exact repeat is its receipt; No afterwards is stale; replayed after advancement it is still the receipt', async () => {
  const { dir, store, batch } = await batchJob();
  await asRunner(dir, async () => {
    await store.stageDecisionBatch(batch);
    const yes = await store.answerDecisionBatch(batch.id, 'yes', '2026-12-12T10:10:00.000Z');
    assert.equal(yes.repeat, false);
    assert.deepEqual(yes.batch.receipt, { answer: 'yes', answered_at: '2026-12-12T10:10:00.000Z' });
    for (const member of batch.members) {
      const entry = yes.checkpoint.decision_requests![member.request_id]!;
      const resolution = confirmedResolution(yes.batch, member, yes.checkpoint.decision_requests)!;
      assert.deepEqual([entry.head, entry.consumed, resolution.actor, resolution.action, resolution.prior_head], [resolution.id, null, 'user', 'rerun_review', null]);
      assert.ok(resolution.reason.includes(batch.id));
    }
    const bytes = await readFile(join(dir, CHECKPOINT_FILE));
    const again = await store.answerDecisionBatch(batch.id, 'yes', '2026-12-12T10:20:00.000Z');
    assert.deepEqual([again.repeat, again.batch.receipt], [true, yes.batch.receipt]);
    await refuses(store.answerDecisionBatch(batch.id, 'no', '2026-12-12T10:20:00.000Z'), 'decision_batch_stale');
    assert.deepEqual(await readFile(join(dir, CHECKPOINT_FILE)), bytes);
    // A member consumed and carried out (the run advanced): the exact repeat is still the receipt.
    const member = batch.members[0]!;
    await store.consumeDecisionResolution(member.request_id, confirmedResolution(yes.batch, member, yes.checkpoint.decision_requests)!.id);
    await store.markDecisionContinued(member.request_id);
    assert.deepEqual((await store.answerDecisionBatch(batch.id, 'yes', '2026-12-12T10:30:00.000Z')).batch.receipt, yes.batch.receipt);
  });
  assert.equal((await confirmation(dir))?.batches[0]?.disposition, 'yes');
});

test('decision batches: competing answers, one winner: a No leaves the members manual requests and refuses a later Yes; a member answered meanwhile makes the batch stale with no byte changed; an unknown selector is stale', async () => {
  const { dir, store, batch } = await batchJob();
  await asRunner(dir, async () => {
    await store.stageDecisionBatch(batch);
    await refuses(store.answerDecisionBatch('f'.repeat(64), 'yes', PROPOSED_AT), 'decision_batch_stale');
    const no = await store.answerDecisionBatch(batch.id, 'no', '2026-12-12T10:10:00.000Z');
    assert.deepEqual(batch.members.map((member) => no.checkpoint.decision_requests![member.request_id]!.head), [null, null]);
    await refuses(store.answerDecisionBatch(batch.id, 'yes', '2026-12-12T10:11:00.000Z'), 'decision_batch_stale');
  });
  assert.equal((await confirmation(dir))?.batches[0]?.disposition, 'no');
  const other = await batchJob();
  await asRunner(other.dir, async () => {
    await other.store.stageDecisionBatch(other.batch);
    // The user answered one member by hand first: its head moved, so the batch no longer stands.
    await other.store.resolveDecisionRequest(answer(other.batch.members[1]!.request_id, null, { action: 'rerun_review', payload: null }));
    const bytes = await readFile(join(other.dir, CHECKPOINT_FILE));
    await refuses(other.store.answerDecisionBatch(other.batch.id, 'yes', PROPOSED_AT), 'decision_batch_stale');
    assert.deepEqual(await readFile(join(other.dir, CHECKPOINT_FILE)), bytes);
  });
  assert.equal((await confirmation(other.dir))?.batches[0]?.disposition, 'stale');
});

test('decision batches: a member\'s evidence that changed or became a link shows the batch stale, derived without a write', async () => {
  const { dir, store, batch } = await batchJob(true);
  await asRunner(dir, () => store.stageDecisionBatch(batch));
  assert.equal((await confirmation(dir))?.batches[0]?.disposition, 'pending');
  const bytes = await readFile(join(dir, CHECKPOINT_FILE));
  await writeFile(join(dir, 'evidence', 'round 1.json'), '{"round":2}\n');
  assert.equal((await confirmation(dir))?.batches[0]?.disposition, 'stale');
  await rm(join(dir, 'evidence', 'round 1.json'));
  await writeFile(join(dir, 'real.json'), '{"round":1}\n');
  await symlink(join(dir, 'real.json'), join(dir, 'evidence', 'round 1.json'));
  assert.equal((await confirmation(dir))?.batches[0]?.disposition, 'stale');
  assert.deepEqual(await readFile(join(dir, CHECKPOINT_FILE)), bytes);
});

test('decision batches: a Yes whose atomic write fails changes nothing (no resolution, no receipt) and can be given again', { skip: process.getuid?.() === 0 ? 'root writes into a read-only folder' : false }, async () => {
  const { dir, store, batch } = await batchJob();
  await asRunner(dir, async () => {
    await store.stageDecisionBatch(batch);
    const bytes = await readFile(join(dir, CHECKPOINT_FILE));
    await chmod(dir, 0o500);
    try {
      await assert.rejects(store.answerDecisionBatch(batch.id, 'yes', PROPOSED_AT), (error: unknown) => (error as NodeJS.ErrnoException).code === 'EACCES');
    } finally {
      await chmod(dir, 0o700);
    }
    assert.deepEqual(await readFile(join(dir, CHECKPOINT_FILE)), bytes);
    assert.equal((await store.answerDecisionBatch(batch.id, 'yes', PROPOSED_AT)).repeat, false);
  });
});

test('decision batches: a shown reason has paths under the worktree relative to it, any other absolute path withheld, whatever the environment holds', () => {
  // An empty environment: nothing hides the worktree's path as an environment value would.
  const scrub = new Redactor({ cwd: '/srv/wt', env: {}, home: '/home/u', secrets: ['sf-token-0123456789'] });
  const shown = (reason: string, worktree: string | null = '/srv/wt/'): string => shownReason(reason, worktree, scrub);
  assert.equal(shown('Retry: /srv/wt/logs/tests.log shows it.'), 'Retry: logs/tests.log shows it.');
  assert.equal(shown('see "/srv/wt/a b.txt" and (/srv/wt/src/x.ts:12)'), 'see "a b.txt" and (src/x.ts:12)');
  // The worktree itself, a sibling whose name only starts the same, a longer path holding it, another path.
  assert.equal(shown('in /srv/wt now'), 'in [path withheld] now');
  assert.equal(shown('in /srv/wt-old/x'), 'in [path withheld]');
  assert.equal(shown('in /mnt/srv/wt/x'), 'in [path withheld]');
  assert.equal(shown('in /etc/passwd'), 'in [path withheld]');
  // A worktree path with regular expression characters; no worktree; the factory's token.
  assert.equal(shown('at /srv/w+t (1)/f.ts', '/srv/w+t (1)'), 'at f.ts');
  assert.equal(shown('at /srv/wt/f.ts', null), 'at [path withheld]');
  assert.equal(shown('token sf-token-0123456789 leaked'), 'token [redacted] leaked');
  assert.equal(shown(''), '');
});
