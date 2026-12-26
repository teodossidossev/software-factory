// The server's payloads as the page's TypeScript reads them. Each type copies, from the
// server's own type in src/ (named on each), only the fields the typed page code reads; it never
// imports from src/. A page script that reads another field adds it here. test/web-types/check.ts
// checks each copy against the server's type (npm run typecheck): a new type gets a check there.
// A global declaration file: no import or export, so every type is visible to every page script.

// A job's state: src/jobs.ts JOB_STATES.
type JobState =
  | 'starting'
  | 'working'
  | 'awaiting_review'
  | 'needs_human'
  | 'paused'
  | 'waiting_limit'
  | 'ready_for_human_review'
  | 'handed_over'
  | 'preparing_mr'
  | 'pushed'
  | 'aborted'
  | 'failed';

// The rule at a usage limit's reset: src/queue.ts ON_LIMIT_RULES.
type OnLimitRule = 'resume-then-queue' | 'resume-only' | 'wait';

// A workspace's hand-over setting: src/registry.ts HANDOFF_MODES.
type HandoffMode = 'checkout' | 'off';

// What a paused job stopped in: src/jobs.ts PAUSE_STEPS.
type PauseStep = 'turn' | 'review' | 'gate' | 'simplify' | 'mr_text' | 'mr_rebase' | 'move_rebase';

// A stop's kind and group: src/stops.ts StopKind and StopGroup.
type StopKind = 'decision' | 'error';
type StopGroup = 'gate' | 'ledger' | 'limit' | 'simplify' | 'tests';

// A job of a job's detail: src/dashboard.ts jobSummary.
interface JobSummary {
  workspace: string;
  ticket: string;
  branch: string;
  base: string;
  // The open merge request's branch the job continues: what Approve pushes; null without one.
  continues: string | null;
  state: JobState;
  iteration: number;
  updated_at: string;
  created_at: string;
  error: { code: string; message: string } | null;
  worktree: string | null;
  prepared_commit: string | null;
  fixes: number;
  gate_fixes: number;
  gate_tokens: number;
  // The changed files' count (fileCounts).
  files: number;
  mr: JobMr | null;
  mr_host: { host: 'github' | 'gitlab' | null; reason: string | null };
  paused: { from: JobState; step: PauseStep | null; at: string } | null;
  limit: { provider: 'claude' | 'codex'; resets_at: string; kind?: 'login'; reset_seen?: true } | null;
  task_changed: boolean | null;
  // What the factory did by itself: its own attempt at the stop, else the turn limit's continuation.
  turn_limit: string | null;
  // The job in the user's checkout (src/jobs.ts Handover): only what the page reads.
  handover: { at: string } | null;
  handoff_skipped: { code: string; message: string } | null;
  claude_review: boolean;
  // A running job's steps, phase and likely ready range; null for a job not running.
  progress: JobProgress | null;
  stop_code: string | null;
  stop_kind: StopKind | null;
  stop_group: StopGroup | null;
  // src/stops.ts jobActions: the actions the job page shows, in order, and every action's
  // availability ('' or why it is off).
  actions: ShownAction[];
  availability: Readonly<Record<string, string>>;
  // A stop only the user decides (src/dashboard-payloads.ts homeUserOnly): Home keeps it in Decide
  // even while a connected coordinator owns the workspace's stops.
  home_user_only: boolean;
  // Back to the planner (src/dashboard-payloads.ts plannerOf).
  planner: JobPlanner;
  // What MR preparation does now, as the header says it ("Running the end-to-end tests"): only
  // while the job is in preparing_mr (src/dashboard-preparation.ts).
  preparation_label?: string;
}

// A job's planner block: src/dashboard-payloads.ts plannerOf. owner: who plans the ticket; chat:
// the ticket's planning chat link; discuss: the message about the result and its ChatGPT link
// (null: copy it), only while the job waits for the user.
interface JobPlanner {
  owner: TicketOwner;
  chat: string | null;
  discuss: { message: string; url: string | null } | null;
}

// A job of api/jobs and of the stream's jobs events: src/dashboard.ts jobsPayload, jobSummary with
// title, cost_usd, cost_complete, review, now, tool_calls, stop (boardFacts, nowOf, stopOf) and
// last_review (the count of the last review's comments shown while the job waits,
// src/last-review-choices.ts lastReviewCount). They are optional here, as the page also holds a
// detail's job (JobSummary) as a JobRow.
interface JobRow extends JobSummary {
  title?: string | null;
  cost_usd?: number | null;
  // Whether every part of cost_usd is known; an older server's row lacks it.
  cost_complete?: boolean;
  review?: 'clean' | 'fix' | 'failed' | null;
  now?: { who: string; what: string; ts: string | null } | null;
  tool_calls?: number;
  stop?: JobStop | null;
  last_review?: { comments: number } | null;
  // Whether the pushed job's run is merged: src/dashboard-payloads.ts jobMerged.
  merged?: boolean;
  // The last review's comments neither sent nor dismissed: src/last-review-choices.ts pendingReviewComments.
  pending_review_comments?: number;
  // The status of the automatic landing that owns the run: src/dashboard-payloads.ts landingOf.
  landing?: string | null;
  // The running e2e run's Cypress progress ("Cypress: 34 of 81 specs, about 34 min left"): only
  // while MR preparation runs it and Cypress named a spec (src/dashboard-preparation.ts).
  cypress_progress?: string;
}

// The merge request on the Git host: src/jobs.ts JobMr.
interface JobMr {
  host: 'github' | 'gitlab';
  number: number;
  url: string;
  state: 'open' | 'merged' | 'closed';
  merge_commit?: string | null;
  merged_at?: string;
}

// An action of the job page: src/stops.ts ShownAction.
interface ShownAction {
  action: string;
  label: string;
  primary: boolean;
  danger: boolean;
}

// api/jobs and the stream's jobs events: src/dashboard.ts jobsPayload, with the remote port's
// remote.
interface JobsPayload {
  jobs: JobRow[];
  landings: LandingRow[];
  remote?: boolean;
}

// A landed Task: src/dashboard-landings.ts LandingRow.
interface LandingRow {
  workspace: string;
  ticket: string;
  title: string;
  created_at: string;
  merged_at: string | null;
  landing: string | null;
  // Whether the run shown is archived (its directory matched the archive), so its merge request opens
  // at #archive/<ws>/<ticket>/<run>/mr.
  archived_run: boolean;
}

// GET api/landings: src/dashboard-landings.ts LandingSearch.
interface LandingSearch {
  landings: LandingRow[];
  archived: ArchivedRow[];
}

// The result of a job's action (POST api/jobs/<ws>/<ticket>/<action>): the fields describeOutcome
// and run read of the results of src/execution.ts Execution's action methods (approve and
// createMergeRequest's MrOutcome, say, settle, pause, abort, restart, handedDone, mergeMergeRequest,
// mergeRequestStatus, ...), each absent from the results that have none.
interface ActionResult {
  state?: JobState;
  branch?: string;
  title?: string;
  message?: string;
  link?: string;
  error?: { code: string; message: string } | null;
  archived?: string;
  commit?: string;
  mr?: { number: number; url: string; reused?: boolean; merge_commit?: string | null } | null;
  status?: MergeRequestStatus | string | null;
  // mergeRequestStatus of a job without a record: how many open merge requests its branch has.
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
  // Dismiss of the last review's comments: how many were dismissed.
  dismissed?: number;
}

// A running job's progress: src/progress.ts Progress, its phase src/progress.ts PHASES.
type ProgressPhase = 'code' | 'claude' | 'codex' | 'mr_text';
interface JobProgress {
  steps: Array<{ text: string; done: boolean }>;
  phase: ProgressPhase;
  fix_round: number;
  ready_from: string;
  ready_to: string;
}

// What a stopped job waits on: src/dashboard.ts stopOf. Its items are unknown[] there: the
// simplification's suggestions, the ledger's entries or the gate's items, by the stop's code.
interface JobStop {
  items: Array<Readonly<Record<string, unknown>>>;
  saves_lines: number | null;
}

// A finding of a review or the gate: src/review.ts ReviewItem.
interface ReviewItem {
  severity: 'blocker' | 'major' | 'nit';
  path: string;
  problem: string;
  expected: string;
}

// review.json and gate.json of an iteration: src/jobs.ts ReviewRecord and GateRecord, a verdict or
// why the review failed (the fields absent from one of them read as undefined). The gate's model:
// null when it was unknown, absent in a record written before it was kept.
type ReviewRecord =
  | { verdict: 'clean' | 'fix'; summary: string; items: ReviewItem[]; error?: undefined }
  | { error: string; verdict?: undefined; items?: undefined };
type GateRecord = ReviewRecord & {
  model?: string | null;
  model_source?: 'env' | 'overlay' | 'config' | `config:${string}` | 'unknown';
  reasoning_effort?: string | null;
  reasoning_effort_source?: 'env' | 'overlay' | 'config' | `config:${string}` | 'unknown';
};

// gate-override.json of an iteration: src/jobs.ts GateOverride.
interface GateOverride {
  code: string;
  unapplied: Array<ReviewItem & { id?: string }> | string;
}

// A suggestion of the simplification pass: src/simplify.ts Suggestion.
interface Suggestion {
  path: string;
  what: string;
  why: string;
  saves_lines: number;
}

// simplify.json of an iteration: src/jobs.ts SimplifyRecord.
type SimplifyRecord =
  | { suggestions: Suggestion[]; error?: undefined }
  | { error: string; suggestions?: undefined };

// An iteration of the detail: src/dashboard.ts jobDetail; files: its file list (src/jobs.ts
// FileChange, only the line counts), null for an iteration whose meta has no files list.
interface IterationRow {
  number: number;
  files: Array<{ additions: number; deletions: number }> | null;
  review: ReviewRecord | null;
  gate: GateRecord | null;
  gate_override: GateOverride | null;
  simplify: SimplifyRecord | null;
}

// An entry of the findings ledger: src/ledger.ts LedgerEntry.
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

// The findings a stop card offers: src/stop-findings.ts StopFindings.
interface StopFindings {
  stop_id: string;
  offer_id: string;
  accept_unapplied: number;
  earlier_fixes: boolean;
  // A Fix is saved at the stop and not applied yet: any batch applies it as saved.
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

// The plain explanation of the current stop: src/explain.ts ExplanationRecord.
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

// One comment of the last review: src/last-review.ts LastReviewComment (ids C1, C2, … start again in
// every iteration).
interface LastReviewComment {
  id: string;
  path: string;
  line: number;
  text: string;
  kind: 'change' | 'question' | 'follow_up';
}

// The last review of the job's iteration while the job waits for the user:
// src/last-review-choices.ts LastReviewView (the comments neither sent nor dismissed).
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

// The step of a unified result: src/review-results.ts RESULT_STEPS (dashboard_screenshots: the
// dashboard capture's screenshots of a dashboard change; visual: the paired screenshots; skill: a
// workspace's own step).
type ReviewResultStep = 'claude_review' | 'codex_gate' | 'last_review' | 'design_review' | 'simplify' | 'task_check' | 'tests' | 'merge_check' | 'e2e' | 'implementer' | 'dashboard_screenshots' | 'visual' | 'skill';

// The paired screenshots of a visual result (src/visual-result.ts VisualFacts): the target commit and
// the change's tree compared (null: not resolved), the capture profile's digest and each case (null:
// none captured): its 1-based index, id, label, how it ended, a failed case's side and reason, and
// its PNGs by role, each a job-relative evidence path the result lists.
interface VisualFactsRow {
  target_commit: string | null;
  change_tree: string | null;
  profile_sha256: string | null;
  cases: Array<{
    index: number;
    id: string;
    label: string;
    status: 'equal' | 'different' | 'failed';
    side: 'base' | 'change' | 'both' | null;
    reason: 'setup_failed' | 'capture_failed' | 'timeout' | 'artifact_invalid' | 'dimension_mismatch' | null;
    files: { base?: string; change?: string; diff?: string; failure?: string };
  }> | null;
}

// One advisory verdict on a differing case (src/execution/screenshot-judgement.ts Verdict).
type VisualVerdictRow = { kind: 'expected'; criterion: string; text: string } | { kind: 'unexpected'; reason: string };

// A job's detail, api/jobs/<ws>/<ticket> and the stream's job events: src/dashboard.ts jobView.
interface JobDetail {
  job: JobSummary;
  iterations: IterationRow[];
  mr: boolean;
  mr_title: string | null;
  confirm_actions: string[];
  ledger: LedgerEntry[];
  settle_ids: string[];
  // The stop card's findings and offer (src/stop-findings.ts StopFindings); null unless the job
  // waits at a stop whose findings the user settles.
  stop_findings: StopFindings | null;
  explanation: ExplanationRecord | null;
  // Optional: older fixtures and pages hold details without it.
  last_review?: LastReviewView | null;
  // The job's state changes and events (src/dashboard-payloads.ts stateHistory), only what the page
  // reads: when the job entered its state (to), and the iterations that are a quick fix without a
  // review (event quick_fix, iteration). Optional: older fixtures hold details without it.
  history?: Array<{ ts: string; to?: string; event?: string; iteration?: number }>;
  // What the header's progress strip reads (src/dashboard-payloads.ts stepsFacts): the current
  // iteration's gate level; per step handler whether it runs (null: not known) and the handlers running
  // now; the current iteration's tests and e2e; whether the MR text's prompt came in this MR
  // preparation; the automatic landing's ownership of this revision and its latest outcome.
  // Optional: older fixtures hold details without it.
  steps_facts?: {
    gate_level: 'none' | 'light' | 'full' | null;
    enabled: Record<'claude_review' | 'codex_gate' | 'tests' | 'e2e' | 'mr_text', boolean | null>;
    active: string[];
    checks: Record<'tests' | 'e2e', 'running' | 'passed' | 'failed' | 'unavailable' | 'accepted_failing' | null>;
    mr_prompt: boolean;
    landing: { ownership: 'owned' | 'free' | 'unresolved'; outcome: 'held' | 'refused' | 'updated' | null };
    // The running e2e run's Cypress progress with the minutes so far and its limit; absent otherwise.
    cypress_progress?: string;
  };
  // The unified results of the review steps' and the command steps' attempts
  // (src/review-results.ts ReviewResult), the ticket's Task checks too, in the order they started.
  // A command step's evidence opens through GET api/jobs/<ws>/<ticket>/evidence. Absent for a job
  // without any (and in older fixtures).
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
    // A command's output log; an e2e attempt's summary, failed-spec screenshots (note: the spec) and
    // comparison with the job's frozen delivery target.
    evidence: Array<{ kind: 'log' | 'summary' | 'screenshot' | 'comparison'; path: string; note: string; producer: string; created_at: string }>;
    // An e2e attempt's known failures its run skipped; absent when it reported none.
    exclusions?: string[];
    // A visual attempt's paired screenshots; absent on every other step.
    visual?: VisualFactsRow;
    // The workflow step's id of a workspace's own step (step skill); absent on every other step.
    step_id?: string;
    findings: Array<{ severity: 'blocker' | 'major' | 'nit' | 'advice'; path: string | null; line: number | null; text: string; source: string }>;
    // The measurements; executor: who made a Task check's primary check (absent: Claude); codex: the
    // Task check's supplemental Codex part's, when it ran.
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
  // The ready-to-test hand-over (src/ready-to-test.ts ReadyToTestView): its status, the job's run
  // (its created_at), why it waits or needs attention, the delivered tree, the approved criteria
  // verbatim, the gaps and the evidence files (available: readable now). Absent in other states.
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
    evidence: Array<{ step: 'tests' | 'e2e'; iteration: number; attempt: string; path: string; label: string; accepted_failure: boolean; available: boolean }>;
  };
  // The current paired screenshots' confirmation (src/execution/visual-confirm.ts): while the job's
  // current visual result has a case whose sides differ, its staged ref's SHA-256 (what Confirm
  // screenshots sends back) and the confirmation of it (null: none yet); null otherwise. Optional:
  // older fixtures hold details without it.
  visual_confirmation?: { sha256: string; confirmed: { at: string; actor: 'cli' | 'dashboard' } | null } | null;
  // Codex's advisory verdicts on the current paired screenshots' differences
  // (src/execution/screenshot-judgement.ts): the current result's SHA-256 and, by differing case id,
  // expected (the V-number and the scrubbed frozen criterion) or unexpected (the reason); null without
  // a valid batch for the current capture. Optional: older fixtures hold details without it.
  visual_judgement?: { sha256: string; verdicts: Record<string, VisualVerdictRow> } | null;
  // How the job reaches its target (src/dashboard-delivery.ts DeliveryView). Optional: older
  // fixtures hold details without it.
  delivery?: DeliveryView;
  // The run's decision batches and manual follow-ups (src/workflow-confirmation.ts
  // WorkflowConfirmationView); null without a checkpoint. Optional: older fixtures hold details without it.
  workflow_confirmation?: WorkflowConfirmationView | null;
  // The managed preview of the handed-over checkout (src/dashboard-payloads.ts PreviewDetail): the
  // hand-over it belongs to (the run's created_at, at and saved) and its status; ready has the port
  // and url on the local port only. Absent when the job has none.
  preview?: { created_at: string; at: string; saved: string } & (
    | { status: 'starting' }
    | { status: 'unavailable'; reason: 'snapshot_unavailable' | 'checkout_unverified' | 'port_busy' | 'sandbox_unavailable' | 'startup_failed' | 'readiness_timeout' | 'process_exited' }
    | { status: 'ready'; port?: number; url?: string }
  );
}

// What proves a check of the delivered revision (src/dashboard-delivery.ts CheckProof): a pass, a
// failure the user accepted, nothing that proves it, or no such check configured.
type CheckProof = 'passed' | 'accepted_failure' | 'missing' | 'not_required';
// One step of the automatic landing's rail (src/dashboard-delivery.ts LandingStep).
interface LandingStep {
  label: string;
  state: 'done' | 'current' | 'waiting' | 'failed';
  detail: string | null;
}
// The user's answer to a decision batch (src/workflow-confirmation.ts WorkflowDecisionBatchReceipt):
// answered_at UTC.
interface WorkflowDecisionBatchReceipt {
  batch_id: string;
  answer: 'yes' | 'no';
  answered_at: string;
}

// A frozen decision batch as the job page shows it (src/workflow-confirmation.ts
// WorkflowDecisionBatchView): its selector, kind, disposition (only pending takes an answer), its
// proposals in order (each payload any JSON value, shown as text; handler: what the action does) and its receipt.
interface WorkflowDecisionBatchView {
  selector: string;
  kind: 'urgent' | 'ordinary';
  disposition: 'pending' | 'yes' | 'no' | 'manual' | 'stale';
  proposals: Array<{ request_id: string; head: string | null; action: string; handler: string | null; reason: string; payload: unknown }>;
  receipt: WorkflowDecisionBatchReceipt | null;
}

// The job's workflow confirmation (src/workflow-confirmation.ts WorkflowConfirmationView): its batches
// and the correction IDs whose follow-up is manual.
interface WorkflowConfirmationView {
  batches: WorkflowDecisionBatchView[];
  manual_follow_up: string[];
}

// How a job reaches its target (src/dashboard-delivery.ts DeliveryView): whether its workspace lands
// its own jobs (auto_land) and an update of the install is still to come; manual (the user pushes)
// or automatic (the factory lands it); the one reason it stays manual (an exclusion, a refusal or a
// fallback), null without one; when the tests last passed on the delivered tree; the files that were
// in conflict while the branch was brought onto its target; the landing's steps; and the proof of
// each check.
interface DeliveryView {
  auto_land: boolean;
  update_pending: boolean;
  mode: 'manual' | 'automatic';
  reason: string | null;
  test_passed_at: string | null;
  conflict_files: string[];
  steps: LandingStep[];
  evidence: { tests: CheckProof; e2e: CheckProof };
}
// An archived run's merge request, GET api/jobs/<ws>/<ticket>/archived-mr?run=<created_at>
// (src/dashboard-reads.ts ArchivedMrView): its run, branch and target, the factory's notes, the MR
// text (null when the run kept none), its merge request, how it landed and its messages after the merge
// ('broken': their record could not be read; absent: this run has none).
interface ArchivedMrView {
  workspace: string;
  ticket: string;
  created_at: string;
  branch: string;
  base: string;
  notes: string;
  text: string | null;
  mr: JobMr | null;
  delivery: DeliveryView;
  messages?: MessageView[] | 'broken';
}
// A message after the merge of an archived run (src/dashboard-messages.ts MessageView): the tries made, the
// last one's time, the next one's (null before the first try and where none is to come), why the last one failed, and the text sent.
interface MessageView {
  step: string;
  status: 'pending' | 'sent' | 'failed';
  attempts: number;
  attempted_at: string | null;
  next_at: string | null;
  reason: string | null;
  text: string;
}
// One of a message's last results on the Workflow page (src/dashboard-messages.ts MessageHistoryItem): the
// ticket and the run, its created_at, by which the page links the archived run.
type MessageHistoryItem = { ticket: string; run: string } & Omit<MessageView, 'text'>;

// What the host said of a merge request: src/forge.ts MergeRequestStatus.
interface MergeRequestStatus {
  number: number;
  state: string;
  draft: boolean;
  mergeable: boolean | null;
  reason?: string;
  checks?: string;
  merged_at?: string;
  author_id?: string;
  // The pipeline or the checks: src/mr-overview.ts PipelineSummary.
  pipeline?: { state: 'passed' | 'failed' | 'running' | 'other'; text: string; url: string | null };
}

// A ticket's last Task check, api/tickets/<ws>/<ticket>/check: src/task-check.ts CheckView, its
// record CheckRecord and the record's output CheckOutput.
interface CheckOutput {
  paraphrase: string;
  findings: Array<{ kind: string; severity: 'blocker' | 'major' | 'nit'; where: string; problem: string; expected: string }>;
  files: Array<{ path: string; action: 'create' | 'modify' | 'delete' }>;
  verdict: 'ready' | 'not_ready';
}
// check.executor: who made the primary check (absent: Claude, an older record);
// effort: the primary's effort (null: none; absent: not known); codex_tokens: a Codex primary's tokens;
// codex: the supplemental Codex check of the same run beside Claude's (src/task-check-codex.ts
// CodexCheck), absent without one; own_steps: the workspace's steps that read the plan beside it, and
// step_lines, whether each has read the plan as it is now (src/plan-steps.ts), both absent without one.
interface CheckView {
  check: {
    status: 'checked' | 'failed'; output: CheckOutput | null; error: string | null; model: string | null; cost_usd: number | null; ended_at: string;
    executor?: 'claude' | 'codex'; effort?: string | null; codex_tokens?: { input: number; cached_input: number; output: number };
    codex?: { status: 'checked' | 'failed'; output: CheckOutput | null; error: string | null; model: string | null };
    own_steps?: Array<{ id: string; findings: 'fix' | 'comments'; output: { summary: string; findings: CheckOutput['findings'] } | null }>;
  } | null;
  stale: boolean;
  running: boolean;
  check_reason: string | null;
  points_proposal?: PointsProposal;
  // run: what the step's session took, a part null when it is not known; absent without a session.
  step_lines?: Array<{ text: string; failed: boolean; run?: { model: string | null; cost_usd: number | null; ms: number | null } }>;
  // The steps in the record of the plan as it is now, when check is of another version.
  own_steps?: NonNullable<CheckView['check']>['own_steps'];
}

// The points a Task check proposes for an unpointed Task: src/task-check-output.ts PointsProposal.
interface PointsProposal {
  points: 1 | 2 | 3 | 5 | 8 | 13 | null;
  split: boolean;
  reason: string;
  sha256: string;
  proposal_id: string | null;
}

// The Changes screen's index, api/jobs/<ws>/<ticket>/changes: src/changes.ts ChangesIndex.
interface ChangesIndex {
  base: { ref: string; commit: string | null };
  iterations: Array<{ n: number; base_commit: string | null }>;
}

// A changed file of a file list: src/changes.ts ListedFile.
interface ListedFile {
  path: string;
  status: 'added' | 'modified' | 'deleted';
  additions: number;
  deletions: number;
  binary: boolean;
  unavailable: boolean;
}

// A file list, api/jobs/<ws>/<ticket>/changes?from=&to=: src/changes.ts files.
interface ChangesList {
  files: ListedFile[];
  more: boolean;
}

// One side of a file, api/jobs/<ws>/<ticket>/file: src/changes.ts FileVersion.
type FileVersion =
  | { kind: 'text'; text: string }
  | { kind: 'absent' }
  | { kind: 'binary' }
  | { kind: 'too_large' }
  | { kind: 'unavailable'; reason: string };

// The Merge request screen's payload, api/jobs/<ws>/<ticket>/mr-view: src/execution/shared.ts MrView.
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
  // What the page checks a draft with, of the form of the job's merge request (src/mr-form.ts). title: the
  // pattern of a whole title and the form as a person reads it; commit_types: the types its message names,
  // empty for a form without {type}; required_headings: each with its "## ", with exact_headings the only
  // ones of their level, in their order (a template of the workspace's own).
  rules: {
    title: { source: string; flags: string; shown: string }; commit_types: string[]; max_header_chars: number;
    required_headings: string[]; exact_headings: boolean; manual_claim: { source: string; flags: string };
  };
  commit: { title: string; body: string } | null;
  commit_differs: boolean;
  // The full OID of the commit a push as it is, or a handed-over branch's push, would send (the branch's tip, or the
  // handed-over source), resolved as the push resolves it; null when it cannot be read. A plain push sends the prepared commit.
  push_commit: string | null;
  // The factory's notes for the user (src/mr-notes.ts mrNotes): Markdown, '' without any; never part of the MR text.
  notes: string;
}
// A problem of the MR text: an entry of src/execution/shared.ts MrView's problems.
interface MrProblem {
  field: 'title' | 'body' | 'branch' | 'base';
  message: string;
}

// An entry of a job's Stream, a page of api/jobs/<ws>/<ticket>/stream and the stream's entries
// events: src/job-stream.ts StreamEntry.
// Who an entry is of: src/job-stream.ts Who.
type StreamWho = 'implementer' | 'claude' | 'codex' | 'you' | 'factory' | 'mr';
// A finding of a verdict entry: src/job-stream.ts VerdictItem.
interface StreamItem {
  severity: string;
  path: string;
  problem: string;
  expected: string;
  id: string | null;
}
type StreamEntry = { k: string; ts: string | null; it: number; who: StreamWho } & (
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
  | { t: 'own_step'; step: string; summary: string; comments: number; to_fix: number; error: string | null; findings: NonNullable<JobDetail['review_results']>[number]['findings'] }
  // check: 'e2e' for a run of the e2e command, absent for the test command's; failing: how many failing
  // specs an e2e run named, null when not known. github: a run on GitHub's machines (src/test-entries.ts):
  // the jobs that failed, or why it counts for nothing while the tests go on.
  | { t: 'tests'; run: string; command: string; check?: 'e2e'; github?: { url: string } }
  | { t: 'tests_result'; run: string; command: string; outcome: string; exit_code: number | null; timed_out: boolean; ms: number | null; reason: string | null; tail: string; tail_truncated: boolean; check?: 'e2e'; failing?: number | null;
      github?: { url: string; failed?: string; no_result?: string; replaced?: true; moved?: string } }
  | { t: 'note'; text: string }
);

// A page of a job's Stream: src/dashboard.ts streamPage.
interface StreamPage {
  entries: StreamEntry[];
  next: number;
  end: boolean;
}
// The live stream's entries of one line of a job's events (the entries event): src/dashboard.ts
// lineEntries, sent with its 0-based line.
interface StreamLine {
  line: number;
  entries: StreamEntry[];
}

// A ticket without a live job, as the planned ticket page's payload carries it: src/setup.ts
// TicketRow with its conversation (src/dashboard.ts ticketEntry: the first message, and its
// ChatGPT link, or null when it is too long for one or Claude Code plans the ticket; check with
// the Task checks only).
interface TicketEntry {
  workspace: string;
  ticket: string;
  title: string;
  base: string;
  draft: boolean;
  owner: TicketOwner;
  // The ticket's planning chat link (src/setup.ts TicketRow), or null.
  planning_chat: string | null;
  job: JobState | null;
  lands_after: DependencyRow[];
  // src/attachments.ts Attachment: only the name.
  attachments: Array<{ name: string }>;
  conversation: { message: string; url: string | null };
  check?: CheckSummary | null;
}
// A ticket without a live job, as the tickets payload's rows carry it (src/dashboard.ts
// ticketsPayload: ticketEntry and the run queue's fields).
interface TicketRow extends TicketEntry {
  queue_position: number | null;
  queue_error: { code: string; message: string } | null;
  queue_reason: string | null;
  queue_force: boolean;
  // src/queue.ts QueueRow.retry: the next try, while ahead, of a start that could not fetch.
  queue_retry: { code: 'fetch_failed'; at: string; retries: number } | null;
  // ISO 8601: since when the plan's planner session waits for the user's answer; null otherwise.
  planner_waiting_since: string | null;
  // ISO 8601: when it entered the run queue (src/queue.ts QueueRow.queued_at); null out of the queue.
  queue_queued_at: string | null;
}
// A ticket in the run queue: its position, 1-based.
type QueuedRow = TicketRow & { queue_position: number };

// A ticket's check for the board: src/task-check.ts CheckSummary.
interface CheckSummary {
  state: 'none' | 'ready' | 'not_ready' | 'failed' | 'not_needed';
  check_reason: string | null;
  stale: boolean;
  running: boolean;
  blockers: number;
  majors: number;
  // The note of Start's confirmation.
  start_note: string | null;
}

// Who plans a ticket: src/conversation.ts TICKET_OWNERS.
type TicketOwner = 'chatgpt' | 'claude_code';

// The state of a ticket another lands after: src/setup.ts DEPENDENCY_STATES.
type DependencyState = 'merged' | 'pushed' | 'running' | 'planned' | 'missing';
// A ticket another lands after, with its state: src/setup.ts DependencyRow.
interface DependencyRow {
  workspace: string;
  ticket: string;
  state: DependencyState;
}
// A live job's Task file's lands_after (the tickets payload's job_lands_after): src/setup.ts
// JobDependencies.
interface JobDependencies {
  workspace: string;
  ticket: string;
  lands_after: DependencyRow[];
}
// The state of a part of a chain: src/chains.ts ChainState.
type ChainState = 'merged' | 'submitted' | 'ready' | 'on_part' | 'stopped' | 'working' | 'planned';
// A part of a chain, its number from slice: N/M: src/chains.ts ChainPart.
interface ChainPart {
  ticket: string;
  n: number;
  base: string;
  state: ChainState;
}
// A chain of parts (the tickets payload's chains): ticket is the main ticket (part_of), count the
// largest M, parts sorted by number: src/chains.ts ChainRow.
interface ChainRow {
  workspace: string;
  ticket: string;
  count: number;
  parts: ChainPart[];
}

// An archived ticket: src/setup.ts ArchivedRow.
interface ArchivedRow {
  workspace: string;
  ticket: string;
  title: string;
}

// A registered workspace: src/setup-display.ts WorkspaceRow.
interface WorkspaceRow {
  name: string;
  path: string;
  liveJobs: number;
  problem: string | null;
  handoff: HandoffMode | null;
  // src/registry.ts WorkspaceColor.
  color: string;
  // src/setup-display.ts WorkspaceRow.label: absent when the workspace has none.
  label?: string;
  app: string;
  description: string | null;
  derived_description: string | null;
  digest: { track: boolean; my_work: boolean };
  // A vision page is stored (src/vision.ts): the card links vision/<name>.
  vision?: true;
  // sf serve lands the workspace's ready jobs by itself (src/setup-display.ts WorkspaceRow.auto_land): the
  // job page's last step is Landing, else Merge request.
  auto_land?: true;
  // The workspace may land on its own (src/setup-display.ts WorkspaceRow.auto_land_eligible): its
  // Edit offers "Land it on its own".
  auto_land_eligible?: true;
  // Where New ticket's plan comes from (src/planning-source.ts), and why the workspace's workflow
  // does not load (planner then), else null.
  planning_source: PlanningSource;
  planning_problem: string | null;
  // New ticket's (src/setup.ts NewTicketFields): whether Fill from Jira can read its issues, the key
  // it suggests (null: none), and auto_planner (absent when off).
  jira_available: boolean;
  suggested_key: string | null;
  auto_planner?: true;
}

// A workspace's plan source: src/workflow-schema.ts PlanningSource.
type PlanningSource = 'planner' | 'jira';

// The Jira estimate of an issue read: src/issue-import.ts JiraPoints.
interface JiraPoints {
  issue: string;
  raw: number;
  points?: number;
}

// Refresh of a Jira plan: src/setup-ticket.ts RefreshedPlan.
interface RefreshedPlan {
  changed: boolean;
  sha256: string;
  jira_points: JiraPoints | null;
}

// The run queue of the tickets payload: src/queue.ts QueueView.
interface QueueView {
  max_running: number;
  running: number;
  // The count of the queue's entries, every workspace's.
  queued_total: number;
  held: boolean;
  hold_reason: string | null;
  next: { workspace: string; ticket: string } | null;
  // The next line with the resource gate's words (a busy machine, an unreadable metric), when it has any.
  next_text?: string;
  on_limit: OnLimitRule;
  limit_hold: { parked: number; resets_at: string | null } | null;
  // The user holds the queue: neither the usage limit reset's hold nor an automatic landing's
  // (src/dashboard-payloads.ts manualHold).
  manual_hold: boolean;
}

// The morning digest's settings, as the workspaces payload carries them: src/registry.ts
// DigestSettings without its model (src/setup.ts WorkspaceSettings).
interface DigestSettings {
  // HH:MM, sorted ascending.
  times: string[];
  weekdays_only: boolean;
  language: string;
}

// The workspaces payload (api/workspaces and the stream's workspaces event): src/dashboard.ts
// workspacesPayload, the registry with src/setup.ts WorkspaceSettings.
interface WorkspacesPayload {
  workspaces: WorkspaceRow[];
  handoff_default: HandoffMode;
  digest: DigestSettings;
}

// The tickets payload (api/tickets and the stream's tickets event): src/dashboard.ts ticketsPayload;
// the event adds changed, the tickets it is about, when it is not about all of them.
interface TicketsPayload {
  tickets: TicketRow[];
  archived: ArchivedRow[];
  job_lands_after: JobDependencies[];
  chains: ChainRow[];
  queue: QueueView | null;
  changed?: Array<{ workspace: string; ticket: string }>;
}

// One plan-check round of the ticket page: src/dashboard-reads.ts CheckRound.
interface CheckRound {
  ended_at: string;
  mode: 'full' | 'follow_up';
  verdict: 'ready' | 'not_ready' | 'failed';
  cost_usd: number | null;
}

// The planned ticket page, api/tickets/<ws>/<ticket>/page: src/dashboard.ts ticketPage. The check is
// null without the Task checks; the history is src/ticket-history.ts TimelineEntry, newest first.
interface TicketPage {
  ticket: TicketEntry;
  // jira_source: the Jira plan's saved source (https://<site>/browse/<key>); null for a planner Task.
  // mtime: when the file was last written (ISO 8601).
  task: { text: string; sha256: string; mtime: string; jira_source: string | null };
  // Whether the workspace's automatic Task checks run (src/task-check-auto.ts AutoChecks.automatic).
  check_automatic: boolean;
  plan: TicketPlan;
  check: CheckView | null;
  check_rounds: number;
  check_usd: number;
  check_usd_complete: boolean;
  // Each round, newest first.
  check_round_list: CheckRound[];
  history: TimelineEntry[];
  // When you approved the revision shown (task.sha256); null when you did not.
  plan_approved_at: string | null;
  // The ticket's planner session while one runs, else null.
  planner_session: PlannerSessionView | null;
  // The ticket's prototypes, newest first ([] without any).
  prototypes: PrototypeEntry[];
}
// The plan in plain words: src/dashboard.ts planOf. The page updates waits_for's states from the
// tickets payload.
interface TicketPlan {
  starts_from: string;
  files: Array<{ path: string; sensitive: boolean }>;
  scoped: boolean;
  waits_for: PlanDependency[];
  // src/task-file.ts taskSize, taskSlice's kind and taskPoints (null without valid points).
  size: 'small' | 'medium' | 'complex';
  kind: 'mechanical' | 'preparation' | 'change' | 'switch' | 'cleanup';
  points: number | null;
}
// What happened to a plan: src/ticket-history.ts TimelineKind and TimelineEntry.
type TimelineKind = 'created' | 'written' | 'edited' | 'fix_added' | 'queued_by_itself' | 'plan_approved' | 'revised' | 'checked' | 'started' | 'changed_outside' | 'note';
interface TimelineEntry {
  ts: string | null;
  kind: TimelineKind;
  by: 'you' | 'context_owner' | 'factory' | 'file' | null;
  text: string;
}
// A ticket the plan waits for (of another workspace as <workspace>/<ticket>): src/dashboard.ts planOf.
interface PlanDependency {
  ticket: string;
  state: DependencyState;
  merged: boolean;
}
// A ticket's planner session as the planned ticket page shows it: src/dashboard-context.ts
// plannerSessionView. result_of: the job's iteration whose result it was started on, else null.
interface PlannerSessionView {
  name: string;
  started_at: string;
  link: string | null;
  result_of: number | null;
}
// One of a ticket's prototypes as the planned ticket page lists it: src/prototypes.ts PrototypeEntry.
interface PrototypeEntry {
  name: string;
  modified: string;
}

// The morning digests, api/digests: src/digest-run.ts Digests.list, newest first.
interface DigestList {
  running: boolean;
  digests: DigestSummary[];
}
// A digest of the list: src/digest-run.ts DigestSummary.
interface DigestSummary {
  id: string;
  trigger: 'scheduled' | 'manual';
  ended_at: string;
}

// One digest, api/digests/<id>: src/digest-run.ts DigestRecord.
interface DigestRecord {
  id: string;
  started_at: string;
  ended_at: string;
  period: { from: string; to: string };
  // The daily's days; older records may lack it.
  daily_days?: { yesterday: { from: string; to: string }; today: { from: string; to: string } };
  language: string;
  workspaces: DigestWorkspace[];
  daily_sources: DigestDailySource[];
  output: DigestOutput | null;
  cost_usd: number | null;
  error: string | null;
  notes: string[];
  // My factory jobs in progress at the run; older records lack it (read as []).
  in_progress?: DigestInProgress[];
}
// A job in progress at the run: src/digest-jobs.ts DigestInProgress.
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
// A text of the model: src/digest-run.ts DigestText, text in the record's language and en in
// English; a record written before both holds the plain string.
type DigestText = string | { text: string; en: string };
// A workspace of a digest: src/digest-run.ts DigestWorkspace, its fetch src/digest.ts MirrorResult.
interface DigestWorkspace {
  name: string;
  app: string;
  track: boolean;
  fetch: { message: string | null; notes: string[] };
  git: DigestGit | null;
  error: string | null;
}
// A workspace's Git data: src/digest.ts RepoData.
interface DigestGit {
  main: string;
  landed: DigestLanded[];
  branches: DigestBranch[];
  notes: string[];
}
// A commit that landed on the main branch: src/digest.ts LandedEntry.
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
// A branch: src/digest.ts LiveBranch.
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
// The material of one daily: src/digest-run.ts DailySource, its commits DailyCommit and its jobs
// src/digest-jobs.ts DailyJob (an older record lacks them: read as []).
interface DigestDailySource {
  app: string;
  workspaces: string[];
  commits: Array<{ sha: string; ref: string; date: string; subject: string; workspace: string }>;
  jobs?: Array<{ workspace: string; ticket: string; title: string; state: 'handed_over' | 'pushed' | 'merged'; at: string }>;
}
// The model's output: src/digest-run.ts DigestOutput.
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
// A ticket across the workspaces: an entry of DigestOutput's cross_repo.
interface DigestCross {
  ticket: string;
  by_workspace: Readonly<Record<string, DigestText>>;
  for_me: DigestText;
}
// A daily's themed item: src/digest-run.ts DigestItem, its ticket keys only in tickets.
interface DigestItem {
  topic: DigestText;
  text: DigestText;
  tickets: string[];
}
// A daily: an entry of DigestOutput's dailies (src/digest-run.ts StoredDaily): an older record's
// yesterday holds texts, not themed items, and it has no today_done (read as []).
interface DigestDaily {
  app: string;
  workspaces: string[];
  yesterday: Array<DigestItem | DigestText>;
  today_done?: DigestItem[];
  problems: DigestText[];
  plan: DigestText[];
  next: DigestText[];
}

// The Stats page's payload, api/stats: src/stats.ts StatsPayload and its rows (named Stats* here, as
// JobRow and WorkspaceRow are the board's).
type StatsRole = 'implementer' | 'claude_review' | 'simplify' | 'last_review' | 'codex_gate' | 'task_check' | 'digest' | 'explanation';
// The roles with a cost in USD: src/stats.ts CostRole.
type StatsCostRole = Exclude<StatsRole, 'codex_gate'>;
// src/stats.ts Findings.
interface StatsFindings {
  blocker: number;
  major: number;
  nit: number;
}
// src/stats.ts ClaudeTokens and GateTokens.
interface StatsClaudeTokens {
  input: number;
  output: number;
}
interface StatsGateTokens {
  input: number;
  cached_input: number;
  output: number;
}
// src/stats.ts DayRow.
interface StatsDayRow {
  day: string;
  cost: Readonly<Record<StatsCostRole, number>>;
  codex_tokens: StatsGateTokens;
  started: number;
}
// src/stats.ts RoleRow.
interface StatsRoleRow {
  role: StatsRole;
  cost_usd: number | null;
  complete: boolean;
  tokens: StatsClaudeTokens | StatsGateTokens | null;
  runs: number;
}
// src/stats.ts WorkspaceRow.
interface StatsWorkspaceRow {
  workspace: string;
  cost: Readonly<Record<Exclude<StatsCostRole, 'digest'>, number>>;
  total_usd: number;
  codex_tokens: number;
  jobs_started: number;
  median_time_to_ready_s: number | null;
}
// src/stats.ts StageRow.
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
// src/stats.ts TaskCheckModeRow.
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
// src/stats.ts SecondOpinion and SecondOpinionCase.
interface StatsSecondOpinion {
  iterations: number;
  caught: number;
  findings: number;
  fixed: number;
  cases: Array<{ workspace: string; ticket: string; archived: boolean; iteration: number; findings: number; fixed: number }>;
}
// src/stats-arms.ts ArmRow.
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
// src/stats-arms.ts FixSessionArmRow.
interface StatsFixSessionArmRow extends Omit<StatsArmRow, 'arm'> {
  arm: 'fresh' | 'resume';
  mean_iterations: number | null;
  fix_round_usd: number | null;
  fix_round_complete: boolean;
}
// src/stats-arms.ts FindingsChecklistArmRow.
interface StatsFindingsChecklistArmRow extends Omit<StatsArmRow, 'arm'> {
  arm: 'with' | 'without';
  codex_fix_verdicts: number;
  codex_fix_verdicts_per_job: number | null;
  mean_iterations: number | null;
  implementer_usd: number;
  implementer_complete: boolean;
  implementer_usd_per_delivered: number | null;
}
// src/stats.ts JobRow.
interface StatsJobRow {
  workspace: string;
  ticket: string;
  archived: boolean;
  title: string | null;
  state: JobState;
  created_at: string;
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
// What a warning points at: src/stats.ts WarningTarget.
type StatsTarget =
  | { kind: 'job'; workspace: string; ticket: string; archived: boolean }
  | { kind: 'ticket'; workspace: string; ticket: string }
  | { kind: 'digest'; id: string };
// The payload: src/stats.ts StatsPayload.
interface StatsPayload {
  generated_at: string;
  period: { from: string; to: string };
  workspaces: string[];
  now: { running: number; waiting_for_you: number; paused: number; queued: number | null };
  totals: {
    cost_usd: number;
    codex_tokens: StatsGateTokens;
    jobs_started: number;
    jobs_finished: { total: number; pushed: number; aborted: number; failed: number };
    median_time_to_ready_s: number | null;
    median_iterations: number | null;
  };
  days_rows: StatsDayRow[];
  roles: StatsRoleRow[];
  by_workspace: StatsWorkspaceRow[];
  stages: StatsStageRow[];
  // Full, then follow_up.
  task_check_modes: StatsTaskCheckModeRow[];
  second_opinion: { codex_after_claude: StatsSecondOpinion; claude_after_codex: StatsSecondOpinion };
  arms: StatsArmRow[];
  arms_fix_session: StatsFixSessionArmRow[];
  arms_findings_checklist: StatsFindingsChecklistArmRow[];
  // src/stats.ts SimplifyCounts.
  simplify: { offered: number; taken: number; skipped: number };
  jobs: StatsJobRow[];
  // src/stats.ts StatsWarning: its kind (WarningKind) and the ISO time it concerns.
  warnings: Array<{ kind: 'job_unusual' | 'review_churn' | 'stage_failing' | 'cost_spike'; text: string; at: string; target: StatsTarget | null }>;
  // src/stats.ts StatsNotes.
  notes: { truncated: number; unreadable: number; events_skipped: number; digest_excluded: boolean };
}

// The Goals page's payload, api/goals: src/goals.ts GoalsPayload and its parts (named Goals* here).
// A Task's measurements of one kind: src/goals.ts GoalsMeasure.
interface GoalsMeasure {
  value: number | null;
  known: number;
  unknown: number;
}

// The user's actions by kind: src/goals.ts GoalsActions.
interface GoalsActions {
  say: number;
  settle: number;
  accept: number;
  quick_fix: number;
}

// One landed Task with its timestamps: src/goals.ts GoalsTicket.
interface GoalsTicket {
  workspace: string;
  ticket: string;
  points: number | null;
  // The engine of the run that first landed.
  engine: GoalsEngine;
  runs: number;
  // Estimated: the earliest stored Task check's start, without a recorded write before the first Start.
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
  actions_partial: boolean;
  findings_at_accept: number;
  findings_unknown: number;
  question_responses: GoalsResponses;
  plan_approval_count: number;
  // Oldest first.
  plan_approval_times: string[];
}

// A Task's answers to questions of one source, their count and durations in seconds: src/goals.ts GoalsResponseSource.
interface GoalsResponseSource {
  answered: number;
  duration: GoalsMeasure;
}

// A Task's answers by source: src/goals.ts GoalsResponses.
interface GoalsResponses {
  implementer: GoalsResponseSource;
  coordinator: GoalsResponseSource;
}

// A week's answers of one source, with the mean of the measured ones (null without one): src/goals.ts GoalsWeekResponseSource.
interface GoalsWeekResponseSource {
  answered: number;
  duration: GoalsSeries;
  mean_s: number | null;
}

// A week's answers by source: src/goals.ts GoalsWeekResponses.
interface GoalsWeekResponses {
  implementer: GoalsWeekResponseSource;
  coordinator: GoalsWeekResponseSource;
}

// One series of a week: src/goals.ts GoalsSeries.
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

// The series of an elapsed time, with the Tasks of a known interval whose first write is estimated
// from a Task check: src/goals.ts GoalsIntervalSeries.
interface GoalsIntervalSeries extends GoalsSeries {
  estimated: number;
}

// One week, Monday first: src/goals.ts GoalsWeek.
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
  actions_partial: number;
  findings_at_accept: number;
  findings_unknown: number;
  question_responses: GoalsWeekResponses;
  plan_approval_count: number;
  human_mr_findings: GoalsHumanFindings;
  recorded_linked_bugs: GoalsLinkedBugs;
  tickets: GoalsTicket[];
}

// A week's findings of human reviews and its linked bugs: src/goals-delivery.ts.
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

// A landed Task's engine: src/goals.ts GoalsEngine.
type GoalsEngine = 'classic' | 'workflow';

// The weeks again by engine, each cohort over its own Tasks: src/goals.ts GoalsEngines.
interface GoalsEngines {
  classic: GoalsWeek[];
  workflow: GoalsWeek[];
}

// A confirmed merge without a landing time: src/goals.ts GoalsTicketRef.
interface GoalsTicketRef {
  workspace: string;
  ticket: string;
}

// One group of an overview week, its landings and median hours from the first Start: src/goals.ts GoalsGroupWeek.
interface GoalsGroupWeek {
  completed: number;
  median_start_to_ready_h: number | null;
  median_start_to_landed_h: number | null;
}

// One week of the overview, factory and product groups, then the selection's: src/goals.ts GoalsOverviewWeek.
interface GoalsOverviewWeek {
  week: string;
  factory: GoalsGroupWeek;
  product: GoalsGroupWeek;
  actions: GoalsActions;
  actions_partial: number;
  actions_per_task: number | null;
  claude_usd: GoalsSeries;
  to_ready: GoalsIntervalSeries;
  to_merge: GoalsIntervalSeries;
}

// The last 12 Mondays, newest first: src/goals.ts GoalsOverview.
interface GoalsOverview {
  first_pointed_week: string | null;
  weeks: GoalsOverviewWeek[];
}

// The payload: src/goals.ts GoalsPayload.
interface GoalsPayload {
  generated_at: string;
  workspace: string | null;
  workspaces: string[];
  weeks: GoalsWeek[];
  overview: GoalsOverview;
  engines: GoalsEngines;
  coverage: { completed: number; pointed: number; undated: GoalsTicketRef[] };
  notes: { truncated: number; unreadable: number; events_skipped: number };
  budget_calibration: BudgetCalibration | null;
}

// One row of a workspace's budget calibration, a story-point size and a provider: src/budget-calibration.ts BudgetCalibrationRow.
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

// A workspace's budget calibration in the Goals payload: src/budget-calibration.ts BudgetCalibration.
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

// The Workflow page's payload, api/workflows: src/dashboard-workflow.ts WorkflowViewPayload and its
// parts. Where a step's model or effort comes from: src/dashboard-workflow.ts WorkflowViewSource.
type WorkflowViewSource = 'step' | 'setting' | 'default' | 'undeclared' | 'task_check';

// A step: src/dashboard-workflow.ts WorkflowViewStep (when and template_when: the effective and the
// template's condition in words; origin: the template's step or one an overlay inserted; model_in
// and effort_in: the settings file that set the step's own value, null for the template's or none;
// skills_from: step when it has a list of skills, null when it has none or its launch uses none;
// skills_in: as model_in, for that list; enabled_in: the settings file that set enabled, null for
// the template's or none; enabled_setting: at a Simplify step the setting that decides while no file
// says enabled, null at every other; added_in: the one that adds the step, null for the template's;
// overlay_paths: what a workspace overlay may set on it; action_settings: each field of the action
// with the setting it reads, its value in the selection's settings, empty at a step that reads the
// plan; launch_settings: the settings an agent step's launch takes its model and effort from where no
// file states them, null for the agent's own default, for a step that reads the plan and for any other
// step; findings: what becomes of what a step with the
// action handler skill finds, a fix (also where no file says it) or comments, with the settings file
// that set it (findings_in), both null at every other step. skills_from, skills_in, enabled_in,
// enabled_setting, findings, findings_in, added_in, action_settings and launch_settings are absent in an older projection, one of a server from before
// they were sent).
interface WorkflowViewStep {
  type: 'step';
  id: string;
  parent: string;
  origin: 'template' | 'inserted';
  added_in?: 'shared' | 'overlay' | null;
  overlay_paths: string[];
  template_when: string | null;
  executor: string;
  executor_kind: 'agent' | 'command' | 'builtin' | 'human' | null;
  executor_handler: string | null;
  action: string;
  action_handler: string | null;
  action_settings?: Array<{ field: string; setting: string }>;
  launch_settings?: { model: string | null; effort: string | null } | null;
  model: string | null;
  model_from: WorkflowViewSource;
  model_in: 'shared' | 'overlay' | null;
  effort: string | null;
  effort_from: WorkflowViewSource;
  effort_in: 'shared' | 'overlay' | null;
  when: string | null;
  session: 'fresh' | { resume: string } | null;
  escalate: boolean | null;
  skills: string[];
  skills_from?: 'step' | null;
  skills_in?: 'shared' | 'overlay' | null;
  principles: string[];
  timeout_ms: number | null;
  budget: { cost_usd: number | null; codex_tokens: number | null } | null;
  optional: boolean;
  enabled: boolean;
  enabled_in?: 'shared' | 'overlay' | null;
  enabled_setting?: WorkflowViewSetting | null;
  findings?: 'fix' | 'comments' | null;
  findings_in?: 'shared' | 'overlay' | null;
  floor: 'tests' | 'e2e' | 'review' | 'evidence' | null;
  command: string | null;
  lock: string | null;
  ports: number[];
}

// A group: src/dashboard-workflow.ts WorkflowViewGroup (join: null for a sequential group; parent:
// null for the flow's own).
interface WorkflowViewGroup {
  type: 'group';
  id: string;
  kind: 'sequential' | 'parallel';
  join: 'all_pass' | null;
  parent: string | null;
}

type WorkflowViewNode = WorkflowViewGroup | WorkflowViewStep;

// An explicit transition: src/dashboard-workflow.ts WorkflowViewTransition (resolved_cap: the
// cap's number, for one that names a setting the one the next job gets; null without a cap; answer and stop: the user's answer and the
// stop it answers at, null when its condition names none; command: a command edge).
interface WorkflowViewTransition {
  id: string;
  from: string;
  status: 'pass' | 'findings' | 'fail' | 'needs_human';
  to: string;
  when: string | null;
  cap: number | { setting: 'SF_MAX_ITERATIONS' | 'SF_GATE_MAX_ROUNDS' } | null;
  resolved_cap: number | null;
  direction: 'forward' | 'backward' | 'self';
  answer: 'accept' | 'say' | 'retry' | 'simplify' | null;
  stop: string | null;
  command: boolean;
}

// A setting the workflow references: src/dashboard-workflow.ts WorkflowViewSetting (value null:
// unset, its reader decides, or from workspaces.json each workspace's own; source null: not known).
interface WorkflowViewSetting {
  name: string;
  value: string | number | boolean | null;
  source: 'environment' | 'default' | 'workspaces.json' | null;
}

// The job's limits as the files say them: src/dashboard-workflow-limits.ts WorkflowViewLimits.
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
  quick_fix_max_lines: number | null;
  quick_fix_max_files: number | null;
  tool_stall_minutes: number | null;
  technical_failure_retries: number;
}

// A workflow the loader refused: src/dashboard-workflow.ts WorkflowViewDiagnostic.
interface WorkflowViewDiagnostic {
  message: string;
  file: string | null;
  line: number | null;
  column: number | null;
  problems: number;
}

// A stage of the planning or after the job: src/dashboard-workflow.ts WorkflowViewPlanningStage (user: a human executor;
// within: null for a top-level stage; loop.rounds: the workspace's value of the cap, or null, kept
// when the loop is off; loop.enabled: whether the loop runs in the workspace; revision_policy: the
// plan revision's policy, each value with its source, on the plan_revision stage alone).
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
  // The plan check's policy for the workspace: the task_check stage's, null on every other stage.
  policy: WorkflowViewCheckPolicy | null;
  // What a workspace overlay may set on the stage.
  overlay_paths: string[];
  revision_policy: WorkflowViewRevisionPolicy | null;
  // The plan approval's mode (advisory or required, from a settings file or default, setting null):
  // the approval stage's, null on every other stage.
  approval_mode: WorkflowViewPolicyValue | null;
  // The plan source (planner or jira, from a settings file or default, setting null): the request
  // stage's, null on every other stage.
  planning_source: WorkflowViewPolicyValue | null;
  // The skills of each agent of the plan check, the plan revision and the planner session, the fields as
  // at a step (chatgpt: only where ChatGPT's differ from the planning copy's); an older answer has none.
  skills?: Array<{ agent: 'claude' | 'codex' | 'chatgpt'; skills: string[]; skills_from: 'step' | null; skills_in: 'shared' | 'overlay' | null }>;
}

// Where a value of the plan revision's policy comes from: src/dashboard-workflow.ts WorkflowViewRevisionSource.
type WorkflowViewRevisionSource = 'overlay' | 'shared' | 'workspaces.json' | 'SF_CODEX_MODEL' | 'SF_CODEX_EFFORT' | 'default';

// The plan revision's policy: src/dashboard-workflow.ts WorkflowViewRevisionPolicy (rounds null: none
// known; model and effort null: Codex's own config decides; a null from workspaces.json: with the shared
// settings alone, each workspace's own).
interface WorkflowViewRevisionPolicy {
  enabled: { value: boolean | null; source: WorkflowViewRevisionSource };
  executor: { value: 'codex'; source: WorkflowViewRevisionSource };
  rounds: { value: number | null; source: WorkflowViewRevisionSource };
  model: { value: string | null; source: WorkflowViewRevisionSource };
  effort: { value: string | null; source: WorkflowViewRevisionSource };
  force_majors: { value: boolean | null; source: WorkflowViewRevisionSource };
}

// One value of the plan check's policy: src/dashboard-workflow.ts WorkflowViewPolicyValue (from:
// a settings file, a setting set in the environment, or the default; setting: the setting it
// is inherited from; value null: the executor's own default, or not known).
interface WorkflowViewPolicyValue {
  value: string | null;
  from: 'overlay' | 'shared' | 'setting' | 'default';
  setting: string | null;
}

// The plan check's policy: src/dashboard-workflow.ts WorkflowViewCheckPolicy; an older answer has no
// Claude turns and no budget of rule files (each a number as its text).
interface WorkflowViewCheckPolicy {
  enabled: WorkflowViewPolicyValue;
  automatic: WorkflowViewPolicyValue;
  executor: WorkflowViewPolicyValue;
  codex_beside: WorkflowViewPolicyValue | null;
  claude: { model: WorkflowViewPolicyValue; effort: WorkflowViewPolicyValue; max_turns?: WorkflowViewPolicyValue };
  codex: { model: WorkflowViewPolicyValue; effort: WorkflowViewPolicyValue };
  rules_max_bytes?: WorkflowViewPolicyValue;
}

// The template's planning: src/dashboard-workflow.ts WorkflowViewPlanning. steps: those that read the
// plan beside the plan check, each with task_check as its parent and the plan check's model and effort
// where it has none; absent without one.
interface WorkflowViewPlanning {
  note: string;
  stages: WorkflowViewPlanningStage[];
  steps?: WorkflowViewStep[];
}

// The part after the job: src/dashboard-workflow.ts WorkflowViewLanding (messages: what the workspace
// sends after the merge, in the file's order; to: the name of the line in auth.env that has the address,
// never the address; sample: the text as it goes out for a Task made up).
interface WorkflowViewLanding {
  note: string;
  stages: WorkflowViewPlanningStage[];
  messages: Array<{ id: string; to: string; text: string; sample: string; added_in: 'shared' | 'overlay' }>;
}

// The selected workspace's workflow, or with _shared as its workspace the one of the shared settings
// alone: src/dashboard-workflow.ts WorkflowViewSelection (nodes: the
// flow in depth-first child order, the flow's own group first; planning: null without one; landing: the
// part after the job, absent without one and from an older server;
// settings: the settings referenced, with their values and sources; job_limits: the limits the
// workspace's next job gets, with where each comes from as a WorkflowViewPolicyValue
// says it and its setting's name, absent from an older server, or there without the limits it does not
// know; job_reviews: the same for which Tasks get the Claude review (every: that job has no Codex gate),
// when the gate runs in full and which more paths make a change full or sensitive, absent from an older
// server, or there without these values; overlay and shared: whether the
// workspace's own file and the shared settings file take part; choices: each value the form can set,
// by its place in the workspace's file: a model or an effort with the agent that takes it, any other
// with its allowed values in the order of the buttons, each with whether that file states it (a null
// too) and what holds without that file (below, its value of the kind the file holds, null where
// nothing gives one); mark and below_mark: what tells a model's name that is not shown, the one that
// holds and below's, from another such name; choices is absent from an older server; reach: in the
// check's and the Save's answer about the shared settings alone, who gets the choices of that text, each
// workspace as in WorkflowViewPayload's form).
type WorkflowViewSelection =
  | {
    workspace: string; state: 'ok'; template_id: string; schema_version: 1; overlay: boolean; shared: boolean;
    planning: WorkflowViewPlanning | null; landing?: WorkflowViewLanding;
    nodes: WorkflowViewNode[]; transitions: WorkflowViewTransition[]; limits: WorkflowViewLimits;
    job_limits?: Record<
      | 'stalled_review_rounds' | 'stalled_gate_rounds' | 'implementer_max_turns' | 'implementer_turn_limit_continues' | 'review_max_turns' | 'gate_token_budget'
      | 'quick_fix_max_lines' | 'quick_fix_max_files' | 'tool_stall_minutes',
      { value: number | { tokens_per_block: number; changed_lines_per_block: number }; from: 'overlay' | 'shared' | 'setting' | 'default'; setting: string }
    >;
    job_reviews?: Record<
      'claude_review' | 'gate_level' | 'gate_full_paths' | 'sensitive_paths',
      { value: string | string[]; from: 'overlay' | 'shared' | 'setting' | 'default'; setting: string }
    >;
    settings: WorkflowViewSetting[];
    yaml: string; lines: Record<string, { start: number; end: number }>;
    choices?: Record<string, {
      agent?: 'claude' | 'codex'; values?: Array<string | number | boolean>; own: boolean;
      below: { value: string | number | boolean | null; from: 'overlay' | 'shared' | 'setting' | 'default' | 'workspaces.json' | 'task_check'; setting: string | null };
      mark?: string; below_mark?: string;
    }>;
    reach?: Array<{ workspace: string; reads: boolean | null; own: string[] }>;
  }
  | { workspace: string; state: 'invalid'; diagnostic: WorkflowViewDiagnostic };

// The payload: src/dashboard-workflow.ts WorkflowViewPayload (can_edit_overlay: the editor's routes
// answer on this listener; codex_defaults: what Codex's config.toml gives, each value with the
// profile it comes from, null for the top level or no value; absent without a valid selection and
// from an older server; form: the model names in use and the effort levels,
// each under its agent, absent as codex_defaults, own_step: whether a step by which Claude reads the
// change runs or not, because the reviews are off, own_step_places: the IDs of the steps right after
// which one can stand, in the flow's order (both absent from an older server), and with the shared settings alone (_shared) reach:
// every registered workspace in the list's order, whether its own file lets the shared settings take
// part (null: that file cannot be read or names nothing it extends), and the places of
// choices that its own file states; addresses: whether auth.env has an https address now under each name
// that a message of the selection gives, absent without a message and from an older server; last_messages:
// the last results of each of these messages by its ID, absent as addresses and where the server could not
// list the archived jobs).
interface WorkflowViewPayload {
  workspaces: string[];
  selection: WorkflowViewSelection | null;
  can_edit_overlay: boolean;
  form?: {
    models: { claude: string[]; codex: string[] }; efforts: { claude: string[]; codex: string[] };
    own_step?: 'runs' | 'reviews_off'; own_step_places?: string[];
    reach?: Array<{ workspace: string; reads: boolean | null; own: string[] }>;
  };
  codex_defaults?: { model: { value: string | null; profile: string | null }; effort: { value: string | null; profile: string | null } };
  addresses?: Record<string, boolean>;
  last_messages?: Record<string, MessageHistoryItem[]>;
}

// The page's read of a workspace's overlay, GET api/workspaces/<ws>/workflow-overlay:
// src/workflow-overlay.ts OpenedOverlay (both null without a file; starter: then the text to start
// from; check: Preview's answer about the text or the starter, null where there was none).
interface WorkflowOverlaySource {
  content: string | null;
  sha256: string | null;
  starter?: string;
  check: WorkflowOverlayPreview | null;
}

// A draft refused by its checks: src/workflow-overlay.ts OverlayDiagnostic (line and column only
// where the first problem is in the draft).
interface WorkflowOverlayDiagnostic {
  code: 'overlay_invalid';
  message: string;
  line?: number;
  column?: number;
}

// Preview's result, POST .../workflow-overlay/validate: src/workflow-overlay.ts OverlayPreview
// (places: the place each line of the text belongs to; content: the changed text, for a draft sent with
// a value to change or a step to add or to remove).
type WorkflowOverlayPreview =
  | { valid: true; projection: Extract<WorkflowViewSelection, { state: 'ok' }>; places: Array<string | null>; content?: string }
  | { valid: false; diagnostic: WorkflowOverlayDiagnostic };

// Save's result, POST .../workflow-overlay: src/workflow-overlay.ts OverlaySaved.
interface WorkflowOverlaySaved {
  sha256: string;
  projection: Extract<WorkflowViewSelection, { state: 'ok' }>;
}

// A health check's status: src/health.ts HEALTH_STATUSES. off is "not configured" and counts as
// green.
type HealthStatus = 'ok' | 'recovering' | 'down' | 'off';

// One health check of api/health and of the stream's health events: src/health.ts
// HealthCheck.
interface HealthCheck {
  label: string;
  status: HealthStatus;
  detail: string;
  since: string;
}

// An installed skill: src/skills.ts InstalledSkill.
interface SkillRow {
  name: string;
  source: string | null;
  updated: string | null;
  description: string | null;
}
// A skill's state for the coordinator: Claude Code's skillOverrides value (src/coordinator-skills.ts SkillOverride).
type CoordinatorOverride = 'on' | 'off' | 'name-only' | 'user-invocable-only';
// The coordinator's column: its workspace and each installed skill's state, or why there is none
// (src/coordinator-skills.ts CoordinatorColumn).
type CoordinatorColumn = { workspace: string; skills: Readonly<Record<string, CoordinatorOverride>> } | { error: { code: string; message: string } };
// A step that uses a skill (src/skill-uses.ts SkillPlace): its key on the Workflow page, a planning
// stage's label, and whose list it is where a place has more than one.
interface SkillPlace {
  step: string;
  label: string | null;
  agent: 'claude' | 'codex' | 'chatgpt' | null;
}
// The places that the same workspaces have (src/skill-uses.ts SkillUse); all: every registered one.
interface SkillUse {
  places: SkillPlace[];
  workspaces: string[];
  all: boolean;
}
// GET api/skills: src/skill-uses.ts SkillsView, as skillsForClients sends it.
interface SkillsPayload {
  skills: Array<SkillRow & { used_by: SkillUse[] }>;
  missing: Array<{ name: string; used_by: SkillUse[] }>;
  unread: string[];
  coordinator: CoordinatorColumn;
}
// GET api/skills/<name>: an installed skill's SKILL.md (src/skills.ts skillText).
interface SkillText {
  name: string;
  text: string;
  truncated: boolean;
}

// GET api/coordinator: the coordinator's state (src/coordinator.ts CoordinatorState, which sf
// coordinator writes, and POST api/coordinator/request its status_requested_at; src/dashboard-reads.ts
// coordinatorView). Home reads status and status_requested_at to tell whether it is connected.
interface CoordinatorQuestion {
  id: string;
  text: string;
  at: string;
}
interface CoordinatorState {
  status: { text: string; at: string } | null;
  questions: CoordinatorQuestion[];
  link: string | null;
  // The time of the dashboard's last request for a status, until a status answers it.
  status_requested_at: string | null;
}

// The daily worklog's values: src/worklog-store.ts DAY_STATES, DISMISS_REASONS, RowAction and ROW_KINDS.
type WorklogDayState = 'proposing' | 'failed' | 'pending' | 'approved' | 'logging' | 'partly_logged' | 'logged' | 'dismissed';
type WorklogDismissReason = 'vacation' | 'by_hand' | 'other';
type WorklogRowAction = 'add' | 'update' | 'move' | 'delete' | null;
type WorklogRowKind = 'task' | 'meeting';
// GET api/worklog and the answer of POST api/worklog/settings: src/worklog.ts WorklogList and
// WorklogSettingsView (day_minutes: the daily target; command_problem: why the command cannot run).
interface WorklogSettingsView {
  on: boolean;
  command: string;
  command_default: boolean;
  day_minutes: number;
  // Approve's Jira site, allowlist hook and the user's Jira accountId; null when not set.
  site: string | null;
  hook: string | null;
  jira_account_id: string | null;
  command_ok: boolean;
  command_problem: string | null;
}
// A day of the list: src/worklog.ts DaySummary.
interface WorklogDaySummary {
  date: string;
  state: WorklogDayState;
  total_minutes: number;
  rows: number;
  dismiss_reason: WorklogDismissReason | null;
  failure_reason: string | null;
}
// The run going: src/worklog.ts WorklogList's running.
interface WorklogRunning {
  date: string;
  started_at: string;
}
interface WorklogList {
  settings: WorklogSettingsView;
  open: WorklogDaySummary[];
  history: WorklogDaySummary[];
  running: WorklogRunning | null;
}
// A row as Jira has it: src/worklog-store.ts Row's jira.
interface WorklogJira {
  issue: string;
  minutes: number;
  comment: string;
  worklog_id: string;
}
// A row's fields as a correction keeps them: src/worklog-store.ts Row.
interface WorklogRowFields {
  id: string;
  issue: string;
  minutes: number;
  comment: string;
  kind: WorklogRowKind;
}
// A row of a day: src/worklog-store.ts DayView's rows, with its action at approval and its start
// (HH:MM, computed by the server; null for a deleted row).
interface WorklogRow extends WorklogRowFields {
  jira: WorklogJira | null;
  deleted: boolean;
  action: WorklogRowAction;
  start: string | null;
}
// A proposal's item left out: src/worklog-store.ts LeftOut.
interface WorklogLeftOut {
  label: string;
  reason: string;
  issue?: string;
  minutes?: number;
  comment?: string;
  kind?: WorklogRowKind;
}
// A meeting of the calendar: src/worklog-store.ts PROPOSAL's meetings.
interface WorklogMeeting {
  start: string;
  end: string;
  title: string;
  issue?: string;
  status?: 'logged' | 'declined' | 'not_logged';
}
// A user's correction of a row: src/worklog-store.ts Day's corrections.
interface WorklogCorrection {
  before: WorklogRowFields | null;
  after: WorklogRowFields | null;
}
// GET api/worklog/<date> and the answers of its POSTs: src/worklog-store.ts DayView.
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
