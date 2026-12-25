// The stops of a job and the actions it offers: one table, read by the Execution (which
// stop sf accept, sf retry and sf settle take on), the explanation's answers (explain.ts), the
// stats (stats.ts) and the dashboard's payloads (dashboard.ts), whose page renders what it
// receives and decides no rule of its own. A row per canonical stop code: its kind (a decision
// the user makes, or an error), the codes that share it (aliases), its group, whether the user
// settles ledger entries there, whether the user settles its offered findings in one batch, and its actions in order, each shown only while its precondition
// holds. job.error.code stays a string on disk: canonicalStop resolves it, and an unknown code is
// `other`. Pure: the caller reads the facts (the ledger, the last review and gate, the Git host).
import { FactoryError } from './errors.js';
import { claudeReviews, type GateRecord, type Job, type JobState, PAUSABLE_STATES, RESTARTABLE_STATES, RESUMABLE_STATES, type ReviewRecord, statesWith, TERMINAL_STATES } from './jobs.js';
import type { Decision, LedgerEntry } from './ledger.js';
import { QUICK_FIX_STATES } from './quick-fix.js';
import { actedVerdict, type ReviewItem } from './review.js';
import { usageLimit } from './usage-limit.js';

export type StopKind = 'decision' | 'error';
// gate: the Codex gate stopped (sf accept overrides it); ledger: the ledger did; limit: the Fix
// round limit; simplify: the simplification pass's offer; tests: the workspace's tests, of its test
// command and its e2e command.
export type StopGroup = 'gate' | 'ledger' | 'limit' | 'simplify' | 'tests';
// The actions whose availability is given, every one the page may ask: the job's commands (most
// of them POST api/jobs/<ws>/<ticket>/<action>; simplify only sf simplify), plus goon (Tell it to
// go on: say "Go on.") and review-mr (opens the Merge request screen; no command, never in a stop row).
export const ACTION_IDS = [
  'approve', 'abort', 'say', 'quickfix', 'goon', 'review', 'retry', 'accept', 'settle', 'simplify', 'archive', 'mr-create', 'mr-merge', 'mr-status',
  'pause', 'resume', 'restart', 'handover', 'takeback', 'handed-done', 'merged-archive', 'mr-save', 'mr-reset', 'review-mr',
] as const;
export type ActionId = (typeof ACTION_IDS)[number];
// When a stop's action is shown: always; clean_review: Accept applies (acceptable); retryable and
// not_retryable: Retry applies, or does not (retryable).
export type Precondition = 'always' | 'clean_review' | 'retryable' | 'not_retryable';

export interface StopAction {
  id: Exclude<ActionId, 'review-mr'>;
  label: string;
  precondition: Precondition;
}

export interface StopRow {
  kind: StopKind;
  aliases: readonly string[];
  group: StopGroup | null;
  // The user settles the stop's ledger entries (Accept risk, Must fix); resumes: once none is left
  // to settle the job goes on by itself. A churn stop's settlement is only recorded.
  settle: { resumes: boolean } | null;
  // The user settles the stop's offered findings in one batch (src/stop-findings.ts): the ticked
  // ones go to the Implementer as one Fix, the others become accepted risks.
  fix: boolean;
  actions: readonly StopAction[];
}

const action = (id: StopAction['id'], label: string, precondition: Precondition = 'always'): StopAction => ({ id, label, precondition });
const SEND = action('say', 'Send');
const GO_ON = action('goon', 'Tell it to go on');
const ABORT = action('abort', 'Abort…');
const RESTART = action('restart', 'Restart…');
const ACCEPT = action('accept', 'Accept and prepare MR', 'clean_review');
const RETRY = action('retry', 'Retry', 'retryable');
// The buttons of a ledger entry to settle (sf settle <id> accept|fix): the page's SETTLE_LABELS
// (web/stop-words.ts) has the same words, and the explanation's answers name them.
export const SETTLE_LABELS: Readonly<Record<Decision, string>> = { accept: 'Accept risk', fix: 'Must fix' };

const row = (kind: StopKind, actions: StopAction[], extra: Partial<Omit<StopRow, 'kind' | 'actions'>> = {}): StopRow => ({
  kind, aliases: [], group: null, settle: null, fix: false, actions, ...extra,
});
// A row whose offered findings the user settles in one batch.
const FIX = { fix: true } as const;

// The rows, in the order the derived lists keep (the accept codes as sf accept names them, the
// Retry rows as sf retry does). The
// dashboard's STOPS (web/stop-words.ts) has the words of each row, under the same keys.
export const STOPS = {
  // A workflow decision request waits (src/execution/workflow-decisions.ts): it is answered with sf
  // decision resolve, so the row offers Abort alone (checkNoPendingDecision refuses every other
  // mutation of the job but Reset).
  decision_requested: row('decision', [ABORT]),
  escalated: row('decision', [SEND, ABORT], { settle: { resumes: true }, ...FIX }),
  gate_rounds: row('decision', [ACCEPT, GO_ON, SEND, ABORT], { group: 'gate', ...FIX }),
  gate_budget: row('decision', [ACCEPT, GO_ON, SEND, ABORT], { group: 'gate', ...FIX }),
  gate_failed: row('error', [ACCEPT, GO_ON, ABORT], { group: 'gate' }),
  review_churn: row('decision', [ACCEPT, SEND, ABORT], { group: 'ledger', settle: { resumes: false } }),
  review_disputed: row('decision', [ACCEPT, SEND, ABORT], { group: 'ledger', settle: { resumes: true }, ...FIX }),
  iteration_limit: row('decision', [ACCEPT, GO_ON, SEND, RESTART, ABORT], { group: 'limit', ...FIX }),
  simplify_offered: row('decision', [action('simplify', 'Simplify'), action('accept', 'Skip'), SEND, ABORT], { group: 'simplify' }),
  tests_failed: row('decision', [ACCEPT, SEND, ABORT], { group: 'tests' }),
  e2e_failed: row('decision', [ACCEPT, SEND, ABORT], { group: 'tests' }),
  fetch_failed: row('error', [RETRY, action('goon', 'Tell it to go on', 'not_retryable'), ABORT]),
  mr_serve_restarted: row('error', [RETRY, GO_ON, ABORT], { aliases: ['mr_interrupted'] }),
  // last_review_failed: the last review failed twice before the commit; its Retry runs it again. An
  // alias, not a row: it shows mr_failed's words of the page's STOPS (web/stop-words.ts).
  // dashboard_screenshots_missing: a dashboard change's capture gave no complete, readable set
  // (src/dashboard-screenshots.ts); its message says why, and Retry captures again.
  mr_failed: row('error', [RETRY, GO_ON, ABORT], { aliases: ['mr_commit_failed', 'mr_rebase_failed', 'last_review_failed', 'dashboard_screenshots_missing'] }),
  // The guard's stops of MR preparation: sf retry runs new MR text turns, or the check
  // again after a fix of guard-terms.txt or auth.env.
  guard_hit: row('error', [RETRY, SEND, ABORT], { aliases: ['guard_terms_invalid', 'guard_failed'] }),
  tests_unavailable: row('error', [RETRY, ACCEPT, SEND, ABORT], { group: 'tests' }),
  e2e_unavailable: row('error', [RETRY, ACCEPT, SEND, ABORT], { group: 'tests' }),
  // MR preparation of a part whose ticket it builds on has no prepared commit (src/builds-on.ts):
  // sf retry once that ticket is ready again.
  builds_on_not_ready: row('error', [RETRY, GO_ON, ABORT]),
  max_turns: row('decision', [GO_ON, ABORT]),
  review_failed: row('error', [action('review', 'Retry review'), SEND, ABORT]),
  serve_restarted: row('error', [GO_ON, RESTART, ABORT]),
  // session_failed with the usage-limit message (canonicalStop).
  usage_limit: row('error', [GO_ON, ABORT]),
  session_failed: row('error', [GO_ON, RESTART, ABORT], { aliases: ['turn_failed', 'permission_mode_mismatch'] }),
  sandbox_unavailable: row('error', [GO_ON, ABORT]),
  // A workflow agent's provider login failed (src/execution/agent-holds.ts): the host signs in again,
  // and Go on runs the held step again; no decision request.
  workflow_auth_refresh_required: row('error', [GO_ON, ABORT]),
  // A skill pinned to a workflow job is missing or corrupt (src/execution/workflow-skill-launch.ts):
  // no Go on, no Retry (every routed command is refused); Restart takes the current selection.
  skill_unavailable: row('error', [RESTART, ABORT]),
  // The job's workflow asks for a step or a setting that the engine cannot run
  // (src/execution/workflow-dispatch-steps.ts, its #route and #follow): the job keeps the workflow it
  // started with, so a message or a Retry meets the same stop; Restart takes the corrected file.
  workflow_route_unsupported: row('error', [RESTART, ABORT], { aliases: ['workflow_setting_unsupported'] }),
  // A guarded workflow command or builtin (src/execution/workflow-command-launch.ts,
  // workflow-builtin-guards.ts) that could not start, changed a protected file, could not be executed
  // or lacked its capability: Retry runs the held step again, fresh (workflow-guarded-retry.ts), never
  // the classic MR preparation's Retry. workflow_sandbox_unavailable is sandbox_unavailable with the
  // command sandbox's message (canonicalStop), never stored.
  workflow_sandbox_unavailable: row('error', [RETRY, ABORT]),
  sandbox_integrity_changed: row('error', [RETRY, ABORT]),
  command_unavailable: row('error', [RETRY, ABORT]),
  builtin_unavailable: row('error', [RETRY, ABORT]),
  // A workflow hook failed (src/execution/workflow-hooks.ts): the run's durable stop. Restart runs the
  // ticket again on a new run (after the hook configuration is checked), Abort ends it; no message,
  // Go on, Retry or Accept (src/execution/workflow-hook-holds.ts refuses them).
  hook_failed: row('error', [RESTART, ABORT]),
  // The delivery has no passing design proof of its exact tree: the review has findings or gave no
  // usable proof, or the commit is not the proved one (src/execution/workflow-design-proof.ts, which
  // refuses every other command). A proof belongs to one run's iteration, so only a new run goes on.
  design_proof_required: row('error', [RESTART, ABORT]),
  publish_failed: row('error', [GO_ON, ABORT]),
  mr_conflict: row('error', [action('say', 'Tell it how'), ABORT]),
  // A Bash call of the Implementer hung again after the factory sent the turn's instruction once more (src/tool-stall.ts).
  tool_stalled: row('error', [action('say', 'Tell it how'), GO_ON, ABORT]),
  // The Implementer changed nothing and its Report asks something (question-stop.ts).
  implementer_question: row('decision', [SEND, ABORT]),
  mr_text_missing: row('error', [SEND, ABORT], { aliases: ['mr_text_invalid'] }),
  mr_empty: row('error', [SEND, ABORT]),
  unreviewed_change: row('decision', [SEND, ABORT]),
  worktree_remove_failed: row('error', [GO_ON, ABORT]),
  mr_push_failed: row('error', [action('approve', 'Push again'), ABORT]),
  // Renaming the branch is on the Merge request screen.
  mr_push_protected: row('error', [ABORT]),
  // Any other code.
  other: row('error', [SEND, ABORT]),
} satisfies Record<string, StopRow>;

export type StopCode = keyof typeof STOPS;
export const STOP_CODES = Object.keys(STOPS) as StopCode[];
const rowOf = (code: StopCode): StopRow => STOPS[code];

const ALIASES: ReadonlyMap<string, StopCode> = new Map(STOP_CODES.flatMap((code) => rowOf(code).aliases.map((alias) => [alias, code] as const)));

// The message of a guarded workflow command's sandbox refusal (sandbox_unavailable), and of a
// builtin's capability refusal (builtin_unavailable).
export const WORKFLOW_COMMAND_SANDBOX_STOP = 'The workflow command sandbox could not start.';
export const WORKFLOW_BUILTIN_STOP = 'The workflow builtin lacks the required capability.';
export const BUILTIN_UNAVAILABLE = 'builtin_unavailable';

// The rows whose Retry is the guarded workflow Retry (src/execution/workflow-guarded-retry.ts): sf
// retry's MR preparation never takes them (src/execution/errors.ts's MR_RETRY_CODES).
export const GUARDED_RETRY_STOPS: readonly string[] = ['workflow_sandbox_unavailable', 'sandbox_integrity_changed', 'command_unavailable', 'builtin_unavailable'];

// The row of a stored code: an alias resolves to its row; session_failed with the Claude usage
// limit's message (usage-limit.ts, its first line) is usage_limit; sandbox_unavailable with the
// workflow command sandbox's message is workflow_sandbox_unavailable (a workflow agent's keeps its
// own row); an unknown code is other.
export function canonicalStop(code: string | null | undefined, message: string | null | undefined, now: Date): StopCode {
  if (code === 'session_failed' && usageLimit(message ?? '', now, 'claude') !== undefined) {
    return 'usage_limit';
  }
  if (code === 'sandbox_unavailable' && message === WORKFLOW_COMMAND_SANDBOX_STOP) {
    return 'workflow_sandbox_unavailable';
  }
  if (typeof code !== 'string') {
    return 'other';
  }
  return Object.hasOwn(STOPS, code) ? (code as StopCode) : (ALIASES.get(code) ?? 'other');
}

// The holds of a rebase conflict's resolution at a workflow run's Commit (src/execution/workflow-commit-conflict.ts):
// its turn's sandbox refusal, its failed sign-in, and the recovery stop of a conflict record left behind. Each is
// told by its persisted words, which end with CONFLICT_HOLD_TAIL, so it stays one after the record's cleanup:
// only Restart and Abort go on (src/turn-admission.ts refuses Go on, Say and Retry with CONFLICT_HOLD_REFUSAL).
export const CONFLICT_HOLD_TAIL = 'Restart or Abort the job.';
export const CONFLICT_HOLD_REFUSAL = 'Conflict resolution is stopped. Restart or Abort the job.';
const CONFLICT_HOLD_CODES: readonly string[] = ['sandbox_unavailable', 'workflow_auth_refresh_required', 'workflow_recovery_invalid'];
export const conflictHoldMessage = (words: string): string => `${words} ${CONFLICT_HOLD_TAIL}`;
export const conflictHold = (job: Pick<Job, 'state' | 'error'>): boolean =>
  job.state === 'needs_human' && CONFLICT_HOLD_CODES.includes(job.error?.code ?? '') && (job.error?.message ?? '').endsWith(` ${CONFLICT_HOLD_TAIL}`);

// The hold of a delivery without its design proof: only Restart and Abort go on, a prepared commit or not.
export const DESIGN_HOLD_REFUSAL = 'Delivery needs a passing design proof. Restart or Abort the job.';
export const designHold = (job: Pick<Job, 'state' | 'error'>): boolean => job.state === 'needs_human' && job.error?.code === 'design_proof_required';
const DESIGN_HOLD_OFF: readonly ActionId[] = ['say', 'goon', 'retry', 'accept', 'approve', 'mr-create'];

// The stop of a job a workflow decision request holds (src/execution/workflow-decisions.ts publishes it).
export const DECISION_REQUESTED = 'decision_requested';

// The message of a waiting workflow decision (decision_requested).
export const pendingDecisionMessage = (job: Pick<Job, 'workspace' | 'ticket'>): string => `A decision is pending: sf decision list ${job.workspace} ${job.ticket}`;

// Refuses (invalid_state) a job's mutation while a workflow decision of its current run is pending:
// pending, the run's unfinished decision requests (staged holds among them; the caller reads them
// from the checkpoint), or the job published at decision_requested. Core.lockedJob, the lock's job-scoped entry,
// calls it before any action check, enqueue or effect; the answer (sf decision resolve), Abort and
// Reset do not pass it.
export function checkNoPendingDecision(job: Pick<Job, 'workspace' | 'ticket' | 'state' | 'error'>, pending: number): void {
  if (pending > 0 || (job.state === 'needs_human' && job.error?.code === DECISION_REQUESTED)) {
    throw new FactoryError('invalid_state', pendingDecisionMessage(job));
  }
}

// The canonical codes of a group's rows.
export function codesWith(group: StopGroup): StopCode[] {
  return STOP_CODES.filter((code) => rowOf(code).group === group);
}

// The canonical codes of the rows the user settles in, by whether the settlement resumes the job.
export function settleCodes(filter: { resumes: boolean }): StopCode[] {
  return STOP_CODES.filter((code) => rowOf(code).settle?.resumes === filter.resumes);
}

// The canonical codes of the rows whose offered findings the user settles in one batch.
export function fixCodes(): StopCode[] {
  return STOP_CODES.filter((code) => rowOf(code).fix);
}

// Whether the job waits at a stop that takes a settlement: a legacy one of one ledger entry (a row
// the user settles in) or a batch (a row whose findings the user settles in one batch).
export function settles(job: Job, now: Date, batch: boolean): boolean {
  const row = stopRowOf(job, now)?.row;
  return row !== undefined && (batch ? row.fix : row.settle !== null);
}

// The canonical codes of the rows that offer an action.
export function codesWithAction(id: StopAction['id']): StopCode[] {
  return STOP_CODES.filter((code) => rowOf(code).actions.some((candidate) => candidate.id === id));
}

// The stored codes of the rows that offer an action: each row's code, then its aliases.
export function storedCodesWithAction(id: StopAction['id']): string[] {
  return codesWithAction(id).flatMap((code) => [code, ...rowOf(code).aliases]);
}

// ---------- The rules of a job's actions ----------

// A review record without the items the ledger dropped, compared as written.
export function withoutDropped(record: { items: ReviewItem[]; dropped?: ReviewItem[] }): { items: ReviewItem[] } {
  const dropped = new Set((record.dropped ?? []).map((item) => JSON.stringify(item)));
  return { items: record.items.filter((item) => !dropped.has(JSON.stringify(item))) };
}

// Whether the merge request actions are on for the job's workspace: its Git host, or why not.
export interface MrHost {
  host: string | null;
  reason: string | null;
}

// What the rules read besides the job: the ledger, the Claude review and the gate of the last
// iteration (read only for a needs_human job), the workspace's Git host and its hand-over setting
// (handsOver).
export interface JobFacts {
  ledger: LedgerEntry[];
  review: ReviewRecord | undefined;
  gate?: GateRecord | undefined;
  mrHost?: MrHost | null;
  // Whether the job's workspace hands a job ready for review over to its checkout (its handoff in
  // workspaces.json, else SF_HANDOFF, is checkout); absent, it does not.
  handsOver?: boolean;
  // The engine the job's run is on (src/execution/workflow-dispatch.ts's runEngine); absent: classic.
  engine?: 'classic' | 'workflow';
  // Whether the automatic landing owns the job's ticket (execution/auto-land.ts ticketLandingOwner):
  // owned, unresolved while a landing record cannot be read, null or absent when free.
  landing?: 'owned' | 'unresolved' | null;
}

// Why Archive and Merged — archive are fenced while the automatic landing owns the ticket, or ''
// (the actions' own checkLandingFence refuses them again).
export function landingFence(landing: JobFacts['landing']): string {
  return landing === 'unresolved' ? 'a record of the automatic landing cannot be read, so whether it owns this ticket is not known.'
    : landing === 'owned' ? 'the automatic landing owns this ticket; wait for it to finish.' : '';
}

// The rows of a check that could not run: on the workflow engine an Accept counts only over a proved
// failure, so these rows offer no Accept there (sf accept refuses it with invalid_state); Retry,
// Send, Abort, a quick fix (which pins the run to classic) or the workspace's rollback remain.
export const UNAVAILABLE_CHECKS: readonly StopCode[] = ['tests_unavailable', 'e2e_unavailable'];

// A row's actions as the job's engine offers them: without Accept on a workflow job's unavailable check.
export function engineActions(code: StopCode, actions: readonly StopAction[], engine: JobFacts['engine']): readonly StopAction[] {
  return engine === 'workflow' && UNAVAILABLE_CHECKS.includes(code) ? actions.filter((candidate) => candidate.id !== 'accept') : actions;
}

export const NO_FACTS: JobFacts = { ledger: [], review: undefined, gate: undefined, mrHost: null };

// An action as the job page shows it, in order; primary: the first one, unless it is dangerous.
export interface ShownAction {
  action: ActionId;
  label: string;
  primary: boolean;
  danger: boolean;
}

export interface JobActions {
  actions: ShownAction[];
  // Every action's availability: '' when it applies to the job now, else why not, in one line.
  availability: Record<ActionId, string>;
}

// The states that take a message (sf say), and the hand-over's actions with the state each takes.
const SAY_STATES: readonly string[] = statesWith('sayable');
const HANDOVER_STATES: Readonly<Partial<Record<ActionId, string>>> = {
  handover: 'ready_for_human_review', 'handed-done': 'handed_over', takeback: 'handed_over',
};
// Pause, Resume and Restart: a job parked on a usage limit (waiting_limit) is
// resumed (Resume now) and restarted like a paused one.
const RESUME_STATES: readonly string[] = RESUMABLE_STATES;

// The stop row of a needs_human job; null in any other state.
function stopRowOf(job: Job, now: Date): { code: StopCode; row: StopRow } | null {
  if (job.state !== 'needs_human') {
    return null;
  }
  const code = canonicalStop(job.error?.code, job.error?.message, now);
  return { code, row: rowOf(code) };
}

// A Claude review the factory acts on as clean: a verdict without a blocker or major item, the
// items the ledger dropped aside.
const actedClean = (review: ReviewRecord | undefined): boolean => review !== undefined && 'verdict' in review && actedVerdict(withoutDropped(review)) === 'clean';

// Accept applies on a row with an Accept (sf accept checks it again): at the Fix round limit
// whatever the last verdict, without the Claude review (the gate is the review), else
// with a clean Claude review of the last iteration.
function acceptable(job: Job, facts: JobFacts, now: Date): boolean {
  const stop = stopRowOf(job, now);
  if (stop === null || !engineActions(stop.code, stop.row.actions, facts.engine).some((candidate) => candidate.id === 'accept')) {
    return false;
  }
  return stop.row.group === 'limit' || !claudeReviews(job) || actedClean(facts.review);
}

// Retry applies: a stop whose row has Retry, never after a conflict turn, whose resolution
// no reviewer saw.
function retryable(job: Job, now: Date): boolean {
  const stop = stopRowOf(job, now);
  return stop !== null && stop.row.actions.some((candidate) => candidate.id === 'retry') && job.mr_conflict_turn !== true && !conflictHold(job);
}

function holds(precondition: Precondition, job: Job, facts: JobFacts, now: Date): boolean {
  switch (precondition) {
    case 'always':
      return true;
    case 'clean_review':
      return acceptable(job, facts, now);
    case 'retryable':
      return retryable(job, now);
    case 'not_retryable':
      return !retryable(job, now);
  }
}

// The job can be pushed: the branch prepared at Clean is ready, or its push failed and approve
// tries again. The merge request on the Git host: Create merge request applies to a
// branch ready to approve (push, then open) and to a pushed one without an open or merged one;
// Merge to an open one.
const canApprove = (job: Job): boolean => job.state === 'ready_for_human_review' || job.state === 'handed_over' || (job.state === 'needs_human' && typeof job.prepared_commit === 'string');
const hasMr = (job: Job): boolean => job.mr !== null && typeof job.mr === 'object';
// The states in which Refresh MR status looks a job without a record up by its branch: the user may
// have pushed it and opened its merge request by hand.
export const MR_LOOKUP_STATES: readonly JobState[] = ['handed_over', 'ready_for_human_review', 'pushed'];
const canReadMr = (job: Job): boolean => hasMr(job) || MR_LOOKUP_STATES.includes(job.state);
const canCreateMr = (job: Job): boolean => canApprove(job) || (job.state === 'pushed' && !(hasMr(job) && job.mr!.state !== 'closed'));
const canMerge = (job: Job): boolean => job.state === 'pushed' && hasMr(job) && job.mr!.state === 'open';
// Why the merge request actions are off for the job's workspace, or ''.
const mrOff = (host: MrHost | null | undefined): string => (host === null || host === undefined || typeof host !== 'object' ? 'the Git host is not known yet.'
  : typeof host.reason === 'string' && host.reason !== '' ? `${host.reason}.` : '');
// A job paused or parked on a usage limit during the Implementer's turn: its
// Resume takes the message.
const pausedTurn = (job: Job): boolean => RESUME_STATES.includes(job.state) && job.paused?.from === 'working';

const SETTLE_REASON = `only while a stop waits for you to settle findings (${STOP_CODES.filter((code) => rowOf(code).settle !== null || rowOf(code).fix).join(', ')}).`;

// Why a job at work on the workflow engine takes no message, by state: a message there has no route
// on the workflow, and the page offers none that would move the run to the classic engine (ADR 0006).
const WORKFLOW_SAY_OFF: Readonly<Partial<Record<JobState, string>>> = {
  awaiting_review: 'the reviewers are at work; send the message when the reviews end.',
};
const WORKING_GOON_REASON = 'the agent is already working.';
const workflowSayOff = (job: Job, facts: JobFacts): string => (facts.engine === 'workflow' ? WORKFLOW_SAY_OFF[job.state] ?? '' : '');

// Why an action is unavailable for the job, or ''. The factory's own guards decide again.
function availabilityOf(id: ActionId, job: Job, facts: JobFacts, now: Date): string {
  const terminal = (TERMINAL_STATES as readonly string[]).includes(job.state);
  const sayOff = id === 'say' || id === 'goon' ? workflowSayOff(job, facts) : '';
  if (sayOff !== '') {
    return sayOff;
  }
  // In working a message goes into the turn that runs, but "Go on." (goon) is refused.
  if (id === 'goon' && job.state === 'working' && facts.engine === 'workflow') {
    return WORKING_GOON_REASON;
  }
  if ((id === 'say' || id === 'goon' || id === 'retry') && conflictHold(job)) {
    return CONFLICT_HOLD_REFUSAL;
  }
  if (DESIGN_HOLD_OFF.includes(id) && designHold(job)) {
    return DESIGN_HOLD_REFUSAL;
  }
  switch (id) {
    case 'review-mr':
      return job.state === 'ready_for_human_review' ? '' : 'no MR text yet: written at Clean.';
    case 'approve':
      if (canApprove(job)) {
        return '';
      }
      if (job.state === 'needs_human') {
        return 'approve pushes a branch prepared at Clean; this job has none yet.';
      }
      if (job.state === 'preparing_mr') {
        return 'the branch is being prepared.';
      }
      if (job.state === 'awaiting_review') {
        return 'the reviewers have not reached Clean yet.';
      }
      return `not available while the job is ${job.state}.`;
    case 'abort':
      return terminal ? `the job is already ${job.state}.` : '';
    case 'archive':
      return terminal ? landingFence(facts.landing) : 'only a finished job is archived.';
    case 'quickfix':
      // The state only: a job without the commit to measure the fix against is refused by the
      // action (quick_fix_unavailable).
      return (QUICK_FIX_STATES as readonly string[]).includes(job.state)
        ? '' :`a quick fix needs a job ready for review or handed over; it is ${job.state}.`;
    case 'merged-archive':
      return job.state === 'ready_for_human_review' || job.state === 'handed_over' || job.state === 'pushed'
        ? landingFence(facts.landing) : `only for a job ready for review, handed over or pushed; it is ${job.state}.`;
    case 'pause':
      if (job.state === 'preparing_mr') {
        // On the workflow engine but for a delivery step, which sf pause itself refuses.
        return facts.engine === 'workflow' ? '' : 'the MR is being prepared (commit, rebase); it cannot be paused now.';
      }
      return (PAUSABLE_STATES as readonly string[]).includes(job.state) ? '' : 'only while the Implementer works or the reviewers review.';
    case 'resume':
      return RESUME_STATES.includes(job.state) ? '' : 'only for a paused job, or one waiting for limits.';
    case 'restart':
      return RESTARTABLE_STATES.includes(job.state) ? '' : 'only for a paused, waiting for limits, aborted, failed or needs_human job.';
    case 'mr-create':
      if (!canCreateMr(job)) {
        return hasMr(job) && job.state === 'pushed' ? `the merge request #${job.mr!.number} is ${job.mr!.state}.` : 'a merge request needs a pushed branch, or one ready to approve.';
      }
      return mrOff(facts.mrHost);
    case 'mr-merge':
      return canMerge(job) ? mrOff(facts.mrHost) : 'only an open merge request of a pushed job is merged.';
    case 'mr-status':
      return canReadMr(job) ? mrOff(facts.mrHost) : 'no merge request yet.';
    case 'review':
      return stopRowOf(job, now)?.code === 'review_failed' ? '' : 'only after a failed review.';
    case 'retry':
      return retryable(job, now) ? '' : 'only after a transient MR preparation failure.';
    case 'simplify':
      return stopRowOf(job, now)?.row.group === 'simplify' ? '' : 'only when the simplification pass offers suggestions (simplify_offered).';
    case 'accept':
      if (facts.engine === 'workflow' && UNAVAILABLE_CHECKS.includes(stopRowOf(job, now)?.code ?? 'other')) {
        return 'on the workflow engine an Accept counts only over a failed run: Retry runs the check again.';
      }
      return acceptable(job, facts, now)
        ? '' : 'only at the Fix round limit, or after the gate or the ledger stopped the job or when the simplification pass offered suggestions, with a clean Claude review (or none on the job).';
    case 'settle':
      return settles(job, now, false) || settles(job, now, true) ? '' : SETTLE_REASON;
    case 'handover':
    case 'handed-done':
    case 'takeback': {
      const wanted = HANDOVER_STATES[id]!;
      return job.state === wanted ? '' : `only when the job is ${wanted}; it is ${job.state}.`;
    }
    default:
      // say, goon (a message "Go on.") and the Merge request screen's saves.
      if (job.state === 'paused') {
        return pausedTurn(job) ? 'the job is paused: Resume sends the message.' : 'the job is paused: Resume, then send the message.';
      }
      if (job.state === 'waiting_limit') {
        return pausedTurn(job) ? 'the job waits for limits: Resume now sends the message.' : 'the job waits for limits: Resume now, then send the message.';
      }
      return SAY_STATES.includes(job.state) ? '' : `messages need working, awaiting_review, needs_human, ready_for_human_review or handed_over; the job is ${job.state}.`;
  }
}

type Listed = { id: ActionId; label: string };
const listed = (id: ActionId, label: string): Listed => ({ id, label });
const MR_STATUS = listed('mr-status', 'Refresh MR status');

// The actions the job shows now, in order, without primary (a finished or handed-over job), or
// with the first non-dangerous one primary.
function shownActions(job: Job, facts: JobFacts, now: Date): { list: Listed[]; primary: boolean } {
  const mrCreate = canCreateMr(job) ? [listed('mr-create', 'Create merge request')] : [];
  switch (job.state) {
    case 'starting':
    case 'working':
    case 'awaiting_review':
      return { list: [...(workflowSayOff(job, facts) === '' ? [SEND] : []), listed('pause', 'Pause'), ABORT].map(toListed), primary: true };
    case 'paused':
      return { list: [listed('resume', 'Resume'), toListed(RESTART), toListed(ABORT)], primary: true };
    case 'waiting_limit':
      // No message waits for a parked job; Resume now carries it (from a turn).
      return { list: [listed('resume', 'Resume now'), toListed(ABORT)], primary: true };
    case 'ready_for_human_review': {
      // The workspace's way to finish first: a workspace that hands over, Hand over to my checkout;
      // any other, the Merge request screen. Approve without review… stays.
      const handover = listed('handover', 'Hand over to my checkout');
      const review = listed('review-mr', 'Review the MR and push');
      return {
        // Merged — archive: the user merged the change by hand.
        list: [...(facts.handsOver === true ? [handover, review] : [review, handover]), listed('approve', 'Approve without review…'), ...mrCreate, MR_STATUS, toListed(SEND), listed('quickfix', 'Quick fix'),
          listed('merged-archive', 'Merged — archive'), toListed(ABORT)],
        primary: true,
      };
    }
    case 'handed_over':
      // Its other actions are in the hand-over panel; Abort is listed for the header's Job menu.
      return { list: [toListed(ABORT)], primary: false };
    case 'needs_human': {
      if (conflictHold(job)) return { list: [toListed(RESTART), toListed(ABORT)], primary: true };
      const stop = stopRowOf(job, now)!;
      return { list: engineActions(stop.code, stop.row.actions, facts.engine).filter((candidate) => holds(candidate.precondition, job, facts, now)).map(toListed), primary: true };
    }
    case 'pushed':
      return {
        list: [...mrCreate, ...(canMerge(job) ? [listed('mr-merge', 'Merge…')] : []), MR_STATUS, listed('merged-archive', 'Merged — archive'), listed('archive', 'Archive')],
        primary: false,
      };
    case 'aborted':
    case 'failed':
      return { list: [toListed(RESTART), listed('archive', 'Archive')], primary: false };
    default:
      // preparing_mr: Pause on the workflow engine, and Abort; no message is taken.
      return { list: [...(facts.engine === 'workflow' ? [listed('pause', 'Pause')] : []), toListed(ABORT)], primary: true };
  }
}

function toListed(item: StopAction | Listed): Listed {
  return { id: item.id, label: item.label };
}

// The actions the job page shows and every action's availability, for the job and its facts.
export function jobActions(job: Job, facts: JobFacts, now: Date): JobActions {
  const { list, primary } = shownActions(job, facts, now);
  const actions = list.map((item, index) => {
    const danger = item.id === 'abort';
    return { action: item.id, label: item.label, primary: primary && index === 0 && !danger, danger };
  });
  const availability = Object.fromEntries(ACTION_IDS.map((id) => [id, availabilityOf(id, job, facts, now)])) as Record<ActionId, string>;
  return { actions, availability };
}

// The ledger entries the user settles at the job's stop, each with Accept risk and Must fix: those
// sf settle takes (escalated or contested), on a row the user settles in; none otherwise.
export function settleEntries(job: Job, ledger: LedgerEntry[], now: Date): LedgerEntry[] {
  return (stopRowOf(job, now)?.row.settle ?? null) !== null ? ledger.filter((entry) => entry.status === 'escalated' || entry.status === 'contested') : [];
}

// What the dashboard's payloads carry of a job's stop: its canonical code, kind and group (null
// unless the job is needs_human).
export function stopFields(job: Job, now: Date): { stop_code: StopCode | null; stop_kind: StopKind | null; stop_group: StopGroup | null } {
  const stop = stopRowOf(job, now);
  return { stop_code: stop?.code ?? null, stop_kind: stop?.row.kind ?? null, stop_group: stop?.row.group ?? null };
}
