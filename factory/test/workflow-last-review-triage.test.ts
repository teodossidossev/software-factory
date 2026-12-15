// The last review's triage (src/execution/workflow-last-review-triage.ts) on Core's ports with a mini
// workflow (test/support/triage-world.ts: a Fix step, delivery with its last review, the triage under
// its fact, the commit, and the capped Fix edge): its fact, the proof of the bound review (skipped,
// empty, failed, retried and foreign reviews, missing files, symbolic and hard links, byte drift,
// mixed kinds, withheld locations), the Fix text's size boundary, the settlement of each answer and
// the hold it stages.
import assert from 'node:assert/strict';
import { link, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { checkpointStore } from '../src/execution/workflow-dispatch-recovery.js';
import { listDecisions } from '../src/execution/workflow-decisions.js';
import { LAST_REVIEW_COMMENTS, lastReviewTriageDue, requestProved, triageSettlement, verifiedReview, type VerifiedReview } from '../src/execution/workflow-last-review-triage.js';
import { commentKind, formatLastReviewTriageFix, triageFixText } from '../src/last-review-choices.js';
import { readLastReviewResult } from '../src/review-result-store.js';
import { MAX_USER_MESSAGE_CHARS } from '../src/prompts.js';
import { COMMENTS, holdTriage, publishReview, REVIEWED, reachTriage, readTriage, snapshotDigest, triageWorld } from './support/triage-world.js';

const roots: string[] = [];
after(() => Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))));

const world = (decisions?: Record<string, unknown> | null) => triageWorld(roots, decisions);

test('the fact: due only with the binding frozen and the current last review passed and bound; omitted binding, a skipped or failed review: not due', async () => {
  const bound = await world();
  await publishReview(bound, COMMENTS);
  assert.equal(lastReviewTriageDue(bound.workflow, await reachTriage(bound)), true);
  const unbound = await world(null);
  await publishReview(unbound, COMMENTS);
  const plain = await reachTriage(unbound);
  assert.equal(lastReviewTriageDue(unbound.workflow, plain), false);
  assert.equal(plain.position.stepId, 'last_review', 'no route to the triage without its fact');
  const skipped = await world();
  assert.equal(lastReviewTriageDue(skipped.workflow, await reachTriage(skipped, 'skipped')), false);
  const failed = await world();
  await publishReview(failed, 'failed');
  assert.equal(lastReviewTriageDue(failed.workflow, await reachTriage(failed, 'fail')), false);
});

test('the proof: the bound publication read back, its comments C1 onward with their stored, redacted text, kinds and places (withheld ones null)', async () => {
  const current = await world();
  const ref = await publishReview(current, COMMENTS);
  const checkpoint = await reachTriage(current);
  const proved = await readTriage(current, checkpoint) as VerifiedReview;
  assert.deepEqual(proved.comments, [
    { id: 'C1', text: '[change] Validate input', path: 'src/a.ts', line: 7 },
    { id: 'C2', text: '[question] Why a\nloop?', path: 'src/b.ts', line: 3 },
    { id: 'C3', text: '[follow_up] Later ticket', path: null, line: null },
  ]);
  assert.deepEqual(proved.comments.map((each) => commentKind(each.text)), ['change', 'question', 'follow_up']);
  assert.equal(commentKind('[nit] x'), null);
  assert.deepEqual([proved.iteration, proved.cause.kind, proved.cause.review_attempt, proved.cause.path], [1, 'last_review_comments', checkpoint.results.last_review!.attempt, ref!.path]);
  assert.match(proved.cause.sha256, /^[0-9a-f]{64}$/);
  // A secret in a comment's text is redacted where the result is published: the rows carry the redacted text only.
  const secret = await world();
  await publishReview(secret, [{ path: 'src/a.ts', line: 2, text: `Remove ghp_${'a'.repeat(36)} from the test`, kind: 'change' }]);
  const rows = (await readTriage(secret, await reachTriage(secret)) as VerifiedReview).comments;
  assert.equal(rows.length, 1);
  assert.doesNotMatch(rows[0]!.text, /ghp_a/);
  assert.match(rows[0]!.text, /^\[change\] Remove .* from the test$/);
  // An empty review proves no comment.
  const empty = await world();
  await publishReview(empty, []);
  assert.deepEqual((await readTriage(empty, await reachTriage(empty)) as VerifiedReview).comments, []);
});

test('missing proof: a record naming no publication or another one (a retried review), a foreign run, a missing, linked, hard-linked or changed file', async () => {
  const unnamed = await world();
  await publishReview(unnamed, COMMENTS, 'none');
  assert.ok('missing' in (await readTriage(unnamed, await reachTriage(unnamed))));
  // A Retry's newer publication in the record, the checkpoint bound to the older one.
  const retried = await world();
  await publishReview(retried, COMMENTS);
  const checkpoint = await reachTriage(retried);
  const newer = { id: '20261212T100600000Z-aaaaaaaa', path: 'iterations/001/last-review.result-20261212T100600000Z-aaaaaaaa.json' };
  await retried.core.jobs.writeLastReview('app', 'T-1', 1, { reviewer: 'last_review', summary: 'S', comments: [], dropped: 0, skill: null, cost_usd: null, model: null, started_at: REVIEWED, ended_at: REVIEWED, result_attempt: newer });
  assert.deepEqual(await readTriage(retried, checkpoint), { missing: 'the last review\'s record does not name the bound publication' });
  // A foreign run (another created_at) or snapshot.
  const foreign = await world();
  await publishReview(foreign, COMMENTS);
  const theirs = await reachTriage(foreign);
  assert.deepEqual(await verifiedReview(foreign.ports, { ...foreign.job, created_at: '2026-12-12T11:00:00.000Z' }, theirs, await snapshotDigest(foreign), foreign.workflow), { missing: 'the checkpoint is not of this run and snapshot' });
  assert.deepEqual(await verifiedReview(foreign.ports, foreign.job, theirs, 'f'.repeat(64), foreign.workflow), { missing: 'the checkpoint is not of this run and snapshot' });
  // The file: missing, a symbolic link, a hard link, changed bytes.
  for (const layout of ['missing', 'symlink', 'hardlink', 'drift'] as const) {
    const each = await world();
    const ref = await publishReview(each, COMMENTS);
    const bound = await reachTriage(each);
    const file = join(each.dir, ref!.path);
    if (layout === 'missing') await rm(file);
    if (layout === 'symlink') await rename(file, `${file}.real`).then(() => symlink(`${file}.real`, file));
    if (layout === 'hardlink') await link(file, `${file}.other`);
    if (layout === 'drift') await writeFile(file, (await readFile(file, 'utf8')).replace('Validate input', 'Validate inputs'));
    assert.deepEqual(await readTriage(each, bound), { missing: 'the bound result does not read back as a passing last review' }, layout);
    const digest = bound.attempts[bound.results.last_review!.attempt]!.resultRef!.sha256;
    // Changed bytes still parse: only the bound digest refuses them; every other layout is refused however it is asked for.
    assert.equal(await readLastReviewResult(each.dir, 1, ref!.id, digest), undefined, layout);
    assert.equal((await readLastReviewResult(each.dir, 1, ref!.id)) === undefined, layout !== 'drift', layout);
  }
});

test('the Fix text: the heading, one bullet per comment in order, place by path and line (path alone without a line, none without a path), one line each; the size boundary', () => {
  const comments = [{ id: 'C1', text: '[change] Validate\ninput', path: 'src/a.ts', line: 7 }, { id: 'C2', text: '[change] Name it', path: 'src/b.ts', line: null }, { id: 'C3', text: '[change] Docs', path: null, line: null }];
  assert.equal(formatLastReviewTriageFix(4, comments), 'From the last review of iteration 4:\n- C1 `src/a.ts:7`: [change] Validate input\n- C2 `src/b.ts`: [change] Name it\n- C3: [change] Docs');
  const head = 'From the last review of iteration 1:\n- C1: '.length;
  const exact = [{ id: 'C1', text: 'x'.repeat(MAX_USER_MESSAGE_CHARS - head), path: null, line: null }];
  assert.deepEqual(triageFixText(1, exact), { ok: true, text: formatLastReviewTriageFix(1, exact) });
  assert.deepEqual(triageFixText(1, [{ ...exact[0]!, text: `${exact[0]!.text}x` }]), { ok: false, length: MAX_USER_MESSAGE_CHARS + 1 });
});

test('the hold: a request staged with the proved cause, its comments offered by ID, the job at decision_requested, the triage\'s attempt still active; listed with its verified rows', async () => {
  const current = await world();
  const { job: held, review: proved, checkpoint } = await holdTriage(current);
  assert.deepEqual([held.state, held.error?.code], ['needs_human', 'decision_requested']);
  const after = (await (await checkpointStore(current.ports, held)).load())!;
  const [entry] = Object.values(after.decision_requests ?? {});
  assert.deepEqual([entry!.request.category, entry!.request.stop_code, entry!.request.origin.step_id, entry!.request.origin.attempt], ['last_review_comments', LAST_REVIEW_COMMENTS, 'last_review_triage', checkpoint.position.attempt]);
  assert.deepEqual(entry!.request.offers, [
    { action: 'select_comments', handler: 'select_comments', payload: { type: 'string_array', known_ids: ['C1', 'C2', 'C3'] } },
    { action: 'dismiss_comments', handler: 'dismiss_comments', payload: { type: 'null' } },
  ]);
  assert.deepEqual(entry!.request.evidence, [{ path: proved.cause.path, sha256: proved.cause.sha256 }]);
  assert.equal(after.attempts[checkpoint.position.attempt!]!.disposition, 'active');
  assert.ok((await requestProved(current.ports, held, entry!.request)) !== undefined);
  const [listed] = await listDecisions(current.ports, held);
  assert.deepEqual(listed!.comments, proved.comments);
  // Changed bytes: the request no longer proved, its rows not listed.
  const file = join(current.dir, proved.cause.path);
  await writeFile(file, (await readFile(file, 'utf8')).replace('Validate input', 'Drop the check'));
  assert.equal(await requestProved(current.ports, held, entry!.request), undefined);
  assert.equal((await listDecisions(current.ports, held))[0]!.comments, undefined);
});

test('the settlement: a selection completes findings (one major per chosen comment, in the review\'s order) back to Fix with the delivery\'s results cleared; a dismissal passes on to the commit; a selection past the edge\'s cap, or at another step, is refused; an oversized Fix is invalid_content', async () => {
  const current = await world();
  const { job: held, review: proved } = await holdTriage(current);
  const after = (await (await checkpointStore(current.ports, held)).load())!;
  const request = Object.values(after.decision_requests!)[0]!.request;
  const select = triageSettlement(current.workflow, after, request, 'select_comments', ['C1', 'C3'], proved);
  assert.equal(select.result.status, 'findings');
  assert.deepEqual(select.result.findings, [
    { severity: 'major', path: 'src/a.ts', line: 7, text: '[change] Validate input', source: 'last_review' },
    { severity: 'major', path: null, line: null, text: '[follow_up] Later ticket', source: 'last_review' },
  ]);
  assert.deepEqual([select.decision.kind, select.decision.kind === 'back' ? select.decision.to : null], ['back', 'fix']);
  assert.deepEqual(select.facts, { fix_due: true, last_review_triage_due: false });
  assert.deepEqual(select.clear, ['delivery', 'last_review']);
  assert.equal(select.fix, 'From the last review of iteration 1:\n- C1 `src/a.ts:7`: [change] Validate input\n- C3: [follow_up] Later ticket');
  const dismiss = triageSettlement(current.workflow, after, request, 'dismiss_comments', null, proved);
  assert.deepEqual([dismiss.result.status, dismiss.decision.kind, dismiss.decision.kind === 'advance' ? dismiss.decision.to : null, dismiss.clear], ['pass', 'advance', 'commit', []]);
  // The edge's one Fix used already: refused (invalid_state), the request left held.
  const capped = { ...after, counters: { ...after.counters, edgeUses: { 0: 1 } } };
  assert.throws(() => triageSettlement(current.workflow, capped, request, 'select_comments', ['C1'], proved), (error: Error & { code?: string }) => error.code === 'invalid_state' && /no further triage Fix/.test(error.message));
  // The cursor moved: refused.
  assert.throws(() => triageSettlement(current.workflow, { ...after, position: { stepId: 'commit', attempt: null } }, request, 'dismiss_comments', null, proved), (error: Error & { code?: string }) => error.code === 'invalid_state');
  // A selection whose Fix is over a user's message.
  const long = { ...proved, comments: [{ ...proved.comments[0]!, text: `[change] ${'x'.repeat(MAX_USER_MESSAGE_CHARS)}` }] };
  assert.throws(() => triageSettlement(current.workflow, after, request, 'select_comments', ['C1'], long), (error: Error & { code?: string }) => error.code === 'invalid_content');
});
