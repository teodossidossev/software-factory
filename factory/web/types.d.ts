// Dashboard payloads are global types. Keep this file free of imports and exports.
// Copy only the server fields the page reads. Check each copy in test/web-types/check.ts.
// Use PAGE_ONLY there, with a reason, when no server value carries the type.

type JobState =
  | 'starting'
  | 'working'
  | 'running_step'
  | 'awaiting_review'
  | 'needs_human'
  | 'paused'
  | 'waiting_limit'
  | 'ready_for_human_review'
  | 'handed_over'
  | 'preparing_mr'
  | 'pushed'
  | 'completed'
  | 'aborted'
  | 'failed';

type OnLimitRule = 'resume-then-queue' | 'resume-only' | 'wait';

type HandoffMode = 'checkout' | 'off';

type PauseStep = 'turn' | 'review' | 'gate' | 'simplify' | 'mr_text' | 'mr_rebase' | 'move_rebase' | 'workflow_step';

type StopKind = 'decision' | 'error';
type StopGroup = 'gate' | 'ledger' | 'limit' | 'simplify' | 'tests';

// A step of a workflow without an Implementer.
interface OwnStepView {
  id: string;
  kind: 'skill' | 'command' | 'question';
  state: 'waiting' | 'running' | 'asks' | 'passed' | 'failed' | 'left_out';
  visits: number;
  // The step asks because it has used up its rounds, whatever its kind.
  capped?: true;
  // These three are of its latest result.
  answer?: 'yes' | 'no';
  exit_code?: number;
  changes?: true;
  condition?: { id: string; status: 'pass' | 'fail' };
  edges: { to: string; back: boolean; status: 'pass' | 'fail'; cap?: number }[];
}
// The step in place is counted from 0. A completed workflow has none. alone marks a verified workflow
// without an Implementer, whose steps are empty where no list can be shown. visits are the latest saved
// results of its steps in the order of the visits, and the last one that said something is the result.
interface OwnStepsView { steps: OwnStepView[]; current: number | null; alone?: true; visits?: { step: string; iteration: number | null; attempt: string; said: boolean }[] }
// The step in place. Its number is counted from 1.
type OwnStepSummary = Pick<OwnStepView, 'id' | 'kind' | 'state' | 'visits' | 'capped'> & { number: number; total: number };
// Marks a job whose workflow has no Implementer. The result is the last thing that one of its steps
// said. It is null before the workflow has completed and when no step said anything.
interface OwnWorkflowView { result: string | null }

interface JobSummary {
  workspace: string;
  ticket: string;
  branch: string;
  base: string;
  // Approve pushes to this branch when the job continues an open merge request.
  continues: string | null;
  state: JobState;
  iteration: number;
  updated_at: string;
  created_at: string;
  error: { code: string; message: string } | null;
  worktree: string | null;
  prepared_commit: string | null;
  // What a workflow that ended without a delivery says about its end.
  completion_note?: string;
  // The job stands at a workflow step before the first published change, so nobody reads a message.
  early_step?: true;
  // Only in a workflow without an Implementer, while a step is in place.
  own_step?: OwnStepSummary;
  // In the detail for every workflow without an Implementer, in the Board's row once it has completed.
  own_workflow?: OwnWorkflowView;
  fixes: number;
  gate_fixes: number;
  gate_tokens: number;
  files: number;
  mr: JobMr | null;
  mr_host: { host: 'github' | 'gitlab' | null; reason: string | null };
  paused: { from: JobState; step: PauseStep | null; at: string } | null;
  limit: { provider: 'claude' | 'codex'; resets_at: string; kind?: 'login'; reset_seen?: true } | null;
  task_changed: boolean | null;
  // A technical retry takes precedence over a turn-limit continuation.
  turn_limit: string | null;
  handover: { at: string } | null;
  handoff_skipped: { code: string; message: string } | null;
  claude_review: boolean;
  // Only jobs that are starting, coding, in review, or preparing an MR have a progress estimate.
  progress: JobProgress | null;
  stop_code: string | null;
  stop_kind: StopKind | null;
  stop_group: StopGroup | null;
  actions: ShownAction[];
  // An empty reason means the action is enabled.
  availability: Readonly<Record<string, string>>;
  // This stop is the user's even when a coordinator owns the workspace's stops. The Board shows it in
  // Answer or in Decide. ADR 0006, Standing delegation.
  home_user_only: boolean;
  planner: JobPlanner;
  // The whole line that says how far a job before its end is above the usual, and what began its later rounds.
  unusual?: string;
  // Present only during MR preparation.
  preparation_label?: string;
}

interface JobPlanner {
  owner: TicketOwner;
  chat: string | null;
  // Discuss is available while waiting for the user or after a push with no recorded merge.
  // A null URL means copy the message.
  discuss: { message: string; url: string | null } | null;
}

// Board fields are optional because the page also uses a JobSummary as a JobRow.
interface JobRow extends JobSummary {
  title?: string | null;
  cost_usd?: number | null;
  // True when every part of cost_usd is known.
  cost_complete?: boolean;
  review?: 'clean' | 'fix' | 'failed' | null;
  now?: { who: string; what: string; ts: string | null } | null;
  tool_calls?: number;
  stop?: JobStop | null;
  // Counts pending last-review comments while the job waits for the user.
  // A pending workflow decision hides the count until answered.
  last_review?: { comments: number } | null;
  // A manual push can count as merged through the event log alone.
  merged?: boolean;
  // Counts comments neither sent nor dismissed, even after the job is pushed.
  pending_review_comments?: number;
  // Null unless an automatic landing owns this run's prepared revision.
  landing?: string | null;
  // Only while MR preparation runs Cypress and Cypress has reported a spec.
  cypress_progress?: string;
}

interface JobMr {
  host: 'github' | 'gitlab';
  number: number;
  url: string;
  state: 'open' | 'merged' | 'closed';
  merge_commit?: string | null;
  merged_at?: string;
}

interface ShownAction {
  action: string;
  label: string;
  primary: boolean;
  danger: boolean;
}

interface JobsPayload {
  jobs: JobRow[];
  landings: LandingRow[];
  // True on the remote listener.
  remote?: boolean;
}

interface LandingRow {
  workspace: string;
  ticket: string;
  title: string;
  created_at: string;
  merged_at: string | null;
  landing: string | null;
  // The archive stores this run, even if the same ticket has a live run.
  archived_run: boolean;
}

interface LandingSearch {
  landings: LandingRow[];
  archived: ArchivedRow[];
}

interface ActionResult {
  state?: JobState;
  branch?: string;
  title?: string;
  message?: string;
  link?: string;
  error?: { code: string; message: string } | null;
  archived?: string;
  // The archived job had completed without a delivery. The note says what of it stays.
  completed?: boolean;
  completion_note?: string;
  commit?: string;
  mr?: { number: number; url: string; reused?: boolean; merge_commit?: string | null } | null;
  status?: MergeRequestStatus | string | null;
  // Without a saved MR, status can return the count of open MRs for the branch.
  found?: { count: number };
  iteration?: number;
  step?: string | null;
  id?: string;
  waiting?: string[];
  task_changed?: boolean;
  kept?: string[];
  branch_deleted?: string | null;
  discarded?: boolean;
  worktree?: string | null;
  queued?: boolean;
  dismissed?: number;
}

type ProgressPhase = 'code' | 'claude' | 'codex' | 'mr_text';
interface JobProgress {
  steps: Array<{ text: string; done: boolean }>;
  phase: ProgressPhase;
  fix_round: number;
  ready_from: string;
  ready_to: string;
}

// The stop code determines whether items are suggestions, ledger entries, or gate findings.
interface JobStop {
  items: Array<Readonly<Record<string, unknown>>>;
  saves_lines: number | null;
}

interface ReviewItem {
  severity: 'blocker' | 'major' | 'nit';
  path: string;
  problem: string;
  expected: string;
}

// Iterations keep their reviews in review.json and their gate results in gate.json.
type ReviewRecord =
  | { verdict: 'clean' | 'fix'; summary: string; items: ReviewItem[]; error?: undefined }
  | { error: string; verdict?: undefined; items?: undefined };
// A null model was recorded as unknown. An omitted model was never recorded.
type GateRecord = ReviewRecord & {
  model?: string | null;
  model_source?: 'env' | 'overlay' | 'config' | `config:${string}` | 'unknown';
  reasoning_effort?: string | null;
  reasoning_effort_source?: 'env' | 'overlay' | 'config' | `config:${string}` | 'unknown';
};

// Saved in gate-override.json in the iteration directory.
interface GateOverride {
  code: string;
  unapplied: Array<ReviewItem & { id?: string }> | string;
}

interface Suggestion {
  path: string;
  what: string;
  why: string;
  saves_lines: number;
}

// Saved in simplify.json in the iteration directory.
type SimplifyRecord =
  | { suggestions: Suggestion[]; error?: undefined }
  | { error: string; suggestions?: undefined };

// A null files list means the iteration record has no file list.
interface IterationRow {
  number: number;
  files: Array<{ additions: number; deletions: number }> | null;
  review: ReviewRecord | null;
  gate: GateRecord | null;
  gate_override: GateOverride | null;
  simplify: SimplifyRecord | null;
}

interface LedgerEntry {
  id: string;
  iteration: number;
  severity: 'blocker' | 'major' | 'nit';
  path: string;
  problem: string;
  expected: string;
  reviewer: string;
  status: 'open' | 'fixed' | 'contested' | 'escalated' | 'left' | 'accepted_risk' | 'user_fix';
  response: string;
  evidence: string;
  dispute: { reviewer: string; reason: string } | null;
  settled: { decision: 'accept' | 'fix'; note: string; at: string; batch?: { stop_id: string; offer_id: string } } | null;
}

interface StopFindings {
  stop_id: string;
  offer_id: string;
  accept_unapplied: number;
  earlier_fixes: boolean;
  // If a Fix is saved but unapplied, any batch applies those saved choices.
  saved_fix: boolean;
  findings: Array<{
    id: string;
    severity: 'blocker' | 'major' | 'nit';
    reviewers: string[];
    path: string;
    problem: string;
    expected: string;
    question: string | null;
    dispute: { reviewer: string; iteration: number; reason: string } | null;
    initially_ticked: boolean;
  }>;
}

interface ExplanationRecord {
  stop: { at: string; code: string };
  model: string;
  ended_at: string | null;
  cost_usd: number | null;
  output: {
    headline: string;
    explanation: string;
    choices: Array<{ choice: string; effect: string; recommended: boolean }>;
    recommendation: string;
  } | null;
  error: string | null;
}

// Comment IDs start at C1 in each iteration.
interface LastReviewComment {
  id: string;
  path: string;
  line: number;
  text: string;
  kind: 'change' | 'question' | 'follow_up';
}

// Comments omit sent or dismissed entries. If both choices exist, sent wins.
interface LastReviewView {
  iteration: number;
  summary: string | null;
  comments: LastReviewComment[];
  sent: number;
  dismissed: number;
  error: string | null;
  timed_out: boolean;
  ended_at: string;
}

// The visual step compares paired screenshots. The skill step comes from the workspace.
type ReviewResultStep = 'claude_review' | 'codex_gate' | 'last_review' | 'design_review' | 'simplify' | 'task_check' | 'tests' | 'merge_check' | 'e2e' | 'implementer' | 'dashboard_screenshots' | 'visual' | 'skill';

// Screenshot paths are relative to the job directory and must appear in the result's evidence.
// Null commit or tree means unresolved. Null cases means no capture cases were recorded.
interface VisualFactsRow {
  target_commit: string | null;
  change_tree: string | null;
  profile_sha256: string | null;
  cases: Array<{
    // Case numbering starts at 1.
    index: number;
    id: string;
    label: string;
    status: 'equal' | 'different' | 'failed';
    side: 'base' | 'change' | 'both' | null;
    reason: 'setup_failed' | 'capture_failed' | 'timeout' | 'artifact_invalid' | 'dimension_mismatch' | null;
    files: { base?: string; change?: string; diff?: string; failure?: string };
  }> | null;
}

// What the bytes of a file that a command left are.
interface StepFileInfo {
  kind: 'picture' | 'sound' | 'text' | 'download';
  type: string;
}

type VisualVerdictRow = { kind: 'expected'; criterion: string; text: string } | { kind: 'unexpected'; reason: string };

type RoundCause = 'first' | 'review' | 'tests' | 'message' | 'other' | 'unknown';
type CauseNote = 'guard' | 'conflict' | 'checks' | 'answer';

// In dollars. Null means that nothing is known. Not complete means that a part is not known.
interface RoundCost {
  usd: number | null;
  complete: boolean;
}

interface StopWait {
  code: string;
  message: string | null;
  at: string;
  // Null while the stop is open.
  until: string | null;
}

// before has the costs of the workflow steps before the first change, outside those that no round has.
interface RoundCauses {
  rounds: Array<{ number: number; cause: RoundCause; note: CauseNote | null } & RoundCost>;
  before: RoundCost | null;
  outside: RoundCost | null;
  stops: StopWait[];
}

// One cause that the watcher found. round and at are those of the quoted text, each where it has one.
interface WatcherClaim {
  kind: 'new_request' | 'repeated_work' | 'refused_tool' | 'missing_in_text' | 'other';
  text: string;
  quote: string;
  guess: boolean;
  round: number | null;
  at: string | null;
}

// Why a run was expensive or had stopped. Without a summary the reading failed, and error says why.
interface WatcherShown {
  run: string;
  // The last round that it saw.
  round: number;
  expensive: boolean;
  stopped: boolean;
  // What the job had cost by then.
  job: RoundCost;
  model: string;
  read_at: string;
  cost: RoundCost;
  summary: string | null;
  claims: WatcherClaim[];
  error: string | null;
}

interface JobDetail {
  job: JobSummary;
  // Only for a job with a round or a stop because of a problem, when they could be counted.
  round_causes?: RoundCauses;
  // Only for a run that the watcher has read.
  watcher?: WatcherShown;
  // Only for a workflow without an Implementer, also after its end.
  own_steps?: OwnStepsView;
  // Only at a question that offers drafts. Its step and the number of its saved answers name the visit.
  // source is the visit that wrote the drafts, by its session, and is absent while none can be shown.
  // again is there where a No runs that step again, with the most returns that its route takes.
  question?: {
    step: string;
    answers: number;
    source?: { step: string; attempt: string; drafts: Array<{ text: string; path: string | null; line: number | null }> };
    again?: { cap: number; spent: boolean };
  };
  // Only for a workflow where a step leaves files: from a step's ID to the session of its last
  // visit, for the visits that left some.
  step_files?: { latest: Record<string, string> };
  iterations: IterationRow[];
  mr: boolean;
  mr_title: string | null;
  confirm_actions: string[];
  ledger: LedgerEntry[];
  settle_ids: string[];
  // Null when the stop does not offer findings.
  stop_findings: StopFindings | null;
  explanation: ExplanationRecord | null;
  last_review?: LastReviewView | null;
  // A quick_fix event marks an iteration that skipped review.
  history?: Array<{ ts: string; to?: string; event?: string; iteration?: number }>;
  steps_facts?: {
    gate_level: 'none' | 'light' | 'full' | null;
    // Null means the step's eligibility is unknown.
    enabled: Record<'claude_review' | 'codex_gate' | 'tests' | 'e2e' | 'mr_text', boolean | null>;
    active: string[];
    checks: Record<'tests' | 'e2e', 'running' | 'passed' | 'failed' | 'unavailable' | 'accepted_failing' | null>;
    // A new MR preparation clears any earlier MR-text prompt.
    mr_prompt: boolean;
    landing: { ownership: 'owned' | 'free' | 'unresolved'; outcome: 'held' | 'refused' | 'updated' | null };
    // Elapsed time and the limit can accompany the spec count.
    cypress_progress?: string;
  };
  // In start order, including Task checks of any version of this ticket's Task file.
  // The reader never throws for unreadable results. The field is absent if none can be read.
  review_results?: Array<{
    schema_version: 1;
    step: ReviewResultStep;
    attempt: string;
    iteration: number | null;
    status: 'pass' | 'findings' | 'fail' | 'needs_human';
    reason: string | null;
    classic_reason: string | null;
    reused_from: number | null;
    omissions: Array<{
      kind: 'log' | 'summary' | 'screenshot' | 'exclusions' | 'artifacts';
      reason: 'redaction unavailable' | 'output withheld' | 'write failed' | 'unsafe path' | 'too large' | 'invalid';
    }>;
    // A screenshot note names its failing spec. Comparison uses the frozen delivery target.
    // Open command evidence through the job's /evidence route with the saved attempt and path.
    evidence: Array<{ kind: 'log' | 'summary' | 'screenshot' | 'comparison'; path: string; note: string; producer: string; created_at: string }>;
    // Redacted list of known failures the e2e run skipped. Absent if none were recorded.
    exclusions?: string[];
    visual?: VisualFactsRow;
    // For a skill result, this is the workflow step ID that produced it.
    step_id?: string;
    // What a workflow step's launch left. Only a command has exit_code, null when it ended without
    // one. A command or a session has files, when it left some. Only a step that a person answered has
    // answer. Only a judgement has changes_requested.
    own?: {
      workflow_attempt: string; started_at: string; ended_at: string; summary: string; error: string | null; left_out: number;
      exit_code?: number | null; files?: Array<{ path: string; bytes: number; sha256: string }>; answer?: 'yes' | 'no'; changes_requested?: number; routable: boolean;
    };
    findings: Array<{ severity: 'blocker' | 'major' | 'nit' | 'advice'; path: string | null; line: number | null; text: string; source: string }>;
    // A missing executor of a Task check or of a workflow step means Claude. The supplemental Codex
    // run of a Task check is separate.
    metrics: {
      seconds: number | null;
      cost_usd: number | null;
      tokens: { input: number; cached_input: number; output: number } | null;
      model: string | null;
      model_version: string | null;
      effort: string | null;
      role: 'only' | 'joint' | 'primary' | 'supplemental' | 'advisory';
      executor?: 'claude' | 'codex';
      codex?: {
        seconds: number | null;
        cost_usd: number | null;
        tokens: { input: number; cached_input: number; output: number } | null;
        model: string | null;
        model_version: string | null;
        effort: string | null;
        role: 'only' | 'joint' | 'primary' | 'supplemental' | 'advisory';
      };
    };
  }>;
  // The hand-over is bound to the run's created_at. Criteria quote the approved Task.
  // Includes interrupted hand-overs and prepared jobs awaiting review.
  ready_to_test?: {
    status: 'ready' | 'handed_over' | 'awaiting' | 'interrupted';
    run: string;
    reason: string | null;
    tree: string | null;
    criteria: string[];
    gaps: Array<{
      code: 'command_unavailable' | 'command_failed' | 'proof_missing' | 'tree_changed' | 'proof_ambiguous' | 'tree_unavailable' | 'evidence_unavailable'
        | 'no_approval' | 'history_unreadable' | 'no_criteria' | 'checklist_unavailable' | 'package_unavailable';
      step: 'tests' | 'e2e' | null;
    }>;
    // available means the evidence file can be read.
    evidence: Array<{ step: 'tests' | 'e2e'; iteration: number; attempt: string; path: string; label: string; accepted_failure: boolean; available: boolean }>;
  };
  // Confirm sends the staged result's SHA-256 so an approval cannot cover new differences.
  // The field is null without a readable result with differences. confirmed is null until approval.
  visual_confirmation?: { sha256: string; confirmed: { at: string; actor: 'cli' | 'dashboard' } | null } | null;
  // Advisory only. Expected verdicts show a scrubbed criterion from the frozen Task.
  // Null means there is no valid verdict batch for the current capture.
  visual_judgement?: { sha256: string; verdicts: Record<string, VisualVerdictRow> } | null;
  delivery?: DeliveryView;
  // Null when the checkpoint is missing or unreadable.
  workflow_confirmation?: WorkflowConfirmationView | null;
  // A ready preview exposes its port and URL only on the local listener.
  preview?: { created_at: string; at: string; saved: string } & (
    | { status: 'starting' }
    | { status: 'unavailable'; reason: 'snapshot_unavailable' | 'checkout_unverified' | 'port_busy' | 'sandbox_unavailable' | 'startup_failed' | 'readiness_timeout' | 'process_exited' }
    | { status: 'ready'; port?: number; url?: string }
  );
}

// Proof is for the delivered revision.
type CheckProof = 'passed' | 'accepted_failure' | 'missing' | 'not_required';
interface LandingStep {
  label: string;
  state: 'done' | 'current' | 'waiting' | 'failed';
  detail: string | null;
}
// The receipt time is UTC.
interface WorkflowDecisionBatchReceipt {
  batch_id: string;
  answer: 'yes' | 'no';
  answered_at: string;
}

// Only pending batches take answers. Proposal payloads can be any JSON and render as text.
interface WorkflowDecisionBatchView {
  selector: string;
  kind: 'urgent' | 'ordinary';
  disposition: 'pending' | 'yes' | 'no' | 'manual' | 'stale';
  proposals: Array<{ request_id: string; head: string | null; action: string; handler: string | null; reason: string; payload: unknown }>;
  receipt: WorkflowDecisionBatchReceipt | null;
}

// Manual follow-ups are correction IDs.
interface WorkflowConfirmationView {
  batches: WorkflowDecisionBatchView[];
  manual_follow_up: string[];
}

interface DeliveryView {
  auto_land: boolean;
  // The landing has an unfinished install update.
  update_pending: boolean;
  // True only when the view has steps and the log shows a merge that the factory did not make.
  merged_outside_factory: boolean;
  mode: 'manual' | 'automatic';
  reason: string | null;
  // End time of the test pass that proves delivery. Reuse keeps the original pass's time.
  test_passed_at: string | null;
  conflict_files: string[];
  steps: LandingStep[];
  evidence: { tests: CheckProof; e2e: CheckProof };
}
// The archive identifies the run by created_at.
interface ArchivedMrView {
  workspace: string;
  ticket: string;
  created_at: string;
  branch: string;
  base: string;
  notes: string;
  // Null when the archived run kept no MR text.
  text: string | null;
  mr: JobMr | null;
  delivery: DeliveryView;
  // An unreadable or invalid record is 'broken'. Absent for a missing, empty, or mismatched record.
  messages?: MessageView[] | 'broken';
}
// The same address answers with this one for a workflow of own steps alone. Only this one has a kind.
interface ArchivedResultsView {
  kind: 'results';
  workspace: string;
  ticket: string;
  created_at: string;
  // In the order of the workflow. Null when the saved workflow or its checkpoint cannot be verified.
  steps: ArchivedStep[] | null;
}
type ArchivedStep =
  | { step: string; state: 'saved'; result: ArchivedResult }
  | { step: string; state: 'left_out' | 'not_run' | 'unavailable'; result: null };
interface ArchivedResult {
  // The session and the iteration name the visit whose files these are.
  attempt: string;
  iteration: number;
  status: 'pass' | 'findings' | 'fail' | 'needs_human';
  summary: string;
  error: string | null;
  findings: NonNullable<JobDetail['review_results']>[number]['findings'];
  // Comments that the record does not hold.
  left_out: number;
  answer?: 'yes' | 'no';
  exit_code?: number | null;
  changes_requested?: number;
  files?: Array<{ path: string; bytes: number }>;
}
interface MessageView {
  step: string;
  status: 'pending' | 'sent' | 'failed';
  attempts: number;
  attempted_at: string | null;
  // The first try is due at once. Only a scheduled retry has a UTC time here.
  next_at: string | null;
  reason: string | null;
  text: string;
}
// Use the exact created_at from job.json to link to the archived run.
type MessageHistoryItem = { ticket: string; run: string } & Omit<MessageView, 'text'>;

interface MergeRequestStatus {
  number: number;
  state: string;
  draft: boolean;
  mergeable: boolean | null;
  reason?: string;
  checks?: string;
  merged_at?: string;
  author_id?: string;
  pipeline?: { state: 'passed' | 'failed' | 'running' | 'other'; text: string; url: string | null };
}

interface CheckOutput {
  paraphrase: string;
  findings: Array<{ kind: string; severity: 'blocker' | 'major' | 'nit'; where: string; problem: string; expected: string }>;
  files: Array<{ path: string; action: 'create' | 'modify' | 'delete' }>;
  verdict: 'ready' | 'not_ready';
}
interface CheckView {
  check: {
    status: 'checked' | 'failed'; output: CheckOutput | null; error: string | null; model: string | null; cost_usd: number | null; ended_at: string;
    // Missing executor means Claude. Null effort means none. Missing effort means unknown.
    executor?: 'claude' | 'codex'; effort?: string | null; codex_tokens?: { input: number; cached_input: number; output: number };
    codex?: { status: 'checked' | 'failed'; output: CheckOutput | null; error: string | null; model: string | null };
    own_steps?: Array<{ id: string; findings: 'fix' | 'comments'; output: { summary: string; findings: CheckOutput['findings'] } | null }>;
  } | null;
  stale: boolean;
  running: boolean;
  check_reason: string | null;
  points_proposal?: PointsProposal;
  // The step has no run field if it had no session. Unknown measurements are null.
  step_lines?: Array<{ text: string; failed: boolean; run?: { model: string | null; cost_usd: number | null; ms: number | null } }>;
  // These steps are from the current plan when check describes a different revision.
  own_steps?: NonNullable<CheckView['check']>['own_steps'];
}

// Only Tasks without points get a proposal.
interface PointsProposal {
  points: 1 | 2 | 3 | 5 | 8 | 13 | null;
  split: boolean;
  reason: string;
  sha256: string;
  proposal_id: string | null;
}

interface ChangesIndex {
  base: { ref: string; commit: string | null };
  iterations: Array<{ n: number; base_commit: string | null }>;
}

interface ListedFile {
  path: string;
  status: 'added' | 'modified' | 'deleted';
  additions: number;
  deletions: number;
  binary: boolean;
  unavailable: boolean;
}

interface ChangesList {
  files: ListedFile[];
  more: boolean;
}

type FileVersion =
  | { kind: 'text'; text: string }
  | { kind: 'absent' }
  | { kind: 'binary' }
  | { kind: 'too_large' }
  | { kind: 'unavailable'; reason: string };

interface MrView {
  title: string;
  body: string;
  factory: { title: string; body: string };
  edited: boolean;
  factory_new_at: string | null;
  branch: string;
  base: string;
  branch_editable: boolean;
  branch_reason: string | null;
  base_editable: boolean;
  base_reason: string | null;
  problems: MrProblem[];
  pushed: boolean;
  pushed_at: string | null;
  editable: boolean;
  readonly_reason: string | null;
  target: { host: string | null; repository: string | null };
  // A workspace MR template requires exactly its level-two headings in order.
  // required_headings includes the Markdown heading prefixes.
  rules: {
    // commit_types is empty when the title pattern has no {type}.
    title: { source: string; flags: string; shown: string }; commit_types: string[]; max_header_chars: number;
    required_headings: string[]; exact_headings: boolean; manual_claim: { source: string; flags: string };
  };
  commit: { title: string; body: string } | null;
  commit_differs: boolean;
  // The full commit ID resolved for an as-is or handed-over push. Null if unavailable.
  // A plain push sends prepared_commit instead.
  push_commit: string | null;
  // Markdown for the user. Keep it out of the MR text.
  notes: string;
}
interface MrProblem {
  field: 'title' | 'body' | 'branch' | 'base';
  message: string;
}

type StreamWho = 'implementer' | 'claude' | 'codex' | 'you' | 'factory' | 'mr';
interface StreamItem {
  severity: string;
  path: string;
  problem: string;
  expected: string;
  id: string | null;
}
// service: true hides the entry until Show everything is on, false keeps it visible. Without it the kind and
// the wording decide (isService in job-rounds.ts).
type StreamEntry = { k: string; ts: string | null; it: number; who: StreamWho; service?: boolean } & (
  | { t: 'prompt'; kind: 'implement' | 'fix' | 'mr' | 'conflict' | 'continue'; text: string; first: string; task_changed: boolean; fix_n?: number; fix?: string; images?: string[] }
  | { t: 'user'; text: string; task_changed: boolean; images?: string[] }
  | { t: 'text'; text: string }
  | { t: 'tool'; id: string; line: string; detail: string }
  | { t: 'tool_result'; id: string; out: string; result: string; err: boolean }
  | { t: 'result'; turns: number | null; ms: number | null; cost: number | null }
  | { t: 'state'; from: string | null; to: string; code: string | null; msg: string | null; text?: string; stop_code?: string; stop_kind?: StopKind }
  | { t: 'verdict'; verdict: string; effective: string | null; summary?: string; items?: StreamItem[] }
  | { t: 'changes'; files: number; paths: string[] }
  | { t: 'simplify'; suggestions: Suggestion[]; saves_lines: number }
  | { t: 'last_review'; comments: number; error: string | null }
  | { t: 'own_step'; step: string; summary: string; comments: number; to_fix: number; files?: Array<{ path: string; bytes: number }>; attempt?: string; exit_code?: number | null; answer?: 'yes' | 'no'; changes_requested?: number;
      // Only where Codex read. The tokens are left out when they are unknown.
      executor?: 'codex'; tokens?: { input: number; cached_input: number; output: number }; error: string | null; findings: NonNullable<JobDetail['review_results']>[number]['findings'] }
  // Missing check means the test command. A null failing count means the count is unknown.
  // A GitHub no_result means the factory runs the tests locally.
  | { t: 'tests'; run: string; command: string; check?: 'e2e'; github?: { url: string } }
  | { t: 'tests_result'; run: string; command: string; outcome: string; exit_code: number | null; timed_out: boolean; ms: number | null; reason: string | null; tail: string; tail_truncated: boolean; check?: 'e2e'; failing?: number | null;
      github?: { url: string; failed?: string; no_result?: string; replaced?: true; moved?: string } }
  | { t: 'note'; text: string }
);

interface StreamPage {
  entries: StreamEntry[];
  next: number;
  end: boolean;
}
// The event log line number is zero-based.
interface StreamLine {
  line: number;
  entries: StreamEntry[];
}

interface TicketEntry {
  workspace: string;
  ticket: string;
  title: string;
  base: string;
  draft: boolean;
  owner: TicketOwner;
  planning_chat: string | null;
  job: JobState | null;
  lands_after: DependencyRow[];
  attachments: Array<{ name: string }>;
  // The workflow that the Task names, null when it names none. Absent when its header is refused.
  workflow?: string | null;
  // Copy the message if it is too long for a ChatGPT link or Claude Code owns the plan.
  conversation: { message: string; url: string | null };
  check?: CheckSummary | null;
}
interface TicketRow extends TicketEntry {
  queue_position: number | null;
  queue_error: { code: string; message: string } | null;
  queue_reason: string | null;
  queue_force: boolean;
  // A failed fetch defers this entry until its retry time.
  queue_retry: { code: 'fetch_failed'; at: string; retries: number } | null;
  // ISO 8601 timestamp for a planning session awaiting the user.
  planner_waiting_since: string | null;
  // ISO 8601 timestamp. Null outside the queue.
  queue_queued_at: string | null;
}
// Queue positions start at 1.
type QueuedRow = TicketRow & { queue_position: number };

interface CheckSummary {
  state: 'none' | 'ready' | 'not_ready' | 'failed' | 'not_needed';
  check_reason: string | null;
  stale: boolean;
  running: boolean;
  blockers: number;
  majors: number;
  start_note: string | null;
}

type TicketOwner = 'chatgpt' | 'claude_code';

type DependencyState = 'merged' | 'pushed' | 'running' | 'completed' | 'planned' | 'missing';
interface DependencyRow {
  workspace: string;
  ticket: string;
  state: DependencyState;
}
interface JobDependencies {
  workspace: string;
  ticket: string;
  lands_after: DependencyRow[];
}
type ChainState = 'merged' | 'submitted' | 'ready' | 'on_part' | 'stopped' | 'working' | 'completed' | 'planned';
// The part number comes from N in the Task's slice: N/M.
interface ChainPart {
  ticket: string;
  n: number;
  base: string;
  state: ChainState;
}
// ticket names the main Task. count is the largest M. Parts are in part-number order.
interface ChainRow {
  workspace: string;
  ticket: string;
  count: number;
  parts: ChainPart[];
}

interface ArchivedRow {
  workspace: string;
  ticket: string;
  title: string;
}

interface WorkspaceRow {
  name: string;
  path: string;
  liveJobs: number;
  problem: string | null;
  handoff: HandoffMode | null;
  color: string;
  label?: string;
  app: string;
  description: string | null;
  derived_description: string | null;
  digest: { track: boolean; my_work: boolean };
  vision?: true;
  auto_land?: true;
  // Whether the workspace may enable auto_land.
  auto_land_eligible?: true;
  // Fall back to the planner if the workflow cannot load.
  planning_source: PlanningSource;
  planning_problem: string | null;
  jira_available: boolean;
  suggested_key: string | null;
  auto_planner?: true;
}

type PlanningSource = 'planner' | 'jira';

interface JiraPoints {
  issue: string;
  raw: number;
  points?: number;
}

interface RefreshedPlan {
  changed: boolean;
  sha256: string;
  jira_points: JiraPoints | null;
}

interface QueueView {
  max_running: number;
  running: number;
  // Includes every workspace.
  queued_total: number;
  held: boolean;
  hold_reason: string | null;
  next: { workspace: string; ticket: string } | null;
  // Carries the resource gate's reason for delaying the next ticket.
  next_text?: string;
  on_limit: OnLimitRule;
  limit_hold: { parked: number; resets_at: string | null } | null;
  // Usage-limit and automatic-landing holds never count as manual.
  manual_hold: boolean;
}

interface DigestSettings {
  // Times use HH:MM and sort earliest first.
  times: string[];
  weekdays_only: boolean;
  language: string;
}

interface WorkspacesPayload {
  workspaces: WorkspaceRow[];
  handoff_default: HandoffMode;
  digest: DigestSettings;
}

// A missing changed field means the event covers all tickets.
interface TicketsPayload {
  tickets: TicketRow[];
  archived: ArchivedRow[];
  job_lands_after: JobDependencies[];
  chains: ChainRow[];
  queue: QueueView | null;
  changed?: Array<{ workspace: string; ticket: string }>;
}

interface CheckRound {
  ended_at: string;
  mode: 'full' | 'follow_up';
  verdict: 'ready' | 'not_ready' | 'failed';
  cost_usd: number | null;
}

// Ticket history is newest first.
interface TicketPage {
  ticket: TicketEntry;
  // jira_source is the saved issue URL, or null for a planner Task.
  // mtime is the file's last write time in ISO 8601.
  task: { text: string; sha256: string; mtime: string; jira_source: string | null };
  check_automatic: boolean;
  plan: TicketPlan;
  check: CheckView | null;
  check_rounds: number;
  check_usd: number;
  check_usd_complete: boolean;
  // Newest first.
  check_round_list: CheckRound[];
  history: TimelineEntry[];
  // Approval applies only to task.sha256.
  plan_approved_at: string | null;
  planner_session: PlannerSessionView | null;
  // Newest first.
  prototypes: PrototypeEntry[];
}
interface TicketPlan {
  starts_from: string;
  files: Array<{ path: string; sensitive: boolean }>;
  scoped: boolean;
  waits_for: PlanDependency[];
  size: 'small' | 'medium' | 'complex';
  kind: 'mechanical' | 'preparation' | 'change' | 'switch' | 'cleanup';
  points: number | null;
}
type TimelineKind = 'created' | 'written' | 'edited' | 'fix_added' | 'queued_by_itself' | 'plan_approved' | 'revised' | 'checked' | 'started' | 'changed_outside' | 'note';
interface TimelineEntry {
  ts: string | null;
  kind: TimelineKind;
  by: 'you' | 'context_owner' | 'factory' | 'file' | null;
  text: string;
}
// A dependency in another workspace uses <workspace>/<ticket>.
interface PlanDependency {
  ticket: string;
  state: DependencyState;
  merged: boolean;
}
// result_of is the iteration whose result opened the session. Null means plan discussion.
interface PlannerSessionView {
  name: string;
  started_at: string;
  link: string | null;
  result_of: number | null;
}
interface PrototypeEntry {
  name: string;
  modified: string;
}

// Digests sort by start time, newest first.
interface DigestList {
  running: boolean;
  digests: DigestSummary[];
}
interface DigestSummary {
  id: string;
  trigger: 'scheduled' | 'manual';
  ended_at: string;
}

interface DigestRecord {
  id: string;
  started_at: string;
  ended_at: string;
  period: { from: string; to: string };
  daily_days?: { yesterday: { from: string; to: string }; today: { from: string; to: string } };
  language: string;
  workspaces: DigestWorkspace[];
  daily_sources: DigestDailySource[];
  output: DigestOutput | null;
  cost_usd: number | null;
  error: string | null;
  notes: string[];
  // Read a missing list as empty.
  in_progress?: DigestInProgress[];
}
interface DigestInProgress {
  workspace: string;
  app: string;
  ticket: string;
  title: string;
  state: JobState;
  stop_code: string | null;
  iteration: number;
  since: string;
}
// text uses the digest's language. en is English. A bare string uses the digest's language.
type DigestText = string | { text: string; en: string };
interface DigestWorkspace {
  name: string;
  app: string;
  track: boolean;
  fetch: { message: string | null; notes: string[] };
  git: DigestGit | null;
  error: string | null;
}
interface DigestGit {
  main: string;
  landed: DigestLanded[];
  branches: DigestBranch[];
  notes: string[];
}
interface DigestLanded {
  sha: string;
  full_sha: string;
  author: string;
  mine: boolean;
  date: string;
  subject: string;
  ticket: string | null;
  dirs: string[];
  stat: string;
}
interface DigestBranch {
  name: string;
  local: boolean;
  author: string;
  mine: boolean;
  age_days: number;
  ahead: number;
  behind: number;
  local_only: number;
  subject: string;
  landed: boolean;
  overlap?: string[];
}
interface DigestDailySource {
  app: string;
  workspaces: string[];
  // A saved commit without landed does not say whether it reached the main branch.
  commits: Array<{ sha: string; ref: string; date: string; subject: string; workspace: string; landed?: boolean }>;
  // Read a missing list as empty.
  jobs?: Array<{ workspace: string; ticket: string; title: string; state: 'handed_over' | 'pushed' | 'merged' | 'completed'; at: string }>;
}
interface DigestOutput {
  repos: Array<{
    name: string;
    headline: DigestText;
    merged: Array<{ sha: string; problem: DigestText }>;
    branches: Array<{ ref: string; what: DigestText }>;
    impact_on_me: DigestText[];
  }>;
  cross_repo: DigestCross[];
  dailies: DigestDaily[];
}
interface DigestCross {
  ticket: string;
  by_workspace: Readonly<Record<string, DigestText>>;
  for_me: DigestText;
}
interface DigestItem {
  topic: DigestText;
  text: DigestText;
  tickets: string[];
}
// A daily can store yesterday as bare texts. Read missing today_done as empty.
interface DigestDaily {
  app: string;
  workspaces: string[];
  yesterday: Array<DigestItem | DigestText>;
  today_done?: DigestItem[];
  problems: DigestText[];
  plan: DigestText[];
  next: DigestText[];
}

type StatsRole = 'implementer' | 'claude_review' | 'simplify' | 'last_review' | 'codex_gate' | 'task_check' | 'digest' | 'explanation' | 'watcher';
type StatsCostRole = Exclude<StatsRole, 'codex_gate'>;
interface StatsFindings {
  blocker: number;
  major: number;
  nit: number;
}
interface StatsClaudeTokens {
  input: number;
  output: number;
}
interface StatsGateTokens {
  input: number;
  cached_input: number;
  output: number;
}
interface StatsDayRow {
  day: string;
  cost: Readonly<Record<StatsCostRole, number>>;
  codex_tokens: StatsGateTokens;
  started: number;
}
interface StatsRoleRow {
  role: StatsRole;
  cost_usd: number | null;
  complete: boolean;
  tokens: StatsClaudeTokens | StatsGateTokens | null;
  runs: number;
}
interface StatsWorkspaceRow {
  workspace: string;
  cost: Readonly<Record<Exclude<StatsCostRole, 'digest'>, number>>;
  total_usd: number;
  codex_tokens: number;
  jobs_started: number;
  median_time_to_ready_s: number | null;
}
interface StatsStageRow {
  stage: 'claude_review' | 'codex_gate' | 'task_check';
  runs: number;
  failed: number;
  findings: StatsFindings;
  fixed: number;
  tickets: number | null;
  cost_usd: number | null;
  tokens: StatsClaudeTokens | StatsGateTokens | null;
}
interface StatsTaskCheckModeRow {
  mode: 'full' | 'follow_up';
  runs: number;
  failed: number;
  cost_usd: number;
  cost_complete: boolean;
  usd_per_run: number | null;
  started: number;
  over_two: number;
  over_two_share: number | null;
}
interface StatsSecondOpinion {
  iterations: number;
  caught: number;
  findings: number;
  fixed: number;
  cases: Array<{ workspace: string; ticket: string; archived: boolean; iteration: number; findings: number; fixed: number }>;
}
interface StatsArmRow {
  arm: 'on' | 'off';
  jobs: number;
  delivered: number;
  aborted: number;
  cost_usd: number;
  cost_complete: boolean;
  usd_per_delivered: number | null;
  median_iterations: number | null;
  codex_findings: number;
  codex_findings_per_job: number | null;
}
interface StatsFixSessionArmRow extends Omit<StatsArmRow, 'arm'> {
  arm: 'fresh' | 'resume';
  mean_iterations: number | null;
  fix_round_usd: number | null;
  fix_round_complete: boolean;
}
interface StatsFindingsChecklistArmRow extends Omit<StatsArmRow, 'arm'> {
  arm: 'with' | 'without';
  codex_fix_verdicts: number;
  codex_fix_verdicts_per_job: number | null;
  mean_iterations: number | null;
  implementer_usd: number;
  implementer_complete: boolean;
  implementer_usd_per_delivered: number | null;
}
interface StatsJobRow {
  workspace: string;
  ticket: string;
  archived: boolean;
  title: string | null;
  state: JobState;
  created_at: string;
  // Only a completed job has it: the time of its finish.
  completed_at?: string;
  iterations: number;
  cost_usd: number;
  cost_complete: boolean;
  codex_tokens: number;
  claude: StatsFindings;
  codex: StatsFindings;
  time_to_ready_s: number | null;
  plan_checks: number;
  plan_check_usd: number;
  plan_check_usd_complete: boolean;
}
type StatsTarget =
  | { kind: 'job'; workspace: string; ticket: string; archived: boolean }
  | { kind: 'ticket'; workspace: string; ticket: string }
  | { kind: 'digest'; id: string };
// The runs that completed without a change. The weeks are local Mondays, newest first.
interface StatsCompletedRuns {
  weeks: Array<{ week: string; count: number }>;
  median_elapsed_s: number | null;
  // The known amounts. Null when none was measured.
  cost_usd: number | null;
  cost_complete: boolean;
}
// What one of the two reviews or one reader of a plan ran, found and used in the period. An own step
// that reads plans has its ID and the vendor that read in id.
interface StatsReviewCheckRow {
  id: 'codex_gate' | 'claude_review' | 'claude_plan_check' | 'codex_plan_check' | `plan_step:${string}:${'claude' | 'codex'}`;
  // Attempts with a verdict and failed ones, and the failed ones alone.
  runs: number;
  failed: number;
  // Findings rated blocker or major: the sum of fixed, dropped, open and unknown.
  serious: number;
  fixed: number;
  // The part of fixed that no answer proves.
  inferred: number;
  dropped: number;
  open: number;
  unknown: number;
  // The serious findings that only this reader saw. high adds those that the others may have described
  // in other words. Null when nothing of it was compared.
  only: { low: number; high: number } | null;
  // Null when nothing of it is known.
  usd: number | null;
  tokens: number | null;
  seconds: number | null;
  // The amounts that an attempt of the period lacks.
  at_least: Array<'usd' | 'tokens' | 'seconds'>;
  // The same numbers by the size that the Task names, null without one, and by local week, its Monday as
  // YYYY-MM-DD, the newest first. One with neither an attempt nor a finding is left out. only is null
  // where that of the check is, and where nothing of the part was compared and no finding of it counts.
  by_size: Array<Omit<StatsReviewCheckRow, 'id' | 'by_size' | 'by_week'> & { size: 'small' | 'medium' | 'complex' | null }>;
  by_week: Array<Omit<StatsReviewCheckRow, 'id' | 'by_size' | 'by_week'> & { week: string }>;
}
interface StatsPayload {
  generated_at: string;
  period: { from: string; to: string };
  workspaces: string[];
  now: { running: number; waiting_for_you: number; paused: number; queued: number | null };
  totals: {
    cost_usd: number;
    codex_tokens: StatsGateTokens;
    jobs_started: number;
    // completed is absent when no run completed without a change.
    jobs_finished: { total: number; pushed: number; aborted: number; failed: number; completed?: number };
    median_time_to_ready_s: number | null;
    median_iterations: number | null;
  };
  // Absent when no run of the weeks completed without a change.
  completed_runs?: StatsCompletedRuns;
  // In the order of the table. One with neither an attempt nor a finding in the period has no row.
  reviews_and_checks: StatsReviewCheckRow[];
  // The rounds in which both reviews gave a verdict with a readable end, and the plan checks in which at
  // least two readers gave an answer. With both at 0 what only one of them saw is not known.
  rounds_compared: number;
  plan_checks_compared: number;
  days_rows: StatsDayRow[];
  roles: StatsRoleRow[];
  by_workspace: StatsWorkspaceRow[];
  stages: StatsStageRow[];
  // Full checks come first.
  task_check_modes: StatsTaskCheckModeRow[];
  second_opinion: { codex_after_claude: StatsSecondOpinion; claude_after_codex: StatsSecondOpinion };
  arms: StatsArmRow[];
  arms_fix_session: StatsFixSessionArmRow[];
  arms_findings_checklist: StatsFindingsChecklistArmRow[];
  simplify: { offered: number; taken: number; skipped: number };
  jobs: StatsJobRow[];
  // at is the ISO timestamp the warning concerns.
  warnings: Array<{ kind: 'job_unusual' | 'review_churn' | 'stage_failing' | 'cost_spike'; text: string; at: string; target: StatsTarget | null }>;
  notes: { truncated: number; unreadable: number; events_skipped: number; digest_excluded: boolean };
}

interface WatcherReading extends WatcherShown {
  workspace: string;
  ticket: string;
  title: string | null;
  archived: boolean;
}

// A claim that a proposal rests on, as it was when the proposal was made, with its job.
interface WatcherProof extends WatcherClaim {
  workspace: string;
  ticket: string;
  title: string | null;
  // created_at of the job.
  run: string;
  // What that run is by now. Its ticket can have a newer run.
  standing: 'current' | 'archived' | 'gone';
}

// What to change, with what it could have saved at most.
interface WatcherProposal {
  id: string;
  // No answer holds one of its claims.
  open: boolean;
  title: string;
  change: string;
  where: 'ticket' | 'setting';
  // Null for a setting of all workspaces.
  workspace: string | null;
  // Only a setting has one.
  place: string | null;
  // The known costs. complete is false when one is missing.
  usd: number;
  complete: boolean;
  waited_ms: number;
  last_seen: string;
  proof: WatcherProof[];
}

// A proposal that the user has answered, as it was then.
interface WatcherAnswered extends Omit<WatcherProposal, 'open'> {
  answer: 'yes' | 'no';
  at: string;
  // The one that was created from it. standing: it has a current job, only archived ones, or none.
  ticket: { workspace: string; ticket: string; standing: WatcherProof['standing'] } | null;
}

// The proposals of the last renewal that succeeded, the one that could have saved most first. They and what
// tells of that renewal are null while none has. error is that of the last try.
interface WatcherProposals {
  tried_at: string;
  error: string | null;
  renewed_at: string | null;
  model: string | null;
  jobs: number | null;
  cost: RoundCost | null;
  proposals: WatcherProposal[] | null;
  // The newest answer first.
  answered: WatcherAnswered[];
}

// The answer of api/watcher: the readings of the period, the newest first, with what they cost and what
// their jobs had cost. The proposals are the same for every period and workspace.
interface WatcherPayload {
  generated_at: string;
  period: { from: string; to: string };
  // Whether the explanations are turned on.
  on: boolean;
  cost: RoundCost;
  job: RoundCost;
  readings: WatcherReading[];
  // Null when none were tried yet.
  proposals: WatcherProposals | 'unreadable' | null;
}

interface GoalsMeasure {
  value: number | null;
  known: number;
  unknown: number;
}

interface GoalsActions {
  say: number;
  settle: number;
  accept: number;
  quick_fix: number;
}

interface GoalsTicket {
  workspace: string;
  ticket: string;
  points: number | null;
  runs: number;
  // Without a write before the first Start, use the earliest stored Task check's start.
  first_write: string | null;
  first_write_estimated: boolean;
  first_start: string;
  first_ready: string | null;
  landed_at: string;
  landing: 'merge_request' | 'merged_on_target';
  merged_at: string | null;
  to_merge_s: number | null;
  to_ready_s: number | null;
  claude_usd: GoalsMeasure;
  claude_tokens: GoalsMeasure;
  codex_tokens: GoalsMeasure;
  actions: GoalsActions;
  actions_user: number;
  actions_chat: number;
  actions_partial: boolean;
  findings_at_accept: number;
  findings_unknown: number;
  question_responses: GoalsResponses;
  plan_approval_count: number;
  // Approval times through landing, oldest first.
  plan_approval_times: string[];
}

// Response durations are in seconds.
interface GoalsResponseSource {
  answered: number;
  duration: GoalsMeasure;
}

interface GoalsResponses {
  implementer: GoalsResponseSource;
  coordinator: GoalsResponseSource;
}

// The mean counts measured responses only. It is null without any.
interface GoalsWeekResponseSource {
  answered: number;
  duration: GoalsSeries;
  mean_s: number | null;
}

interface GoalsWeekResponses {
  implementer: GoalsWeekResponseSource;
  coordinator: GoalsWeekResponseSource;
}

interface GoalsSeries {
  sum: number;
  points: number;
  tasks: number;
  per_point: number | null;
  covered: number | null;
  partial: number;
  unknown: number;
  unpointed: number;
}

// estimated counts Tasks with a known interval and an estimated first write.
interface GoalsIntervalSeries extends GoalsSeries {
  estimated: number;
}

// The week starts on Monday.
interface GoalsWeek {
  week: string;
  completed: number;
  pointed: number;
  points: number;
  to_merge: GoalsIntervalSeries;
  to_ready: GoalsIntervalSeries;
  claude_usd: GoalsSeries;
  claude_tokens: GoalsSeries;
  codex_tokens: GoalsSeries;
  actions: GoalsActions;
  actions_user: number;
  actions_chat: number;
  actions_partial: number;
  findings_at_accept: number;
  findings_unknown: number;
  question_responses: GoalsWeekResponses;
  plan_approval_count: number;
  human_mr_findings: GoalsHumanFindings;
  recorded_linked_bugs: GoalsLinkedBugs;
  tickets: GoalsTicket[];
}

interface GoalsHumanFindings {
  findings: number;
  covered: number;
  pending: number;
  gaps: number;
}
interface GoalsLinkedBugs {
  known: number;
  merge_time_known: number;
  link_gaps: number;
  maturity: 'mature' | 'immature' | 'unknown';
}

// A confirmed merge without a landing time.
interface GoalsTicketRef {
  workspace: string;
  ticket: string;
}

// The medians measure from each Task's first Start.
interface GoalsGroupWeek {
  completed: number;
  median_start_to_ready_h: number | null;
  median_start_to_landed_h: number | null;
}

interface GoalsOverviewWeek {
  week: string;
  factory: GoalsGroupWeek;
  product: GoalsGroupWeek;
  actions: GoalsActions;
  actions_user: number;
  actions_chat: number;
  actions_partial: number;
  actions_per_task: number | null;
  claude_usd: GoalsSeries;
  to_ready: GoalsIntervalSeries;
  to_merge: GoalsIntervalSeries;
}

// Includes the current Monday and the previous eleven, newest first.
interface GoalsOverview {
  first_pointed_week: string | null;
  weeks: GoalsOverviewWeek[];
  // The week before, from its Monday through the same local weekday and time as generated_at.
  last_week_by_now: { completed: number; actions_per_task: number | null; cost_per_point: number | null; factory_median_start_to_landed_h: number | null };
}

interface GoalsPayload {
  generated_at: string;
  // The service's local day at generated_at, as YYYY-MM-DD.
  local_date: string;
  workspace: string | null;
  workspaces: string[];
  weeks: GoalsWeek[];
  overview: GoalsOverview;
  coverage: { completed: number; pointed: number; undated: GoalsTicketRef[] };
  notes: { truncated: number; unreadable: number; events_skipped: number };
  budget_calibration: BudgetCalibration | null;
}

interface BudgetCalibrationRow {
  points: 1 | 2 | 3 | 5 | 8 | 13;
  provider: 'claude' | 'codex';
  unit: 'usd' | 'tokens';
  observed: number;
  measured: number;
  partial: number;
  without_usable_measurements: number;
  measured_share: number | null;
  median: number | null;
  proposed_warning: number | null;
  proposed_stop: number | null;
  reason: 'insufficient_samples' | 'unusable_median' | null;
}

interface BudgetCalibration {
  workspace: string;
  window_start: string;
  window_end: string;
  minimum_samples: number;
  rows: BudgetCalibrationRow[];
  coverage: {
    unpointed_runs: number;
    undated_landings: number;
    truncated: number;
    unreadable: number;
    events_skipped: number;
    scan_incomplete: boolean;
  };
}

type WorkflowViewSource = 'step' | 'setting' | 'default' | 'undeclared' | 'task_check';

type WorkflowViewSettingsFile = 'shared' | 'overlay';
// Only the page of an own file of differences has the last two: own is that file, base the own file
// that the workspace's settings under it extend.
type WorkflowViewFile = WorkflowViewSettingsFile | 'own' | 'base';
// Where a value comes from: a file, a setting of the environment or the factory.
type WorkflowViewFrom = WorkflowViewFile | 'setting' | 'default';

// when is the effective condition. template_when is the template's condition.
// The *_in fields name the file that supplied a value. Null means none of these files.
interface WorkflowViewStep {
  type: 'step';
  id: string;
  parent: string;
  origin: 'template' | 'inserted';
  added_in?: WorkflowViewSettingsFile | null;
  overlay_paths: string[];
  template_when: string | null;
  executor: string;
  executor_kind: 'agent' | 'command' | 'builtin' | 'human' | null;
  executor_handler: string | null;
  action: string;
  action_handler: string | null;
  // What a question asks, redacted. Null for every other step.
  question?: string | null;
  // Setting names only. Their values are in the selection's settings.
  action_settings?: Array<{ field: string; setting: string }>;
  // Names of fallback model and effort settings. A null name leaves the choice to the agent.
  // Plan-reading steps have no launch settings and inherit missing values from the plan check.
  launch_settings?: { model: string | null; effort: string | null } | null;
  model: string | null;
  model_from: WorkflowViewSource;
  model_in: WorkflowViewFile | null;
  effort: string | null;
  effort_from: WorkflowViewSource;
  effort_in: WorkflowViewFile | null;
  when: string | null;
  session: 'fresh' | { resume: string } | null;
  escalate: boolean | null;
  skills: string[];
  // Null means the step supplies no skill list or its launch cannot use one.
  skills_from?: 'step' | null;
  skills_in?: WorkflowViewFile | null;
  principles: string[];
  timeout_ms: number | null;
  budget: { cost_usd: number | null; codex_tokens: number | null } | null;
  optional: boolean;
  enabled: boolean;
  enabled_in?: WorkflowViewFile | null;
  // Simplify uses this setting when no file sets enabled.
  enabled_setting?: WorkflowViewSetting | null;
  // Skill steps default to fix, or to comments before Implement and in a workflow of the workspace's own
  // steps alone, where fail stands too. Other steps have null findings.
  findings?: 'fix' | 'comments' | 'fail' | null;
  findings_in?: WorkflowViewFile | null;
  floor: 'tests' | 'e2e' | 'review' | 'evidence' | null;
  command: string | null;
  lock: string | null;
  ports: number[];
  // A step of the workspace's own that stands before Implement, also one that is off.
  before_implement?: true;
}

// parent is null for the flow's root group. join is null for sequential groups.
interface WorkflowViewGroup {
  type: 'group';
  id: string;
  kind: 'sequential' | 'parallel';
  join: 'all_pass' | null;
  parent: string | null;
}

type WorkflowViewNode = WorkflowViewGroup | WorkflowViewStep;

// resolved_cap is the number the next job will get, including for a cap that names a setting.
// Each of answer and stop is null unless the condition requires exactly one fact of that kind.
interface WorkflowViewTransition {
  id: string;
  from: string;
  status: 'pass' | 'findings' | 'fail' | 'needs_human';
  to: string;
  when: string | null;
  cap: number | { setting: 'SF_MAX_ITERATIONS' | 'SF_GATE_MAX_ROUNDS' } | null;
  // Null if the transition has no cap.
  resolved_cap: number | null;
  direction: 'forward' | 'backward' | 'self';
  answer: 'accept' | 'say' | 'retry' | 'simplify' | null;
  stop: string | null;
  command: boolean;
}

// A null value from workspaces.json means each workspace can have its own value.
// Other null values are unset or unknown. A null source means the origin is unknown.
interface WorkflowViewSetting {
  name: string;
  value: string | number | boolean | null;
  source: 'environment' | 'default' | 'workspaces.json' | null;
}

interface WorkflowViewLimits {
  iterations: number | null;
  cost_usd: number | null;
  codex_tokens: number | null;
  stalled_review_rounds: number | null;
  stalled_gate_rounds: number | null;
  implementer_max_turns: number | null;
  implementer_turn_limit_continues: number | null;
  review_max_turns: number | null;
  gate_token_budget: { tokens_per_block: number; changed_lines_per_block: number } | null;
  tool_stall_minutes: number | null;
  technical_failure_retries: number;
}

interface WorkflowViewDiagnostic {
  message: string;
  file: string | null;
  line: number | null;
  column: number | null;
  problems: number;
}

// within is null for a top-level stage. The loop retains its cap when disabled.
interface WorkflowViewPlanningStage {
  id: string;
  label: string;
  executors: Array<{ kind: 'agent' | 'command' | 'builtin' | 'human'; handler: string }>;
  user: boolean;
  within: string | null;
  optional: boolean;
  when: string;
  does: string;
  facts: Array<{ label: string; value: string }>;
  settings: Array<{ name: string; readers: string[] }>;
  records: Array<{ name: string; writers: string[] }>;
  loop: { to: string; cap: string; rounds: number | null; enabled: boolean } | null;
  // Only the task_check stage has this policy.
  policy: WorkflowViewCheckPolicy | null;
  overlay_paths: string[];
  // Only the plan_revision stage has this policy.
  revision_policy: WorkflowViewRevisionPolicy | null;
  // Only the approval stage has this mode.
  approval_mode: WorkflowViewPolicyValue | null;
  // Only the request stage has this source.
  planning_source: WorkflowViewPolicyValue | null;
  // The planner session lists ChatGPT skills separately only if they differ from Claude's list.
  skills?: Array<{ agent: 'claude' | 'codex' | 'chatgpt'; skills: string[]; skills_from: 'step' | null; skills_in: WorkflowViewSettingsFile | null }>;
}

type WorkflowViewRevisionSource = WorkflowViewSettingsFile | 'workspaces.json' | 'SF_CODEX_MODEL' | 'SF_CODEX_EFFORT' | 'default';

// Null model or effort leaves the choice to Codex. Null rounds means the cap is unknown.
// A null from workspaces.json in the shared view means each workspace can have its own value.
interface WorkflowViewRevisionPolicy {
  enabled: { value: boolean | null; source: WorkflowViewRevisionSource };
  executor: { value: 'codex'; source: WorkflowViewRevisionSource };
  rounds: { value: number | null; source: WorkflowViewRevisionSource };
  model: { value: string | null; source: WorkflowViewRevisionSource };
  effort: { value: string | null; source: WorkflowViewRevisionSource };
  force_majors: { value: boolean | null; source: WorkflowViewRevisionSource };
}

// A null value can mean the executor chooses its own default or the value is unknown.
interface WorkflowViewPolicyValue {
  value: string | null;
  from: WorkflowViewSettingsFile | 'setting' | 'default';
  setting: string | null;
}

// Turns and the rule-file byte limit are strings.
interface WorkflowViewCheckPolicy {
  enabled: WorkflowViewPolicyValue;
  automatic: WorkflowViewPolicyValue;
  executor: WorkflowViewPolicyValue;
  codex_beside: WorkflowViewPolicyValue | null;
  claude: { model: WorkflowViewPolicyValue; effort: WorkflowViewPolicyValue; max_turns?: WorkflowViewPolicyValue };
  codex: { model: WorkflowViewPolicyValue; effort: WorkflowViewPolicyValue };
  rules_max_bytes?: WorkflowViewPolicyValue;
}

// Steps without their own model or effort inherit the plan check's Claude settings.
interface WorkflowViewPlanning {
  note: string;
  stages: WorkflowViewPlanningStage[];
  steps?: WorkflowViewStep[];
}

// Messages follow file order. to exposes the setting name and keeps the address private.
// sample fills in the message's placeholders with example Task data.
interface WorkflowViewLanding {
  note: string;
  stages: WorkflowViewPlanningStage[];
  messages: Array<{ id: string; to: string; text: string; sample: string; added_in: WorkflowViewSettingsFile }>;
}

// anchor is the Implement that the request names. "Add a step" stands right in front of the step row for
// before and right behind it for after.
interface WorkflowViewPlace {
  side: 'before' | 'after';
  anchor: string;
  row: string;
}

// The _shared selection uses the shared settings alone.
type WorkflowViewSelection =
  | {
    workspace: string; state: 'ok'; template_id: string; schema_version: 1; overlay: boolean; shared: boolean;
    // Present when the workspace's settings extend a workflow of its own: that file's label.
    own_file?: string;
    // Only on the page of one workflow: its file holds only differences, and the ID of the own file
    // that the settings under it extend.
    differences?: true; base_id?: string;
    // One line for people, as the workflow's file has it.
    description?: string;
    planning: WorkflowViewPlanning | null; landing?: WorkflowViewLanding;
    // Nodes are in depth-first order with the root group first. own_step_places lists where a step can
    // be added, and is missing on the page of one workflow.
    nodes: WorkflowViewNode[]; own_step_places?: WorkflowViewPlace[]; transitions: WorkflowViewTransition[]; limits: WorkflowViewLimits;
    // These are the next job's settings. Unknown entries can be omitted.
    job_limits?: Record<
      | 'stalled_review_rounds' | 'stalled_gate_rounds' | 'implementer_max_turns' | 'implementer_turn_limit_continues' | 'review_max_turns' | 'gate_token_budget'
      | 'tool_stall_minutes',
      { value: number | { tokens_per_block: number; changed_lines_per_block: number }; from: WorkflowViewFrom; setting: string }
    >;
    // A job with Claude review set to every skips the Codex gate.
    job_reviews?: Record<
      'claude_review' | 'gate_level' | 'gate_full_paths' | 'sensitive_paths',
      { value: string | string[]; from: WorkflowViewFrom; setting: string }
    >;
    settings: WorkflowViewSetting[];
    yaml: string; lines: Record<string, { start: number; end: number }>;
    choices?: Record<string, {
      // own means this settings file explicitly sets the choice, even to null.
      // below is the value that would apply if this file left the choice unset.
      agent?: 'claude' | 'codex'; values?: Array<string | number | boolean>; own: boolean;
      below: { value: string | number | boolean | null; from: WorkflowViewFrom | 'workspaces.json' | 'task_check'; setting: string | null };
      // The marks distinguish model names withheld from the response.
      mark?: string; below_mark?: string;
    }>;
    // For shared drafts, Preview and Save report which workspaces inherit and what they override.
    reach?: Array<{ workspace: string; reads: boolean | null; own: string[] }>;
  }
  | { workspace: string; state: 'invalid'; diagnostic: WorkflowViewDiagnostic };

interface TicketWorkflowChoice {
  id: string;
  description: string;
  code: boolean;
  default: boolean;
  problem: string | null;
}

interface WorkflowListRow extends TicketWorkflowChoice {
  source: 'own' | 'template' | 'invalid-name';
  // When the own file changed, null without one that can be read.
  changed_at: string | null;
  // True when the own file can be downloaded, also when it is no usable workflow.
  exportable: boolean;
  // True for the factory's workflow that the settings for all workspaces extend: made the default from its row, it follows them.
  follows_shared: boolean;
  // True for an own file that holds differences from the workspace's default, also when it cannot be used. It cannot be the default.
  follows_default: boolean;
}

interface WorkflowListPayload {
  // rows is null when the folder of the workspace's own workflows could not be listed.
  workspaces: Array<{ workspace: string; rows: WorkflowListRow[] | null }>;
}

interface WorkflowViewPayload {
  workspaces: string[];
  // The workflows that New ticket offers for this workspace.
  ticket_workflows?: TicketWorkflowChoice[] | null;
  selection: WorkflowViewSelection | null;
  // True when this listener serves the overlay editor's API, regardless of the selection.
  can_edit_overlay: boolean;
  form?: {
    models: { claude: string[]; codex: string[] }; efforts: { claude: string[]; codex: string[] };
    // Turning reviews off also disables workspace steps that read the change, except where the
    // selection has no Implementer.
    own_step?: 'runs' | 'reviews_off';
    // reads says whether the workspace inherits shared settings. A missing file inherits them.
    // Null means the file is unreadable or has no extends.
    // own lists choice paths explicitly set in the workspace's file or in the own workflow that it
    // extends. Rows follow workspace order.
    reach?: Array<{ workspace: string; reads: boolean | null; own: string[] }>;
  };
  // A null profile means the top level of Codex config or no configured value.
  codex_defaults?: { model: { value: string | null; profile: string | null }; effort: { value: string | null; profile: string | null } };
  // True means a valid HTTPS address exists. This map never carries the address itself.
  addresses?: Record<string, boolean>;
  // An empty list means no archived attempts were found. Omit history if archive listing fails.
  last_messages?: Record<string, MessageHistoryItem[]>;
}

// One workflow of the list. Its selection has no planning and no landing, and nothing can be edited.
interface WorkflowFilePayload extends WorkflowViewPayload {
  id: string;
  description: string;
  // The label that a diagnostic of this file has.
  file: string;
  // The file as it is saved, null when it cannot be read.
  saved_text: string | null;
  // Only an own file has these two, both null when it cannot be read: the digest of the bytes that
  // saved_text comes from, and why the file cannot be saved from here.
  saved_sha256?: string | null;
  edit_problem?: string | null;
}

// The workspace's default is shown on its settings page alone. An own file has what the editor needs.
interface WorkflowFileDefault {
  default: true;
  file: string;
  description: string;
  saved_text: string | null;
  saved_sha256: string | null;
  edit_problem: string | null;
}
type WorkflowFileAnswer = { default: true } | WorkflowFileDefault | WorkflowFilePayload;

// file is the label of the file at fault, which can be another one than the draft's. Coordinates are
// one-based.
interface WorkflowFileDiagnostic {
  code: 'workflow_file_invalid';
  file: string;
  line: number | null;
  column: number | null;
  message: string;
}
type WorkflowFileCheck =
  | { valid: true; projection: Extract<WorkflowViewSelection, { state: 'ok' }> }
  | { valid: false; diagnostic: WorkflowFileDiagnostic };
interface WorkflowFileSaved {
  sha256: string;
  projection: Extract<WorkflowViewSelection, { state: 'ok' }>;
}

// The answer to a deletion and to its Undo, with the digest of the file's bytes.
interface WorkflowFileMoved {
  id: string;
  sha256: string;
}

// Without a saved file, content and sha256 are null and starter supplies the draft.
// A null check means Preview could not run, such as when a checkout is unavailable.
interface WorkflowOverlaySource {
  content: string | null;
  sha256: string | null;
  starter?: string;
  check: WorkflowOverlayPreview | null;
}

// Line and column are present only when the first problem points into the draft.
interface WorkflowOverlayDiagnostic {
  code: 'overlay_invalid';
  message: string;
  line?: number;
  column?: number;
}

// places holds the dotted YAML path for each draft line, or null if no key applies.
// An edit that passes also returns the edited text.
type WorkflowOverlayPreview =
  | { valid: true; projection: Extract<WorkflowViewSelection, { state: 'ok' }>; places: Array<string | null>; content?: string }
  | { valid: false; diagnostic: WorkflowOverlayDiagnostic };

interface WorkflowOverlaySaved {
  sha256: string;
  projection: Extract<WorkflowViewSelection, { state: 'ok' }>;
}

// The receipt of a changed default. Undo sends previous_extends over sha256.
interface WorkflowDefaultSaved {
  id: string;
  sha256: string;
  previous_extends: string;
}

// A check that is off is unconfigured and counts as healthy.
type HealthStatus = 'ok' | 'recovering' | 'down' | 'off';

interface HealthCheck {
  label: string;
  status: HealthStatus;
  detail: string;
  since: string;
}

interface SkillRow {
  name: string;
  source: string | null;
  updated: string | null;
  description: string | null;
}
// These values are the Claude Code skillOverrides settings.
type CoordinatorOverride = 'on' | 'off' | 'name-only' | 'user-invocable-only';
type CoordinatorColumn = { workspace: string; skills: Readonly<Record<string, CoordinatorOverride>> } | { error: { code: string; message: string } };
// agent identifies the list when a place has more than one agent's skills.
interface SkillPlace {
  step: string;
  label: string | null;
  agent: 'claude' | 'codex' | 'chatgpt' | null;
}
// all covers every registered workspace.
interface SkillUse {
  places: SkillPlace[];
  workspaces: string[];
  all: boolean;
}
interface SkillsPayload {
  skills: Array<SkillRow & { used_by: SkillUse[] }>;
  missing: Array<{ name: string; used_by: SkillUse[] }>;
  unread: string[];
  coordinator: CoordinatorColumn;
}
interface SkillText {
  name: string;
  text: string;
  truncated: boolean;
}

// What can find a kind without a model: a rule on an added line or file, only code, or neither.
type KindCheck = 'rule' | 'code' | 'review';
interface RecurringKind {
  id: string;
  sentence: string;
  check: KindCheck;
  findings: number;
  tickets: number;
  // The newest first.
  examples: Array<{ ticket: string; problem: string }>;
}
// GET api/checks answers one for each registered workspace. date is the UTC day of the grouping.
type WorkspaceKinds = { workspace: string; kinds: RecurringKind[] } & (
  { state: 'kinds'; date: string; findings: number; tickets: number } | { state: 'none' | 'unreadable'; date: null; findings: null; tickets: null });

interface CoordinatorQuestion {
  id: string;
  text: string;
  at: string;
}
interface CoordinatorState {
  status: { text: string; at: string } | null;
  questions: CoordinatorQuestion[];
  link: string | null;
  // The dashboard sets the request time. An sf coordinator status at or after that time clears it.
  status_requested_at: string | null;
}

type WorklogDayState = 'proposing' | 'failed' | 'pending' | 'approved' | 'logging' | 'partly_logged' | 'logged' | 'dismissed';
type WorklogDismissReason = 'vacation' | 'by_hand' | 'other';
type WorklogRowAction = 'add' | 'update' | 'move' | 'delete' | null;
type WorklogRowKind = 'task' | 'meeting';
interface WorklogSettingsView {
  on: boolean;
  command: string;
  command_default: boolean;
  // The daily target is in minutes.
  day_minutes: number;
  // Approve needs the Jira site, the allowlist hook path and the user's account ID to write rows.
  site: string | null;
  hook: string | null;
  jira_account_id: string | null;
  command_ok: boolean;
  // Why the command is unavailable. Null when it can run.
  command_problem: string | null;
}
interface WorklogDaySummary {
  date: string;
  state: WorklogDayState;
  total_minutes: number;
  rows: number;
  dismiss_reason: WorklogDismissReason | null;
  failure_reason: string | null;
  // Only on a failed day. Days with the same id failed for the same reason. server needs a sign-in.
  cause?: { id: string; line: string; server: string | null };
}
interface WorklogRunning {
  date: string;
  started_at: string;
}
interface WorklogList {
  settings: WorklogSettingsView;
  open: WorklogDaySummary[];
  history: WorklogDaySummary[];
  running: WorklogRunning | null;
  // The failed days of open whose turn to run has not come.
  waiting?: string[];
}
interface WorklogJira {
  issue: string;
  minutes: number;
  comment: string;
  worklog_id: string;
}
interface WorklogRowFields {
  id: string;
  issue: string;
  minutes: number;
  comment: string;
  kind: WorklogRowKind;
}
// start uses HH:MM and is null for deleted rows. The action is what Approve would do.
interface WorklogRow extends WorklogRowFields {
  jira: WorklogJira | null;
  deleted: boolean;
  action: WorklogRowAction;
  start: string | null;
}
interface WorklogLeftOut {
  label: string;
  reason: string;
  issue?: string;
  minutes?: number;
  comment?: string;
  kind?: WorklogRowKind;
}
interface WorklogMeeting {
  start: string;
  end: string;
  title: string;
  issue?: string;
  status?: 'logged' | 'declined' | 'not_logged';
}
interface WorklogCorrection {
  before: WorklogRowFields | null;
  after: WorklogRowFields | null;
}
interface WorklogDay {
  date: string;
  state: WorklogDayState;
  proposal: { meetings: WorklogMeeting[]; note: string | null } | null;
  rows: WorklogRow[];
  left_out: WorklogLeftOut[];
  dismiss_reason: WorklogDismissReason | null;
  failure: { reason: string; log: string } | null;
  corrections: WorklogCorrection[];
  total_minutes: number;
}
