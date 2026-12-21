// A workflow job at its last review's triage on Core's ports, for the triage's tests
// (workflow-last-review-triage.test.ts, workflow-decision-flow.test.ts): a mini workflow (a Fix step,
// delivery with its last review, the triage under its fact, the commit, and the capped Fix edge), the
// last review published for iteration 1 with its record, and the cursor walked to the triage.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Config } from '../../src/config.js';
import { Core } from '../../src/execution/core.js';
import { recordLastReview } from '../../src/execution/review-result-hooks.js';
import { decisionRequestFor } from '../../src/execution/workflow-decisions.js';
import { checkpointStore, contextOf, type WorkflowPorts } from '../../src/execution/workflow-dispatch-recovery.js';
import { discoverResult } from '../../src/execution/workflow-dispatch-hooks.js';
import { lastReviewTriageDue, triageHold, type TriageRead, verifiedReview, type VerifiedReview } from '../../src/execution/workflow-last-review-triage.js';
import type { Job } from '../../src/jobs.js';
import type { LastReviewOutput, LastReviewRecord } from '../../src/last-review.js';
import { tryLock } from '../../src/pid-lock.js';
import type { Workspace } from '../../src/registry.js';
import type { ResultAttemptRef } from '../../src/review-result-store.js';
import { lockPath } from '../../src/runner.js';
import { positionOf } from '../../src/workflow-checkpoint.js';
import type { WorkflowCheckpointV1 } from '../../src/workflow-checkpoint-schema.js';
import { evaluateSequential } from '../../src/workflow-evaluator.js';
import type { FrozenBudgetFuse } from '../../src/workflow-budget.js';
import { fuseSnapshotBytes, readVerifiedSnapshot, workflowSnapshotDigest, type WorkflowSnapshotV1, writeWorkflowSnapshot } from '../../src/workflow-snapshot.js';
import { buildWorkflow, type EffectiveWorkflow } from '../../src/workflow.js';

export const STARTED = '2026-12-12T10:00:00.000Z';
export const REVIEWED = '2026-12-12T10:05:00.000Z';
export const TRIAGE_BINDING = { comments: { category_handler: 'last_review_comments', mode: 'human', rule_version: 'v1', actions: { select_comments: 'select_comments', dismiss_comments: 'dismiss_comments' } } };
export const COMMENTS: LastReviewOutput['comments'] = [
  { path: 'src/a.ts', line: 7, text: 'Validate input', kind: 'change' },
  { path: 'src/b.ts', line: 3, text: 'Why a\nloop?', kind: 'question' },
  { path: '/etc/passwd', line: 1, text: 'Later ticket', kind: 'follow_up' },
];

export type TriageWorld = { core: Core; job: Job; dir: string; root: string; ports: WorkflowPorts; workflow: EffectiveWorkflow; review?: ResultAttemptRef };

// The mini workflow, with the decision binding given (none: the triage is inactive), the review's
// executor (its provenance), the arbiter's seats and the job-wide limits; fused: it opts in to the
// calibrated budget (limits.calibrated_budget).
function template(decisions: Record<string, unknown> | null, limits: Partial<Record<'iterations' | 'cost_usd' | 'codex_tokens', number>>, fused: boolean): string {
  return JSON.stringify({
    schema_version: 1, id: 'mini', limits: { iterations: null, cost_usd: null, codex_tokens: null, ...limits, ...(fused ? { calibrated_budget: true } : {}) }, facts: ['fix_due', 'last_review_triage_due'],
    bindings: {
      executors: { claude: { kind: 'agent', handler: 'claude' }, codex: { kind: 'agent', handler: 'codex' }, builtin: { kind: 'builtin', handler: 'builtin' } },
      actions: {
        fix: { executor: 'claude', handler: 'fix' }, last_review: { executor: 'claude', handler: 'last_review' }, last_review_triage: { executor: 'builtin', handler: 'last_review_triage' },
        commit: { executor: 'builtin', handler: 'commit' }, judge_c: { executor: 'claude', handler: 'judge' }, judge_x: { executor: 'codex', handler: 'judge' },
      },
      ...(decisions === null ? {} : { decisions }),
    },
    flow: {
      id: 'job', kind: 'sequential', children: [
        { id: 'fix', executor: 'claude', action: 'fix', when: { fact: 'fix_due', equals: true } },
        { id: 'delivery', kind: 'sequential', children: [{ id: 'last_review', executor: 'claude', action: 'last_review' }] },
        { id: 'last_review_triage', executor: 'builtin', action: 'last_review_triage', when: { fact: 'last_review_triage_due', equals: true } },
        { id: 'commit', executor: 'builtin', action: 'commit' },
      ],
    },
    transitions: [{ id: 'last_review_triage_fix', from: { node: 'last_review_triage', status: 'findings' }, to: 'fix', cap: 1 }],
  });
}

// Work done as the job's runner (its lock held).
export async function asRunner<T>(dir: string, work: () => Promise<T>): Promise<T> {
  const taken = await tryLock(lockPath(dir));
  assert.ok('held' in taken);
  try {
    return await work();
  } finally {
    await taken.held.release();
  }
}

// A workflow job preparing its MR at iteration 1, its checkpoint at the last review; roots collects
// the folder for the caller's cleanup; limits: the workflow's job-wide limits (none by default); fuse:
// an opted-in claim's frozen fuse, frozen into the snapshot (none by default: the absolute caps alone).
export async function triageWorld(roots: string[], decisions: Record<string, unknown> | null = TRIAGE_BINDING, limits: Partial<Record<'iterations' | 'cost_usd' | 'codex_tokens', number>> = {}, fuse?: FrozenBudgetFuse): Promise<TriageWorld> {
  const root = await mkdtemp(join(tmpdir(), 'sf-triage-'));
  roots.push(root);
  const config = { stateDir: root, worktreeRoot: join(root, 'worktrees'), checkAfterStartMin: 15, checkAfterFixMin: 5, review: true, gate: { on: true }, maxIterations: 3, gateMaxRounds: 5 } as Config;
  const core = new Core(config, async (): Promise<Workspace> => {
    throw new Error('not resolved here');
  }, () => undefined, '', {});
  const job = {
    workspace: 'app', ticket: 'T-1', branch: 'T-1-x', base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, target_commit: null, worktree: null,
    prepared_commit: null, mr_attempts: 0, mr_conflict_turn: false, state: 'preparing_mr', iteration: 1, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null,
    created_at: STARTED, updated_at: STARTED, mr: null, engine: 'workflow',
  } as unknown as Job;
  await core.jobs.write(job);
  const dir = core.jobs.dir('app', 'T-1');
  await mkdir(core.jobs.iterationDir('app', 'T-1', 1), { recursive: true });
  const workflow = buildWorkflow('mini', template(decisions, limits, fuse !== undefined)).workflow;
  const payload: WorkflowSnapshotV1 = { schema_version: 1, template_id: 'mini', workflow, required_check_ids: [], floor_gaps: [], command_fingerprints: {} };
  const raw = Buffer.from(`${JSON.stringify({ digest: workflowSnapshotDigest(payload), payload }, null, 2)}\n`);
  await writeWorkflowSnapshot(dir, fuse === undefined ? raw : fuseSnapshotBytes(raw, fuse));
  const ports = { store: core, locks: core, settings: core };
  await asRunner(dir, async () => {
    const store = await checkpointStore(ports, job);
    const usage = { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } };
    const checkpoint = await store.initialize({ stepId: 'last_review', attempt: null, iterations: 1, edgeUses: {} }, { facts: {}, results: {}, usage, now: 0, edgeCapSettings: {} });
    await store.beginAttempt(positionOf(checkpoint), STARTED, []);
  });
  return { core, job, dir, root, ports, workflow };
}

// The last review run and published for iteration 1 (its comments, or a failure), its record saved
// with the publication that won (own), none, or another one.
export async function publishReview(current: TriageWorld, comments: LastReviewOutput['comments'] | 'failed', saved: 'own' | 'none' | ResultAttemptRef = 'own'): Promise<ResultAttemptRef | undefined> {
  const outcome = comments === 'failed' ? { ok: false as const, message: 'boom', model: null, startedAt: REVIEWED, endedAt: REVIEWED }
    : { ok: true as const, output: { summary: 'S', comments }, costUsd: null, model: null, startedAt: REVIEWED, endedAt: REVIEWED };
  const ref = await recordLastReview(current.core.jobs, current.job, 1, outcome, { reviewModel: 'm', reviewEffort: 'high' } as Config);
  const record: LastReviewRecord = comments === 'failed' ? { reviewer: 'last_review', error: 'boom', timed_out: false, skill: null, started_at: REVIEWED, ended_at: REVIEWED }
    : { reviewer: 'last_review', summary: 'S', comments: [], dropped: 0, skill: null, cost_usd: null, model: null, started_at: REVIEWED, ended_at: REVIEWED, ...(saved === 'none' ? {} : { result_attempt: saved === 'own' ? ref! : saved }) };
  await current.core.jobs.writeLastReview('app', 'T-1', 1, record);
  current.review = ref;
  return ref;
}

// The last review's attempt bound (discoverResult) and completed with status, then the cursor at the
// triage with its attempt begun when its fact holds.
export async function reachTriage(current: TriageWorld, status: 'pass' | 'fail' | 'skipped' = 'pass'): Promise<WorkflowCheckpointV1> {
  return asRunner(current.dir, async () => {
    const store = await checkpointStore(current.ports, current.job);
    let checkpoint = (await store.load())!;
    const attempt = checkpoint.position.attempt!;
    const found = status === 'skipped' ? null : await discoverResult(current.core.jobs, current.job, current.dir, current.workflow, checkpoint, attempt, 'last_review');
    if (found) {
      await store.bindResult(attempt, found);
    }
    checkpoint = await store.completeAttempt({ stepId: 'last_review', attempt, status, findings: [] }, {});
    const context = contextOf(checkpoint, Date.now(), undefined); // no frozen fuse: the absolute caps
    const due = lastReviewTriageDue(current.workflow, checkpoint);
    const decision = evaluateSequential(current.workflow, positionOf(checkpoint), checkpoint.results.last_review, { ...context, facts: { ...context.facts, last_review_triage_due: due } });
    if (decision.kind !== 'advance' || decision.to !== 'last_review_triage') {
      return checkpoint;
    }
    await store.stageDecision(`result:${attempt}`, decision);
    checkpoint = await store.applyDecision(`result:${attempt}`);
    return store.beginAttempt(positionOf(checkpoint), new Date().toISOString(), []);
  });
}

export const snapshotDigest = async (current: TriageWorld): Promise<string> => (await readVerifiedSnapshot(current.dir))!.digest;

// The verified review of the world's job at the checkpoint.
export const readTriage = async (current: TriageWorld, checkpoint: WorkflowCheckpointV1): Promise<TriageRead> => verifiedReview(current.ports, current.job, checkpoint, await snapshotDigest(current), current.workflow);

// The world's comments held: its request staged and the job at decision_requested. The job and the review.
export async function holdTriage(current: TriageWorld, comments: LastReviewOutput['comments'] = COMMENTS): Promise<{ job: Job; review: VerifiedReview; checkpoint: WorkflowCheckpointV1 }> {
  await publishReview(current, comments);
  const checkpoint = await reachTriage(current);
  const review = await readTriage(current, checkpoint) as VerifiedReview;
  const job = await asRunner(current.dir, () => triageHold(current.ports, current.job, review, (decision, error, given) => decisionRequestFor(current.ports, current.job, decision, error, given)));
  return { job, review, checkpoint };
}
