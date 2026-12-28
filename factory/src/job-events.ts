// Types and size limits for records in a job's events.jsonl.
import { open } from 'node:fs/promises';
import type { GateLevel } from './gate-level.js';
import type { GateTokens, Handover, JobMr, JobState, PauseStep } from './jobs.js';
import type { Decision } from './ledger.js';
import type { OwnFileName } from './own-files.js';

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

export type RequestSender = 'user' | 'chat';

// Each record is one line. Replay finds an effect by its continuation key and
// effect ID (`<kind>:<selector>`).
export type EventRecord = { ts: string; iteration: number; continuation?: string; effect?: string } & (
  // The attempt joins SDK messages to their prompt.
  | { message: unknown; attempt?: string }
  // Log image metadata without the image data. MR conflict turns count toward iteration time.
  // Only `by: 'user'` marks a user message. `said` keeps their words under a factory prefix.
  // `say` identifies the queued Say request. `launch` proves the continuation sent this prompt.
  // `again` marks the prompt of a Say that an earlier record holds already: the message counts there.
  | { prompt: string; images?: Array<{ name: string; type: string; bytes: number }>; mr_conflict?: true; by?: 'user' | 'factory'; said?: string; say?: string; again?: true; attempt?: string; launch?: string }
  | { state: { from: JobState | null; to: JobState; error?: { code: string; message: string } } }
  | { type: 'notify_failed'; channel: string; message: string }
  | { type: 'placeholders_removed'; paths: string[] }
  // `ignored` marks a result for a job that moved on. `effective` records a different verdict
  // when the factory acts on one, for example when a fix has only nits.
  | { type: 'review'; reviewer: string; verdict: 'clean' | 'fix'; items: number; effective?: 'clean' | 'fix'; ignored?: true }
  | { type: 'review_failed'; reviewer: string; error: string; ignored?: true }
  | { type: 'gate_event'; reviewer: string; event: unknown; truncated?: true }
  | { type: 'review_message'; reviewer: string; message: unknown; truncated?: true }
  // `unapplied` is zero when there is no list of findings.
  | { type: 'gate_overridden'; code: string; unapplied: number }
  | { type: 'review_setup'; claude_review: boolean; reason: string }
  | { type: 'fix_session_setup'; fix_session: 'fresh' | 'resume'; reason: 'setting' | 'task' | 'alternate' }
  | { type: 'findings_checklist_unavailable'; message: string }
  | { type: 'gate_level'; level: GateLevel; ran: boolean; reasons: string[] }
  | { type: 'simplify'; reviewer: string; suggestions: number; dropped: number; error?: string; ignored?: true }
  // An absent `by` means the user chose.
  | { type: 'simplify_chosen'; choice: 'simplify' | 'skip'; suggestions: number; by?: 'rule' }
  // Log the original stop code when the request is staged, before publishing its stop.
  // The head is null at staging. Recovery can log a missing event after the head is known.
  | { type: 'decision_requested'; request_id: string; category: string; head: string | null; stop_code: string }
  // Written once per resolution. Gate items use `gate:<iteration>:<hash>`. `ledger_ids` maps
  // waived IDs to entries that `sf settle` accepts. The reason is scrubbed.
  | { type: 'workflow_arbitration'; resolution_id: string; request_id: string; category: string; action: string; waived_ids: string[]; ledger_ids?: Record<string, string>; reason: string }
  // Each budget notice is written once per run. The warning records the first settlement to reach
  // the 2× threshold in the provider's unit. Calibration failure is logged at iteration 0.
  | { type: 'budget_warning'; event_id: string; provider: 'claude' | 'codex'; amount: number; unit: 'usd' | 'tokens'; warning: number }
  | { type: 'budget_calibration_off'; event_id: string; reason: 'calibration_failed' }
  // Start warnings are informational and written one per line at iteration 0.
  | { type: 'start_warning'; text: string }
  // The detail is scrubbed and kept on one line.
  | { type: 'auto_land'; action: AutoLandAction; landing_id: string; detail: string }
  // Log each scrubbed reason once per run, iteration and landing ID, without notifying the user.
  // The landing ID is null if the revision lacks a valid prepared commit.
  | { type: 'landing_exclusion'; created_at: string; landing_id: string | null; detail: string }
  // The landing ID is null outside a landing. Conflict paths are scrubbed.
  | { type: 'base_preparation'; method: 'rebase' | 'merge'; state: 'current' | 'done' | 'failed'; landing_id: string | null; conflict_files: string[] }
  | { type: 'last_review'; comments: number; error?: string; timed_out?: true; ignored?: true }
  // A null attempt means the result was not recorded. An absent `left_out` means zero.
  // `changes_requested` is there only for a judgement and counts the changes it asks for.
  // `executor` is there only when Codex read the step, and `tokens` only when it told any.
  | { type: 'own_step'; step: string; attempt: string | null; summary: string; comments: number; to_fix: number; files?: OwnFileName[]; left_out?: number; exit_code?: number | null; answer?: 'yes' | 'no'; changes_requested?: number; error?: string; timed_out?: true; ignored?: true; executor?: 'codex'; tokens?: GateTokens }
  // A step cut off by Pause or a usage limit left no verdict. On Resume it runs again, but a
  // workflow step's command waits for a person first.
  | { type: 'interrupted'; step: PauseStep; reviewer?: string }
  | { type: 'attachments'; images: Array<{ name: string; type: string; bytes: number; sha256: string }> }
  // `applied: false` keeps the previous Task for MR preparation. Absence means use the new Task.
  | { type: 'task_changed'; from: string | null; to: string; applied?: false }
  | { type: 'turn_limit_continued'; continued: number; allowed: number; max_turns: number; changed_paths: number; tool_calls: number }
  // `waited_s` counts seconds after the result, which is kept when the stream is closed.
  // `open_s` counts seconds the Bash call was open.
  | { type: 'turn_stream_stuck'; waited_s: number } | { type: 'tool_stalled'; tool: 'Bash'; command: string; open_s: number; reason: 'no_process' | 'past_cap'; action: 'resent' | 'stopped' }
  // Use `mr_state` because the stream treats `state` as a job state change.
  // `merged_at` comes from the host. `ts` records when the factory saw the event.
  | { type: 'merge_request'; action: 'created' | 'reused' | 'merged' | 'updated' | 'found'; host: JobMr['host']; number: number; url: string; mr_state: JobMr['state']; merge_commit?: string; merged_at?: string; auto_land?: { landing_id: string } }
  | { type: 'handover'; action: 'handed_over' | 'ended' | 'note'; handover?: Handover; note?: string }
  // `same_tree` is null when the pushed commit is unknown locally.
  | { type: 'handover_pushed'; commit: string; same_tree: boolean | null }
  | { type: 'handover_marked_done' }
  // Paths are capped at MAX_UNREVIEWED_PATHS. Null means the paths are unknown and `more` is zero.
  | { type: 'unreviewed_change'; paths: string[] | null; more: number }
  | { type: 'sandbox_lock_removed'; path: string }
  // A sandbox restart rebuilds denials when a denied entry disappears. Home is written as `~`.
  | ({ type: 'sandbox_restarted' } & import('./sandbox-restart.js').SandboxRestart)
  // `stop` is the state change's timestamp. `at` is the scheduled time for `planned` and the
  // attempt's start time for `started` or `failed`. `started` is written before the command.
  | { type: 'technical_retry'; stop: string; command: 'go_on' | 'retry' | 'review'; outcome: 'planned' | 'started' | 'failed'; at: string; code?: string }
  // `factory_new` replaces the factory's draft while preserving the user's text.
  | { type: 'mr_edited'; action: 'saved' | 'reset' | 'factory_new'; branch?: string; base?: string }
  | import('./test-command.js').TestsEvent
  | import('./e2e-command.js').E2eEvent
  | { type: 'dashboard_screenshots'; attempt: string; shots: number }
  // Log `visual_unsaved` once per attempt before trying to save the fallback result.
  | { type: 'visual_capture'; attempt: string; status: 'pass' | 'needs_human'; cases: number; different: number } | { type: 'visual_unsaved'; attempt: string }
  // Confirmation binds to the SHA-256 of the current visual result file's exact bytes.
  | { type: 'visual_confirmed'; sha256: string; actor: 'cli' | 'dashboard'; at: string }
  // One advisory judgement per capture, with verdicts in the order of the differing cases.
  // An expected verdict cites a frozen visual criterion. An unexpected one gives a scrubbed reason.
  | { type: 'visual_judgement'; version: 1; created_at: string; attempt: string; sha256: string; verdicts: import('./execution/screenshot-judgement.js').CaseVerdict[] }
  // A missing skill's slash command reached the model as plain text.
  | import('./skills.js').SkillsEvent | { type: 'skill_missing'; skill: string }
  | import('./quick-fix.js').QuickFixEvent
  // `base_commit` is null when no check run started.
  | { type: 'merge_checked'; base_commit: string | null; outcome: 'passed' | 'failed' | 'conflict' | 'timed_out' | 'aborted'; duration_ms: number; tree?: string; command?: string; reused?: import('./test-command.js').ReusedRun }
  | { type: 'merge_check_waiting'; holder: string }
  | { type: 'merge_check_lane_skipped'; reason: string }
  // An absent `how` means `base`. A hand merge names the ticket and touches a changed path.
  // `merged_at` is the host's merge time or a hand merge's committer date.
  | { type: 'merged_on_target'; commit: string | null; target: string; how?: 'base' | 'host' | 'user' | 'hand'; mr?: number; mr_host?: JobMr['host']; mr_url?: string; merged_at?: string; subject?: string }
  // Say is logged after delivery, without the message text. A held Say uses its request ID once.
  // `question_stop` identifies the stop answered by a Say. Settle is logged after the ledger write,
  // at the settlement time. A batch Settle uses `offer_id` in place of `id` and `decision`.
  | { type: 'user_action'; action: 'say' | 'settle'; id?: string; decision?: Decision; question_stop?: { ts: string; iteration: number }; offer_id?: string; request?: string }
  // Logged after an accepted request is carried out. Its `ts` is the receipt time, so log lines
  // can be out of timestamp order.
  | { type: 'acted'; command: string; by: RequestSender }
);

// Returns [] for a missing file. A read from an offset drops its first line even if complete.
// After that drop, an unterminated last line is kept.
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

// This cap counts the JSON bytes of a reviewer event or message payload.
export const MAX_LIVE_EVENT_BYTES = 16 * 1024;

// Leave a surrogate pair intact at the cut.
function cutString(text: string, limit: number): string {
  if (text.length <= limit) {
    return text;
  }
  const code = text.charCodeAt(limit - 1);
  const end = code >= 0xd800 && code <= 0xdbff ? limit - 1 : limit;
  return `${text.slice(0, end)}…`;
}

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

// If shrinking cannot meet the cap, keep only a shortened `type` or null.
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
