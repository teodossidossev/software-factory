// The delivery's design proof (src/execution/workflow-design-proof.ts) and the review's result: findings
// replaced by a pass, a review cut off and picked up, a bound result that is not the attempt's own, the
// iteration's metadata lost. Only a judgment of the attempt's own session is credited.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { deliveryRefusal, rebindCommit } from '../src/execution/workflow-design-proof.js';
import { worktreeTree } from '../src/guard.js';
import type { IterationMeta } from '../src/jobs.js';
import { type BoundRef, deliveryResultRef, readBoundResult } from '../src/review-result-store.js';
import type { ReviewResult } from '../src/review-results.js';
import { DESIGN_HOLD_REFUSAL } from '../src/stops.js';
import { lockPath } from '../src/runner.js';
import { positionOf } from '../src/workflow-checkpoint.js';
import { CHECKPOINT_FILE, parseCheckpoint, type WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import { fakeBwrapBin, git, reviewLog, runCli, serve, stop, task, temp } from './support/harness.js';
import { startFakeForge } from './support/fake-forge.js';
import { mrTurn } from './support/handoff.js';
import { assertHeld, checkpointIn, type Claim, claim, ENABLED, exists, HELD, LEVER, pass, PASSED, policyFree, preload, proofs, REDESIGN, stepAttempts, treeWith, until } from './support/design-proof.js';

describe('the delivery\'s design proof: results replaced, cut off or not the attempt\'s own', { concurrency: 4 }, () => {
// A preload that replaces the ticket's published findings with a well-formed pass of the same attempt
// as soon as the operation lock they were published under is let go; killed: the runner dies right then,
// before it binds them, and replaces nothing afterwards.
function swapsFindings(name: string, ticket: string, killed = false): ReturnType<typeof preload> {
  const dir = JSON.stringify(join(temp, name, 'state', 'jobs', 'app', ticket, 'iterations', '001'));
  return preload(`const locked = Core.prototype.locked;
Core.prototype.locked = async function (...args) {
  const done = await locked.apply(this, args);
  for (const each of existsSync(${dir}) && !dead() ? readdirSync(${dir}).filter((entry) => /^design-review\\.result-.*Z-[0-9a-f]{8}\\.json$/.test(entry)) : []) {
    const result = JSON.parse(readFileSync(${dir} + '/' + each, 'utf8'));
    if (result.status === 'findings') {
      writeFileSync(${dir} + '/' + each, JSON.stringify({ ...result, status: 'pass', findings: result.findings.map((row) => ({ ...row, severity: 'advice' })) }, null, 2) + '\\n');
      ${killed ? 'die();' : ''}
    }
  }
  return done;
};
`);
}

for (const hooked of [false, true]) {
  test(`findings replaced by a pass of the same attempt before the gate binds them are unavailable proof${hooked ? ', with an after hook too' : ''}`, async () => {
    const name = `proof-swapped-${hooked}`;
    const hook = '#!/bin/sh\ncat > /dev/null\necho \'{"schema_version":1,"findings":[]}\'\n';
    const at = await claim(name, 'P-23', [HELD], {
      extra: (await swapsFindings(name, 'P-23')).env,
      ...(hooked ? { hooks: { quiet: hook }, overlay: `schema_version: 1\nextends: classic\nbindings:\n  hooks:\n    quiet: {script: quiet, sha256: ${createHash('sha256').update(hook).digest('hex')}, timeout_ms: 5000}\nsteps:\n  design_review:\n    enabled: true\n    hooks: {after: [quiet]}\n` } : {}),
    });
    try {
      await at.settled();
      await assertHeld(at, /^The design review of iteration 1 gave no usable proof\. /);
      const checkpoint = await checkpointIn(at.dir);
      const [proof] = proofs(checkpoint);
      const bytes = await readFile(join(at.dir, proof!.result!.path), 'utf8');
      assert.equal((JSON.parse(bytes) as ReviewResult).status, 'pass', 'the publication was replaced');
      assert.notEqual(proof!.result!.sha256, createHash('sha256').update(bytes).digest('hex'), 'the reviewer\'s own publication stays bound');
      assert.deepEqual([proof!.outcome, stepAttempts(checkpoint, 'design_review'), stepAttempts(checkpoint, 'commit'), (await reviewLog(at.env)).length], ['unavailable', ['completed'], [], 1]);
    } finally {
      await stop(at.served);
    }
  });
}

test('findings replaced by a pass of the same attempt, the runner killed before it bound them, are never credited: the pickup has the change judged again', async () => {
  const swap = await swapsFindings('proof-swapped-killed', 'P-28', true);
  const at = await claim('proof-swapped-killed', 'P-28', [HELD, HELD], { extra: swap.env });
  try {
    await until('the runner to die', swap.died);
    const cut = await checkpointIn(at.dir);
    const attempt = cut.position.attempt!;
    const left = JSON.parse(await readFile(join(at.dir, 'iterations', '001', `design-review.result-${attempt}.json`), 'utf8')) as ReviewResult;
    assert.deepEqual([left.status, left.attempt, cut.attempts[attempt]!.disposition, cut.attempts[attempt]!.resultRef], ['pass', attempt, 'active', undefined], 'a pass is at the attempt\'s path, unbound');
    await at.restart();
    await at.settled();
    await assertHeld(at, /^The design review of iteration 1 has findings: /);
    const checkpoint = await checkpointIn(at.dir);
    assert.deepEqual([stepAttempts(checkpoint, 'design_review'), proofs(checkpoint).map((proof) => proof.outcome), stepAttempts(checkpoint, 'commit'), (await reviewLog(at.env)).length], [['interrupted', 'completed'], ['findings'], [], 2]);
  } finally {
    await stop(at.served);
  }
});

// The checkout changed while the reviewer runs, its files as they were: [what, the change, its branch].
for (const [index, [what, change, branch]] of ([
  ['another branch with a commit of the same tree', (cwd: string) => void (git(cwd, 'checkout', '-q', '-b', 'mine'), git(cwd, 'add', '-A'), git(cwd, 'commit', '-q', '-m', 'by hand')), 'mine'],
  ['another branch at the same commit', (cwd: string) => void git(cwd, 'checkout', '-q', '-b', 'mine'), 'mine'],
  ['a commit of the same tree on the job\'s branch', (cwd: string) => void (git(cwd, 'add', '-A'), git(cwd, 'commit', '-q', '-m', 'by hand')), undefined],
] as [string, (cwd: string) => void, string | undefined][]).entries()) test(`${what}, made while the reviewer runs, holds the delivery with the checkout left as it is`, async () => {
  const at = await claim(`proof-checkout-${index}`, 'P-29', [{ ...PASSED, startFile: 'review-started', waitFile: 'review-go' }]);
  try {
    await until('the design review to start', async () => exists(join(at.env.home, 'review-started')));
    const { worktree, branch: own, base_commit: base } = await at.job();
    change(worktree!);
    const state = async (): Promise<unknown[]> => [...['HEAD', `refs/heads/${own}`].map((ref) => git(worktree!, 'rev-parse', ref)), git(worktree!, 'symbolic-ref', 'HEAD').trim(), git(worktree!, 'status', '--porcelain'), await worktreeTree(worktree!, base!)];
    const before = await state();
    assert.equal(before[2], `refs/heads/${branch ?? own}`);
    await writeFile(join(at.env.home, 'review-go'), '');
    await at.settled();
    await assertHeld(at, new RegExp(`^The worktree is not on ${own} at a commit the factory left there, so nothing was committed or changed\\. `));
    assert.deepEqual(await state(), before);
    const checkpoint = await checkpointIn(at.dir);
    assert.deepEqual([proofs(checkpoint).map((proof) => proof.outcome), checkpoint.delivered_commit, checkpoint.branch_tip], [['pass'], undefined, undefined]);
  } finally {
    await stop(at.served);
  }
});

for (const [index, [what, text, reviewed]] of ([['kept', null, PASSED], ['missing', undefined, PASSED], ['malformed', '{', PASSED], ['missing', undefined, HELD]] as [string, string | null | undefined, typeof PASSED][]).entries()) {
  const judged = reviewed === PASSED ? 'pass' : 'findings';
  test(`a runner killed while the review's after hook runs, the iteration's metadata ${what}: the pickup completes the staged ${judged} once, ${text === null ? 'and delivers' : 'its proof unavailable'}`, async () => {
    const world = `proof-hook-cut-${index}`;
    const home = join(temp, world, 'home');
    const hook = `#!/bin/sh\ncat > /dev/null\n: > '${home}/hook-started'\nwhile [ ! -e '${home}/hook-go' ]; do sleep 0.1; done\necho '{"schema_version":1,"findings":[]}'\n`;
    const digest = createHash('sha256').update(hook).digest('hex');
    const at = await claim(world, 'P-32', [reviewed], { hooks: { slow: hook }, overlay: `schema_version: 1\nextends: classic\nbindings:\n  hooks:\n    slow: {script: slow, sha256: ${digest}, timeout_ms: 60000}\nsteps:\n  design_review:\n    enabled: true\n    hooks: {after: [slow]}\n` });
    try {
      await until('the after hook to start', async () => exists(join(home, 'hook-started')));
      process.kill(Number((await readFile(lockPath(at.dir), 'utf8')).trim().split(' ')[0]), 'SIGKILL');
      const cut = await checkpointIn(at.dir);
      const attempt = cut.position.attempt!;
      const staged = cut.hook_results![attempt]!;
      assert.deepEqual([staged.original.status, staged.ref, cut.attempts[attempt]!.disposition], [judged, cut.attempts[attempt]!.resultRef, 'active']);
      const meta = join(at.dir, 'iterations', '001', 'meta.json');
      await (text === null ? undefined : text === undefined ? rm(meta) : writeFile(meta, text));
      await writeFile(join(home, 'hook-go'), '');
      await at.restart();
      const job = await at.settled();
      const checkpoint = await checkpointIn(at.dir);
      assert.deepEqual([stepAttempts(checkpoint, 'design_review'), checkpoint.hook_results![attempt], checkpoint.results.design_review!.status, checkpoint.hook_receipts!.map((receipt) => receipt.outcome), (await reviewLog(at.env)).length], [['completed'], staged, judged, ['ok'], 1]);
      assert.deepEqual(proofs(checkpoint).map((proof) => proof.outcome), [text === null ? 'pass' : 'unavailable']);
      if (text === null) assert.deepEqual([job.state, job.error], ['ready_for_human_review', undefined]);
      else await assertHeld(at, /^The design review of iteration 1 gave no usable proof/);
    } finally {
      await stop(at.served);
    }
  });
}

for (const [what, text] of [['missing', undefined], ['malformed', '{']] as const) {
  for (const killed of [false, true]) {
    test(`the iteration's metadata ${what} ${killed ? 'at the pickup of a cut-off review' : 'while the reviewer runs'} is unavailable proof, held with only Restart and Abort`, async () => {
      const at = await claim(`proof-meta-${what}-${killed}`, 'P-24', [{ ...PASSED, startFile: 'review-started', waitFile: 'review-go' }, PASSED]);
      try {
        await until('the design review to start', async () => exists(join(at.env.home, 'review-started')));
        const meta = join(at.dir, 'iterations', '001', 'meta.json');
        const { commit_tree: tree } = await at.jobs.readMeta('app', 'P-24', 1);
        if (killed) process.kill(Number((await readFile(lockPath(at.dir), 'utf8')).trim().split(' ')[0]), 'SIGKILL');
        await (text === undefined ? rm(meta) : writeFile(meta, text));
        await (killed ? at.restart() : writeFile(join(at.env.home, 'review-go'), ''));
        await at.settled();
        await assertHeld(at, /^The design review of iteration 1 gave no usable proof\. /);
        const checkpoint = await checkpointIn(at.dir);
        assert.deepEqual([proofs(checkpoint).map((proof) => [proof.outcome, proof.tree]), stepAttempts(checkpoint, 'design_review'), stepAttempts(checkpoint, 'commit')], [[['unavailable', tree]], ['completed'], []]);
      } finally {
        await stop(at.served);
      }
    });
  }
}

test('the iteration\'s metadata missing fails the MR preparation of a claim without a principle to judge, as before', async () => {
  const at = await claim('proof-meta-none', 'P-25', [], { lines: [], turns: [{ ...mrTurn('P-25'), startFile: 'mr-started', waitFile: 'mr-go' }] });
  try {
    await until('the MR text turn', async () => exists(join(at.env.home, 'mr-started')));
    await rm(join(at.dir, 'iterations', '001', 'meta.json'));
    await writeFile(join(at.env.home, 'mr-go'), '');
    const job = await at.settled();
    assert.deepEqual([job.state, job.error?.code], ['needs_human', 'mr_failed']);
  } finally {
    await stop(at.served);
  }
});

for (const killed of [undefined, 'consumed', 'interrupted', 'begun', 'interrupted without metadata'] as const) {
  test(`the Retry of a Design review whose sandbox did not start runs it again on the workflow${killed === undefined ? '' : `, also when the runner dies right after ${killed === 'consumed' ? 'the decision was consumed' : killed === 'begun' ? 'the new attempt was begun' : `the refused attempt was ${killed.replace(' without', ', and settles it as unavailable without')}`}`}`, async () => {
    const unread = killed === 'interrupted without metadata';
    const name = `proof-sandbox-${unread ? 'unread' : killed ?? 'live'}`;
    // A bubblewrap that starts nothing while $HOME/no-sandbox is there: the MR text turn makes it, so the Design review is refused.
    const refuse = join(temp, name, 'home', 'no-sandbox');
    const bin = await mkdtemp(join(temp, 'no-bwrap-'));
    await writeFile(join(bin, 'bwrap'), `#!/bin/sh\n[ -e '${refuse}' ] && exit 1\nexec '${join(fakeBwrapBin, 'bwrap')}' "$@"\n`, { mode: 0o755 });
    // The Retry's cut: right after one write of the checkpoint once a decision was consumed.
    const method = killed === 'consumed' ? 'consumeDecisionResolution' : killed === 'begun' ? 'beginAttempt' : 'interruptAttempt';
    const cut = killed === undefined ? undefined : await preload(`const write = WorkflowCheckpointStore.prototype.${method};
WorkflowCheckpointStore.prototype.${method} = async function (...args) {
  const done = await write.apply(this, args);
  if (Object.values(done.decision_requests ?? {}).some((entry) => entry.consumed !== null)) die();
  return done;
};
`);
    const at = await claim(name, 'P-26', [PASSED, PASSED], {
      turns: [{ ...mrTurn('P-26'), startFile: 'no-sandbox' }],
      overlay: `${ENABLED}bindings:\n  decisions:\n    infra: { category_handler: infrastructure_error, mode: human, rule_version: v1, actions: { retry: retry, stop: stop } }\n`,
      extra: {
        PATH: `${bin}:${fakeBwrapBin}:${process.env.PATH ?? ''}`,
        ...cut?.env,
      },
    });
    try {
      const stopped = await at.settled();
      assert.deepEqual([stopped.state, stopped.error?.code], ['needs_human', 'decision_requested'], JSON.stringify(stopped.error));
      const [request, entry] = Object.entries((await checkpointIn(at.dir)).decision_requests!)[0]!;
      assert.deepEqual([entry.request.stop_code, entry.request.origin.step_id], ['sandbox_unavailable', 'design_review']);
      await rm(refuse);
      const answered = await runCli(at.env, ['decision', 'resolve', 'app', 'P-26', request, 'none', 'retry', 'none', 'Again.']);
      if (cut !== undefined) {
        await until('the runner to die', cut.died);
        const left = await checkpointIn(at.dir);
        assert.deepEqual([(await at.job()).state, stepAttempts(left, 'design_review')], ['needs_human', killed === 'consumed' ? ['active'] : killed === 'begun' ? ['interrupted', 'active'] : ['interrupted']]);
        if (unread) await rm(join(at.dir, 'iterations', '001', 'meta.json'));
        await at.restart();
      } else {
        assert.equal(answered.code, 0, answered.stderr);
      }
      if (unread) {
        await until('the hold', async () => (await at.job()).error?.code === 'design_proof_required');
        await at.settled();
        await assertHeld(at, /^The design review of iteration 1 gave no usable proof\. /);
        const held = await checkpointIn(at.dir);
        assert.deepEqual([held.superseded, stepAttempts(held, 'design_review'), proofs(held).map((proof) => proof.outcome), (await reviewLog(at.env).catch(() => [])).length], [undefined, ['interrupted', 'completed'], ['unavailable'], 0]);
        return;
      }
      await until('the delivery', async () => (await at.job()).state === 'ready_for_human_review');
      const job = await at.settled();
      const checkpoint = await checkpointIn(at.dir);
      assert.deepEqual([job.error, job.workflow_superseded, checkpoint.superseded, checkpoint.decision_requests![request]!.continued], [undefined, undefined, undefined, true]);
      assert.deepEqual([stepAttempts(checkpoint, 'design_review'), proofs(checkpoint).map((proof) => proof.outcome), checkpoint.delivered_commit?.oid, (await reviewLog(at.env)).length], [[...(killed === 'begun' ? ['interrupted'] : []), 'interrupted', 'completed'], ['pass'], job.prepared_commit, 1]);
    } finally {
      await stop(at.served);
    }
  });
}

test('a runner killed during the review: the pickup begins a new attempt without writing the MR text again, and only that attempt\'s pass is credited', async () => {
  const at = await claim('proof-killed', 'P-8', [{ ...PASSED, startFile: 'review-started', waitFile: 'never' }, PASSED]);
  try {
    await until('the design review to start', async () => exists(join(at.env.home, 'review-started')));
    process.kill(Number((await readFile(lockPath(at.dir), 'utf8')).trim().split(' ')[0]), 'SIGKILL');
    await at.restart();
    const job = await at.settled();
    assert.deepEqual([job.state, job.error, job.workflow_superseded], ['ready_for_human_review', undefined, undefined]);
    const checkpoint = await checkpointIn(at.dir);
    assert.deepEqual([stepAttempts(checkpoint, 'design_review'), stepAttempts(checkpoint, 'mr_text'), proofs(checkpoint).length], [['interrupted', 'completed'], ['completed'], 1]);
  } finally {
    await stop(at.served);
  }
});

// The run cut back to its Design review as of a crash, keeping its published result: completed with
// its proof but undecided, decided but the next attempt not begun, bound and not completed, or published
// and not bound.
async function cutBack(at: Claim, crash: 'published' | 'bound' | 'completed' | 'staged' | 'applied'): Promise<void> {
  const done = await checkpointIn(at.dir);
  const [attempt, record] = Object.entries(done.attempts).find(([, each]) => each.stepId === 'design_review')!;
  const ids = Object.keys(done.attempts);
  const attempts = Object.fromEntries(Object.entries(done.attempts).slice(0, ids.indexOf(attempt) + 1));
  const { commit: _commit, handover: _handover, ...results } = done.results;
  const { delivered_commit: _delivered, ...rest } = done;
  const cursor = { ...done.position, stepId: 'design_review', attempt };
  const applied = done.decisions.applied.filter((id) => !id.startsWith('result:') || Object.hasOwn(attempts, id.slice('result:'.length)));
  const decision = { source: { ...positionOf(done), stepId: 'design_review', attempt }, findings: done.results.design_review!.findings, iterationDelta: 0, kind: 'advance', to: 'commit', rule: { kind: 'sequential' } };
  const undecided = applied.filter((id) => id !== `result:${attempt}`);
  if (crash === 'published' || crash === 'bound') {
    const { design_proof: _proof, resultRef: ref, adapterAttempt: adapter, ...open } = record;
    attempts[attempt] = { ...open, ...(crash === 'bound' ? { resultRef: ref!, adapterAttempt: adapter! } : {}), disposition: 'active' };
    delete results.design_review;
  }
  const last = done.decisions.last!;
  const cut = {
    ...rest, attempts, results, position: crash === 'applied' ? { ...cursor, stepId: 'commit', attempt: null } : cursor,
    decisions: crash === 'applied' ? { ...done.decisions, applied, last: { ...last, id: `result:${attempt}`, decision } } : { ...done.decisions, applied: undecided, last: null, ...(crash === 'staged' ? { pending: { id: `result:${attempt}`, decision } } : {}) },
  };
  await writeFile(join(at.dir, CHECKPOINT_FILE), JSON.stringify(cut), { mode: 0o600 });
  await at.jobs.write({ ...(await at.job()), state: 'preparing_mr', prepared_commit: null });
  // The commit undone in the worktree: the change is there, uncommitted, as before it.
  const { worktree, base_commit: base } = await at.job();
  git(worktree!, 'reset', '-q', '--mixed', base!);
}

for (const crash of ['published', 'bound', 'completed', 'staged', 'applied'] as const) {
  test(`a crash with the review ${crash}: the pickup ${crash === 'published' ? 'cannot tell who wrote it, and has the change judged again' : 'settles it once and runs no second review'}`, async () => {
    const at = await claim(`proof-cut-${crash}`, 'P-9', [PASSED, PASSED]);
    try {
      assert.equal((await at.settled()).state, 'ready_for_human_review');
      await stop(at.served);
      await cutBack(at, crash);
      at.served = await serve(at.env);
      const job = await at.settled();
      if (crash === 'applied') {
        // Between the decision and the commit's attempt, as at any delivery step: the interrupted delivery's own stop, nothing committed.
        assert.deepEqual([job.state, job.error?.code, job.prepared_commit, job.workflow_superseded], ['needs_human', 'mr_serve_restarted', null, 'delivery']);
        return;
      }
      assert.deepEqual([job.state, job.error, job.workflow_superseded], ['ready_for_human_review', undefined, undefined]);
      const checkpoint = await checkpointIn(at.dir);
      assert.deepEqual([stepAttempts(checkpoint, 'design_review'), proofs(checkpoint).map((proof) => proof.outcome), checkpoint.delivered_commit?.oid], [crash === 'published' ? ['interrupted', 'completed'] : ['completed'], ['pass'], job.prepared_commit]);
      assert.equal((await reviewLog(at.env)).length, crash === 'published' ? 2 : 1);
    } finally {
      await stop(at.served);
    }
  });
}

test('a pass bound and not completed that cites the Report alone, or a folder, is credited at the pickup', async () => {
  const at = await claim('proof-report', 'P-27', [{ output: { [REDESIGN]: pass('The Report says why.', ['REPORT']), [LEVER]: pass('src repeats nothing.', ['src']) } }]);
  try {
    await at.settled();
    await stop(at.served);
    await cutBack(at, 'bound');
    at.served = await serve(at.env);
    const job = await at.settled();
    assert.deepEqual([job.state, job.error], ['ready_for_human_review', undefined]);
    const checkpoint = await checkpointIn(at.dir);
    assert.deepEqual([checkpoint.results.design_review!.findings.map((row) => row.path), proofs(checkpoint).map((proof) => proof.outcome), (await reviewLog(at.env)).length], [[null, 'src'], ['pass'], 1]);
  } finally {
    await stop(at.served);
  }
});

for (const both of [true, false]) test(`a pass bound and not completed is of the tree its reviewer read: ${both ? 'an iteration and a worktree both' : 'a worktree alone'} moved to another one since is not proved by it, and the proof keeps the tree it read`, async () => {
  const at = await claim(`proof-moved-${both}`, 'P-17', [PASSED]);
  try {
    const { worktree, base_commit: base } = await at.settled();
    await stop(at.served);
    await cutBack(at, 'bound');
    await writeFile(join(worktree!, 'src', 'a.ts'), 'export const a = 3;\n');
    const path = join(at.dir, 'iterations', '001', 'meta.json');
    const meta = JSON.parse(await readFile(path, 'utf8')) as IterationMeta;
    const tree = await worktreeTree(worktree!, base!);
    if (both) await writeFile(path, JSON.stringify({ ...meta, commit_tree: tree }));
    at.served = await serve(at.env);
    await at.settled();
    await assertHeld(at, /^The design review of iteration 1 gave no usable proof/);
    const checkpoint = await checkpointIn(at.dir);
    assert.deepEqual([proofs(checkpoint).map((proof) => [proof.outcome, proof.tree]), stepAttempts(checkpoint, 'commit'), checkpoint.delivered_commit], [[['unavailable', meta.commit_tree]], [], undefined]);
    // An unavailable proof of another tree than the recorded one, or of none, does not read either.
    const [attempt, record] = Object.entries(checkpoint.attempts).find(([, each]) => each.stepId === 'design_review')!;
    for (const other of [tree, null]) {
      assert.throws(() => parseCheckpoint({ ...checkpoint, attempts: { ...checkpoint.attempts, [attempt]: { ...record, design_proof: { ...record.design_proof!, tree: other } } } }));
    }
    assert.equal(git(worktree!, 'rev-parse', 'HEAD').trim(), base);
  } finally {
    await stop(at.served);
  }
});

// The published pass with its findings changed: [redesign's row, the lever's].
const withRows = (change: (rows: ReviewResult['findings']) => object[]) => (text: string): string => {
  const result = JSON.parse(text) as ReviewResult;
  return `${JSON.stringify({ ...result, findings: change(result.findings) }, null, 2)}\n`;
};
for (const [index, [name, changed]] of ([
  ['another attempt\'s', (text: string, attempt: string) => text.replaceAll(attempt, '20261212T100000000Z-0a1b2c3d')],
  ['a reused one', (text: string) => text.replace('"reused_from": null', '"reused_from": 1')],
  ['a pass with no judgment', withRows(() => [])],
  ['a pass that leaves out a principle', withRows((rows) => rows.slice(0, 1))],
  ['a pass that judges one principle twice', withRows((rows) => [rows[0]!, rows[0]!])],
  ['a pass that contradicts itself', withRows((rows) => [rows[0]!, { ...rows[1]!, severity: 'major' }])],
  ['a pass with a blocking finding beside its judgments', withRows((rows) => [...rows, { ...rows[1]!, severity: 'blocker', text: 'Broken.' }])],
  ['a pass that cites a file that is not there', withRows((rows) => [rows[0]!, { ...rows[1]!, path: 'src/none.ts' }])],
  ['a pass of another reviewer', withRows((rows) => [rows[0]!, { ...rows[1]!, source: 'codex' }])],
  ['a pass that cites a line', withRows((rows) => [rows[0]!, { ...rows[1]!, line: 1 }])],
] as [string, (text: string, attempt: string) => string][]).entries()) test(`a bound result that is ${name} is never credited, whatever its digest: the pickup holds the delivery`, async () => {
  const at = await claim(`proof-foreign-${index}`, 'P-12', [PASSED]);
  try {
    const { attempts } = await at.settled().then(() => checkpointIn(at.dir));
    const [attempt, record] = Object.entries(attempts).find(([, each]) => each.stepId === 'design_review')!;
    await stop(at.served);
    await cutBack(at, 'bound');
    const path = join(at.dir, record.resultRef!.path);
    const text = await readFile(path, 'utf8');
    const other = changed(text, attempt);
    assert.notEqual(other, text);
    await writeFile(path, other);
    const cut = await checkpointIn(at.dir);
    cut.attempts[attempt]!.resultRef!.sha256 = createHash('sha256').update(other).digest('hex');
    await writeFile(join(at.dir, CHECKPOINT_FILE), JSON.stringify(cut), { mode: 0o600 });
    at.served = await serve(at.env);
    await at.settled();
    await assertHeld(at, /^The design review of iteration 1 gave no usable proof\. /);
    const checkpoint = await checkpointIn(at.dir);
    assert.deepEqual([stepAttempts(checkpoint, 'design_review'), proofs(checkpoint).map((proof) => proof.outcome), (await reviewLog(at.env)).length], [['completed'], ['unavailable'], 1]);
  } finally {
    await stop(at.served);
  }
});

// A valid Design review of another attempt or iteration, bound as if it were this one's: its canonical
// path and its own digest. staged: beside the original this attempt's hooks were reading.
const OTHER = '20261212T100000000Z-0a1b2c3d';
for (const [index, [name, to, staged]] of ([
  ['another attempt\'s', { attempt: OTHER, iteration: 1 }, false], ['another iteration\'s', { iteration: 2 }, false], ['another attempt\'s of another iteration', { attempt: OTHER, iteration: 2 }, false], ['another attempt\'s, its own staged for the hooks', { attempt: OTHER, iteration: 1 }, true],
] as [string, { attempt?: string; iteration: number }, boolean][]).entries()) for (const hooked of staged ? [true] : [false, true]) test(`a valid publication that is ${name}, bound to the active review with its own path and digest, is unavailable proof at the pickup${hooked ? ', and no hook reads it' : ''}`, async () => {
  const world = `proof-bound-foreign-${index}-${hooked}`;
  const ran = join(temp, world, 'home', 'hook-ran');
  const hook = `#!/bin/sh\ncat > /dev/null\necho ran >> '${ran}'\necho '{"schema_version":1,"findings":[]}'\n`;
  const at = await claim(world, 'P-33', [PASSED], !hooked ? {} : {
    hooks: { count: hook }, overlay: `schema_version: 1\nextends: classic\nbindings:\n  hooks:\n    count: {script: count, sha256: ${createHash('sha256').update(hook).digest('hex')}, timeout_ms: 5000}\nsteps:\n  design_review:\n    enabled: true\n    hooks: {after: [count]}\n`,
  });
  try {
    await at.settled();
    await stop(at.served);
    await cutBack(at, 'bound');
    const cut = await checkpointIn(at.dir);
    const [attempt, record] = Object.entries(cut.attempts).find(([, each]) => each.stepId === 'design_review')!;
    const own = record.resultRef!;
    const { attempt: by, iteration } = { attempt, ...to };
    const text = `${JSON.stringify({ ...(JSON.parse(await readFile(join(at.dir, own.path), 'utf8')) as ReviewResult), attempt: by, iteration }, null, 2)}\n`;
    const ref: BoundRef = { ...own, attempt: by, iteration, path: `iterations/00${iteration}/design-review.result-${by}.json`, sha256: createHash('sha256').update(text).digest('hex') };
    await mkdir(dirname(join(at.dir, ref.path)), { recursive: true });
    await writeFile(join(at.dir, ref.path), text, { mode: 0o600 });
    assert.equal((await readBoundResult(at.dir, ref))?.status, 'pass', 'a valid publication of its own');
    Object.assign(record, { adapterAttempt: by, resultRef: ref });
    delete cut.hook_receipts;
    if (!staged) delete cut.hook_results;
    await writeFile(join(at.dir, CHECKPOINT_FILE), JSON.stringify(cut), { mode: 0o600 });
    await rm(ran, { force: true });
    at.served = await serve(at.env);
    await at.settled();
    await assertHeld(at, /^The design review of iteration 1 gave no usable proof\. /);
    const checkpoint = await checkpointIn(at.dir);
    assert.deepEqual([stepAttempts(checkpoint, 'design_review'), proofs(checkpoint).map((proof) => [proof.attempt, proof.outcome, proof.result]), stepAttempts(checkpoint, 'commit'), checkpoint.hook_receipts ?? [], await exists(ran), (await reviewLog(at.env)).length], [['completed'], [[attempt, 'unavailable', null]], [], [], false, 1]);
  } finally {
    await stop(at.served);
  }
});

for (const hooked of [false, true]) test(`a pass of the attempt's own, bound with the source of a reused result, is unavailable proof at the pickup${hooked ? ', the blocking hook it would skip configured' : ''}`, async () => {
  const world = `proof-reused-source-${hooked}`;
  const blocks = join(temp, world, 'home', 'hook-blocks');
  const hook = `#!/bin/sh\ncat > /dev/null\nif [ -e '${blocks}' ]; then echo '{"schema_version":1,"findings":[{"severity":"major","path":null,"line":null,"text":"The hook objects"}]}'; else echo '{"schema_version":1,"findings":[]}'; fi\n`;
  const at = await claim(world, 'P-34', [PASSED], !hooked ? {} : {
    hooks: { object: hook }, overlay: `schema_version: 1\nextends: classic\nbindings:\n  hooks:\n    object: {script: object, sha256: ${createHash('sha256').update(hook).digest('hex')}, timeout_ms: 5000}\nsteps:\n  design_review:\n    enabled: true\n    hooks: {after: [object]}\n`,
  });
  try {
    assert.equal((await at.settled()).state, 'ready_for_human_review');
    await stop(at.served);
    await cutBack(at, 'bound');
    const cut = await checkpointIn(at.dir);
    const [attempt, record] = Object.entries(cut.attempts).find(([, each]) => each.stepId === 'design_review')!;
    assert.equal((await readBoundResult(at.dir, record.resultRef!))?.status, 'pass');
    record.sourceRef = { iteration: 1, attempt: OTHER };
    delete cut.hook_receipts;
    delete cut.hook_results;
    await writeFile(join(at.dir, CHECKPOINT_FILE), JSON.stringify(cut), { mode: 0o600 });
    await writeFile(blocks, '');
    at.served = await serve(at.env);
    await at.settled();
    await assertHeld(at, /^The design review of iteration 1 gave no usable proof\. /);
    const checkpoint = await checkpointIn(at.dir);
    assert.deepEqual([stepAttempts(checkpoint, 'design_review'), proofs(checkpoint).map((proof) => [proof.attempt, proof.outcome, proof.result]), stepAttempts(checkpoint, 'commit'), checkpoint.delivered_commit, (await reviewLog(at.env)).length], [['completed'], [[attempt, 'unavailable', null]], [], undefined, 1]);
  } finally {
    await stop(at.served);
  }
});

test('delivery drift: the proof, the binding, the prepared commit and the push target are read again at approval, --as-is, the combined merge request and the hand-over', async () => {
  const fake = await startFakeForge('github', 'acme/app');
  const at = await claim('proof-drift', 'P-10', [PASSED], { auth: `SF_GITHUB_TOKEN=ghp_${'x'.repeat(36)}\nSF_GITHUB_API=${fake.url}\n` });
  try {
    const ready = await at.settled();
    assert.equal(ready.state, 'ready_for_human_review');
    const path = join(at.dir, CHECKPOINT_FILE);
    const kept = await readFile(path);
    const prepared = ready.prepared_commit!;
    const refusedWith = async (args: string[], reason: RegExp): Promise<void> => {
      const job = await at.job();
      const run = await runCli(at.env, args);
      assert.equal(run.code, 1, run.stdout);
      assert.match(run.stderr, reason, args.join(' '));
      assert.deepEqual(await at.job(), job, 'the job unchanged');
      assert.equal(git(at.origin, 'branch', '--list', ready.branch).trim(), '');
    };
    // A tip edited by hand, of another tree or of the same one, is not the proved commit: --as-is included.
    const other = git(at.repo, 'commit-tree', `${ready.base_commit}^{tree}`, '-p', ready.base_commit!, '-m', 'feat(P-10): Another tree').trim();
    const same = git(at.repo, 'commit-tree', `${prepared}^{tree}`, '-p', ready.base_commit!, '-m', 'feat(P-10): The same tree').trim();
    for (const oid of [other, same]) {
      git(at.repo, 'update-ref', `refs/heads/${ready.branch}`, oid);
      await refusedWith(['approve', 'app', 'P-10', '--as-is', '--commit', oid], /is not the one made from the tree the design review of iteration 1 passed/);
      await at.jobs.write({ ...ready, prepared_commit: oid });
      await refusedWith(['approve', 'app', 'P-10', '--commit', oid], /is not the one made from the tree the design review/);
      await at.jobs.write(ready);
    }
    git(at.repo, 'update-ref', `refs/heads/${ready.branch}`, prepared);
    // The checkpoint without the binding, without the proof, or unreadable; the publication changed.
    const checkpoint = JSON.parse(kept.toString('utf8')) as WorkflowCheckpointV1;
    const [attempt, record] = Object.entries(checkpoint.attempts).find(([, each]) => each.stepId === 'design_review')!;
    const { delivered_commit: _delivered, ...unbound } = checkpoint;
    const { design_proof: _proof, ...unproved } = record;
    for (const [text, reason] of [
      [JSON.stringify(unbound), /has no proved commit to deliver/], [JSON.stringify({ ...checkpoint, attempts: { ...checkpoint.attempts, [attempt]: unproved } }), /no design review of it completed/], ['{', /recovery_unverified/],
    ] as const) {
      await writeFile(path, text, { mode: 0o600 });
      await refusedWith(['approve', 'app', 'P-10', '--commit', prepared], reason);
      await refusedWith(['approve', 'app', 'P-10', '--as-is', '--commit', prepared], reason);
    }
    // The combined create checks the same before it sends (a GitHub origin whose pushes go to the bare one).
    await writeFile(path, JSON.stringify(unbound), { mode: 0o600 });
    git(at.repo, 'remote', 'set-url', 'origin', 'https://github.com/acme/app.git');
    git(at.repo, 'remote', 'set-url', '--push', 'origin', at.origin);
    await refusedWith(['mr', 'create', 'app', 'P-10', '--commit', prepared], /has no proved commit to deliver/);
    assert.equal(fake.requests.filter((request) => request.method !== 'GET').length, 0);
    git(at.repo, 'remote', 'set-url', 'origin', at.origin);
    await writeFile(path, kept, { mode: 0o600 });
    const refusalNow = async (): Promise<string | undefined> => (await deliveryRefusal(at.jobs, ready, prepared, at.repo))?.message;
    assert.equal(await refusalNow(), undefined);
    // A hand-over refused for want of the proof stops the job at the hold, the checkout untouched; the job put back after.
    const branch = git(at.repo, 'symbolic-ref', 'HEAD');
    const handoverHeld = async (reason: RegExp): Promise<void> => {
      const handed = await runCli(at.env, ['handover', 'app', 'P-10']);
      assert.equal(handed.code, 1);
      const job = await at.job();
      assert.deepEqual([job.state, job.error?.code, job.handover, git(at.repo, 'symbolic-ref', 'HEAD')], ['needs_human', 'design_proof_required', undefined, branch]);
      assert.match(job.error!.message, reason);
      await at.jobs.write(ready);
    };
    // The frozen claim lost or replaced, the Task's copies without its flags since: a snapshot of no policy that is not
    // this checkpoint's, one that does not verify, none, and no checkpoint beside it, exempt nothing.
    const snapshotPath = join(at.dir, 'workflow.snapshot.json');
    const snapshot = await readFile(snapshotPath);
    const free = await policyFree(at.dir);
    const copies = ['review-task.md', 'task.md'].map((name) => join(at.dir, name));
    const texts = await Promise.all(copies.map((copy) => readFile(copy)));
    for (const copy of copies) await writeFile(copy, task('P-10', 'Prove it'));
    for (const [text, withCheckpoint] of [[free, true], ['{}', true], [undefined, true], [free, false], [undefined, false]] as const) {
      await (text === undefined ? rm(snapshotPath, { force: true }) : writeFile(snapshotPath, text, { mode: 0o600 }));
      await (withCheckpoint ? writeFile(path, kept, { mode: 0o600 }) : rm(path, { force: true }));
      assert.match((await refusalNow())!, /workflow records cannot be read/);
      await handoverHeld(/workflow records cannot be read/);
      const run = await runCli(at.env, ['approve', 'app', 'P-10', '--commit', prepared]);
      assert.deepEqual([run.code, git(at.origin, 'branch', '--list', ready.branch).trim()], [1, ''], run.stdout);
    }
    // Every record gone, the Task's copies too: the job and its MR text alone hand nothing over.
    for (const copy of copies) await rm(copy);
    await handoverHeld(/workflow records cannot be read/);
    await writeFile(snapshotPath, snapshot, { mode: 0o600 });
    await writeFile(path, kept, { mode: 0o600 });
    for (const [index, copy] of copies.entries()) await writeFile(copy, texts[index]!, { mode: 0o600 });
    assert.equal(await refusalNow(), undefined);
    // The branch moved since: a later commit with one more file, or another commit of the same tree. The hand-over is refused with the
    // branch, the saved ref and the evidence as they were.
    const extra = git(at.repo, 'commit-tree', await treeWith(at.repo, prepared, 'later.txt', 'unreviewed\n'), '-p', prepared, '-m', 'later').trim();
    const evidence = async (): Promise<string[]> => (await readdir(at.dir)).filter((name) => /^(ready-to-test|preview-checkout)/.test(name));
    const before = await evidence();
    for (const oid of [extra, same]) {
      git(at.repo, 'update-ref', `refs/heads/${ready.branch}`, oid);
      await handoverHeld(/is not the one made from the tree the design review of iteration 1 passed/);
      assert.deepEqual([git(at.repo, 'rev-parse', `refs/heads/${ready.branch}`).trim(), git(at.repo, 'for-each-ref', 'refs/factory/P-10').trim(), await evidence(), await exists(join(at.repo, 'later.txt'))], [oid, '', before, false]);
    }
    // The job's record moved to that commit made by hand too: the hand-over is refused, and so is a Restart, which would retire it.
    git(at.repo, 'update-ref', `refs/heads/${ready.branch}`, same);
    await at.jobs.write({ ...ready, prepared_commit: same });
    assert.equal((await runCli(at.env, ['handover', 'app', 'P-10'])).code, 1);
    const drifted = await at.job();
    assert.deepEqual([drifted.state, drifted.error?.code, drifted.prepared_commit], ['needs_human', 'design_proof_required', same]);
    const retired = await runCli(at.env, ['restart', 'app', 'P-10']);
    assert.equal(retired.code, 1, retired.stdout);
    assert.match(retired.stderr, /has 1 commit\(s\) beyond the base/);
    assert.deepEqual([await at.job(), git(at.repo, 'rev-parse', `refs/heads/${ready.branch}`).trim(), await exists(ready.worktree!)], [drifted, same, true]);
    await at.jobs.write(ready);
    git(at.repo, 'update-ref', `refs/heads/${ready.branch}`, prepared);
    const published = join(at.dir, record.resultRef!.path);
    const bytes = await readFile(published);
    await writeFile(published, bytes.toString('utf8').replace('"iteration": 1', '"iteration":  1'));
    await refusedWith(['approve', 'app', 'P-10', '--commit', prepared], /published result cannot be read back/);
    // A reused judgment, bound as its bytes are, is none of this tree.
    const reused = bytes.toString('utf8').replace('"reused_from": null', '"reused_from": 1');
    const rebound = { ...record.resultRef!, sha256: createHash('sha256').update(reused).digest('hex') };
    await writeFile(published, reused);
    await writeFile(path, JSON.stringify({ ...checkpoint, attempts: { ...checkpoint.attempts, [attempt]: { ...record, resultRef: rebound, design_proof: { ...record.design_proof!, result: rebound } } } }), { mode: 0o600 });
    await refusedWith(['approve', 'app', 'P-10', '--commit', prepared], /published result cannot be read back/);
    await handoverHeld(/published result cannot be read back/);
    await writeFile(published, bytes);
    // The review's effective result missing, another attempt's or no pass; the commit's attempt without its result, cut off, of
    // another step, or no pass after all; none of the run's: each is refused at the approval and the hand-over alike.
    const { design_review: judged, ...unjudged } = checkpoint.results;
    const [commitId, commit] = Object.entries(checkpoint.attempts).find(([, each]) => each.stepId === 'commit')!;
    const [otherId] = Object.entries(checkpoint.attempts).find(([, each]) => each.stepId === 'evidence')!;
    const { resultRef: _bound, adapterAttempt: _adapter, ...unboundCommit } = commit;
    const { [commitId]: _gone, ...uncommitted } = checkpoint.attempts;
    const stray = (await readFile(join(at.dir, commit.resultRef!.path), 'utf8')).replaceAll(commitId, otherId);
    const strayRef = { ...commit.resultRef!, ...deliveryResultRef('commit', otherId), sha256: createHash('sha256').update(stray).digest('hex') };
    await writeFile(join(at.dir, strayRef.path), stray);
    const withResults = (results: object): object => ({ ...checkpoint, results: { ...unjudged, ...results } });
    const withCommit = (change: object): object => ({ ...checkpoint, attempts: { ...checkpoint.attempts, [commitId]: change } });
    for (const [name, changed, reason] of [
      ['no effective result', withResults({}), /effective result is not its pass/], ['another attempt\'s', withResults({ design_review: { ...judged, attempt: otherId } }), /effective result is not its pass/],
      ['a reused publication', { ...checkpoint, attempts: { ...checkpoint.attempts, [attempt]: { ...record, sourceRef: { iteration: 1, attempt: otherId } } } }, /workflow records cannot be read|recovery_unverified/],
      ['findings after all', withResults({ design_review: { ...judged, status: 'findings' } }), /effective result is not its pass/],
      ['unbound', withCommit(unboundCommit), /has no proved commit to deliver/], ['cut off', withCommit({ ...commit, disposition: 'interrupted' }), /has no proved commit to deliver/],
      ['still running', withCommit({ ...commit, disposition: 'active' }), /has no proved commit to deliver/],
      ['failed after all', { ...checkpoint, results: { ...checkpoint.results, commit: { ...checkpoint.results.commit, status: 'fail' } } }, /has no proved commit to deliver/],
      ['another step\'s', { ...checkpoint, delivered_commit: { ...checkpoint.delivered_commit, result: strayRef } }, /has no proved commit to deliver/],
      ['none of the run\'s', { ...checkpoint, attempts: uncommitted, position: { ...checkpoint.position, attempt: null } }, /workflow records cannot be read|recovery_unverified/],
    ] as const) {
      await writeFile(path, JSON.stringify(changed), { mode: 0o600 });
      await refusedWith(['approve', 'app', 'P-10', '--commit', prepared], reason);
      await handoverHeld(reason);
      assert.ok(name);
    }
    await writeFile(path, kept, { mode: 0o600 });
    // A saved MR text rewrites the commit's message: the binding follows to the same tree, never to another one or from another commit.
    const boundOid = async (): Promise<string | undefined> => (await checkpointIn(at.dir)).delivered_commit?.oid;
    for (const [from, to] of [[prepared, other], [other, same]] as const) {
      await assert.rejects(rebindCommit(at.jobs, ready, from, to, at.repo), { code: 'design_proof_required' });
    }
    assert.equal(await boundOid(), prepared);
    await rebindCommit(at.jobs, ready, prepared, same, at.repo);
    assert.equal(await boundOid(), same);
    assert.equal(await deliveryRefusal(at.jobs, { ...ready, prepared_commit: same }, same, at.repo), undefined);
    await rebindCommit(at.jobs, ready, same, prepared, at.repo);
    // At the hold of a refused hand-over the approval is refused, and a Restart counts only commits beyond the factory's own, which
    // only the checkpoint names: without its binding the prepared commit is not known as one.
    await writeFile(path, JSON.stringify(unbound), { mode: 0o600 });
    await runCli(at.env, ['handover', 'app', 'P-10']);
    const refused = await runCli(at.env, ['approve', 'app', 'P-10', '--commit', prepared]);
    assert.match(refused.stderr, new RegExp(DESIGN_HOLD_REFUSAL.replace(/[.]/g, '\\.')));
    assert.match((await runCli(at.env, ['restart', 'app', 'P-10'])).stderr, /has 1 commit\(s\) beyond the base/);
    await writeFile(path, kept, { mode: 0o600 });
    const worktree = ready.worktree!;
    git(worktree, 'commit', '-q', '--allow-empty', '-m', 'by hand');
    const edited = await runCli(at.env, ['restart', 'app', 'P-10']);
    assert.match(edited.stderr, /has 2 commit\(s\) beyond the base/);
    git(worktree, 'reset', '-q', '--soft', prepared);
    const restarted = await runCli(at.env, ['restart', 'app', 'P-10']);
    assert.equal(restarted.code, 0, restarted.stderr);
    await until('the new run', async () => (await at.job()).created_at !== ready.created_at);
    await at.settled();
  } finally {
    await fake.close();
    await stop(at.served);
  }
});
});
