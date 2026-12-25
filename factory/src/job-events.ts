// The lines of a job's events.jsonl (JobStore.appendEvent of src/jobs.ts, which re-exports
// EventRecord, cutEvent and MAX_LIVE_EVENT_BYTES): every record a job's log may hold, by its shape,
// the cut of a reviewer event to its bound, the last lines of a log, and the titles of the automatic
// landing's actions.
import { open } from 'node:fs/promises';
import type { GateLevel } from './gate-level.js';
import type { Handover, JobMr, JobState, PauseStep } from './jobs.js';
import type { Decision } from './ledger.js';

// What the automatic landing did, as its auto_land event and its notification title name it.
export const AUTO_LAND_TITLES = {
  refused: 'Landing refused',
  retry: 'Merge check retry',
  recovery: 'Landing recovery started',
  archived: 'Merged and archived',
  updated: 'Install updated',
  held: 'Update held',
  update_skipped: 'Update skipped',
} as const;
export type AutoLandAction = keyof typeof AUTO_LAND_TITLES;

// Who sent a request on a job: the user, or the chat session that coordinates for them.
export type RequestSender = 'user' | 'chat';

// One line of events.jsonl: an SDK message, a prompt sent, a state change, a failed notification,
// removed placeholders, or a review's outcome, Codex event or Claude message. continuation and effect:
// a record a journaled workflow continuation wrote (src/execution/continuation-journal.ts), its key
// and the effect's identity (<kind>:<selector>), by which a replay finds it.
export type EventRecord = { ts: string; iteration: number; continuation?: string; effect?: string } & (
  // An SDK message of the Implementer's session; attempt: the turn's (StartedTurn.attempt), absent in
  // logs written before it was kept.
  | { message: unknown; attempt?: string }
  // A prompt sent to the Implementer, with the names, types and sizes of its image blocks, never their bytes; mr_conflict: sent in MR preparation's conflict turn (preparing_mr with mr_conflict_turn); by: who sent it, recorded as it is written (ImplementerSession.send): only a 'user' prompt is the user's message, never one without it; said: a 'user' prompt's own words when the factory put its text before them (a Resume's message after the rule blocks), the message itself; attempt: the turn's, as on its SDK messages; launch: the key of the journaled continuation that launched the turn (a Fix's), the launch's proof.
  | { prompt: string; images?: Array<{ name: string; type: string; bytes: number }>; mr_conflict?: true; by?: 'user' | 'factory'; said?: string; say?: string; attempt?: string; launch?: string }
  | { state: { from: JobState | null; to: JobState; error?: { code: string; message: string } } }
  | { type: 'notify_failed'; channel: string; message: string }
  // Sandbox placeholders the factory removed from the work checkout (src/placeholders.ts).
  | { type: 'placeholders_removed'; paths: string[] }
  // The outcome of a review, Claude's or the gate's (reviewer codex); ignored when
  // the job had moved on before it ended.
  // effective: the verdict the factory acted on when it is not the reviewer's: clean for a
  // fix with nits only, fix for a clean that leaves an undeclared sensitive path unaccepted.
  | { type: 'review'; reviewer: string; verdict: 'clean' | 'fix'; items: number; effective?: 'clean' | 'fix'; ignored?: true }
  | { type: 'review_failed'; reviewer: string; error: string; ignored?: true }
  // The reviewers live: one JSONL event of the Codex gate's stdout, one SDK message of the
  // Claude review session; truncated when cut to MAX_LIVE_EVENT_BYTES (cutEvent).
  | { type: 'gate_event'; reviewer: string; event: unknown; truncated?: true }
  | { type: 'review_message'; reviewer: string; message: unknown; truncated?: true }
  // The user accepted the iteration over the stopped gate: the code it stopped with and
  // the number of Codex items not applied (0 when the gate failed or did not run).
  | { type: 'gate_overridden'; code: string; unapplied: number }
  // Whether the Claude review runs on the job, decided at Start, and why.
  | { type: 'review_setup'; claude_review: boolean; reason: string }
  // The session of the job's fix rounds, decided at Start, and why (src/config.ts, fixSessionDecision).
  | { type: 'fix_session_setup'; fix_session: 'fresh' | 'resume'; reason: 'setting' | 'task' | 'alternate' }
  | { type: 'findings_checklist_unavailable'; message: string }
  // The gate level of the iteration: the level, whether the gate runs, and why.
  | { type: 'gate_level'; level: GateLevel; ran: boolean; reasons: string[] }
  // The simplification pass: its outcome (the suggestions offered, those the factory
  // dropped, or its error), and the user's choice on the offer (simplify or skip).
  | { type: 'simplify'; reviewer: string; suggestions: number; dropped: number; error?: string; ignored?: true }
  // by: rule, the automatic landing's Skip (src/execution/reviews.ts); absent: the user's choice.
  | { type: 'simplify_chosen'; choice: 'simplify' | 'skip'; suggestions: number; by?: 'rule' }
  // A workflow decision request staged at a stop, before the job's state changed
  // (src/execution/workflow-decisions.ts): its ID, category, head (null until answered) and the
  // stop code the request replaces.
  | { type: 'decision_requested'; request_id: string; category: string; head: string | null; stop_code: string }
  // The arbiter resolved a workflow decision request under the user's delegation
  // (src/execution/workflow-arbiter.ts): the resolution and request, the category and action, every
  // finding it waived (ledger IDs, gate:<iteration>:<hash> for a gate item), each waived ID's ledger
  // entry (what sf settle names) and its reason (redacted). Once per resolution.
  | { type: 'workflow_arbitration'; resolution_id: string; request_id: string; category: string; action: string; waived_ids: string[]; ledger_ids?: Record<string, string>; reason: string }
  // The budget fuse's notes (src/execution/workflow-budget.ts), each once per run by its event ID (the
  // run's workspace, ticket, created_at and type): the first settlement that reached the calibrated
  // 2× warning, its provider, the measured total and the warning in the provider's unit; and a claim
  // whose calibration failed, at iteration 0.
  | { type: 'budget_warning'; event_id: string; provider: 'claude' | 'codex'; amount: number; unit: 'usd' | 'tokens'; warning: number }
  | { type: 'budget_calibration_off'; event_id: string; reason: 'calibration_failed' }
  // What the workspace's settings make the job meet later (src/workflow-warnings.ts), one sentence a line,
  // written at the claim at iteration 0. Nothing decides by it.
  | { type: 'start_warning'; text: string }
  // sf serve's automatic landing (src/execution/auto-land.ts): the landing's ID, what it did and its
  // detail (one line, scrubbed). The titles: AUTO_LAND_TITLES.
  | { type: 'auto_land'; action: AutoLandAction; landing_id: string; detail: string }
  // Why the automatic landing leaves the run's revision to the user (src/execution/auto-land-eligibility.ts): the run (its
  // created_at), the landing's ID when the revision has a valid prepared commit (else null) and the reason (one line,
  // scrubbed). Never notified; written once per run, iteration, ID and reason.
  | { type: 'landing_exclusion'; created_at: string; landing_id: string | null; detail: string }
  // How the job's branch was brought onto its target: rebased at Clean or in its conflict turn, merged by a landing's
  // recovery; already on it (current), brought onto it (done) or stopped (failed), the landing's ID (null outside a
  // landing) and the files in conflict (scrubbed; [] without a conflict).
  | { type: 'base_preparation'; method: 'rebase' | 'merge'; state: 'current' | 'done' | 'failed'; landing_id: string | null; conflict_files: string[] }
  // The last review of the iteration: its comments, or its error (timed_out: it reached its time
  // limit); ignored when the job had moved on before it ended.
  | { type: 'last_review'; comments: number; error?: string; timed_out?: true; ignored?: true }
  // A session of a workspace's own step ended (src/own-step-result.ts's ownStepEvent): the workflow step's id, the attempt of
  // its result (null: it could not be recorded), its summary, how many comments it has, how many of them go to a Fix and how
  // many more were left out (absent: none); or its error; timed_out and ignored as in last_review.
  | { type: 'own_step'; step: string; attempt: string | null; summary: string; comments: number; to_fix: number; left_out?: number; error?: string; timed_out?: true; ignored?: true }
  // A step the user's Pause interrupted: the turn, or a round of a reviewer, thrown away
  // and run again on Resume; never a verdict.
  // A usage limit interrupts the same way: the job parks in waiting_limit.
  | { type: 'interrupted'; step: PauseStep; reviewer?: string }
  // The images of the job, resolved and copied at Start, Restart or a Resume that found them
  // changed: name, type, size and sha256 of each, never their bytes.
  | { type: 'attachments'; images: Array<{ name: string; type: string; bytes: number; sha256: string }> }
  // The Task file changed while the job was paused: the sha256 the job had, and the new one; applied false: a
  // parked MR preparation's Resume, which goes on with the previous copy (absent: the new one is in use).
  | { type: 'task_changed'; from: string | null; to: string; applied?: false }
  // An Implementer turn ended at the turn limit while making progress and the factory sent a continuation: its
  // number in the chain, the chain's allowance, the turn's maxTurns, the worktree's changed paths and tool calls.
  | { type: 'turn_limit_continued'; continued: number; allowed: number; max_turns: number; changed_paths: number; tool_calls: number }
  // A turn's stream stayed open waited_s seconds after its result: Claude Code ended, the result kept. A Bash call hung (src/tool-stall.ts): its command on one line, how long it was open, why (no command process, or past the tool's cap), and whether the turn's instruction went again or the job stopped.
  | { type: 'turn_stream_stuck'; waited_s: number } | { type: 'tool_stalled'; tool: 'Bash'; command: string; open_s: number; reason: 'no_process' | 'past_cap'; action: 'resent' | 'stopped' }
  // The merge request on the Git host: opened, reused (already open for the branch), merged by the
  // factory; by sf mr status, updated (merged or closed on the host) or found (open for the branch).
  // mr_state, not state: a record with state is a state change. merged_at: the host's merge time
  // (src/merge-time.ts) when known; the record's ts stays when the factory saw it.
  // auto_land: the automatic landing's creation or merge (its landing's id), never a decision row.
  | { type: 'merge_request'; action: 'created' | 'reused' | 'merged' | 'updated' | 'found'; host: JobMr['host']; number: number; url: string; mr_state: JobMr['state']; merge_commit?: string; merged_at?: string; auto_land?: { landing_id: string } }
  // The hand-over to the user's checkout: done, ended (by Ask for changes, Take it back, the
  // push or abort, with the record as it was), or a note (a worktree that could not be removed, the
  // files Ask for changes left in the checkout because they changed).
  | { type: 'handover'; action: 'handed_over' | 'ended' | 'note'; handover?: Handover; note?: string }
  // The user's own push of a handed-over branch, found on origin: the commit, and whether
  // its tree is the job's commit's (null when the commit is not known locally).
  | { type: 'handover_pushed'; commit: string; same_tree: boolean | null }
  // The user marked a handed-over job done: they merged its changes another way (sf handed-done --merged).
  | { type: 'handover_marked_done' }
  // MR preparation committed nothing because the worktree no longer matched the reviewed
  // iteration (the record's iteration): the first MAX_UNREVIEWED_PATHS paths that differ (null:
  // not known) and how many more (0 with null).
  | { type: 'unreviewed_change'; paths: string[] | null; more: number }
  // The factory removed the config lock Claude Code's sandbox left in the workspace checkout's Git
  // directory (src/sandbox-lock.ts): its path.
  | { type: 'sandbox_lock_removed'; path: string }
  // A sandbox start (an Implementer turn's, the gate's) failed on a denied entry gone since its
  // denials were built, and starts again with them built anew (src/sandbox-restart.ts): whose sandbox,
  // the entry (the home spelled ~), which restart and of how many. Once per restart.
  | ({ type: 'sandbox_restarted' } & import('./sandbox-restart.js').SandboxRestart)
  // The factory's own attempt at a stop of a technical failure (src/technical-retry.ts): the stop (its
  // state change's ts), the stop's own command, and what became of it: planned (at: when it comes), started,
  // written right before the command (at: then), or failed (at: the last attempt's start; code: the refusal's, or
  // attempt_not_allowed when the factory gave no command, as the attempt was no longer allowed).
  | { type: 'technical_retry'; stop: string; command: 'go_on' | 'retry' | 'review'; outcome: 'planned' | 'started' | 'failed'; at: string; code?: string }
  // The MR text: the user saved their own or reset it to the factory's (with the branch
  // and base the save set, when it changed them), or a new Clean wrote a new factory text and kept
  // the user's.
  | { type: 'mr_edited'; action: 'saved' | 'reset' | 'factory_new'; branch?: string; base?: string }
  | import('./test-command.js').TestsEvent // the test step's: waiting for the test lane or running without it, the run started, how it ended or its Accept
  | import('./e2e-command.js').E2eEvent // the e2e step's: waiting for the host-wide lock, the run started, how it ended or its Accept
  // MR preparation's dashboard capture published its screenshots (src/execution/dashboard-screenshots-step.ts): the attempt's id and how many.
  | { type: 'dashboard_screenshots'; attempt: string; shots: number }
  // The paired screenshots (src/execution/workflow-visual.ts): an attempt's capture published (its checkpoint attempt, its status, how many
  // cases, how many differ); unsaved: neither its evidence nor its result file could be saved, the notice written once per attempt.
  | { type: 'visual_capture'; attempt: string; status: 'pass' | 'needs_human'; cases: number; different: number } | { type: 'visual_unsaved'; attempt: string }
  // The user confirmed the current paired screenshots' differences (src/execution/visual-confirm.ts): the SHA-256 of the result's staged ref, who and when.
  | { type: 'visual_confirmed'; sha256: string; actor: 'cli' | 'dashboard'; at: string }
  // Codex's advisory verdicts on a capture's differences (src/execution/screenshot-judgement.ts), once per capture: the run (its created_at), the
  // capture's attempt and its result's SHA-256, one verdict per differing case in capture order (expected: the V-number of a frozen [visual]
  // criterion; unexpected: the scrubbed reason). One per capture. Never a stop, a hold or a gate.
  | { type: 'visual_judgement'; version: 1; created_at: string; attempt: string; sha256: string; verdicts: import('./execution/screenshot-judgement.js').CaseVerdict[] }
  // skills: what a job uses, once at its start (src/skills.ts); skill_missing: the Implementer's session listed no such skill (its slash command reached the model as plain text).
  | import('./skills.js').SkillsEvent | { type: 'skill_missing'; skill: string }
  | import('./quick-fix.js').QuickFixEvent // a quick fix asked, then quick (no review) or full (the review round)
  // The merge check before sf mr merge (src/merge-check.ts): its last base commit (null: none), how it ended, its last run's tree, its command and the run its last run reused; waiting for the test lane (its holder), running without it (why).
  | { type: 'merge_checked'; base_commit: string | null; outcome: 'passed' | 'failed' | 'conflict' | 'timed_out' | 'aborted'; duration_ms: number; tree?: string; command?: string; reused?: import('./test-command.js').ReusedRun }
  | { type: 'merge_check_waiting'; holder: string }
  | { type: 'merge_check_lane_skipped'; reason: string }
  // Landed on the target, then archived; how (absent: base): the pass found commit on the target, the host said merge request mr merged, the user's Merged — archive,
  // or the pass found the user's hand merge (hand: commit is a commit of the target that names the ticket and changes a path of the job's change, subject its subject).
  // With how host: mr_host and mr_url name the merge request, merged_at is the host's merge time when known. With how hand: merged_at is the commit's committer date.
  | { type: 'merged_on_target'; commit: string | null; target: string; how?: 'base' | 'host' | 'user' | 'hand'; mr?: number; mr_host?: JobMr['host']; mr_url?: string; merged_at?: string; subject?: string }
  // The user's own action, never its text (src/user-actions.ts): a Say (sf say, the last review's
  // Send, a Resume with a message), written after its prompt was sent; a Settle
  // of a ledger entry, written after the ledger, with the entry's id and the user's decision, at
  // the settlement's own time (the entry's settled.at); id and decision only for a Settle.
  // question_stop, only on a Say: the Say answered the Implementer's question, the stop's state
  // change (to needs_human with implementer_question) at its time and iteration, as the job held it.
  // offer_id, only on a batch's one Settle (src/stop-findings.ts): the offer it settled, without id or decision.
  // request, only on a held Say: its queue request's ID, which its user action is recorded once for.
  | { type: 'user_action'; action: 'say' | 'settle'; id?: string; decision?: Decision; question_stop?: { ts: string; iteration: number }; offer_id?: string; request?: string }
  // An accepted request on the job (src/acted.ts), written once it was carried out: its command (a socket
  // name, or the name of a dashboard route that mirrors none) and who sent it. Its ts is the time the
  // request came in, so lines above it may be later. What the factory does by itself has none.
  | { type: 'acted'; command: string; by: RequestSender }
);

// The complete lines of the last bytes of a file (the first, cut one dropped); none when it is missing.
export async function tailLines(path: string, bytes: number): Promise<string[]> {
  let handle;
  try {
    handle = await open(path, 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw error;
  }
  try {
    const { size } = await handle.stat();
    const start = Math.max(0, size - bytes);
    const buffer = Buffer.alloc(size - start);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    const lines = buffer.subarray(0, bytesRead).toString('utf8').split('\n');
    return start > 0 ? lines.slice(1) : lines;
  } finally {
    await handle.close();
  }
}

// The bound of one reviewer event or message in events.jsonl, in bytes of its JSON.
export const MAX_LIVE_EVENT_BYTES = 16 * 1024;

// A string cut to at most limit UTF-16 units and marked, without splitting a surrogate pair.
function cutString(text: string, limit: number): string {
  if (text.length <= limit) {
    return text;
  }
  const code = text.charCodeAt(limit - 1);
  const end = code >= 0xd800 && code <= 0xdbff ? limit - 1 : limit;
  return `${text.slice(0, end)}…`;
}

// The value with every string cut to limit and every array to its first limit entries.
function shrink(value: unknown, limit: number): unknown {
  if (typeof value === 'string') {
    return cutString(value, limit);
  }
  if (Array.isArray(value)) {
    return value.slice(0, limit).map((entry) => shrink(entry, limit));
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, shrink(entry, limit)]));
  }
  return value;
}

const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value) ?? 'null');

// An event (a parsed Codex event, an SDK message) within MAX_LIVE_EVENT_BYTES of JSON: as it is
// when it fits, else with its strings and arrays cut ever shorter until it fits, at the last its
// type alone.
export function cutEvent(value: unknown): { value: unknown; truncated: boolean } {
  if (jsonBytes(value) <= MAX_LIVE_EVENT_BYTES) {
    return { value, truncated: false };
  }
  for (const limit of [4096, 1024, 256, 64, 16]) {
    const cut = shrink(value, limit);
    if (jsonBytes(cut) <= MAX_LIVE_EVENT_BYTES) {
      return { value: cut, truncated: true };
    }
  }
  const type = (value as { type?: unknown } | null)?.type;
  return { value: typeof type === 'string' ? { type: cutString(type, 64) } : null, truncated: true };
}
