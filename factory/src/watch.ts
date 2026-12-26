// `sf watch`: reads a job's events.jsonl directly (no server needed) and prints readable lines.
// The dashboard's event stream uses the same reading loop (followLines) and formatting (describeEvent).
import { open } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';
import { setTimeout as sleep } from 'node:timers/promises';
import { FactoryError } from './errors.js';
import { AUTO_LAND_TITLES, type AutoLandAction } from './job-events.js';
import { localTime } from './local-time.js';
import { sandboxRestartLine } from './sandbox-restart.js';
import { durationText, failureText } from './test-command.js';
import { TEST_LANE_NAMES } from './test-lane.js';

const INPUT_CHARS = 120;
const LINE_CHARS = 200;
const POLL_MS = 300;
// The first lines of a Codex command's output shown when it completes.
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
  // "prompt", "state", "notify_failed", "placeholders_removed", "review", "review_failed" (Claude's or the gate's), "gate_overridden" (the user accepted over the stopped gate), "gate_level", "simplify" and "simplify_chosen", "interrupted" and "task_changed", "attachments", "turn_limit_continued", "turn_stream_stuck", "tool_stalled", "sandbox_lock_removed", "sandbox_restarted", "mr_edited", "start_warning" (a warning of the job's start), "auto_land" (the automatic landing's action), "workflow_arbitration" (the arbiter's resolution), "gate_event" (a Codex event of the gate), "review_message" (a message of the Claude review), or the SDK message type ("assistant", "user", "result", "system", ...).
  type: string;
  lines: string[];
}

// One events.jsonl record as its time, iteration, kind and printable lines; undefined for a line
// that is not a JSON object.
export function describeEvent(raw: string): DescribedEvent | undefined {
  let record: Record<string, unknown>;
  try {
    record = JSON.parse(raw) as Record<string, unknown>;
  } catch { // not JSON: not an event
    return undefined;
  }
  if (typeof record !== 'object' || record === null) {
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

// The printable lines of one events.jsonl record (none for messages without visible content).
export function formatEvent(raw: string): string[] {
  return describeEvent(raw)?.lines ?? [];
}

// The interrupted line of each step of MR preparation that a usage limit cut. A usage limit parks the MR text turn
// (src/execution/mr-limit.ts); the other two lines are for the saved records of a run on the classic engine.
const MR_LIMIT_CUTS: Readonly<Record<string, string>> = {
  mr_text: 'The usage limit cut the MR text turn; it runs again on Resume.',
  mr_rebase: 'The usage limit cut the conflict turn of MR preparation; the rebase was undone and runs again on Resume.',
  move_rebase: 'The usage limit cut the conflict turn of the move onto the base; the rebase was undone and runs again on Resume.',
};

// The line of a state change into or out of waiting_limit: parked on a usage limit, or
// resumed from it into the turn, the review or MR preparation; undefined for any other change.
export function limitStateText(from: unknown, to: unknown): string | undefined {
  if (to === 'waiting_limit') {
    return 'Parked: usage limit reached';
  }
  if (from === 'waiting_limit' && (to === 'working' || to === 'awaiting_review' || to === 'preparing_mr')) {
    return 'Resumed after the usage limit reset';
  }
  return undefined;
}

// One image of an attachments event: its name, type and size.
function asImage(value: unknown): string {
  const image = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>;
  return `${String(image.name)} (${String(image.type)}, ${String(image.bytes)} bytes)`;
}

// The line of an e2e step's event after "e2e: ": e2e_waiting (the run waits for the host-wide
// lock), e2e_started (it holds the lock and starts) and e2e (its end, or the user's Accept);
// undefined for any other record.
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

// The line of a test step's event about a run on GitHub's machines (src/execution/github-tests.ts), or
// about a wait that is not for the test lane: it waits for GitHub, for a job that lands first or for one
// that tests on GitHub first, runs on this machine after all (why), runs there, or ended there. Undefined
// for any other record, the tests_started and tests of a run on this machine among them. No line is cut:
// each ends with an address, a reason or a holder the user may need whole.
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

// The line of a test step's or a merge check's event about a lane (src/test-lane.ts): it waits for the
// test lane (its holder), or runs without a lane (why): the one whose name the reason begins with, else
// the test lane; undefined for any other record.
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

// How many files in conflict the line of a tests_merge event names.
const CONFLICT_FILES = 10;

// The line of a test step's tests_merge event (test_merged): where its run goes, given how the
// merge with the target's ref (its commit cut to 12 characters) ended, or, with the files in
// conflict, that nothing runs; undefined for any other record.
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
    // The list is cut by itself, so a long one never takes the end of the sentence.
    const named = oneLine(record.files.slice(0, CONFLICT_FILES).map(String).join(', '));
    const more = record.files.length > CONFLICT_FILES ? ` and ${record.files.length - CONFLICT_FILES} more` : '';
    return `tests: not run, because the change conflicts with ${ref} (${commit}) in ${named}${more}; a Fix asks the Implementer to resolve it`;
  }
  if (record.outcome === 'conflict') {
    return `tests: the change does not merge cleanly into ${ref} (${commit}); on the worktree`;
  }
  return `tests: the merge with ${ref} (${commit}) could not be built (${oneLine(String(record.reason ?? 'unknown reason'))}); on the worktree`;
}

// What a reuse says: the earlier run it took over, its iteration and duration.
function reusedText(reused: unknown): string {
  const run = (typeof reused === 'object' && reused !== null ? reused : {}) as Record<string, unknown>;
  return `passed without a run: the same tree and command passed on iteration ${String(run.iteration)} (${durationText(typeof run.duration_ms === 'number' ? run.duration_ms : 0)})`;
}

// The line of a test step's tests_reused event; undefined for any other record.
function testsReusedText(record: Record<string, unknown>): string | undefined {
  return record.type === 'tests_reused' ? `tests: ${reusedText(record.reused)}` : undefined;
}

// The line of a merge check's merge_checked event: its last run reused, or how it ended, with its
// last base commit cut to 12 characters (left out when it has none); undefined for any other record.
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

// The sentence of the factory's own attempt at a stop (a technical_retry record,
// src/technical-retry.ts), its times local (HH:MM): in the Stream, in sf watch and on the card.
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

// The counts of an own_step event, in the words of the job page's block (web/review-results.ts's
// ownStepCounts): "3 comments, 2 go to a fix".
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
    // The factory's fixed rules block after the prompt is the same every time; it is not shown.
    const rules = record.prompt.indexOf('\n\nRules from the Software Factory:');
    return [`${prefix} > ${oneLine(rules < 0 ? record.prompt : record.prompt.slice(0, rules))}`];
  }
  const state = record.state as { from: string | null; to: string; error?: { code: string; message: string } } | undefined;
  if (state !== undefined) {
    // The park on a usage limit and the resume from it.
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
    // The verdict the factory acted on, when it is not the reviewer's.
    const effective = record.effective === 'clean' || record.effective === 'fix' ? `, acted on as ${record.effective}` : '';
    return [`${prefix} review by ${String(record.reviewer)}: ${String(record.verdict)}${items}${effective}${ignored}`];
  }
  // A warning of the job's start (src/workflow-warnings.ts), whole: its end says what to do.
  if (record.type === 'start_warning') {
    const text = typeof record.text === 'string' ? oneLine(record.text, Infinity) : '';
    return text === '' ? [] : [`${prefix} ${text}`];
  }
  // The gate level of the iteration: whether the gate runs, and why.
  if (record.type === 'gate_level') {
    const reasons = Array.isArray(record.reasons) ? record.reasons.map(String).join('; ') : '';
    return [`${prefix} Codex gate: ${String(record.level)}, ${record.ran === true ? 'runs' : 'skipped'} (${oneLine(reasons)})`];
  }
  if (record.type === 'gate_overridden') {
    const count = typeof record.unapplied === 'number' ? record.unapplied : 0;
    return [`${prefix} gate overridden by the user (${String(record.code)}): ${count} Codex ${count === 1 ? 'item' : 'items'} not applied`];
  }
  // The simplification pass: its outcome, and the user's choice on its offer.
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
  // The arbiter's resolution (src/execution/workflow-arbiter.ts): its action, category and every
  // finding it waived.
  if (record.type === 'workflow_arbitration') {
    const waived = Array.isArray(record.waived_ids) && record.waived_ids.length > 0 ? `, waiving ${record.waived_ids.map(String).join(', ')}` : '';
    return [`${prefix} workflow arbitration: ${String(record.action ?? 'an action')} at ${String(record.category ?? 'a decision')}${waived}`];
  }
  // The automatic landing's action (src/execution/auto-land.ts): its title and its detail.
  if (record.type === 'auto_land') {
    const action = typeof record.action === 'string' && Object.hasOwn(AUTO_LAND_TITLES, record.action) ? AUTO_LAND_TITLES[record.action as AutoLandAction] : 'Automatic landing';
    return [`${prefix} ${action}${typeof record.detail === 'string' && record.detail !== '' ? `: ${oneLine(record.detail)}` : ''}`];
  }
  // The last review: its comments, its error or its time limit (LAST_REVIEW_TIMEOUT_MS of
  // src/last-review.ts, written out so the display does not load the session's module).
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
  // A workspace's own step, by its id in the workflow file: its comments, its error or its time limit.
  if (record.type === 'own_step') {
    const ignored = record.ignored === true ? ' (ignored: the job had moved on)' : '';
    const step = `${prefix} own step ${oneLine(String(record.step))}`;
    if (record.timed_out === true) {
      return [`${step} timed out${ignored}`];
    }
    if (typeof record.error === 'string') {
      return [`${step} failed: ${oneLine(record.error)}${ignored}`];
    }
    return [`${step}: ${ownStepCounts(record)}${ignored}`];
  }
  // The paired screenshots (src/execution/workflow-visual.ts): a capture published, its evidence not
  // saved (the notice, once per attempt), the user's confirmation of their differences.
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
  // A step the user's Pause interrupted, and a Task file changed while paused.
  if (record.type === 'interrupted') {
    // MR preparation's turn the usage limit cut, a saved record's conflict turn among them: in words, never its step ID.
    const cut = typeof record.step === 'string' ? MR_LIMIT_CUTS[record.step] : undefined;
    if (cut !== undefined) {
      return [`${prefix} ${cut}`];
    }
    const who = typeof record.reviewer === 'string' ? ` by ${record.reviewer}` : '';
    return [`${prefix} ${String(record.step)}${who} interrupted by the pause (no verdict; it runs again on Resume)`];
  }
  // The job's images, resolved and copied.
  if (record.type === 'attachments') {
    const images = Array.isArray(record.images) ? record.images.map((image) => asImage(image)) : [];
    return [`${prefix} attachments: ${images.length === 0 ? 'none' : images.join(', ')}`];
  }
  if (record.type === 'task_changed') {
    return [record.applied === false ? `${prefix} The Task file changed while the job was parked. MR preparation uses the previous copy.` : `${prefix} the Task file changed while the job was paused; the new one is in use`];
  }
  // An Implementer turn ended at the turn limit while making progress; the factory went on.
  if (record.type === 'turn_limit_continued') {
    const changed = typeof record.changed_paths === 'number' ? `, ${record.changed_paths} changed ${record.changed_paths === 1 ? 'path' : 'paths'}` : '';
    return [`${prefix} turn limit of ${String(record.max_turns)} steps reached while making progress${changed}; the factory went on by itself (${String(record.continued)} of ${String(record.allowed)})`];
  }
  // A turn's stream stayed open after its result; the factory ended Claude Code and kept the result.
  if (record.type === 'turn_stream_stuck') {
    return [`${prefix} the turn's result came but Claude Code did not end within ${String(record.waited_s)} s (a background task kept it); the factory ended it and kept the result`];
  }
  // A Bash call hung; the factory ended the turn and sent its instruction again, or stopped the job.
  if (record.type === 'tool_stalled') {
    const open = typeof record.open_s === 'number' ? `${Math.max(1, Math.round(record.open_s / 60))} min` : '?';
    const why = record.reason === 'past_cap' ? "past the Bash tool's 60-minute cap" : 'with no process of it running';
    const then = record.action === 'stopped' ? 'it hung again after the resend, so the job stops' : "the factory ended the turn and sent the turn's instruction again";
    return [`${prefix} a Bash command hung (open ${open} ${why}): ${oneLine(String(record.command ?? ''))}; ${then}`];
  }
  // The sandbox's leftover config lock, removed by the factory.
  if (record.type === 'sandbox_lock_removed') {
    return [`${prefix} removed the config lock the sandbox left: ${String(record.path)}`];
  }
  // A sandbox start that failed on a denied entry gone since or on the config's bind, started again with its denials built anew.
  if (record.type === 'sandbox_restarted') {
    const reason = record.reason === 'config_bind' ? { reason: 'config_bind' as const } : {};
    return [`${prefix} ${sandboxRestartLine({ what: String(record.what), entry: String(record.entry), restart: Number(record.restart), of: Number(record.of), ...reason })}`];
  }
  // The factory's own attempt at a stop of a technical failure.
  if (record.type === 'technical_retry') {
    return [`${prefix} ${technicalRetryText(record)}`];
  }
  // The MR text: the user's save or reset, or a new Clean that kept the user's text.
  if (record.type === 'mr_edited') {
    const line = { saved: 'You edited the MR text', reset: "You reset the MR text to the factory's", factory_new: "Clean wrote a new MR text; yours is kept. Use the factory's text on the Merge request screen." }[String(record.action)];
    if (line === undefined) {
      return [`${prefix} MR text: ${String(record.action)}`];
    }
    const moved = [typeof record.branch === 'string' ? `branch ${record.branch}` : '', typeof record.base === 'string' ? `base ${record.base}` : ''].filter((part) => part !== '');
    return [`${prefix} ${line}${moved.length > 0 ? ` (${moved.join(', ')})` : ''}`];
  }
  // A quick fix (sf quickfix): asked, then quick (no review) or full (the review round), with why.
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
  // MR preparation committed nothing: the worktree changed since the reviewed iteration.
  if (record.type === 'unreviewed_change') {
    const more = typeof record.more === 'number' && record.more > 0 ? ` and ${record.more} more` : '';
    const what = Array.isArray(record.paths) ? `${record.paths.map(String).join(', ')}${more}` : 'the worktree';
    return [`${prefix} nothing committed: ${oneLine(what)} changed since iteration ${String(record.iteration)} was reviewed; back to review`];
  }
  // sf serve's pass of merged jobs found the user's merge by hand: the base, the commit's short sha and subject.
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

// The non-empty lines of a text, trimmed.
function textLines(text: string): string[] {
  return text.split('\n').map((line) => line.trim()).filter((line) => line !== '');
}

const asRecord = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

// The lines of one Codex event of the gate, without the "codex | " prefix.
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

// The short input of a review tool use: the file or pattern it is about, else its JSON.
export function shortInput(input: unknown): string {
  const fields = asRecord(input);
  const named = ['file_path', 'pattern', 'path'].map((key) => fields[key]).find((value) => typeof value === 'string');
  return oneLine(typeof named === 'string' ? named : JSON.stringify(input ?? {}), INPUT_CHARS);
}

// The lines of one Claude review message, without the "review | " prefix: its text and
// tool uses. The verdict has its own record.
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

// A gate_event or review_message record as reviewer-prefixed lines; a cut one is marked.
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

// Prints every event; with follow, keeps reading new lines until the signal aborts.
export async function watchEvents(path: string, follow: boolean, print: (line: string) => void, signal?: AbortSignal): Promise<void> {
  await followLines(path, follow, (raw) => formatEvent(raw).forEach(print), signal);
}

// Calls onLine with every complete line of the file and its 0-based number; with follow, keeps
// reading new lines until the signal aborts.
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
      } catch { // the sleep was aborted: the follow ends
        return;
      }
    }
  } finally {
    await handle.close();
  }
}
