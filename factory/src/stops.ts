// The shared table of job stops and actions. Stored error codes may be aliases or unknown.
// The caller supplies facts from disk and the Git host. These rules do no I/O.
import { FactoryError } from './errors.js';
import { claudeReviews, type GateRecord, type Job, type JobState, PAUSABLE_STATES, RESTARTABLE_STATES, RESUMABLE_STATES, type ReviewRecord, statesWith, TERMINAL_STATES } from './jobs.js';
import type { Decision, LedgerEntry } from './ledger.js';
import { QUICK_FIX_STATES } from './quick-fix.js';
import { actedVerdict, type ReviewItem } from './review.js';
import { usageLimit } from './usage-limit.js';

export type StopKind = 'decision' | 'error';
export type StopGroup = 'gate' | 'ledger' | 'limit' | 'simplify' | 'tests';
// review-mr opens the Merge request screen on the page and has no job command.
export const ACTION_IDS = [
  'approve', 'abort', 'say', 'quickfix', 'goon', 'review', 'retry', 'answer-yes', 'answer-no', 'accept', 'settle', 'simplify', 'archive', 'mr-create', 'mr-merge', 'mr-status',
  'pause', 'resume', 'restart', 'handover', 'takeback', 'handed-done', 'merged-archive', 'mr-save', 'mr-reset', 'review-mr',
] as const;
export type ActionId = (typeof ACTION_IDS)[number];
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
  // Null disables ledger settlement. The job resumes after the last entry only if resumes is true.
  settle: { resumes: boolean } | null;
  // Batch settlement sends selected findings as one Fix and accepts the rest as risks.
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
// Keep these labels in sync with web/stop-words.ts.
export const SETTLE_LABELS: Readonly<Record<Decision, string>> = { accept: 'Accept risk', fix: 'Must fix' };

const row = (kind: StopKind, actions: StopAction[], extra: Partial<Omit<StopRow, 'kind' | 'actions'>> = {}): StopRow => ({
  kind, aliases: [], group: null, settle: null, fix: false, actions, ...extra,
});
const FIX = { fix: true } as const;

// Keep the canonical codes in sync with the labels in web/stop-words.ts.
export const STOPS = {
  // The user answers the request separately with sf decision resolve.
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
  // Retry reruns the last review or screenshot capture when that step stopped delivery.
  mr_failed: row('error', [RETRY, GO_ON, ABORT], { aliases: ['mr_commit_failed', 'mr_rebase_failed', 'last_review_failed', 'dashboard_screenshots_missing'] }),
  guard_hit: row('error', [RETRY, SEND, ABORT], { aliases: ['guard_terms_invalid', 'guard_failed'] }),
  tests_unavailable: row('error', [RETRY, ACCEPT, SEND, ABORT], { group: 'tests' }),
  e2e_unavailable: row('error', [RETRY, ACCEPT, SEND, ABORT], { group: 'tests' }),
  builds_on_not_ready: row('error', [RETRY, GO_ON, ABORT]),
  max_turns: row('decision', [GO_ON, ABORT]),
  review_failed: row('error', [action('review', 'Retry review'), SEND, ABORT]),
  // A workflow step before the first published change. Retry runs the step again.
  own_step_failed: row('error', [RETRY, ABORT]),
  // A command that failed, and one that ended without an exit code. The factory never retries either.
  own_command_failed: row('error', [RETRY, ABORT]),
  own_command_unknown: row('error', [RETRY, action('answer-yes', 'It passed'), action('answer-no', 'It failed'), ABORT]),
  workflow_question: row('decision', [action('answer-yes', 'Yes'), action('answer-no', 'No'), ABORT]),
  // A failure edge has used its cap. Yes goes on as after a pass, and No follows the edge once more.
  workflow_edge_question: row('decision', [action('answer-yes', 'Yes'), action('answer-no', 'No'), RESTART, ABORT]),
  serve_restarted: row('error', [GO_ON, RESTART, ABORT]),
  usage_limit: row('error', [GO_ON, ABORT]),
  session_failed: row('error', [GO_ON, RESTART, ABORT], { aliases: ['turn_failed', 'permission_mode_mismatch'] }),
  sandbox_unavailable: row('error', [GO_ON, ABORT]),
  // Sign in again on the host before using Go on to rerun the held step.
  workflow_auth_refresh_required: row('error', [GO_ON, ABORT]),
  // Restart reads the current skill selection when the pinned copy is missing or corrupt.
  skill_unavailable: row('error', [RESTART, ABORT]),
  // The job uses its frozen workflow. Restart picks up a corrected workflow file.
  workflow_route_unsupported: row('error', [RESTART, ABORT], { aliases: ['workflow_setting_unsupported'] }),
  // Retry starts a fresh attempt of the held step.
  // The command sandbox stop is stored as sandbox_unavailable and resolved by its message.
  workflow_sandbox_unavailable: row('error', [RETRY, ABORT]),
  sandbox_integrity_changed: row('error', [RETRY, ABORT]),
  command_unavailable: row('error', [RETRY, ABORT]),
  builtin_unavailable: row('error', [RETRY, ABORT]),
  hook_failed: row('error', [RESTART, ABORT]),
  // Design proof belongs to one run and iteration and must cover the exact tree.
  design_proof_required: row('error', [RESTART, ABORT]),
  publish_failed: row('error', [GO_ON, ABORT]),
  mr_conflict: row('error', [action('say', 'Tell it how'), ABORT]),
  // The factory stops the job if Bash stalls again after resending the turn.
  tool_stalled: row('error', [action('say', 'Tell it how'), GO_ON, ABORT]),
  implementer_question: row('decision', [SEND, ABORT]),
  mr_text_missing: row('error', [SEND, ABORT], { aliases: ['mr_text_invalid'] }),
  mr_empty: row('error', [SEND, ABORT]),
  unreviewed_change: row('decision', [SEND, ABORT]),
  worktree_remove_failed: row('error', [GO_ON, ABORT]),
  mr_push_failed: row('error', [action('approve', 'Push again'), ABORT]),
  mr_push_protected: row('error', [ABORT]),
  other: row('error', [SEND, ABORT]),
} satisfies Record<string, StopRow>;

export type StopCode = keyof typeof STOPS;
export const STOP_CODES = Object.keys(STOPS) as StopCode[];
const rowOf = (code: StopCode): StopRow => STOPS[code];

const ALIASES: ReadonlyMap<string, StopCode> = new Map(STOP_CODES.flatMap((code) => rowOf(code).aliases.map((alias) => [alias, code] as const)));

export const WORKFLOW_COMMAND_SANDBOX_STOP = 'The workflow command sandbox could not start.';
export const WORKFLOW_BUILTIN_STOP = 'The workflow builtin lacks the required capability.';
export const BUILTIN_UNAVAILABLE = 'builtin_unavailable';

// These stops retry the guarded step directly. Keep them out of MR_RETRY_CODES.
export const GUARDED_RETRY_STOPS: readonly string[] = ['workflow_sandbox_unavailable', 'sandbox_integrity_changed', 'command_unavailable', 'builtin_unavailable'];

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

export const DESIGN_HOLD_REFUSAL = 'Delivery needs a passing design proof. Restart or Abort the job.';
export const designHold = (job: Pick<Job, 'state' | 'error'>): boolean => job.state === 'needs_human' && job.error?.code === 'design_proof_required';
const DESIGN_HOLD_OFF: readonly ActionId[] = ['say', 'goon', 'retry', 'accept', 'approve', 'mr-create'];

export const DECISION_REQUESTED = 'decision_requested';

export const pendingDecisionMessage = (job: Pick<Job, 'workspace' | 'ticket'>): string => `A decision is pending: sf decision list ${job.workspace} ${job.ticket}`;

// Call under the job lock before checking, queueing or running a mutation.
// Pass the count of this run's unfinished requests in the checkpoint, including staged holds.
// Decision answers, Abort and Reset bypass this check.
export function checkNoPendingDecision(job: Pick<Job, 'workspace' | 'ticket' | 'state' | 'error'>, pending: number): void {
  if (pending > 0 || (job.state === 'needs_human' && job.error?.code === DECISION_REQUESTED)) {
    throw new FactoryError('invalid_state', pendingDecisionMessage(job));
  }
}

export function codesWith(group: StopGroup): StopCode[] {
  return STOP_CODES.filter((code) => rowOf(code).group === group);
}

export function settleCodes(filter: { resumes: boolean }): StopCode[] {
  return STOP_CODES.filter((code) => rowOf(code).settle?.resumes === filter.resumes);
}

export function fixCodes(): StopCode[] {
  return STOP_CODES.filter((code) => rowOf(code).fix);
}

export function settles(job: Job, now: Date, batch: boolean): boolean {
  const row = stopRowOf(job, now)?.row;
  return row !== undefined && (batch ? row.fix : row.settle !== null);
}

export function codesWithAction(id: StopAction['id']): StopCode[] {
  return STOP_CODES.filter((code) => rowOf(code).actions.some((candidate) => candidate.id === id));
}

export function storedCodesWithAction(id: StopAction['id']): string[] {
  return codesWithAction(id).flatMap((code) => [code, ...rowOf(code).aliases]);
}

export function withoutDropped(record: { items: ReviewItem[]; dropped?: ReviewItem[] }): { items: ReviewItem[] } {
  const dropped = new Set((record.dropped ?? []).map((item) => JSON.stringify(item)));
  return { items: record.items.filter((item) => !dropped.has(JSON.stringify(item))) };
}

export interface MrHost {
  host: string | null;
  reason: string | null;
}

export interface JobFacts {
  ledger: LedgerEntry[];
  // The review and gate records must come from the job's current iteration.
  review: ReviewRecord | undefined;
  gate?: GateRecord | undefined;
  mrHost?: MrHost | null;
  handsOver?: boolean;
  // The job stands at a workflow step before the first published change. Absent means no.
  earlyStep?: boolean;
  // An unreadable landing record leaves ownership unresolved. Null or absent means free.
  landing?: 'owned' | 'unresolved' | null;
}

export function landingFence(landing: JobFacts['landing']): string {
  return landing === 'unresolved' ? 'a record of the automatic landing cannot be read, so whether it owns this ticket is not known.'
    : landing === 'owned' ? 'the automatic landing owns this ticket; wait for it to finish.' : '';
}

// Accepting a check requires a proved failure. Keep the table entries for code lookups
// and hide Accept on stops where the check could not run.
export const UNAVAILABLE_CHECKS: readonly StopCode[] = ['tests_unavailable', 'e2e_unavailable'];

export function engineActions(code: StopCode, actions: readonly StopAction[]): readonly StopAction[] {
  return UNAVAILABLE_CHECKS.includes(code) ? actions.filter((candidate) => candidate.id !== 'accept') : actions;
}

export const NO_FACTS: JobFacts = { ledger: [], review: undefined, gate: undefined, mrHost: null };

export interface ShownAction {
  action: ActionId;
  label: string;
  primary: boolean;
  danger: boolean;
}

export interface JobActions {
  actions: ShownAction[];
  // An empty string means the action is available.
  availability: Record<ActionId, string>;
}

const SAY_STATES: readonly string[] = statesWith('sayable');
const HANDOVER_STATES: Readonly<Partial<Record<ActionId, string>>> = {
  handover: 'ready_for_human_review', 'handed-done': 'handed_over', takeback: 'handed_over',
};
const RESUME_STATES: readonly string[] = RESUMABLE_STATES;

interface HeldStop {
  code: StopCode;
  row: StopRow;
}

function stopRowOf(job: Job, now: Date): HeldStop | null {
  if (job.state !== 'needs_human') {
    return null;
  }
  const code = canonicalStop(job.error?.code, job.error?.message, now);
  return { code, row: rowOf(code) };
}

// The stops that only a step before the first change has.
export const OWN_STEP_STOPS: readonly string[] = ['own_step_failed', 'own_command_failed', 'own_command_unknown', 'workflow_question', 'workflow_edge_question'] satisfies StopCode[];
// A person answers these with Yes or No.
export const ANSWERED_STOPS: readonly string[] = ['own_command_unknown', 'workflow_question', 'workflow_edge_question'] satisfies StopCode[];
// Only a person's answer or a new run leads on from these.
const QUESTION_STOPS: readonly string[] = ['workflow_question', 'workflow_edge_question'] satisfies StopCode[];

// Before the first published change no Implementer can be told to go on. These stops run the step
// again and every other one restarts the job. A pending decision and a stop that takes an answer keep
// their row.
export const EARLY_RETRY_STOPS: readonly string[] = [...OWN_STEP_STOPS.filter((code) => !QUESTION_STOPS.includes(code)), ...(['workflow_auth_refresh_required', 'sandbox_unavailable'] satisfies StopCode[])];

function heldActions({ code, row }: HeldStop, facts: JobFacts): readonly StopAction[] {
  if (facts.earlyStep === true && code !== DECISION_REQUESTED && !ANSWERED_STOPS.includes(code)) {
    return [EARLY_RETRY_STOPS.includes(code) ? RETRY : RESTART, ABORT];
  }
  return engineActions(code, row.actions);
}

// Use the findings left after ledger filtering to determine the effective verdict.
const actedClean = (review: ReviewRecord | undefined): boolean => review !== undefined && 'verdict' in review && actedVerdict(withoutDropped(review)) === 'clean';

function acceptable(job: Job, facts: JobFacts, now: Date): boolean {
  const stop = stopRowOf(job, now);
  if (stop === null || !engineActions(stop.code, stop.row.actions).some((candidate) => candidate.id === 'accept')) {
    return false;
  }
  return stop.row.group === 'limit' || !claudeReviews(job) || actedClean(facts.review);
}

// A conflict turn may have published unreviewed changes. Require another review before delivery.
function retryable(job: Job, facts: JobFacts, now: Date): boolean {
  const stop = stopRowOf(job, now);
  return stop !== null && heldActions(stop, facts).some((candidate) => candidate.id === 'retry') && job.mr_conflict_turn !== true;
}

function holds(precondition: Precondition, job: Job, facts: JobFacts, now: Date): boolean {
  switch (precondition) {
    case 'always':
      return true;
    case 'clean_review':
      return acceptable(job, facts, now);
    case 'retryable':
      return retryable(job, facts, now);
    case 'not_retryable':
      return !retryable(job, facts, now);
  }
}

const canApprove = (job: Job): boolean => job.state === 'ready_for_human_review' || job.state === 'handed_over' || (job.state === 'needs_human' && typeof job.prepared_commit === 'string');
const hasMr = (job: Job): boolean => job.mr !== null && typeof job.mr === 'object';
// The user may have opened an MR by hand. Look it up by branch when there is no record.
export const MR_LOOKUP_STATES: readonly JobState[] = ['handed_over', 'ready_for_human_review', 'pushed'];
const canReadMr = (job: Job): boolean => hasMr(job) || MR_LOOKUP_STATES.includes(job.state);
const canCreateMr = (job: Job): boolean => canApprove(job) || (job.state === 'pushed' && !(hasMr(job) && job.mr!.state !== 'closed'));
const canMerge = (job: Job): boolean => job.state === 'pushed' && hasMr(job) && job.mr!.state === 'open';
const mrOff = (host: MrHost | null | undefined): string => (host === null || host === undefined || typeof host !== 'object' ? 'the Git host is not known yet.'
  : typeof host.reason === 'string' && host.reason !== '' ? `${host.reason}.` : '');
const pausedTurn = (job: Job): boolean => RESUME_STATES.includes(job.state) && job.paused?.from === 'working';
const atEarlyStep = (job: Job, facts: JobFacts): boolean => facts.earlyStep === true || job.state === 'running_step' || job.paused?.from === 'running_step';

const SETTLE_REASON = `only while a stop waits for you to settle findings (${STOP_CODES.filter((code) => rowOf(code).settle !== null || rowOf(code).fix).join(', ')}).`;

// The workflow has no route for messages during review. See ADR 0006, What the pages offer.
const WORKFLOW_SAY_OFF: Readonly<Partial<Record<JobState, string>>> = {
  running_step: 'the workflow step is running.',
  awaiting_review: 'the reviewers are at work; send the message when the reviews end.',
};
const EARLY_STEP_SAY_OFF = 'use the workflow step’s controls.';
const WORKING_GOON_REASON = 'the agent is already working.';
const workflowSayOff = (job: Job, facts: JobFacts): string => WORKFLOW_SAY_OFF[job.state] ?? (atEarlyStep(job, facts) ? EARLY_STEP_SAY_OFF : '');

// The server checks the action again when it runs.
function availabilityOf(id: ActionId, job: Job, facts: JobFacts, now: Date): string {
  const terminal = (TERMINAL_STATES as readonly string[]).includes(job.state);
  const sayOff = id === 'say' || id === 'goon' ? workflowSayOff(job, facts) : '';
  if (sayOff !== '') {
    return sayOff;
  }
  // Send can join the active turn. Go on would ask for a new turn while one is already running.
  if (id === 'goon' && job.state === 'working') {
    return WORKING_GOON_REASON;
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
    case 'answer-yes':
    case 'answer-no':
      return job.state === 'needs_human' && ANSWERED_STOPS.includes(job.error?.code ?? '') ? '' : 'only while a workflow step asks a question, or its command has no result.';
    case 'abort':
      return terminal ? `the job is already ${job.state}.` : '';
    case 'archive':
      return terminal ? landingFence(facts.landing) : 'only a finished job is archived.';
    case 'quickfix':
      // The command also checks for the commit the quick fix would be measured against.
      return (QUICK_FIX_STATES as readonly string[]).includes(job.state)
        ? '' :`a quick fix needs a job ready for review or handed over; it is ${job.state}.`;
    case 'merged-archive':
      return job.state === 'ready_for_human_review' || job.state === 'handed_over' || job.state === 'pushed'
        ? landingFence(facts.landing) : `only for a job ready for review, handed over or pushed; it is ${job.state}.`;
    case 'pause':
      // Show Pause during MR preparation. The command checks whether preparation can replay.
      return job.state === 'preparing_mr' || (PAUSABLE_STATES as readonly string[]).includes(job.state) ? '' : 'only while the Implementer works or the reviewers review.';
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
      if (retryable(job, facts, now)) {
        return '';
      }
      return atEarlyStep(job, facts) ? 'only after a workflow step failed, or its sign-in or sandbox stopped it.' : 'only after a transient MR preparation failure.';
    case 'simplify':
      return stopRowOf(job, now)?.row.group === 'simplify' ? '' : 'only when the simplification pass offers suggestions (simplify_offered).';
    case 'accept':
      if (UNAVAILABLE_CHECKS.includes(stopRowOf(job, now)?.code ?? 'other')) {
        return 'an Accept counts only over a failed run: Retry runs the check again.';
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
      return { list: [listed('resume', 'Resume now'), toListed(ABORT)], primary: true };
    case 'ready_for_human_review': {
      // Put the workspace's preferred hand-over or review action first.
      const handover = listed('handover', 'Hand over to my checkout');
      const review = listed('review-mr', 'Review the MR and push');
      return {
        list: [...(facts.handsOver === true ? [handover, review] : [review, handover]), listed('approve', 'Approve without review…'), ...mrCreate, MR_STATUS, toListed(SEND), listed('quickfix', 'Quick fix'),
          listed('merged-archive', 'Merged — archive'), toListed(ABORT)],
        primary: true,
      };
    }
    case 'handed_over':
      return { list: [toListed(ABORT)], primary: false };
    case 'needs_human': {
      const stop = stopRowOf(job, now)!;
      return { list: heldActions(stop, facts).filter((candidate) => holds(candidate.precondition, job, facts, now)).map(toListed), primary: true };
    }
    case 'pushed':
      return {
        list: [...mrCreate, ...(canMerge(job) ? [listed('mr-merge', 'Merge…')] : []), MR_STATUS, listed('merged-archive', 'Merged — archive'), listed('archive', 'Archive')],
        primary: false,
      };
    case 'completed':
      return { list: [listed('archive', 'Archive')], primary: false };
    case 'aborted':
    case 'failed':
      return { list: [toListed(RESTART), listed('archive', 'Archive')], primary: false };
    default:
      return { list: [listed('pause', 'Pause'), toListed(ABORT)], primary: true };
  }
}

function toListed(item: StopAction | Listed): Listed {
  return { id: item.id, label: item.label };
}

export function jobActions(job: Job, facts: JobFacts, now: Date): JobActions {
  const { list, primary } = shownActions(job, facts, now);
  const actions = list.map((item, index) => {
    const danger = item.id === 'abort';
    return { action: item.id, label: item.label, primary: primary && index === 0 && !danger, danger };
  });
  const availability = Object.fromEntries(ACTION_IDS.map((id) => [id, availabilityOf(id, job, facts, now)])) as Record<ActionId, string>;
  return { actions, availability };
}

export function settleEntries(job: Job, ledger: LedgerEntry[], now: Date): LedgerEntry[] {
  return (stopRowOf(job, now)?.row.settle ?? null) !== null ? ledger.filter((entry) => entry.status === 'escalated' || entry.status === 'contested') : [];
}

export function stopFields(job: Job, now: Date): { stop_code: StopCode | null; stop_kind: StopKind | null; stop_group: StopGroup | null } {
  const stop = stopRowOf(job, now);
  return { stop_code: stop?.code ?? null, stop_kind: stop?.row.kind ?? null, stop_group: stop?.row.group ?? null };
}
