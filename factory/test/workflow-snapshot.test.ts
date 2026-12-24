// What readVerifiedSnapshot (src/workflow-snapshot.ts) keeps of the snapshots it verified: one
// frozen value for the same bytes and engine, at most 32 of them, and a file that changed, went
// missing or does not fit the engine noticed at every read.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { buildWorkflow } from '../src/workflow.js';
import type { Step } from '../src/workflow-schema.js';
import { readVerifiedSnapshot, SNAPSHOT_FILE, workflowSnapshotDigest, type WorkflowSnapshotV1, writeWorkflowSnapshot } from '../src/workflow-snapshot.js';

const root = await mkdtemp(join(tmpdir(), 'sf-snapshot-'));
after(() => rm(root, { recursive: true, force: true }));

let jobs = 0;
// A new job folder with a snapshot of its own (its workflow's ID), so no test meets another's bytes.
async function job(extra: Partial<WorkflowSnapshotV1> = {}): Promise<string> {
  jobs += 1;
  const id = `mini_${jobs}`;
  const { workflow } = buildWorkflow(id, JSON.stringify({
    schema_version: 1, id, limits: { iterations: 3, cost_usd: null, codex_tokens: null, review_max_turns: 5 },
    bindings: { executors: { claude: { kind: 'agent', handler: 'claude' } }, actions: { think: { executor: 'claude', handler: 'think' } } },
    flow: { id: 'root', kind: 'sequential', children: [{ id: 'a', executor: 'claude', action: 'think' }] },
  }));
  const payload: WorkflowSnapshotV1 = { schema_version: 1, template_id: id, workflow, required_check_ids: ['a'], floor_gaps: [], command_fingerprints: {}, ...extra };
  const dir = join(root, id);
  await writeWorkflowSnapshot(dir, Buffer.from(`${JSON.stringify({ digest: workflowSnapshotDigest(payload), payload }, null, 2)}\n`));
  return dir;
}

test('two reads of an unchanged file give the same object', async () => {
  const dir = await job();
  const first = await readVerifiedSnapshot(dir);
  assert.ok(first !== undefined);
  assert.equal(await readVerifiedSnapshot(dir), first);
});

test('a file changed after a good read is refused at every read, and read again once its bytes are back', async () => {
  const dir = await job();
  const path = join(dir, SNAPSHOT_FILE);
  const first = await readVerifiedSnapshot(dir);
  const bytes = await readFile(path, 'utf8');
  const changed = bytes.replace('"iterations": 3', '"iterations": 4');
  assert.notEqual(changed, bytes);
  await writeFile(path, changed);
  await assert.rejects(readVerifiedSnapshot(dir), { code: 'snapshot_mismatch' });
  await assert.rejects(readVerifiedSnapshot(dir), { code: 'snapshot_mismatch' });
  await writeFile(path, bytes);
  assert.deepEqual(await readVerifiedSnapshot(dir), first);
});

test('a file removed after a good read gives undefined', async () => {
  const dir = await job();
  assert.ok((await readVerifiedSnapshot(dir)) !== undefined);
  await rm(join(dir, SNAPSHOT_FILE));
  assert.equal(await readVerifiedSnapshot(dir), undefined);
});

test('a snapshot read well without an engine and for workflow is still refused for classic', async () => {
  const dir = await job({ resolved_limits: ['review_max_turns'] });
  assert.deepEqual((await readVerifiedSnapshot(dir))!.payload.resolved_limits, ['review_max_turns']);
  assert.deepEqual((await readVerifiedSnapshot(dir, 'workflow'))!.payload.resolved_limits, ['review_max_turns']);
  await assert.rejects(readVerifiedSnapshot(dir, 'classic'), { code: 'snapshot_malformed' });
});

test('the result is frozen through and through', async () => {
  const snapshot = (await readVerifiedSnapshot(await job()))!;
  const { workflow } = snapshot.payload;
  assert.throws(() => { snapshot.digest = ''; }, TypeError);
  assert.throws(() => { (workflow.flow.children[0] as Step).enabled = false; }, TypeError);
  assert.throws(() => workflow.flow.children.pop(), TypeError);
  assert.throws(() => snapshot.payload.required_check_ids.push('b'), TypeError);
});

test('at most 32 are kept: the oldest goes first, however lately it was read', async () => {
  const dir = await job();
  const first = await readVerifiedSnapshot(dir);
  for (let count = 0; count < 31; count += 1) {
    await readVerifiedSnapshot(await job());
  }
  assert.equal(await readVerifiedSnapshot(dir), first, 'the 32nd entry pushes none out');
  await readVerifiedSnapshot(await job());
  const again = await readVerifiedSnapshot(dir);
  assert.notEqual(again, first);
  assert.deepEqual(again, first);
});
