// Stores job state under <state dir>/jobs/<workspace>/<ticket>.
// The event log is appended. Job records written here are replaced atomically.
import { appendFile, mkdir, readdir, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import * as z from 'zod/v4';
import { writeFileAtomic } from './atomic.js';
import { FactoryError } from './errors.js';
import type { CodexRunSettings } from './gate.js';
import { GATE_LEVELS } from './gate-level.js';
import { type FixAddress, fixLedgerPath, fixPath, type FixStage, fixStageSchema, FIX_VISIBILITIES, LEGACY_INDEX_PATH, type LegacyFixIndex, legacyFixIndexSchema, parseJobJson, readJobFile, writeJobFile } from './fix-history.js';
import { type EventRecord, tailLines } from './job-events.js';
import type { LastReviewRecord, SkillCopy } from './last-review.js';
import { type LedgerEntry, ledgerSchema } from './ledger.js';
import { mergeTime } from './merge-time.js';
import type { ReviewItem, ReviewMethod } from './review.js';
import { quickFixSchema } from './quick-fix.js';
import type { ResultAttemptRef } from './review-result-store.js';
import { cleanSchema, type IterationDelta } from './review-delta.js';
import type { Suggestion } from './simplify.js';
import type { TestsRecord } from './test-command.js';

export const JOB_STATES = ['starting', 'working', 'running_step', 'awaiting_review', 'needs_human', 'paused', 'waiting_limit', 'ready_for_human_review',
  'handed_over', 'preparing_mr', 'pushed', 'completed', 'aborted', 'failed'] as const;
export type JobState = (typeof JOB_STATES)[number];
// The update drain waits for idle jobs and checks for busy jobs before pulling.
// A terminal job frees the ticket for a new run.
type Trait = 'active' | 'running' | 'terminal' | 'pausable' | 'restartable' | 'resumable' | 'sayable' | 'notified' | 'waiting' | 'ready' | 'delivered'
  | 'sandboxed' | 'idle' | 'busy' | 'past_reviews' | 'stopped';
export const STATE_TRAITS: Readonly<Record<JobState, readonly Trait[]>> = {
  starting: ['active', 'running', 'busy'],
  working: ['active', 'running', 'pausable', 'sayable', 'sandboxed', 'busy'],
  // A workspace's own step before the first change. No Implementer is there to read a message.
  running_step: ['active', 'running', 'pausable', 'sandboxed', 'busy'],
  awaiting_review: ['active', 'running', 'pausable', 'sayable', 'sandboxed', 'busy'],
  needs_human: ['active', 'restartable', 'sayable', 'notified', 'waiting', 'idle', 'stopped'],
  paused: ['restartable', 'resumable', 'notified', 'idle'],
  // A job parked on a usage limit keeps its queue slot.
  waiting_limit: ['running', 'restartable', 'resumable', 'notified', 'idle'],
  ready_for_human_review: ['active', 'sayable', 'notified', 'waiting', 'ready', 'idle', 'past_reviews'],
  handed_over: ['sayable', 'notified', 'waiting', 'ready', 'delivered', 'idle'],
  preparing_mr: ['active', 'running', 'sandboxed', 'busy', 'past_reviews'],
  pushed: ['terminal', 'notified', 'delivered', 'idle', 'past_reviews'],
  // The workflow ended without a delivery.
  completed: ['terminal', 'notified', 'idle'],
  aborted: ['terminal', 'restartable', 'idle', 'stopped'],
  failed: ['terminal', 'restartable', 'notified', 'idle', 'stopped'],
};
export const statesWith = (trait: Trait): readonly JobState[] => JOB_STATES.filter((state) => STATE_TRAITS[state].includes(trait));
export const ACTIVE_STATES = statesWith('active');
export const RUNNING_STATES = statesWith('running');
export const runningJobs = (jobs: Job[]): Job[] => jobs.filter((job) => RUNNING_STATES.includes(job.state));
export const TERMINAL_STATES = statesWith('terminal');
// Pause also accepts MR preparation if the next runner can replay it.
export const PAUSABLE_STATES = ['working', 'running_step', 'awaiting_review'] as const;
// Keep mr_rebase and move_rebase to read old runs.
export const PAUSE_STEPS = ['turn', 'review', 'gate', 'simplify', 'mr_text', 'mr_rebase', 'move_rebase', 'workflow_step'] as const;
export type PauseStep = (typeof PAUSE_STEPS)[number];
export const RESTARTABLE_STATES = statesWith('restartable');
export const RESUMABLE_STATES = statesWith('resumable');
// Retry delay when a usage limit has no parsed reset time.
export { LIMIT_RETRY_MS } from './usage-limit.js';

// A transition's action identifies the step, regardless of its stop code.
export const JOB_ACTIONS = [
  'create', 'launch', 'recover', 'repair_handover', 'publish', 'mr_turn_end', 'review_retry', 'go_on', 'verdict', 'prepare_mr',
  'tests', 'mr_retry', 'ready', 'move', 'hand_over', 'take_back', 'push', 'pushed_by_user', 'marked_done', 'abort', 'pause', 'resume', 'park',
  'limit_reset', 'fix', 'say', 'ask_for_changes', 'quick_fix', 'recover_landing', 'stop_step', 'retry_step', 'answer_step', 'complete',
] as const;
export type JobAction = (typeof JOB_ACTIONS)[number];

// A null source is reserved for creation.
export interface JobTransition {
  readonly from: JobState | null;
  readonly to: JobState;
  readonly action: JobAction;
}

function rows(action: JobAction, from: readonly (JobState | null)[], to: readonly JobState[]): JobTransition[] {
  return from.flatMap((one) => to.map((target) => ({ from: one, to: target, action })));
}

export const JOB_TRANSITIONS: readonly JobTransition[] = Object.freeze([
  ...rows('create', [null], ['starting']),
  ...rows('launch', ['starting'], ['working', 'running_step', 'failed']),
  ...rows('recover', ['working', 'running_step', 'preparing_mr'], ['needs_human']),
  // Invalid workflow recovery data can stop a job even while it waits for the user.
  ...rows('recover', ['awaiting_review', 'paused', 'waiting_limit', 'ready_for_human_review', 'handed_over'], ['needs_human']),
  ...rows('recover', ['starting'], ['failed']),
  // Keep an interrupted hand-over step through later transitions until repaired. Repair undoes
  // handing_over when the checkout is safe to restore. It finishes an interrupted Ask for changes
  // from its snapshot and stops for the user.
  ...rows('repair_handover', JOB_STATES.filter((state) => !['starting', 'failed', 'pushed', 'completed'].includes(state)), ['needs_human']),
  ...rows('repair_handover', ['needs_human', 'ready_for_human_review', 'preparing_mr', 'aborted'], ['ready_for_human_review']),
  // Before the first change the workspace's own steps run in running_step until the workflow is over,
  // or until the last of those that stand before Implement hands the job to the Implementer. After
  // Implement they run in awaiting_review, so Retry and an answer lead back there.
  ...rows('launch', ['running_step'], ['working']),
  ...rows('stop_step', ['running_step'], ['needs_human']),
  ...rows('retry_step', ['needs_human'], ['running_step', 'awaiting_review']),
  ...rows('answer_step', ['needs_human'], ['running_step', 'awaiting_review']),
  ...rows('complete', ['running_step'], ['completed']),
  ...rows('publish', ['working'], ['awaiting_review', 'needs_human']),
  ...rows('mr_turn_end', ['preparing_mr'], ['awaiting_review', 'needs_human']),
  ...rows('mr_turn_end', ['working'], ['needs_human']),
  ...rows('review_retry', ['needs_human'], ['awaiting_review']),
  ...rows('go_on', ['needs_human'], ['awaiting_review']),
  ...rows('verdict', ['awaiting_review'], ['needs_human']),
  ...rows('prepare_mr', ['awaiting_review', 'needs_human'], ['preparing_mr']),
  // Passing checks leave the job in preparing_mr.
  ...rows('tests', ['preparing_mr'], ['working', 'needs_human']),
  ...rows('mr_retry', ['needs_human'], ['needs_human']),
  ...rows('ready', ['preparing_mr'], ['needs_human', 'ready_for_human_review', 'handed_over']),
  // A dependent job moves when the ticket it builds on has merged.
  ...rows('move', ['ready_for_human_review', 'handed_over'], ['preparing_mr']),
  ...rows('hand_over', ['ready_for_human_review'], ['needs_human', 'handed_over']),
  ...rows('take_back', ['handed_over'], ['ready_for_human_review']),
  ...rows('push', ['needs_human', 'ready_for_human_review', 'handed_over'], ['pushed']),
  ...rows('push', ['needs_human', 'ready_for_human_review'], ['needs_human']),
  ...rows('pushed_by_user', ['handed_over'], ['pushed']),
  ...rows('marked_done', ['handed_over', 'ready_for_human_review'], ['pushed']),
  ...rows('abort', JOB_STATES.filter((state) => !TERMINAL_STATES.includes(state)), ['aborted']),
  // If MR preparation ceases to be replayable during Pause, stop for the user.
  ...rows('pause', ['working', 'running_step', 'awaiting_review', 'preparing_mr'], ['paused']),
  ...rows('pause', ['preparing_mr'], ['needs_human']),
  ...rows('resume', ['paused', 'waiting_limit'], ['working', 'running_step', 'awaiting_review', 'preparing_mr']),
  ...rows('park', ['working', 'running_step', 'awaiting_review', 'preparing_mr'], ['waiting_limit']),
  ...rows('limit_reset', ['waiting_limit'], ['needs_human']),
  ...rows('fix', ['awaiting_review', 'needs_human', 'ready_for_human_review'], ['working', 'needs_human']),
  ...rows('say', ['awaiting_review', 'needs_human', 'ready_for_human_review', 'handed_over'], ['working']),
  ...rows('ask_for_changes', ['handed_over'], ['needs_human']),
  ...rows('quick_fix', ['ready_for_human_review', 'handed_over'], ['working']),
  ...rows('recover_landing', ['pushed'], ['working']),
].map((row) => Object.freeze(row)));

const refusals: JobTransition[] = [];

export const refusedTransitions = (): JobTransition[] => refusals.map((row) => ({ ...row }));

// Record and log each refusal so tests see it even when the error is caught.
export function checkTransition(from: JobState | null, to: JobState, action: JobAction): void {
  if (JOB_TRANSITIONS.some((row) => row.from === from && row.to === to && row.action === action)) {
    return;
  }
  refusals.push({ from, to, action });
  process.stderr.write(`illegal_transition: ${from} -> ${to} by ${action}\n`);
  throw new FactoryError('illegal_transition', `${from} -> ${to} by ${action} is not an allowed state change.`);
}

// Keep the generated table in README order.
export function renderTransitions(): string {
  const order = (state: JobState | null): number => (state === null ? -1 : JOB_STATES.indexOf(state));
  const sorted = [...JOB_TRANSITIONS].sort((a, b) =>
    order(a.from) - order(b.from) || order(a.to) - order(b.to) || JOB_ACTIONS.indexOf(a.action) - JOB_ACTIONS.indexOf(b.action));
  const lines = ['| From | To | Action |', '|---|---|---|'];
  for (const row of sorted) {
    lines.push(`| ${row.from === null ? '(new)' : `\`${row.from}\``} | \`${row.to}\` | \`${row.action}\` |`);
  }
  return `${lines.join('\n')}\n`;
}

const timestamp = z.iso.datetime();
const commit = z.string().regex(/^[0-9a-f]{40,64}$/);
export const TASK_POINTS = [1, 2, 3, 5, 8, 13] as const;
export type TaskPoints = (typeof TASK_POINTS)[number];

// Persist the hand-over step before changing the checkout so recovery can repair an interruption.
export const HANDOVER_STEPS = ['handing_over', 'asking'] as const;
// `saved` is the job commit at refs/factory/<ticket>. Preserve the user's untracked files.
// A null saved config value means that key was unset. Keep the Ask for changes snapshot.
const handoverSchema = z.strictObject({
  branch: z.string().min(1),
  saved: commit,
  base: commit,
  previous: z.union([z.strictObject({ branch: z.string().min(1) }), z.strictObject({ commit })]),
  untracked: z.array(z.string()),
  template: z.string().nullable(),
  cleanup: z.string().nullable(),
  comment_char: z.strictObject({ previous: z.string().nullable(), set: z.string().length(1) }).optional(),
  at: timestamp,
  checked_at: timestamp.nullable(),
  step: z.enum(HANDOVER_STEPS).nullable(),
  snapshot: commit.optional(),
});
export type Handover = z.output<typeof handoverSchema>;
export const jobSchema = z.strictObject({
  workspace: z.string().min(1),
  ticket: z.string().min(1),
  branch: z.string().min(1),
  base: z.string().min(1),
  // Source branch of the MR being continued.
  continues: z.string().min(1).nullable().default(null),
  // The dependency is in the same workspace. A null commit means the job is on its base.
  builds_on: z.string().min(1).nullable().default(null),
  builds_on_commit: commit.nullable().default(null),
  // The Patch is measured against this commit, which can move.
  base_commit: commit.nullable(),
  // Clean freezes this target for MR preparation.
  target_commit: commit.nullable().default(null),
  // Absolute path. Clean can leave the worktree in place until push.
  worktree: z.string().min(1).nullable().default(null),
  // Approve checks that the branch tip still matches this commit.
  prepared_commit: commit.nullable().default(null),
  // Counts preparation entries and MR text rewrites.
  mr_attempts: z.number().int().min(0).default(0),
  // Block Retry when MR preparation leaves unreviewed changes. A user message sends them to review.
  mr_conflict_turn: z.boolean().default(false),
  state: z.enum(JOB_STATES),
  iteration: z.number().int().min(0),
  // Tests and E2E Fixes use a separate count.
  fixes: z.number().int().min(0).default(0),
  // `n` is the iteration whose Fix was last applied. `visibility` says how it appears in the Task.
  last_applied_fix: z.strictObject({ n: z.number().int().min(0), visibility: z.enum(FIX_VISIBILITIES) }).optional(),
  // A joint Fix counts here if the gate also asked for a Fix.
  gate_fixes: z.number().int().min(0).default(0),
  // Input plus output tokens across gate runs. The budget counts from `gate_budget_from`.
  gate_tokens: z.number().int().min(0).default(0),
  // The first review round that asks for a Fix sets the minimum of open blockers and majors.
  // Later rounds stall if they reopen a `fixed` or `left` finding or fail to lower that minimum.
  // Absent means zero.
  stalled_fixes: z.number().int().min(0).optional(),
  // Minimum open blocker and major findings after a Fix round.
  least_open: z.number().int().min(0).optional(),
  // Stalled gate Fix rounds after its first Fix. Absent means zero.
  gate_stalled: z.number().int().min(0).optional(),
  // Gate token total at the start of the current budget. Absent means count from zero.
  gate_budget_from: z.number().int().min(0).optional(),
  important: z.literal(true).optional(),
  // Frozen from the Task at claim time.
  points: z.literal(TASK_POINTS).optional(),
  // Without this marker, treat Say and Settle counts as partial.
  user_actions: z.literal(true).optional(),
  // Set before the pass to prevent another one. Pause or a usage limit during the pass clears it.
  simplify_iteration: z.number().int().min(1).optional(),
  // Frozen at claim. Absent means Claude reviews.
  claude_review: z.boolean().optional(),
  // Frozen at claim. Absent means resume.
  fix_session: z.enum(['fresh', 'resume']).optional(),
  // Hash of the findings checklist block. Null means no checklist.
  findings_checklist: z.string().regex(/^[0-9a-f]{64}$/).nullable().optional(),
  session_id: z.string().min(1).nullable(),
  // SDK session total for a run that uses fresh Fix sessions.
  session_cost_usd: z.strictObject({ session_id: z.string().min(1), usd: z.number().min(0) }).optional(),
  // Unpublished spend from ended sessions rolls into the next iteration.
  unpublished_cost_usd: z.number().min(0).optional(),
  // The active Task hash can be newer than the copy last given to the Implementer in task.md.
  task_sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  // Copies live in the job directory's attachments/.
  attachments: z.array(z.strictObject({
    name: z.string().min(1),
    type: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
    bytes: z.number().int().min(0),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
  })).optional(),
  // A null `step` means there is no interrupted step recorded. `mr` preserves old run inputs.
  paused: z.strictObject({ from: z.enum([...PAUSABLE_STATES, 'preparing_mr']), step: z.enum(PAUSE_STEPS).nullable(), at: timestamp, mr: z.strictObject({ target_ref: z.string().min(1), guard_turns: z.number().int().min(0).optional(), previous_error: z.string().optional(), source_commit: commit.optional() }).optional() }).optional(),
  // The reset defaults to 30 minutes after parking, or 2 minutes for an expired Claude login.
  // `reset_seen` means the reset time passed and the rule leaves Resume to the user.
  limit: z.strictObject({
    provider: z.enum(['claude', 'codex']),
    resets_at: timestamp,
    kind: z.literal('login').optional(), // Absent means a usage limit.
    reset_seen: z.literal(true).optional(),
    notified_at: timestamp.optional(),
  }).optional(),
  // Times of the expired login parks counted in the 30-minute retry window.
  login_retries: z.array(timestamp).max(3).optional(),
  // A new turn chain clears this count.
  turn_limit: z.strictObject({ continued: z.number().int().min(1), allowed: z.number().int().min(0) }).optional(),
  created_at: timestamp,
  // Timestamp of the last state change.
  updated_at: timestamp,
  error: z.strictObject({ code: z.string(), message: z.string() }).optional(),
  handover: handoverSchema.optional(),
  handoff_skipped: z.strictObject({ code: z.string(), message: z.string() }).optional(),
  // An old run's saved pin in job.json.
  workflow_superseded: z.enum(['quick_fix', 'move', 'delivery', 'command']).optional(),
  // What a workflow that ended without a delivery says about its end.
  completion_note: z.string().optional(),
  // An absent engine marks an old run.
  engine: z.enum(['classic', 'workflow']).optional(),
  // The approved Task hash and paths from its Files section are frozen for the run.
  // Restart recomputes the grant. Without a grant, protected paths remain read-only.
  workflow_write_grant: z.strictObject({ task_sha256: z.string().regex(/^[0-9a-f]{64}$/), paths: z.array(z.string().min(1).refine((path) => !path.startsWith('/') && !path.split('/').some((part) => part === '' || part === '.' || part === '..'), 'a repository-relative path')) }).optional(),
  // Preserved for saved canary runs.
  canary_revision: z.number().int().min(0).optional(),
  // Save the decision ID with its state change so it publishes once.
  workflow_decision: z.string().min(1).optional(),
  // Replay checks this marker for the continuation key and effect ID (`<kind>:<selector>`).
  continuation_write: z.strictObject({ continuation: z.string().min(1), effect: z.string().min(1) }).optional(),
  quick_fix: quickFixSchema.optional(),
  clean: cleanSchema.optional(),
  // A null `fix_parent_sha` means the recovery merge is pending. The push must match the saved MR.
  landing_recovery: z.strictObject({ landing_id: z.string().regex(/^[0-9a-f]{64}$/), pushed_sha: commit, base_sha: commit, fix_parent_sha: commit.nullable(), mr: z.strictObject({ host: z.enum(['github', 'gitlab']), number: z.number().int().min(1), url: z.string().min(1) }) }).optional(),
  mr: z.strictObject({
    host: z.enum(['github', 'gitlab']),
    number: z.number().int().min(1),
    url: z.string().min(1),
    state: z.enum(['open', 'merged', 'closed']),
    // Set when the host reports the merge commit.
    merge_commit: commit.nullable().optional(),
    // Keep the host's timestamp verbatim. Invalid timestamps read as absent.
    merged_at: z.unknown().transform((value) => mergeTime(value)).optional(),
  }).nullable().default(null),
});
export type Job = z.output<typeof jobSchema>;

// Only a pin in job.json marks a workflow run as old (ADR 0006, Pins).
export const oldRun = (job: Pick<Job, 'engine' | 'workflow_superseded'>): boolean => job.engine !== 'workflow' || job.workflow_superseded !== undefined;

// Start makes the worktree and the branch and saves the base commit in one step. Without a base
// commit nothing proves that the job made them: it counts as having made nothing, and what stands
// in their place may be somebody's.
export const madeWorktree = (job: Pick<Job, 'base_commit'>): boolean => job.base_commit !== null;

export type JobMr = NonNullable<Job['mr']>;

export const sameMr = (a: Pick<JobMr, 'host' | 'number' | 'url'>, b: Pick<JobMr, 'host' | 'number' | 'url'>): boolean =>
  a.host === b.host && a.number === b.number && a.url === b.url;

export interface ChangedFile {
  path: string;
  added: number;
  removed: number;
}

export interface FileChange {
  path: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  from?: string;
  sensitive: 'declared' | 'undeclared' | 'no';
  // Missing scope reads as `none`.
  scope: 'in' | 'out' | 'none';
  additions: number;
  deletions: number;
}

export interface IterationMeta {
  iteration: number;
  // Uses the first counted prompt time, or the last turn's start if unavailable.
  // Elapsed time through `ended_at` includes time parked or waiting for the user.
  started_at: string;
  ended_at: string;
  // Record denied tool names in order. Keep their inputs private.
  denials: string[];
  changed_files: ChangedFile[];
  files?: FileChange[];
  patch_truncated: boolean;
  submodule_changed: string[];
  // `cost_usd_total` is the SDK's cumulative session cost.
  cost_usd: number | null;
  cost_usd_total: number | null;
  // Session that `cost_usd_total` belongs to.
  session_id?: string;
  // Sums the iteration's Implementer turn durations. MR text and idle time are excluded.
  // Falls back to the last turn's duration when the log has no usable timing.
  duration_ms: number | null;
  base_commit?: string;
  // Tree of the would-be commit against the iteration's base, built in a temporary index.
  commit_tree?: string;
  // Result of the turn that wrote this Report.
  implementer_result?: import('./decision-records.js').ResultRef;
  delta?: IterationDelta;
  rule_checks?: import('./rule-checks.js').RuleChecks;
}

// `review_method: 'none'` records that no method was used. Absence means it was never recorded.
export type ReviewRecord =
  | {
      reviewer: string;
      verdict: 'clean' | 'fix';
      summary: string;
      items: ReviewItem[];
      accepted_sensitive: string[];
      // These findings repeat an accepted risk and cannot change the verdict.
      dropped?: ReviewItem[];
      cost_usd: number | null;
      started_at: string;
      ended_at: string;
      review_method?: ReviewMethod;
      // Reference to the unified result when recorded.
      result_attempt?: ResultAttemptRef;
    }
  | { reviewer: string; error: string; review_method?: ReviewMethod; result_attempt?: ResultAttemptRef };

// Token usage reported by Codex turn.completed events.
export interface GateTokens {
  input: number;
  cached_input: number;
  output: number;
}

// Stored as iterations/NNN/gate.json. Model, effort and their sources are saved at run start.
export type GateRecord = (
  | {
      reviewer: string;
      verdict: 'clean' | 'fix';
      summary: string;
      items: ReviewItem[];
      accepted_sensitive: string[];
      // These findings repeat an accepted risk and cannot change the verdict.
      dropped?: ReviewItem[];
      tokens: GateTokens;
      started_at: string;
      ended_at: string;
      review_method?: ReviewMethod;
      result_attempt?: ResultAttemptRef;
    }
  | { reviewer: string; error: string; tokens: GateTokens; started_at: string; ended_at: string; review_method?: ReviewMethod; result_attempt?: ResultAttemptRef }) & Partial<CodexRunSettings>;

// `unapplied` holds findings left by Accept or the gate's error. At the Fix limit it lists open
// ledger findings. At a ledger stop it can include gate findings too. A null `ledger_id` means
// no matching ledger entry. `continuation` is the key of the journaled write.
export interface GateOverride {
  at: string;
  code: string;
  unapplied: Array<ReviewItem & { id?: string; ledger_id?: string | null }> | string; continuation?: string;
}

// Keep the first gate decision for an iteration. Counts are null if the file list is missing
// or the workflow turns the gate off.
export const gateLevelSchema = z.strictObject({
  level: z.enum(GATE_LEVELS),
  reasons: z.array(z.string()).min(1),
  ran: z.boolean(),
  files: z.number().int().min(0).nullable(),
  lines: z.number().int().min(0).nullable(),
  at: z.string(),
});
export type GateLevelRecord = z.output<typeof gateLevelSchema>;

// An archive directory usually has the form <ticket>.<stamp>.
export interface JobDir {
  workspace: string;
  // Pass this directory name to the store's read methods.
  name: string;
  archived: boolean;
  job: Job | undefined;
  error?: string;
}

// Suggestions are dropped if they name a fixed blocker or touch its path.
export type SimplifyRecord =
  | {
      reviewer: string;
      summary: string;
      suggestions: Suggestion[];
      dropped: Suggestion[];
      cost_usd: number | null;
      model: string | null;
      started_at: string;
      ended_at: string;
      // `continuation` identifies the journaled Skip.
      skipped_at?: string; result_attempt?: { id: string; path: string }; continuation?: string;
      skipped_by?: 'rule'; // If skipped_at is set, absence means the user skipped it.
    }
  | { reviewer: string; error: string; started_at: string; ended_at: string };

export interface Iteration {
  report: string;
  patch: Buffer;
  meta: IterationMeta;
}

export type { EventRecord } from './job-events.js';
export { cutEvent, MAX_LIVE_EVENT_BYTES } from './job-events.js';

export const claudeReviews = (job: Pick<Job, 'claude_review'>): boolean => job.claude_review !== false;

export const isActive = (job: Job): boolean => ACTIVE_STATES.includes(job.state);

export function now(): string {
  return new Date().toISOString();
}

// A stop is told from the other stops of its run by its time, so a change of state is later than the
// one before it, also when the clock stands still or was set back.
export function laterThan(before: string, at: string): string {
  const last = Date.parse(before);
  return Date.parse(at) <= last ? new Date(last + 1).toISOString() : at;
}

// Items stored without a severity read as major.
function majorUnlessSet(items: ReviewItem[]): ReviewItem[] {
  return items.map((item) => (item.severity === undefined ? { ...item, severity: 'major' } : item));
}

function withSeverity<T extends ReviewRecord | GateRecord>(record: T): T {
  return 'items' in record && Array.isArray(record.items) ? { ...record, items: majorUnlessSet(record.items) } : record;
}

const skillCopySchema = z.strictObject({ path: z.string(), sha256: z.string().regex(/^[0-9a-f]{64}$/u), files: z.number().int().min(0) });

async function readOrMissing(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}

const ARCHIVED_NAME = /\.\d{8}T\d{6}Z$/;

function jobJson(text: string, workspace: string, ticket: string): unknown {
  try {
    return JSON.parse(text);
  } catch { // Malformed job.json is reported as job_invalid.
    throw new FactoryError('job_invalid', `job.json of ${workspace}/${ticket} is not valid JSON.`);
  }
}
function validJob(data: unknown, workspace: string, ticket: string): Job {
  const parsed = jobSchema.safeParse(data);
  if (!parsed.success || parsed.data.workspace !== workspace || parsed.data.ticket !== ticket) {
    throw new FactoryError('job_invalid', `job.json of ${workspace}/${ticket} is invalid.`);
  }
  return parsed.data;
}

export class JobStore {
  readonly root: string;
  #beforeChange: ((workspace: string, ticket: string) => Promise<void>) | undefined;

  constructor(stateDir: string) {
    this.root = join(stateDir, 'jobs');
  }

  // Apply a pending continuation before its first job file change that calls #changing.
  // Appending events and archiving bypass the hook.
  setBeforeChange(hook: (workspace: string, ticket: string) => Promise<void>): void {
    this.#beforeChange = hook;
  }

  #changing(workspace: string, ticket: string): Promise<void> {
    return this.#beforeChange?.(workspace, ticket) ?? Promise.resolve();
  }

  // Pass validated workspace and ticket names here. The path join does no validation.
  dir(workspace: string, ticket: string): string {
    return join(this.root, workspace, ticket);
  }

  attachmentsDir(workspace: string, ticket: string): string {
    return join(this.dir(workspace, ticket), 'attachments');
  }

  eventsPath(workspace: string, ticket: string): string {
    return join(this.dir(workspace, ticket), 'events.jsonl');
  }

  async read(workspace: string, ticket: string): Promise<Job | undefined> {
    const text = await readOrMissing(join(this.dir(workspace, ticket), 'job.json'));
    return text === undefined ? undefined : validJob(jobJson(text, workspace, ticket), workspace, ticket);
  }

  // For a matching run (created_at), carry forward omitted pins, decision markers, engine,
  // canary revision and write grant from a readable job.json.
  async write(job: Job): Promise<void> {
    await this.#changing(job.workspace, job.ticket);
    const dir = this.dir(job.workspace, job.ticket);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const complete = job.workflow_superseded !== undefined && job.workflow_decision !== undefined && job.engine !== undefined && job.canary_revision !== undefined && job.workflow_write_grant !== undefined;
    const held = complete ? undefined : await this.read(job.workspace, job.ticket).catch(() => undefined);
    const same = held?.created_at === job.created_at;
    const kept: Job = {
      ...job,
      ...(same && job.workflow_superseded === undefined && held.workflow_superseded !== undefined ? { workflow_superseded: held.workflow_superseded } : {}),
      ...(same && job.workflow_decision === undefined && held.workflow_decision !== undefined ? { workflow_decision: held.workflow_decision } : {}),
      ...(same && job.engine === undefined && held.engine !== undefined ? { engine: held.engine } : {}),
      ...(same && job.canary_revision === undefined && held.canary_revision !== undefined ? { canary_revision: held.canary_revision } : {}),
      ...(same && job.workflow_write_grant === undefined && held.workflow_write_grant !== undefined ? { workflow_write_grant: held.workflow_write_grant } : {}),
    };
    await writeFileAtomic(join(dir, 'job.json'), Buffer.from(`${JSON.stringify(jobSchema.parse(kept), null, 2)}\n`));
  }

  workspaceNames(): Promise<string[]> {
    return this.#entries(this.root);
  }

  // Skip archive names and records whose ticket differs from the directory name.
  async list(): Promise<Job[]> {
    const jobs: Job[] = [];
    for (const workspace of await this.#entries(this.root)) {
      for (const ticket of await this.#entries(join(this.root, workspace))) {
        const text = ARCHIVED_NAME.test(ticket) ? undefined : await readOrMissing(join(this.root, workspace, ticket, 'job.json'));
        if (text === undefined) {
          continue;
        }
        let parsed: { data: unknown } | undefined;
        let ticketInFile: unknown = ticket;
        try {
          parsed = { data: JSON.parse(text) };
          ticketInFile = (parsed.data as { ticket?: unknown }).ticket;
        } catch { // Malformed JSON or null is rejected by validation below.
        }
        if (ticketInFile === ticket) {
          jobs.push(validJob(parsed === undefined ? jobJson(text, workspace, ticket) : parsed.data, workspace, ticket));
        }
      }
    }
    return jobs.sort((a, b) => `${a.workspace}/${a.ticket}`.localeCompare(`${b.workspace}/${b.ticket}`));
  }

  // Reuse supplied current records. Other directories keep their read or validation error.
  // Use the saved ticket to identify archives when the record is valid.
  async listAll(current: readonly Job[] = []): Promise<JobDir[]> {
    const known = new Map(current.map((job) => [`${job.workspace}/${job.ticket}`, job]));
    const dirs: JobDir[] = [];
    for (const workspace of await this.#entries(this.root)) {
      for (const name of await this.#entries(join(this.root, workspace))) {
        const job = known.get(`${workspace}/${name}`);
        const dir: JobDir = { workspace, name, archived: job === undefined && ARCHIVED_NAME.test(name), job };
        dirs.push(dir);
        try {
          if (job !== undefined) {
            continue;
          }
          const text = await readOrMissing(join(this.root, workspace, name, 'job.json'));
          const parsed = text === undefined ? undefined : jobSchema.safeParse(JSON.parse(text));
          if (parsed?.success === true) {
            dir.job = parsed.data;
            dir.archived = parsed.data.ticket !== name;
          } else {
            dir.error = text === undefined ? 'job.json is missing' : 'job.json is invalid';
          }
        } catch (error) {
          dir.error = error instanceof SyntaxError ? 'job.json is not valid JSON' : (error as Error).message;
        }
      }
    }
    return dirs;
  }

  async archive(workspace: string, ticket: string): Promise<string> {
    const stamp = now().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
    const name = `${ticket}.${stamp}`;
    await rename(this.dir(workspace, ticket), join(this.root, workspace, name));
    return name;
  }

  // This copy tracks what the Implementer was last given.
  readTaskCopy(workspace: string, ticket: string): Promise<string | undefined> {
    return readOrMissing(join(this.dir(workspace, ticket), 'task.md'));
  }

  // Written only by syncTask.
  async writeTaskCopy(workspace: string, ticket: string, content: Buffer): Promise<void> {
    await this.#changing(workspace, ticket);
    await writeFileAtomic(join(this.dir(workspace, ticket), 'task.md'), content);
  }

  // Read the saved bytes copied into the worktree so Implementer edits cannot change the review.
  // Use task.md if review-task.md is missing.
  async readReviewTask(workspace: string, ticket: string): Promise<string | undefined> {
    return (await readOrMissing(join(this.dir(workspace, ticket), 'review-task.md'))) ?? this.readTaskCopy(workspace, ticket);
  }

  // Written only by copyTask.
  async writeReviewTask(workspace: string, ticket: string, content: Buffer): Promise<void> {
    await this.#changing(workspace, ticket);
    await writeFileAtomic(join(this.dir(workspace, ticket), 'review-task.md'), content);
  }

  readMrText(workspace: string, ticket: string): Promise<string | undefined> {
    return readOrMissing(join(this.dir(workspace, ticket), 'mr.md'));
  }

  async writeMrText(workspace: string, ticket: string, text: string): Promise<void> {
    await this.#changing(workspace, ticket);
    await writeFileAtomic(join(this.dir(workspace, ticket), 'mr.md'), Buffer.from(text, 'utf8'));
  }

  // Preserve the factory draft when the user edits mr.md. Reset can leave both copies identical.
  readMrFactoryText(workspace: string, ticket: string): Promise<string | undefined> {
    return readOrMissing(join(this.dir(workspace, ticket), 'mr-factory.md'));
  }

  async writeMrFactoryText(workspace: string, ticket: string, text: string): Promise<void> {
    await this.#changing(workspace, ticket);
    await writeFileAtomic(join(this.dir(workspace, ticket), 'mr-factory.md'), Buffer.from(text, 'utf8'));
  }

  // Remove the separate draft after Clean restores the factory's text to mr.md.
  async removeMrFactoryText(workspace: string, ticket: string): Promise<void> {
    await this.#changing(workspace, ticket);
    await rm(join(this.dir(workspace, ticket), 'mr-factory.md'), { force: true });
  }

  async appendEvent(workspace: string, ticket: string, record: EventRecord): Promise<void> {
    await appendFile(this.eventsPath(workspace, ticket), `${JSON.stringify(record)}\n`, { mode: 0o600 });
  }

  // A process that died while it appended leaves a last line without its newline. End it, or the
  // next event joins it and neither can be read.
  // A one-byte tail of a longer log yields a line only for a newline.
  async endTornEvent(workspace: string, ticket: string): Promise<void> {
    const path = this.eventsPath(workspace, ticket);
    if ((await tailLines(path, 1)).length === 0) {
      await appendFile(path, '\n', { mode: 0o600 });
    }
  }

  async writeIteration(workspace: string, ticket: string, iteration: Iteration): Promise<void> {
    await this.#changing(workspace, ticket);
    const dir = join(this.dir(workspace, ticket), 'iterations', String(iteration.meta.iteration).padStart(3, '0'));
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFileAtomic(join(dir, 'patch.diff'), iteration.patch);
    await writeFileAtomic(join(dir, 'meta.json'), Buffer.from(`${JSON.stringify(iteration.meta, null, 2)}\n`));
    // Write the report last because its presence marks a complete iteration.
    await writeFileAtomic(join(dir, 'report.md'), Buffer.from(iteration.report, 'utf8'));
  }

  async readMeta(workspace: string, ticket: string, number: number): Promise<IterationMeta> {
    const dir = join(this.dir(workspace, ticket), 'iterations', String(number).padStart(3, '0'));
    const meta = JSON.parse(await readFile(join(dir, 'meta.json'), 'utf8')) as IterationMeta;
    // Saved file lists can omit scope.
    return meta.files === undefined ? meta : { ...meta, files: meta.files.map((change) => ({ ...change, scope: change.scope ?? 'none' })) };
  }

  iterationDir(workspace: string, ticket: string, number: number): string {
    return join(this.dir(workspace, ticket), 'iterations', String(number).padStart(3, '0'));
  }

  // Holds the tree derived from the iteration's base and Patch.
  treePath(workspace: string, ticket: string, number: number): string {
    return join(this.iterationDir(workspace, ticket, number), 'tree');
  }

  // Store iteration trees here so their objects are never written to the workspace repository.
  // Use workspace objects as alternates.
  objectsDir(workspace: string, ticket: string): string {
    return join(this.dir(workspace, ticket), 'objects');
  }

  async writeReview(workspace: string, ticket: string, number: number, review: ReviewRecord): Promise<void> {
    await this.#changing(workspace, ticket);
    await writeFileAtomic(join(this.iterationDir(workspace, ticket, number), 'review.json'), Buffer.from(`${JSON.stringify(review, null, 2)}\n`));
  }

  // Remove the failed record so a retried review shows as running.
  async removeReview(workspace: string, ticket: string, number: number): Promise<void> {
    await this.#changing(workspace, ticket);
    const dir = join(this.dir(workspace, ticket), 'iterations', String(number).padStart(3, '0'));
    await rm(join(dir, 'review.json'), { force: true });
  }

  async readReview(workspace: string, ticket: string, number: number): Promise<ReviewRecord | undefined> {
    const text = await readOrMissing(join(this.iterationDir(workspace, ticket, number), 'review.json'));
    return text === undefined ? undefined : withSeverity(JSON.parse(text) as ReviewRecord);
  }

  async writeGate(workspace: string, ticket: string, number: number, gate: GateRecord): Promise<void> {
    await this.#changing(workspace, ticket);
    await writeFileAtomic(join(this.iterationDir(workspace, ticket, number), 'gate.json'), Buffer.from(`${JSON.stringify(gate, null, 2)}\n`));
  }

  // Clear the saved outcome before rerunning a stopped gate.
  async removeGate(workspace: string, ticket: string, number: number): Promise<void> {
    await this.#changing(workspace, ticket);
    await rm(join(this.iterationDir(workspace, ticket, number), 'gate.json'), { force: true });
  }

  // A missing ledger reads as an empty list.
  async readLedger(workspace: string, ticket: string): Promise<LedgerEntry[]> {
    const text = await readOrMissing(join(this.dir(workspace, ticket), 'ledger.json'));
    if (text === undefined) {
      return [];
    }
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch { // Malformed ledger JSON is reported as ledger_invalid.
      throw new FactoryError('ledger_invalid', `ledger.json of ${workspace}/${ticket} is not valid JSON.`);
    }
    const parsed = ledgerSchema.safeParse(data);
    if (!parsed.success) {
      throw new FactoryError('ledger_invalid', `ledger.json of ${workspace}/${ticket} is invalid.`);
    }
    return parsed.data;
  }

  // Writing iterations/NNN/fix.md commits the Fix and its staged fix-ledger.json.
  // Legacy Fix files use legacy-fixes/KKK-fix-N.md.
  async writeFix(workspace: string, ticket: string, address: FixAddress, text: string): Promise<void> {
    await this.#changing(workspace, ticket);
    await writeJobFile(this.dir(workspace, ticket), fixPath(address), Buffer.from(text, 'utf8'));
  }

  // Pass a run's created_at to read from that run, including an archived run.
  async readFix(workspace: string, ticket: string, address: FixAddress, run?: string): Promise<string | undefined> {
    const name = run === undefined ? ticket : (await this.listAll()).find((dir) => dir.workspace === workspace && dir.job?.ticket === ticket && dir.job.created_at === run && (dir.archived || dir.name === ticket))?.name;
    return name === undefined ? undefined : readJobFile(this.dir(workspace, name), fixPath(address));
  }

  // Stage the Fix inputs before publishing fix.md.
  async writeFixLedger(workspace: string, ticket: string, n: number, stage: FixStage): Promise<void> {
    await this.#changing(workspace, ticket);
    await writeJobFile(this.dir(workspace, ticket), fixLedgerPath(n), Buffer.from(`${JSON.stringify(fixStageSchema.parse(stage), null, 2)}\n`));
  }

  async readFixLedger(workspace: string, ticket: string, n: number): Promise<FixStage | undefined> {
    return parseJobJson(await readJobFile(this.dir(workspace, ticket), fixLedgerPath(n)), fixStageSchema, `${fixLedgerPath(n)} of ${workspace}/${ticket}`);
  }

  // The index captures the Task's Fix sections at the first saved append.
  async writeLegacyFixIndex(workspace: string, ticket: string, index: LegacyFixIndex): Promise<void> {
    await this.#changing(workspace, ticket);
    await writeJobFile(this.dir(workspace, ticket), LEGACY_INDEX_PATH, Buffer.from(`${JSON.stringify(legacyFixIndexSchema.parse(index), null, 2)}\n`));
  }

  async readLegacyFixIndex(workspace: string, ticket: string): Promise<LegacyFixIndex | undefined> {
    return parseJobJson(await readJobFile(this.dir(workspace, ticket), LEGACY_INDEX_PATH), legacyFixIndexSchema, `${LEGACY_INDEX_PATH} of ${workspace}/${ticket}`);
  }

  // Hold the job lock while writing the ledger.
  async writeLedger(workspace: string, ticket: string, ledger: LedgerEntry[]): Promise<void> {
    await this.#changing(workspace, ticket);
    await writeFileAtomic(join(this.dir(workspace, ticket), 'ledger.json'), Buffer.from(`${JSON.stringify(ledgerSchema.parse(ledger), null, 2)}\n`));
  }

  async writeSimplify(workspace: string, ticket: string, number: number, record: SimplifyRecord): Promise<void> {
    await this.#changing(workspace, ticket);
    await writeFileAtomic(join(this.iterationDir(workspace, ticket, number), 'simplify.json'), Buffer.from(`${JSON.stringify(record, null, 2)}\n`));
  }

  async readSimplify(workspace: string, ticket: string, number: number): Promise<SimplifyRecord | undefined> {
    const text = await readOrMissing(join(this.iterationDir(workspace, ticket, number), 'simplify.json'));
    return text === undefined ? undefined : (JSON.parse(text) as SimplifyRecord);
  }

  async writeLastReview(workspace: string, ticket: string, number: number, record: LastReviewRecord): Promise<void> {
    await this.#changing(workspace, ticket);
    await writeFileAtomic(join(this.iterationDir(workspace, ticket, number), 'last-review.json'), Buffer.from(`${JSON.stringify(record, null, 2)}\n`));
  }

  async readLastReview(workspace: string, ticket: string, number: number): Promise<LastReviewRecord | undefined> {
    const text = await readOrMissing(join(this.iterationDir(workspace, ticket, number), 'last-review.json'));
    return text === undefined ? undefined : (JSON.parse(text) as LastReviewRecord);
  }

  lastReviewSkillDir(workspace: string, ticket: string): string {
    return join(this.dir(workspace, ticket), 'last-review-skill');
  }

  async readLastReviewSkill(workspace: string, ticket: string): Promise<SkillCopy | undefined> {
    const text = await readOrMissing(join(this.dir(workspace, ticket), 'last-review-skill.json'));
    let value: unknown;
    try {
      value = text === undefined ? undefined : JSON.parse(text);
    } catch { // Invalid JSON reads as missing so the skill is copied again.
      return undefined;
    }
    const parsed = skillCopySchema.safeParse(value);
    return parsed.success ? parsed.data : undefined;
  }

  async writeLastReviewSkill(workspace: string, ticket: string, copy: SkillCopy): Promise<void> {
    await writeFileAtomic(join(this.dir(workspace, ticket), 'last-review-skill.json'), Buffer.from(`${JSON.stringify(copy, null, 2)}\n`));
  }

  async writeGateOverride(workspace: string, ticket: string, number: number, override: GateOverride): Promise<void> {
    await this.#changing(workspace, ticket);
    await writeFileAtomic(join(this.iterationDir(workspace, ticket, number), 'gate-override.json'), Buffer.from(`${JSON.stringify(override, null, 2)}\n`));
  }

  async readGateOverride(workspace: string, ticket: string, number: number): Promise<GateOverride | undefined> {
    const text = await readOrMissing(join(this.iterationDir(workspace, ticket, number), 'gate-override.json'));
    if (text === undefined) {
      return undefined;
    }
    const override = JSON.parse(text) as GateOverride;
    return Array.isArray(override.unapplied) ? { ...override, unapplied: majorUnlessSet(override.unapplied) } : override;
  }

  // An invalid record raises gate_level_invalid.
  async readGateLevel(workspace: string, ticket: string, number: number): Promise<GateLevelRecord | undefined> {
    const text = await readOrMissing(join(this.iterationDir(workspace, ticket, number), 'gate-level.json'));
    if (text === undefined) {
      return undefined;
    }
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch { // Malformed gate level JSON is reported as gate_level_invalid.
      throw new FactoryError('gate_level_invalid', `gate-level.json of ${workspace}/${ticket} iteration ${number} is not valid JSON.`);
    }
    const parsed = gateLevelSchema.safeParse(data);
    if (!parsed.success) {
      throw new FactoryError('gate_level_invalid', `gate-level.json of ${workspace}/${ticket} iteration ${number} is invalid.`);
    }
    return parsed.data;
  }

  async writeGateLevel(workspace: string, ticket: string, number: number, record: GateLevelRecord): Promise<void> {
    await this.#changing(workspace, ticket);
    await writeFileAtomic(join(this.iterationDir(workspace, ticket, number), 'gate-level.json'), Buffer.from(`${JSON.stringify(gateLevelSchema.parse(record), null, 2)}\n`));
  }

  // Retry and Accept replace the record for the same iteration and kind.
  async writeTests(workspace: string, ticket: string, number: number, record: TestsRecord, kind: 'tests' | 'e2e' = 'tests'): Promise<void> {
    await this.#changing(workspace, ticket);
    await writeFileAtomic(join(this.dir(workspace, ticket), `${kind}-${number}.json`), Buffer.from(`${JSON.stringify(record, null, 2)}\n`));
  }

  async readTests<T extends TestsRecord = TestsRecord>(workspace: string, ticket: string, number: number, kind: 'tests' | 'e2e' = 'tests'): Promise<T | undefined> {
    const text = await readOrMissing(join(this.dir(workspace, ticket), `${kind}-${number}.json`));
    return text === undefined ? undefined : (JSON.parse(text) as T);
  }

  // Count failures toward the Tests Fix or E2E Fix limit. An unreadable record counts as failed.
  // Malformed JSON throws.
  async failedTests(workspace: string, ticket: string, kind: 'tests' | 'e2e' = 'tests'): Promise<number> {
    let names: string[];
    try {
      names = (await readdir(this.dir(workspace, ticket))).filter((name) => new RegExp(`^${kind}-\\d+\\.json$`).test(name));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return 0;
      }
      throw error;
    }
    let failed = 0;
    for (const name of names) {
      const outcome = await readFile(join(this.dir(workspace, ticket), name), 'utf8').then((text) => (JSON.parse(text) as { outcome?: unknown }).outcome, () => 'failed');
      if (outcome === 'failed') {
        failed += 1;
      }
    }
    return failed;
  }

  async readGate(workspace: string, ticket: string, number: number): Promise<GateRecord | undefined> {
    const text = await readOrMissing(join(this.iterationDir(workspace, ticket, number), 'gate.json'));
    return text === undefined ? undefined : withSeverity(JSON.parse(text) as GateRecord);
  }

  async readIteration(workspace: string, ticket: string, number: number): Promise<{ report: string; patch: Buffer }> {
    const dir = join(this.dir(workspace, ticket), 'iterations', String(number).padStart(3, '0'));
    return { report: await readFile(join(dir, 'report.md'), 'utf8'), patch: await readFile(join(dir, 'patch.diff')) };
  }

  async #entries(dir: string): Promise<string[]> {
    try {
      return (await readdir(dir, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return [];
      }
      throw error;
    }
  }
}
