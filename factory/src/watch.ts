// Format job events for sf watch and the dashboard stream.
// Read events.jsonl directly, so sf watch works without a server.
import { open } from 'node:fs/promises';
import { dirname } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { setTimeout as sleep } from 'node:timers/promises';
import { FactoryError } from './errors.js';
import { AUTO_LAND_TITLES, type AutoLandAction } from './job-events.js';
import { localTime } from './local-time.js';
import { ownFilesLine, readOwnFileNames } from './own-files.js';
import { judgementComments, judgementWords } from './own-step-result.js';
import { isChangeCount } from './review-results.js';
import { sandboxRestartLine } from './sandbox-restart.js';
import { durationText, failureText } from './test-command.js';
import { TEST_LANE_NAMES } from './test-lane.js';

const INPUT_CHARS = 120;
const LINE_CHARS = 200;
const POLL_MS = 300;
const OUTPUT_LINES = 3;

function oneLine(text: string, max = LINE_CHARS): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function blocks(message: Record<string, unknown>): Array<Record<string, unknown>> {
  const content = (message.message as { content?: unknown } | undefined)?.content;
  return Array.isArray(content) ? (content as Array<Record<string, unknown>>) : [];
}

function resultText(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    return content.map((part: { text?: unknown }) => (typeof part?.text === 'string' ? part.text : '')).join(' ');
  }
  return '';
}

export interface DescribedEvent {
  ts: string | null;
  iteration: number | null;
  type: string;
  lines: string[];
}

// Return undefined for invalid JSON, null or a primitive.
export function parseEvent(raw: string): Record<string, unknown> | undefined {
  try {
    const record = JSON.parse(raw) as Record<string, unknown> | null;
    return typeof record === 'object' && record !== null ? record : undefined;
  } catch { // Invalid JSON yields no event.
    return undefined;
  }
}

export function describeEvent(raw: string): DescribedEvent | undefined {
  const record = parseEvent(raw);
  if (record === undefined) {
    return undefined;
  }
  const message = record.message as { type?: unknown } | undefined;
  const type = typeof record.prompt === 'string' ? 'prompt'
    : record.state !== undefined ? 'state'
    : typeof record.type === 'string' ? record.type
    : typeof message?.type === 'string' ? message.type
    : 'unknown';
  return {
    ts: typeof record.ts === 'string' ? record.ts : null,
    iteration: typeof record.iteration === 'number' ? record.iteration : null,
    type,
    lines: recordLines(record),
  };
}

export function formatEvent(raw: string): string[] {
  return describeEvent(raw)?.lines ?? [];
}

// The conflict-turn keys are only for saved events from old runs.
const MR_LIMIT_CUTS: Readonly<Record<string, string>> = {
  mr_text: 'The usage limit cut the MR text turn; it runs again on Resume.',
  mr_rebase: 'The usage limit cut the conflict turn of MR preparation; the rebase was undone.',
  move_rebase: 'The usage limit cut the conflict turn of the move onto the base; the rebase was undone.',
};

export function limitStateText(from: unknown, to: unknown): string | undefined {
  if (to === 'waiting_limit') {
    return 'Parked: usage limit reached';
  }
  if (from === 'waiting_limit' && (to === 'working' || to === 'running_step' || to === 'awaiting_review' || to === 'preparing_mr')) {
    return 'Resumed after the usage limit reset';
  }
  return undefined;
}

function asImage(value: unknown): string {
  const image = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>;
  return `${String(image.name)} (${String(image.type)}, ${String(image.bytes)} bytes)`;
}

function e2eText(record: Record<string, unknown>): string | undefined {
  if (record.type === 'e2e_waiting') {
    return `waits for the e2e lock, held by ${oneLine(String(record.holder))}`;
  }
  if (record.type === 'e2e_started') {
    const ports = Array.isArray(record.ports) && record.ports.length > 0 ? ` (ports ${record.ports.map(String).join(', ')})` : '';
    return `started ${oneLine(String(record.command))}${ports}`;
  }
  if (record.type !== 'e2e') {
    return undefined;
  }
  const reason = typeof record.reason === 'string' ? record.reason : undefined;
  const ended = (): string => oneLine(failureText({
    exit_code: typeof record.exit_code === 'number' ? record.exit_code : null,
    timed_out: record.timed_out === true,
    duration_ms: typeof record.duration_ms === 'number' ? record.duration_ms : 0,
    reason,
  }));
  if (record.outcome === 'passed') {
    return `passed in ${durationText(typeof record.duration_ms === 'number' ? record.duration_ms : 0)}`;
  }
  if (record.outcome === 'failed') {
    const failing = typeof record.failed_tests === 'number' && record.failed_tests > 0
      ? `, ${record.failed_tests} failing ${record.failed_tests === 1 ? 'test' : 'tests'} listed`
      : '';
    return `failed (${ended()})${failing}`;
  }
  if (record.outcome === 'unavailable') {
    return `could not run (${oneLine(reason ?? 'the command could not run')})`;
  }
  if (record.outcome === 'accepted_failing') {
    return `accepted by the user without passing (${ended()})`;
  }
  return `ended (${oneLine(String(record.outcome))})`;
}

// Keep URLs, fallback reasons and the names of blocking jobs whole so users can act on them.
function githubTestsText(record: Record<string, unknown>): string | undefined {
  const whole = (value: unknown): string => oneLine(String(value), Infinity);
  if (record.type === 'tests_waiting') {
    const holder = whole(record.holder);
    return holder === 'GitHub' ? 'tests: waits for GitHub to start them' : /, which (?:lands|tests on GitHub) first$/u.test(holder) ? `tests: waits for ${holder}` : undefined;
  }
  if (record.type === 'tests_github_skipped') {
    return `tests: run on this machine, not on GitHub: ${whole(record.reason)}`;
  }
  if ((record.type !== 'tests_started' && record.type !== 'tests') || typeof record.github !== 'object' || record.github === null) {
    return undefined;
  }
  const github = asRecord(record.github);
  if (record.type === 'tests_started') {
    return `tests: run on GitHub: ${whole(github.url)}`;
  }
  const ms = typeof record.duration_ms === 'number' ? record.duration_ms : 0;
  const ended = whole(failureText({
    exit_code: typeof record.exit_code === 'number' ? record.exit_code : null, timed_out: record.timed_out === true, duration_ms: ms,
    ...(typeof record.reason === 'string' ? { reason: record.reason } : {}), ...(typeof github.failed === 'string' ? { github: { failed: github.failed } } : {}),
  }));
  switch (record.outcome) {
    case 'passed': return `tests: passed on GitHub in ${durationText(ms)}: ${whole(github.url)}`;
    case 'failed': return `tests: failed after ${durationText(ms)} (${ended}): ${whole(github.url)}`;
    case 'unavailable': return `tests: ${whole(record.reason ?? 'could not run')}`;
    case 'accepted_failing': return `tests: accepted by the user without passing (${ended})`;
    default: return `tests: ended (${whole(record.outcome)})`;
  }
}

function laneText(record: Record<string, unknown>): string | undefined {
  const waits = (who: string): string => `${who}: waits for the test lane, held by ${oneLine(String(record.holder))}`;
  const skips = (who: string): string => {
    const reason = oneLine(String(record.reason));
    return `${who}: runs without ${reason.startsWith(`${TEST_LANE_NAMES.github} `) ? TEST_LANE_NAMES.github : TEST_LANE_NAMES.tests}: ${reason}`;
  };
  switch (record.type) {
    case 'tests_waiting': return waits('tests');
    case 'merge_check_waiting': return waits('merge check');
    case 'tests_lane_skipped': return skips('tests');
    case 'merge_check_lane_skipped': return skips('merge check');
    default: return undefined;
  }
}

const CONFLICT_FILES = 10;

function testsMergeText(record: Record<string, unknown>): string | undefined {
  if (record.type !== 'tests_merge') {
    return undefined;
  }
  const ref = oneLine(String(record.ref));
  const commit = String(record.commit).slice(0, 12);
  if (record.outcome === 'merged') {
    return `tests: on the change merged into ${ref} (${commit})`;
  }
  if (record.outcome === 'conflict' && Array.isArray(record.files) && record.files.length > 0) {
    // Trim the file list separately so the advice after it stays visible.
    const named = oneLine(record.files.slice(0, CONFLICT_FILES).map(String).join(', '));
    const more = record.files.length > CONFLICT_FILES ? ` and ${record.files.length - CONFLICT_FILES} more` : '';
    return `tests: not run, because the change conflicts with ${ref} (${commit}) in ${named}${more}; a Fix asks the Implementer to resolve it`;
  }
  if (record.outcome === 'conflict') {
    return `tests: the change does not merge cleanly into ${ref} (${commit}); on the worktree`;
  }
  return `tests: the merge with ${ref} (${commit}) could not be built (${oneLine(String(record.reason ?? 'unknown reason'))}); on the worktree`;
}

function reusedText(reused: unknown): string {
  const run = (typeof reused === 'object' && reused !== null ? reused : {}) as Record<string, unknown>;
  return `passed without a run: the same tree and command passed on iteration ${String(run.iteration)} (${durationText(typeof run.duration_ms === 'number' ? run.duration_ms : 0)})`;
}

function testsReusedText(record: Record<string, unknown>): string | undefined {
  return record.type === 'tests_reused' ? `tests: ${reusedText(record.reused)}` : undefined;
}

function mergeCheckedText(record: Record<string, unknown>): string | undefined {
  if (record.type !== 'merge_checked') {
    return undefined;
  }
  const duration = durationText(typeof record.duration_ms === 'number' ? record.duration_ms : 0);
  const base = typeof record.base_commit === 'string' ? record.base_commit.slice(0, 12) : undefined;
  const on = base === undefined ? '' : ` on ${base}`;
  if (record.reused !== undefined && record.outcome === 'passed') {
    return `merge check: ${reusedText(record.reused)}`;
  }
  switch (record.outcome) {
    case 'passed': return `merge check: passed${on} in ${duration}`;
    case 'failed': return base === undefined ? `merge check: failed before a run, after ${duration}` : `merge check: failed on ${base} after ${duration}`;
    case 'conflict': return `merge check: the change conflicts with ${base ?? 'its base'}`;
    case 'timed_out': return `merge check: timed out${on} after ${duration}`;
    case 'aborted': return `merge check: cancelled after ${duration}`;
    default: return `merge check: ended (${oneLine(String(record.outcome))})`;
  }
}

export function technicalRetryText(record: { outcome?: unknown; at?: unknown; code?: unknown }): string {
  const at = localTime(record.at)?.slice(11, 16) ?? '--:--';
  if (record.outcome === 'planned') {
    return `The factory tries again by itself at ${at}.`;
  }
  if (record.outcome === 'started') {
    return 'The factory tries again by itself now.';
  }
  const why = typeof record.code === 'string' ? `the command was refused (\`${oneLine(record.code)}\`)` : 'that did not help';
  return `The factory tried again by itself at ${at}, but ${why}.`;
}

// Keep these words in sync with ownStepCounts on the job page.
function ownStepCounts(record: Record<string, unknown>): string {
  const comments = typeof record.comments === 'number' ? record.comments : 0;
  const toFix = typeof record.to_fix === 'number' ? record.to_fix : 0;
  const lead = comments === 0 ? 'no comments' : `${comments} ${comments === 1 ? 'comment' : 'comments'}`;
  return toFix === 0 ? lead : `${lead}, ${comments === 1 ? 'it goes' : toFix === 1 ? '1 goes' : `${toFix} go`} to a fix`;
}

function recordLines(record: Record<string, unknown>): string[] {
  const time = localTime(record.ts)?.slice(11) ?? '--:--:--';
  const prefix = `${time} [${String(record.iteration)}]`;
  if (typeof record.prompt === 'string') {
    // Omit the factory's fixed rules so the stream does not repeat them with every prompt.
    const rules = record.prompt.indexOf('\n\nRules from the Software Factory:');
    return [`${prefix} > ${oneLine(rules < 0 ? record.prompt : record.prompt.slice(0, rules))}`];
  }
  const state = record.state as { from: string | null; to: string; error?: { code: string; message: string } } | undefined;
  if (state !== undefined) {
    const limit = limitStateText(state.from, state.to);
    if (limit !== undefined) {
      return [`${prefix} ${limit}`];
    }
    const error = state.error !== undefined ? ` (${state.error.code}: ${state.error.message})` : '';
    return [`${prefix} state ${state.from ?? '-'} -> ${state.to}${error}`];
  }
  if (record.type === 'notify_failed') {
    return [`${prefix} notification via ${String(record.channel)} failed: ${oneLine(String(record.message))}`];
  }
  if (record.type === 'placeholders_removed') {
    const paths = Array.isArray(record.paths) ? record.paths.map(String) : [];
    return [`${prefix} placeholders removed: ${oneLine(paths.join(', '))}`];
  }
  if (record.type === 'review' || record.type === 'review_failed') {
    const ignored = record.ignored === true ? ' (ignored: the job had moved on)' : '';
    if (record.type === 'review_failed') {
      return [`${prefix} review by ${String(record.reviewer)} failed: ${oneLine(String(record.error))}${ignored}`];
    }
    const count = typeof record.items === 'number' ? record.items : 0;
    const items = record.verdict === 'fix' ? ` (${count} ${count === 1 ? 'item' : 'items'})` : '';
    const effective = record.effective === 'clean' || record.effective === 'fix' ? `, acted on as ${record.effective}` : '';
    return [`${prefix} review by ${String(record.reviewer)}: ${String(record.verdict)}${items}${effective}${ignored}`];
  }
  // Keep the whole warning so the user sees what to do.
  if (record.type === 'start_warning') {
    const text = typeof record.text === 'string' ? oneLine(record.text, Infinity) : '';
    return text === '' ? [] : [`${prefix} ${text}`];
  }
  if (record.type === 'gate_level') {
    const reasons = Array.isArray(record.reasons) ? record.reasons.map(String).join('; ') : '';
    return [`${prefix} Codex gate: ${String(record.level)}, ${record.ran === true ? 'runs' : 'skipped'} (${oneLine(reasons)})`];
  }
  if (record.type === 'gate_overridden') {
    const count = typeof record.unapplied === 'number' ? record.unapplied : 0;
    return [`${prefix} gate overridden by the user (${String(record.code)}): ${count} Codex ${count === 1 ? 'item' : 'items'} not applied`];
  }
  if (record.type === 'simplify') {
    const ignored = record.ignored === true ? ' (ignored: the job had moved on)' : '';
    if (typeof record.error === 'string') {
      return [`${prefix} simplification pass failed: ${oneLine(record.error)}${ignored}`];
    }
    const count = typeof record.suggestions === 'number' ? record.suggestions : 0;
    const dropped = typeof record.dropped === 'number' && record.dropped > 0 ? `, ${record.dropped} dropped (they would undo a fixed blocker)` : '';
    return [`${prefix} simplification pass: ${count} ${count === 1 ? 'suggestion' : 'suggestions'}${dropped}${ignored}`];
  }
  if (record.type === 'simplify_chosen') {
    const count = typeof record.suggestions === 'number' ? record.suggestions : 0;
    const by = record.by === 'rule' ? 'by the automatic landing\'s rule' : 'by the user';
    return [`${prefix} simplification ${record.choice === 'skip' ? 'skipped' : 'chosen'} ${by}: ${count} ${count === 1 ? 'suggestion' : 'suggestions'}`];
  }
  if (record.type === 'workflow_arbitration') {
    const waived = Array.isArray(record.waived_ids) && record.waived_ids.length > 0 ? `, waiving ${record.waived_ids.map(String).join(', ')}` : '';
    return [`${prefix} workflow arbitration: ${String(record.action ?? 'an action')} at ${String(record.category ?? 'a decision')}${waived}`];
  }
  if (record.type === 'auto_land') {
    const action = typeof record.action === 'string' && Object.hasOwn(AUTO_LAND_TITLES, record.action) ? AUTO_LAND_TITLES[record.action as AutoLandAction] : 'Automatic landing';
    return [`${prefix} ${action}${typeof record.detail === 'string' && record.detail !== '' ? `: ${oneLine(record.detail)}` : ''}`];
  }
  // Match LAST_REVIEW_TIMEOUT_MS.
  if (record.type === 'last_review') {
    const ignored = record.ignored === true ? ' (ignored: the job had moved on)' : '';
    if (record.timed_out === true) {
      return [`${prefix} last review timed out after 10 minutes${ignored}`];
    }
    if (typeof record.error === 'string') {
      return [`${prefix} last review failed: ${oneLine(record.error)}${ignored}`];
    }
    const count = typeof record.comments === 'number' ? record.comments : 0;
    return [`${prefix} last review: ${count} ${count === 1 ? 'comment' : 'comments'}${ignored}`];
  }
  if (record.type === 'own_step') {
    const ignored = record.ignored === true ? ' (ignored: the job had moved on)' : '';
    const step = `${prefix} own step ${oneLine(String(record.step))}`;
    if (isChangeCount(record.changes_requested)) {
      return [`${step} ${judgementWords(record.changes_requested)}${ignored}`];
    }
    if (record.answer === 'yes' || record.answer === 'no') {
      const said = oneLine(String(record.summary ?? ''));
      return [`${step}: the answer is ${record.answer === 'yes' ? 'Yes' : 'No'}${said === '' ? '' : `: ${said}`}${ignored}`];
    }
    if (record.timed_out === true) {
      return [`${step} timed out${ignored}`];
    }
    if (typeof record.error === 'string') {
      return [`${step} failed: ${oneLine(record.error)}${ignored}`];
    }
    const files = typeof record.attempt === 'string' && record.exit_code === 0 ? readOwnFileNames(record.files) : [];
    return [`${step}: ${typeof record.exit_code === 'number' ? `exit code ${record.exit_code}` : ownStepCounts(record)}${ignored}`, ...(files.length === 0 ? [] : [`  ${ownFilesLine(files)}`])];
  }
  if (record.type === 'visual_capture') {
    const cases = typeof record.cases === 'number' ? record.cases : 0;
    const different = typeof record.different === 'number' && record.different > 0 ? `, ${record.different} differ` : '';
    return [`${prefix} paired screenshots: ${cases} ${cases === 1 ? 'case' : 'cases'}${different}${record.status === 'needs_human' ? ' (incomplete)' : ''}`];
  }
  if (record.type === 'visual_unsaved') {
    return [`${prefix} Visual evidence could not be saved.`];
  }
  if (record.type === 'visual_confirmed') {
    return [`${prefix} paired screenshots confirmed ${record.actor === 'cli' ? 'from sf' : 'on the job page'}`];
  }
  if (record.type === 'interrupted') {
    if (record.step === 'workflow_step') {
      return [`${prefix} Workflow step interrupted. Resume goes on with it.`];
    }
    const cut = typeof record.step === 'string' ? MR_LIMIT_CUTS[record.step] : undefined;
    if (cut !== undefined) {
      return [`${prefix} ${cut}`];
    }
    const who = typeof record.reviewer === 'string' ? ` by ${record.reviewer}` : '';
    return [`${prefix} ${String(record.step)}${who} interrupted by the pause (no verdict; it runs again on Resume)`];
  }
  if (record.type === 'attachments') {
    const images = Array.isArray(record.images) ? record.images.map((image) => asImage(image)) : [];
    return [`${prefix} attachments: ${images.length === 0 ? 'none' : images.join(', ')}`];
  }
  if (record.type === 'task_changed') {
    return [record.applied === false ? `${prefix} The Task file changed while the job was parked. MR preparation uses the previous copy.` : `${prefix} the Task file changed while the job was paused; the new one is in use`];
  }
  if (record.type === 'turn_limit_continued') {
    const changed = typeof record.changed_paths === 'number' ? `, ${record.changed_paths} changed ${record.changed_paths === 1 ? 'path' : 'paths'}` : '';
    return [`${prefix} turn limit of ${String(record.max_turns)} steps reached while making progress${changed}; the factory went on by itself (${String(record.continued)} of ${String(record.allowed)})`];
  }
  if (record.type === 'turn_stream_stuck') {
    return [`${prefix} the turn's result came but Claude Code did not end within ${String(record.waited_s)} s (a background task kept it); the factory ended it and kept the result`];
  }
  if (record.type === 'tool_stalled') {
    const open = typeof record.open_s === 'number' ? `${Math.max(1, Math.round(record.open_s / 60))} min` : '?';
    const why = record.reason === 'past_cap' ? "past the Bash tool's 60-minute cap" : 'with no process of it running';
    const then = record.action === 'stopped' ? 'it hung again after the resend, so the job stops' : "the factory ended the turn and sent the turn's instruction again";
    return [`${prefix} a Bash command hung (open ${open} ${why}): ${oneLine(String(record.command ?? ''))}; ${then}`];
  }
  if (record.type === 'sandbox_lock_removed') {
    return [`${prefix} removed the config lock the sandbox left: ${String(record.path)}`];
  }
  if (record.type === 'sandbox_restarted') {
    const reason = record.reason === 'config_bind' ? { reason: 'config_bind' as const } : {};
    return [`${prefix} ${sandboxRestartLine({ what: String(record.what), entry: String(record.entry), restart: Number(record.restart), of: Number(record.of), ...reason })}`];
  }
  if (record.type === 'technical_retry') {
    return [`${prefix} ${technicalRetryText(record)}`];
  }
  if (record.type === 'mr_edited') {
    const line = { saved: 'You edited the MR text', reset: "You reset the MR text to the factory's", factory_new: "Clean wrote a new MR text; yours is kept. Use the factory's text on the Merge request screen." }[String(record.action)];
    if (line === undefined) {
      return [`${prefix} MR text: ${String(record.action)}`];
    }
    const moved = [typeof record.branch === 'string' ? `branch ${record.branch}` : '', typeof record.base === 'string' ? `base ${record.base}` : ''].filter((part) => part !== '');
    return [`${prefix} ${line}${moved.length > 0 ? ` (${moved.join(', ')})` : ''}`];
  }
  if (record.type === 'quick_fix') {
    if (record.action === 'asked') {
      return [`${prefix} quick fix asked (from ${String(record.from)})`];
    }
    if (record.action === 'quick') {
      const count = (value: unknown, one: string): string => `${String(value)} ${value === 1 ? one : `${one}s`}`;
      return [`${prefix} quick fix: ${count(record.files, 'file')}, ${count(record.lines, 'line')} since the hand-over; no review, on to MR preparation`];
    }
    const reasons = Array.isArray(record.reasons) ? record.reasons.map(String).join('; ') : '';
    return [`${prefix} quick fix goes through the full loop: ${oneLine(reasons)}`];
  }
  if (record.type === 'unreviewed_change') {
    const more = typeof record.more === 'number' && record.more > 0 ? ` and ${record.more} more` : '';
    const what = Array.isArray(record.paths) ? `${record.paths.map(String).join(', ')}${more}` : 'the worktree';
    return [`${prefix} nothing committed: ${oneLine(what)} changed since iteration ${String(record.iteration)} was reviewed; back to review`];
  }
  if (record.type === 'merged_on_target' && record.how === 'hand') {
    const commit = typeof record.commit === 'string' ? record.commit.slice(0, 7) : '?';
    return [`${prefix} Merged by hand in ${String(record.target)}: ${commit} ${oneLine(typeof record.subject === 'string' ? record.subject : '')}`.trimEnd()];
  }
  if (record.type === 'merge_request') {
    const verb = { created: 'opened', reused: 'already open, reused', merged: 'merged', updated: `found ${String(record.mr_state)} on the host`, found: 'found open for the branch' }[String(record.action)] ?? String(record.action);
    return [`${prefix} merge request #${String(record.number)} ${verb}: ${String(record.url)}`];
  }
  const e2e = e2eText(record);
  if (e2e !== undefined) {
    return [`${prefix} e2e: ${e2e}`];
  }
  // Match GitHub and landing waits first or the fallback labels them as waits for the test lane.
  const testRun = githubTestsText(record) ?? laneText(record) ?? testsMergeText(record) ?? testsReusedText(record) ?? mergeCheckedText(record);
  if (testRun !== undefined) {
    return [`${prefix} ${testRun}`];
  }
  if (record.type === 'gate_event' || record.type === 'review_message') {
    return reviewerLines(record).map((line) => `${prefix} ${line}`);
  }
  const message = record.message as Record<string, unknown> | undefined;
  if (message === undefined) {
    return [];
  }
  if (message.type === 'system' && message.subtype === 'init') {
    return [`${prefix} session ${String(message.session_id)} (permission mode ${String(message.permissionMode)}, model ${String(message.model)})`];
  }
  if (message.type === 'assistant') {
    return blocks(message).flatMap((block) => {
      if (block.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') {
        return block.text
          .trim()
          .split('\n')
          .filter((line) => line.trim() !== '')
          .map((line, index) => `${prefix} ${index === 0 ? 'assistant:' : '          '} ${line}`);
      }
      if (block.type === 'tool_use') {
        return [`${prefix} tool_use ${String(block.name)} ${JSON.stringify(block.input ?? {}).slice(0, INPUT_CHARS)}`];
      }
      return [];
    });
  }
  if (message.type === 'user') {
    return blocks(message)
      .filter((block) => block.type === 'tool_result')
      .map((block) => `${prefix} tool_result${block.is_error === true ? ' (error)' : ''}: ${oneLine(resultText(block.content))}`);
  }
  if (message.type === 'result') {
    const cost = typeof message.total_cost_usd === 'number' ? `$${message.total_cost_usd.toFixed(4)}` : 'n/a';
    const seconds = typeof message.duration_ms === 'number' ? `${(message.duration_ms / 1000).toFixed(1)} s` : 'n/a';
    return [`${prefix} result ${String(message.subtype)}, cost ${cost}, duration ${seconds}, ${String(message.num_turns)} turns`];
  }
  return [];
}

function textLines(text: string): string[] {
  return text.split('\n').map((line) => line.trim()).filter((line) => line !== '');
}

const asRecord = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

function codexLines(event: Record<string, unknown>): string[] {
  const item = asRecord(event.item);
  if (event.type === 'error') {
    return [`error: ${oneLine(String(event.message ?? 'error'))}`];
  }
  if (event.type === 'turn.failed') {
    return [`error: ${oneLine(String(asRecord(event.error).message ?? 'turn failed'))}`];
  }
  if (event.type === 'turn.completed') {
    const usage = asRecord(event.usage);
    return [`turn completed (${String(usage.input_tokens ?? 0)} in, ${String(usage.output_tokens ?? 0)} out tokens)`];
  }
  if (event.type === 'item.started' && item.type === 'command_execution') {
    const command = Array.isArray(item.command) ? item.command.map(String).join(' ') : String(item.command ?? '');
    return [`$ ${oneLine(command)}`];
  }
  if (event.type !== 'item.completed') {
    return [];
  }
  if (item.type === 'command_execution') {
    const output = textLines(typeof item.aggregated_output === 'string' ? item.aggregated_output : '');
    const shown = output.slice(0, OUTPUT_LINES).map((line) => `  ${oneLine(line)}`);
    return [`exit ${String(item.exit_code ?? '?')}`, ...shown, ...(output.length > OUTPUT_LINES ? ['  …'] : [])];
  }
  if (item.type === 'agent_message' && typeof item.text === 'string') {
    return textLines(item.text).map((line) => oneLine(line));
  }
  if (item.type === 'reasoning' && typeof item.text === 'string') {
    const first = textLines(item.text)[0];
    return first !== undefined ? [`reasoning: ${oneLine(first)}`] : [];
  }
  if (item.type === 'error') {
    return [`error: ${oneLine(String(item.message ?? 'error'))}`];
  }
  return [];
}

export function shortInput(input: unknown): string {
  const fields = asRecord(input);
  const named = ['file_path', 'pattern', 'path'].map((key) => fields[key]).find((value) => typeof value === 'string');
  return oneLine(typeof named === 'string' ? named : JSON.stringify(input ?? {}), INPUT_CHARS);
}

// The Claude review verdict comes from its own event, separate from the assistant messages.
function reviewLines(message: Record<string, unknown>): string[] {
  if (message.type !== 'assistant') {
    return [];
  }
  return blocks(message).flatMap((block) => {
    if (block.type === 'text' && typeof block.text === 'string') {
      return textLines(block.text).map((line) => oneLine(line));
    }
    if (block.type === 'tool_use') {
      return [`${oneLine(String(block.name))}(${shortInput(block.input)})`];
    }
    return [];
  });
}

function reviewerLines(record: Record<string, unknown>): string[] {
  const codex = record.type === 'gate_event';
  const body = asRecord(codex ? record.event : record.message);
  const lines = codex ? codexLines(body) : reviewLines(body);
  if (record.truncated === true) {
    if (lines.length === 0) {
      lines.push(oneLine(String(body.type ?? 'event')));
    }
    lines[lines.length - 1] += ' (cut)';
  }
  return lines.map((line) => `${codex ? 'codex' : 'review'} | ${line}`);
}

// The comments of a judgement come from its saved result, beside the events in the job's folder. Its
// read takes a moment, so every event waits for the one before it. After an abort nothing more prints.
export async function watchEvents(path: string, follow: boolean, print: (line: string) => void, signal?: AbortSignal): Promise<void> {
  const show = (lines: readonly string[]): void => {
    if (signal?.aborted !== true) {
      lines.forEach((line) => print(line));
    }
  };
  let shown = Promise.resolve();
  await followLines(path, follow, (raw) => {
    const record = parseEvent(raw);
    if (record === undefined) {
      return;
    }
    const lines = recordLines(record);
    shown = shown.then(async () => {
      show(lines);
      if (record.type === 'own_step' && isChangeCount(record.changes_requested) && signal?.aborted !== true) {
        show((await judgementComments(dirname(path), record)).map((comment) => `  ${comment}`));
      }
    });
  }, signal);
  await shown;
}

// Report only newline-terminated lines, numbered from zero.
// Keep partial lines and UTF-8 characters across reads while the writer appends.
export async function followLines(path: string, follow: boolean, onLine: (raw: string, index: number) => void, signal?: AbortSignal): Promise<void> {
  let handle;
  try {
    handle = await open(path, 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new FactoryError('job_not_found', 'This job has no events yet.');
    }
    throw error;
  }
  try {
    let position = 0;
    let index = 0;
    let pending = '';
    const decoder = new StringDecoder('utf8');
    const chunk = Buffer.alloc(65536);
    for (;;) {
      if (signal?.aborted) {
        return;
      }
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
      if (bytesRead > 0) {
        position += bytesRead;
        pending += decoder.write(chunk.subarray(0, bytesRead));
        const lines = pending.split('\n');
        pending = lines.pop()!;
        for (const line of lines) {
          onLine(line, index);
          index += 1;
        }
        continue;
      }
      if (!follow || signal?.aborted) {
        return;
      }
      try {
        await sleep(POLL_MS, undefined, { signal });
      } catch { // Aborting the sleep ends the follow.
        return;
      }
    }
  } finally {
    await handle.close();
  }
}
