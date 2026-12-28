// Unit tests of the live reviewer events (SF-045): the cut of an event above its bound, and the
// lines sf watch and the dashboard's Event stream print for each kind of Codex event and Claude
// review message; and the files and the comments behind the line of a workspace's own step.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { cutEvent, type Job, JobStore, MAX_LIVE_EVENT_BYTES } from '../src/jobs.js';
import { ownStepEvent, ownStepResult } from '../src/own-step-result.js';
import { Redactor } from '../src/redact.js';
import { recordLaunchedResult } from '../src/review-result-store.js';
import { metricsOf } from '../src/review-results.js';
import { describeEvent, formatEvent, watchEvents } from '../src/watch.js';
import { NO_TEST_COMMAND_WARNING } from '../src/workflow-warnings.js';

// The lines print local time (SF-049); UTC here keeps the stored and the printed time alike.
process.env.TZ = 'UTC';

const TS = '2026-11-04T10:11:12.000Z';
const SESSION = '20261104T101000000Z-00000002';
const gate = (event: unknown, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ ts: TS, iteration: 2, type: 'gate_event', reviewer: 'codex', event, ...extra });
const review = (message: unknown, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ ts: TS, iteration: 3, type: 'review_message', reviewer: 'claude', message, ...extra });
const assistant = (content: unknown[]): Record<string, unknown> => ({ type: 'assistant', message: { role: 'assistant', content } });

test('cutEvent: an event within the bound stays as it is; a larger one is cut below it, still an object with its type', () => {
  const small = { type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text: 'ok' } };
  assert.deepEqual(cutEvent(small), { value: small, truncated: false });

  const output = 'x'.repeat(40 * 1024);
  const big = { type: 'item.completed', item: { id: 'item_2', type: 'command_execution', command: 'cat big', aggregated_output: output, exit_code: 0 } };
  const cut = cutEvent(big);
  assert.equal(cut.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(cut.value)) <= MAX_LIVE_EVENT_BYTES);
  const item = (cut.value as { type: string; item: Record<string, unknown> }).item;
  assert.equal((cut.value as { type: string }).type, 'item.completed');
  assert.deepEqual([item.type, item.command, item.exit_code], ['command_execution', 'cat big', 0]);
  assert.ok(String(item.aggregated_output).startsWith('xxx') && String(item.aggregated_output).endsWith('…'));

  // Many small strings: still cut below the bound.
  const wide = { type: 'item.updated', item: { type: 'todo_list', items: Array.from({ length: 5000 }, (_, index) => ({ text: `step ${index}`, completed: false })) } };
  const cutWide = cutEvent(wide);
  assert.equal(cutWide.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(cutWide.value)) <= MAX_LIVE_EVENT_BYTES);
  assert.equal((cutWide.value as { type: string }).type, 'item.updated');

  // Multi-byte text is measured in bytes, and no surrogate pair is split.
  const emoji = cutEvent({ type: 'x', text: '😀'.repeat(10_000) });
  assert.equal(emoji.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(emoji.value)) <= MAX_LIVE_EVENT_BYTES);
  assert.doesNotMatch(JSON.stringify(emoji.value), /\\ud83d(?!\\ude00)/);
});

test('Codex events: a command started and completed, a message, reasoning, a turn completed, errors; the rest prints nothing', () => {
  const prefix = '10:11:12 [2]';
  assert.deepEqual(formatEvent(gate({ type: 'item.started', item: { id: 'item_1', type: 'command_execution', command: 'bash -lc \'git diff abc\'', aggregated_output: '', status: 'in_progress' } })),
    [`${prefix} codex | $ bash -lc 'git diff abc'`]);
  assert.deepEqual(formatEvent(gate({ type: 'item.started', item: { type: 'command_execution', command: ['git', 'status'] } })), [`${prefix} codex | $ git status`]);
  const output = ['diff --git a/x b/x', '', 'index 1..2', '+one', '+two', '+three'].join('\n');
  assert.deepEqual(formatEvent(gate({ type: 'item.completed', item: { id: 'item_1', type: 'command_execution', command: 'git diff', aggregated_output: output, exit_code: 0, status: 'completed' } })), [
    `${prefix} codex | exit 0`,
    `${prefix} codex |   diff --git a/x b/x`,
    `${prefix} codex |   index 1..2`,
    `${prefix} codex |   +one`,
    `${prefix} codex |   …`,
  ]);
  assert.deepEqual(formatEvent(gate({ type: 'item.completed', item: { type: 'command_execution', command: 'false', aggregated_output: '', exit_code: 1, status: 'failed' } })), [`${prefix} codex | exit 1`]);
  const long = formatEvent(gate({ type: 'item.completed', item: { type: 'command_execution', command: 'cat', aggregated_output: 'y'.repeat(500), exit_code: 0 } }));
  assert.equal(long.length, 2);
  assert.ok(long[1]!.length < 260 && long[1]!.endsWith('…'), long[1]);

  assert.deepEqual(formatEvent(gate({ type: 'item.completed', item: { type: 'agent_message', text: 'Looks right.\n\nOne more thing.' } })),
    [`${prefix} codex | Looks right.`, `${prefix} codex | One more thing.`]);
  assert.deepEqual(formatEvent(gate({ type: 'item.completed', item: { type: 'reasoning', text: '**Checking the diff**\n\nI will read it.' } })),
    [`${prefix} codex | reasoning: **Checking the diff**`]);
  assert.deepEqual(formatEvent(gate({ type: 'turn.completed', usage: { input_tokens: 1200, cached_input_tokens: 300, output_tokens: 34 } })),
    [`${prefix} codex | turn completed (1200 in, 34 out tokens)`]);
  assert.deepEqual(formatEvent(gate({ type: 'error', message: 'stream\ndisconnected' })), [`${prefix} codex | error: stream disconnected`]);
  assert.deepEqual(formatEvent(gate({ type: 'turn.failed', error: { message: 'quota exceeded' } })), [`${prefix} codex | error: quota exceeded`]);
  assert.deepEqual(formatEvent(gate({ type: 'item.completed', item: { type: 'error', message: 'command refused' } })), [`${prefix} codex | error: command refused`]);
  for (const quiet of [
    { type: 'thread.started', thread_id: 't' }, { type: 'turn.started' },
    { type: 'item.started', item: { type: 'agent_message', text: '' } }, { type: 'item.updated', item: { type: 'todo_list', items: [] } },
    'not an object', null,
  ]) {
    assert.deepEqual(formatEvent(gate(quiet)), [], JSON.stringify(quiet));
  }
  assert.deepEqual(describeEvent(gate({ type: 'turn.started' })), { ts: TS, iteration: 2, type: 'gate_event', lines: [] });
});

test('a cut Codex event is marked, also one that would print nothing', () => {
  const prefix = '10:11:12 [2]';
  assert.deepEqual(formatEvent(gate({ type: 'item.completed', item: { type: 'agent_message', text: 'Long…' } }, { truncated: true })), [`${prefix} codex | Long… (cut)`]);
  assert.deepEqual(formatEvent(gate({ type: 'item.updated', item: { type: 'todo_list' } }, { truncated: true })), [`${prefix} codex | item.updated (cut)`]);
});

test('Claude review messages: tool uses with a short input, assistant text; init, tool results and the result print nothing', () => {
  const prefix = '10:11:12 [3]';
  assert.deepEqual(formatEvent(review(assistant([
    { type: 'text', text: 'Let me read the change.\nThen the tests.' },
    { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'src/watch.ts', offset: 10 } },
    { type: 'tool_use', id: 't2', name: 'Grep', input: { pattern: 'describeEvent', path: 'src' } },
    { type: 'tool_use', id: 't3', name: 'Glob', input: { pattern: 'test/**/*.ts' } },
    { type: 'tool_use', id: 't4', name: 'Other', input: { a: 1 } },
    { type: 'tool_use', id: 't5', name: 'Read', input: { file_path: `src/${'d/'.repeat(100)}x.ts` } },
  ]))), [
    `${prefix} review | Let me read the change.`,
    `${prefix} review | Then the tests.`,
    `${prefix} review | Read(src/watch.ts)`,
    `${prefix} review | Grep(describeEvent)`,
    `${prefix} review | Glob(test/**/*.ts)`,
    `${prefix} review | Other({"a":1})`,
    `${prefix} review | Read(${`src/${'d/'.repeat(100)}x.ts`.slice(0, 119)}…)`,
  ]);
  for (const quiet of [
    { type: 'system', subtype: 'init', session_id: 's', permissionMode: 'auto', model: 'm' },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'file text' }] } },
    { type: 'result', subtype: 'success', total_cost_usd: 0.04, duration_ms: 1000, num_turns: 3 },
  ]) {
    assert.deepEqual(formatEvent(review(quiet)), [], JSON.stringify(quiet));
  }
  assert.equal(describeEvent(review(assistant([{ type: 'text', text: 'x' }])))?.type, 'review_message');
  assert.deepEqual(formatEvent(review(assistant([{ type: 'text', text: 'Cut text' }]), { truncated: true })), [`${prefix} review | Cut text (cut)`]);
  assert.deepEqual(formatEvent(review({ type: 'user' }, { truncated: true })), [`${prefix} review | user (cut)`]);
});

test('the Implementer\'s messages print as before', () => {
  assert.deepEqual(formatEvent(JSON.stringify({ ts: TS, iteration: 1, message: assistant([{ type: 'text', text: 'Done.' }]) })), ['10:11:12 [1] assistant: Done.']);
});

test('the MR text (SF-080): the user\'s save and reset, with a branch or base the save changed, and a new Clean that kept the user\'s text', () => {
  const edited = (extra: Record<string, unknown>): string => JSON.stringify({ ts: TS, iteration: 2, type: 'mr_edited', ...extra });
  assert.deepEqual(describeEvent(edited({ action: 'saved' })), { ts: TS, iteration: 2, type: 'mr_edited', lines: ['10:11:12 [2] You edited the MR text'] });
  assert.deepEqual(formatEvent(edited({ action: 'saved', branch: 'T-1-other' })), ['10:11:12 [2] You edited the MR text (branch T-1-other)']);
  assert.deepEqual(formatEvent(edited({ action: 'saved', base: 'release' })), ['10:11:12 [2] You edited the MR text (base release)']);
  assert.deepEqual(formatEvent(edited({ action: 'reset' })), ["10:11:12 [2] You reset the MR text to the factory's"]);
  assert.deepEqual(formatEvent(edited({ action: 'factory_new' })), ["10:11:12 [2] Clean wrote a new MR text; yours is kept. Use the factory's text on the Merge request screen."]);
});

test('the gate level (SF-092): Codex gate: <level>, runs or skipped, with its reasons', () => {
  const level = (extra: Record<string, unknown>): string => JSON.stringify({ ts: TS, iteration: 2, type: 'gate_level', ...extra });
  assert.deepEqual(describeEvent(level({ level: 'light', ran: false, reasons: ['light: the gate already asked for a fix'] })), {
    ts: TS, iteration: 2, type: 'gate_level', lines: ['10:11:12 [2] Codex gate: light, skipped (light: the gate already asked for a fix)'],
  });
  assert.deepEqual(formatEvent(level({ level: 'full', ran: true, reasons: ['sensitive: package.json', 'size: 512 lines'] })), ['10:11:12 [2] Codex gate: full, runs (sensitive: package.json; size: 512 lines)']);
  assert.deepEqual(formatEvent(level({ level: 'none', ran: false, reasons: ['docs only'] })), ['10:11:12 [2] Codex gate: none, skipped (docs only)']);
});

test('the park on a usage limit and the resume from it (SF-072): their own lines; the other changes of waiting_limit as state changes', () => {
  const state = (from: string, to: string, extra: Record<string, unknown> = {}): string => JSON.stringify({ ts: TS, iteration: 1, state: { from, to, ...extra } });
  assert.deepEqual(describeEvent(state('working', 'waiting_limit')), { ts: TS, iteration: 1, type: 'state', lines: ['10:11:12 [1] Parked: usage limit reached'] });
  assert.deepEqual(formatEvent(state('waiting_limit', 'working')), ['10:11:12 [1] Resumed after the usage limit reset']);
  assert.deepEqual(formatEvent(state('waiting_limit', 'awaiting_review')), ['10:11:12 [1] Resumed after the usage limit reset']);
  assert.deepEqual(formatEvent(state('waiting_limit', 'aborted')), ['10:11:12 [1] state waiting_limit -> aborted']);
  assert.deepEqual(formatEvent(state('waiting_limit', 'needs_human', { error: { code: 'worktree_missing', message: 'gone' } })), ['10:11:12 [1] state waiting_limit -> needs_human (worktree_missing: gone)']);
  // Parking and resuming during MR preparation.
  assert.deepEqual(formatEvent(state('preparing_mr', 'waiting_limit')), ['10:11:12 [1] Parked: usage limit reached']);
  assert.deepEqual(formatEvent(state('waiting_limit', 'preparing_mr')), ['10:11:12 [1] Resumed after the usage limit reset']);
  // The return to a workflow step.
  assert.deepEqual(formatEvent(state('waiting_limit', 'running_step')), ['10:11:12 [1] Resumed after the usage limit reset']);
  // Its interrupted step in words, never its ID; a paused turn keeps its line.
  const interrupted = (step: string): string => JSON.stringify({ ts: TS, iteration: 1, type: 'interrupted', step });
  assert.deepEqual(['mr_text', 'mr_rebase', 'move_rebase', 'turn'].map((step) => formatEvent(interrupted(step))), [
    ['10:11:12 [1] The usage limit cut the MR text turn; it runs again on Resume.'],
    ['10:11:12 [1] The usage limit cut the conflict turn of MR preparation; the rebase was undone.'],
    ['10:11:12 [1] The usage limit cut the conflict turn of the move onto the base; the rebase was undone.'],
    ['10:11:12 [1] turn interrupted by the pause (no verdict; it runs again on Resume)'],
  ]);
  assert.deepEqual(formatEvent(interrupted('workflow_step')), ['10:11:12 [1] Workflow step interrupted. Resume goes on with it.']);
});

test('a Task file changed while the job was paused: in use; while an MR preparation was parked (applied: false): not used', () => {
  const changed = (extra: Record<string, unknown>): string => JSON.stringify({ ts: TS, iteration: 1, type: 'task_changed', from: 'a'.repeat(64), to: 'b'.repeat(64), ...extra });
  assert.deepEqual(formatEvent(changed({})), ['10:11:12 [1] the Task file changed while the job was paused; the new one is in use']);
  assert.deepEqual(formatEvent(changed({ applied: false })), ['10:11:12 [1] The Task file changed while the job was parked. MR preparation uses the previous copy.']);
});

test('a workspace\'s own step (SF-528): its comments and how many go to a fix, its error or its time limit, each with the note of an ignored run', () => {
  const own = (extra: Record<string, unknown>): string[] => formatEvent(JSON.stringify({ ts: TS, iteration: 2, type: 'own_step', step: 'human_review', attempt: null, summary: 'Not here.', comments: 0, to_fix: 0, ...extra }));
  const lines: Array<[Record<string, unknown>, string]> = [
    [{ comments: 3, to_fix: 2 }, 'own step human_review: 3 comments, 2 go to a fix'],
    [{ comments: 3, to_fix: 1 }, 'own step human_review: 3 comments, 1 goes to a fix'],
    [{ comments: 3 }, 'own step human_review: 3 comments'],
    [{ comments: 1, to_fix: 1 }, 'own step human_review: 1 comment, it goes to a fix'],
    [{}, 'own step human_review: no comments'],
    [{ error: 'The session ended:\nno answer.' }, 'own step human_review failed: The session ended: no answer.'],
    [{ error: 'Stopped after 30 min.', timed_out: true }, 'own step human_review timed out'],
    [{ exit_code: 0 }, 'own step human_review: exit code 0'],
    [{ exit_code: 3, error: 'It ended with exit code 3.' }, 'own step human_review failed: It ended with exit code 3.'],
    [{ exit_code: null, error: 'It reached its time limit of 10 minutes.' }, 'own step human_review failed: It reached its time limit of 10 minutes.'],
    [{ answer: 'yes', summary: '' }, 'own step human_review: the answer is Yes'],
    [{ answer: 'no', summary: '', error: 'The answer is No.' }, 'own step human_review: the answer is No'],
    [{ answer: 'no', summary: 'Too much\nwind.', error: 'The answer is No.' }, 'own step human_review: the answer is No: Too much wind.'],
    [{ answer: 'yes', summary: 'far\nout '.repeat(40) }, `own step human_review: the answer is Yes: ${'far out '.repeat(40).slice(0, 199)}…`],
  ];
  for (const [extra, line] of lines) {
    assert.deepEqual(own(extra), [`10:11:12 [2] ${line}`]);
    assert.deepEqual(own({ ...extra, ignored: true }), [`10:11:12 [2] ${line} (ignored: the job had moved on)`]);
  }
});

test('the files of an own step stand on a second line: of a session that passed or asks for changes and of a command with exit code 0; none of a session that failed or timed out, of a command with another end, of an answer or without an attempt', () => {
  const files = [{ path: 'report.md', bytes: 2048 }, { path: 'art/cover.png', bytes: 140 * 1024 }];
  const own = (extra: Record<string, unknown>): string[] => formatEvent(JSON.stringify({ ts: TS, iteration: 0, type: 'own_step', step: 'draw', attempt: SESSION, summary: '', comments: 0, to_fix: 0, files, ...extra }));
  for (const [extra, line, shown] of [
    [{ comments: 2 }, 'draw: 2 comments', true],
    [{ comments: 2, to_fix: 1 }, 'draw: 2 comments, 1 goes to a fix', true],
    [{ comments: 2, changes_requested: 2 }, 'draw asks for 2 changes', true],
    [{ exit_code: 0 }, 'draw: exit code 0', true],
    [{ error: 'It gave no answer.' }, 'draw failed: It gave no answer.', false],
    [{ error: 'Stopped after 30 min.', timed_out: true }, 'draw timed out', false],
    [{ comments: 2, changes_requested: 2, error: 'Revise the copy.' }, 'draw asks for 2 changes', false],
    [{ answer: 'yes' }, 'draw: the answer is Yes', false],
    [{ answer: 'no', error: 'The answer is No.' }, 'draw: the answer is No', false],
    [{ exit_code: 3, error: 'It ended with exit code 3.' }, 'draw failed: It ended with exit code 3.', false],
    [{ exit_code: 0, error: 'It did not write report.md.' }, 'draw failed: It did not write report.md.', false],
    [{ attempt: null }, 'draw: no comments', false],
    [{ files: [] }, 'draw: no comments', false],
  ] as const) {
    assert.deepEqual(own(extra), [`10:11:12 [0] own step ${line}`, ...(shown ? ['  Files: report.md (2 KB), art/cover.png (140 KB)'] : [])], JSON.stringify(extra));
  }
});

test('sf watch prints the files of a judgement right after what it asks for, and its comments behind them', async () => {
  const dir = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), 'sf-watch-'));
  try {
    const jobs = new JobStore(dir);
    const job = { workspace: 'app', ticket: 'T-1', iteration: 0, mr_attempts: 0, worktree: '/wt/T-1' } as Job;
    await mkdir(jobs.iterationDir('app', 'T-1', 0), { recursive: true });
    const said = { summary: '', comments: [{ path: 'README.md', line: 1, text: 'Name the audience.', kind: 'change' as const }, { path: 'src/a.ts', line: 3, text: 'Say it once.', kind: 'change' as const }] };
    const scrub = new Redactor({ cwd: '/wt/T-1' });
    const metrics = metricsOf({ startedAt: TS, endedAt: TS, role: 'advisory' }, scrub);
    const ref = await recordLaunchedResult(jobs, job, 0, SESSION, () => ({
      ...ownStepResult(0, 'draw', said, 'fail', metrics, scrub, SESSION),
      own: { workflow_attempt: '20261104T101000000Z-00000001', started_at: TS, ended_at: TS, summary: '', error: 'It asks for 2 changes.', left_out: 0, routable: true, changes_requested: 2, files: [{ path: 'report.md', bytes: 2048, sha256: 'a'.repeat(64) }] },
    }));
    // The event as the runner writes it: a judgement has no error.
    const event = { ts: TS, iteration: 0, ...ownStepEvent('draw', { ok: true, output: said, costUsd: null, usage: null, model: null, startedAt: TS, endedAt: TS }, 'fail', ref, scrub), files: [{ path: 'report.md', bytes: 2048 }] };
    assert.equal(event.error, undefined);
    await writeFile(jobs.eventsPath('app', 'T-1'), `${JSON.stringify(event)}\n`);
    const lines: string[] = [];
    await watchEvents(jobs.eventsPath('app', 'T-1'), false, (line) => void lines.push(line));
    assert.deepEqual(lines, ['10:11:12 [0] own step draw asks for 2 changes', '  Files: report.md (2 KB)', '  README.md:1: [change] Name the audience.', '  src/a.ts:3: [change] Say it once.']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the job\'s images (SF-065): one attachments line with each name, type and size; none when the set became empty', () => {
  const images = [{ name: '1.png', type: 'image/png', bytes: 12345, sha256: 'a'.repeat(64) }, { name: 'form.gif', type: 'image/gif', bytes: 99, sha256: 'b'.repeat(64) }];
  assert.deepEqual(describeEvent(JSON.stringify({ ts: TS, iteration: 0, type: 'attachments', images })), {
    ts: TS, iteration: 0, type: 'attachments', lines: ['10:11:12 [0] attachments: 1.png (image/png, 12345 bytes), form.gif (image/gif, 99 bytes)'],
  });
  assert.deepEqual(formatEvent(JSON.stringify({ ts: TS, iteration: 3, type: 'attachments', images: [] })), ['10:11:12 [3] attachments: none']);
});

test('the e2e step\'s events (SF-326): the wait with its holder, the start with and without ports, and each outcome', () => {
  const run = '2026-11-04T10:00:00.000Z';
  const event = (type: string, extra: Record<string, unknown>): string => JSON.stringify({ ts: TS, iteration: 2, type, run, ...extra });
  const ended = (extra: Record<string, unknown>): string => event('e2e', {
    command: 'npm run e2e', outcome: 'failed', exit_code: 1, timed_out: false, duration_ms: 252_000, failed_tests: 0, tail: 'not ok 2', ...extra,
  });
  assert.deepEqual(describeEvent(event('e2e_waiting', { holder: 'web/T-7 iteration 3 (pid 4242) since 2026-11-04T09:58:00.000Z' })), {
    ts: TS, iteration: 2, type: 'e2e_waiting', lines: ['10:11:12 [2] e2e: waits for the e2e lock, held by web/T-7 iteration 3 (pid 4242) since 2026-11-04T09:58:00.000Z'],
  });
  assert.deepEqual(formatEvent(event('e2e_waiting', { holder: 'cy-on-checkout.sh (pid 4242) since 2026-11-25T10:00:00+01:00' })), ['10:11:12 [2] e2e: waits for the e2e lock, held by cy-on-checkout.sh (pid 4242) since 2026-11-25T10:00:00+01:00']);
  assert.deepEqual(formatEvent(event('e2e_waiting', { holder: 'another process' })), ['10:11:12 [2] e2e: waits for the e2e lock, held by another process']);
  assert.deepEqual(formatEvent(event('e2e_started', { command: 'npm run e2e', ports: [8080, 9090] })), ['10:11:12 [2] e2e: started npm run e2e (ports 8080, 9090)']);
  assert.deepEqual(formatEvent(event('e2e_started', { command: 'npm run e2e', ports: [] })), ['10:11:12 [2] e2e: started npm run e2e']);
  assert.deepEqual(formatEvent(ended({ outcome: 'passed', exit_code: 0 })), ['10:11:12 [2] e2e: passed in 4 min 12 s']);
  assert.deepEqual(formatEvent(ended({})), ['10:11:12 [2] e2e: failed (exit 1)']);
  assert.deepEqual(formatEvent(ended({ failed_tests: 1 })), ['10:11:12 [2] e2e: failed (exit 1), 1 failing test listed']);
  assert.deepEqual(formatEvent(ended({ failed_tests: 3, tail_truncated: true })), ['10:11:12 [2] e2e: failed (exit 1), 3 failing tests listed']);
  assert.deepEqual(formatEvent(ended({ exit_code: null, timed_out: true, duration_ms: 1_800_000 })), ['10:11:12 [2] e2e: failed (timed out after 30 min)']);
  // A run killed from outside: no exit code, no timeout.
  assert.deepEqual(formatEvent(ended({ exit_code: null, duration_ms: 25_200_000 })), ['10:11:12 [2] e2e: failed (killed after 7 h)']);
  // M-3: an aborted run that changed a watched path fails with its reason, whatever its exit.
  assert.deepEqual(formatEvent(ended({ exit_code: null, reason: 'an aborted e2e run changed cypress.config.ts' })), ['10:11:12 [2] e2e: failed (an aborted e2e run changed cypress.config.ts)']);
  assert.deepEqual(formatEvent(ended({ outcome: 'unavailable', exit_code: null, reason: 'the backend did not answer on port 8080' })), ['10:11:12 [2] e2e: could not run (the backend did not answer on port 8080)']);
  assert.deepEqual(formatEvent(ended({ outcome: 'unavailable', exit_code: 127 })), ['10:11:12 [2] e2e: could not run (the command could not run)']);
  assert.deepEqual(formatEvent(ended({ outcome: 'accepted_failing', failed_tests: 2 })), ['10:11:12 [2] e2e: accepted by the user without passing (exit 1)']);
  assert.deepEqual(formatEvent(ended({ outcome: 'accepted_failing', exit_code: null, duration_ms: 25_200_000 })), ['10:11:12 [2] e2e: accepted by the user without passing (killed after 7 h)']);
});

test('a warning of the job\'s start: its whole sentence on one line, never cut; without a text nothing is printed', () => {
  const line = (fields: Record<string, unknown>): string[] => formatEvent(JSON.stringify({ ts: TS, iteration: 0, type: 'start_warning', ...fields }));
  assert.ok(NO_TEST_COMMAND_WARNING.length > 200);
  assert.deepEqual(line({ text: NO_TEST_COMMAND_WARNING }), [`10:11:12 [0] ${NO_TEST_COMMAND_WARNING}`]);
  for (const fields of [{}, { text: '' }, { text: ' \n' }, { text: null }, { text: 7 }]) {
    assert.deepEqual(line(fields), [], JSON.stringify(fields));
  }
});

test('the tests_merge event (SF-349-1): merged, conflict and failed, each on one line, the commit cut to 12 characters', () => {
  const run = '2026-12-04T09:00:00.000Z';
  const merge = (fields: Record<string, unknown>): string => JSON.stringify({ ts: TS, iteration: 2, type: 'tests_merge', run, ref: 'origin/release-2', commit: '0123456789abcdef0123456789abcdef01234567', ...fields });
  assert.deepEqual(formatEvent(merge({ outcome: 'merged' })), ['10:11:12 [2] tests: on the change merged into origin/release-2 (0123456789ab)']);
  assert.deepEqual(formatEvent(merge({ outcome: 'conflict' })), ['10:11:12 [2] tests: the change does not merge cleanly into origin/release-2 (0123456789ab); on the worktree']);
  assert.deepEqual(formatEvent(merge({ outcome: 'failed', reason: 'the worktree could not be created: git worktree failed' })), ['10:11:12 [2] tests: the merge with origin/release-2 (0123456789ab) could not be built (the worktree could not be created: git worktree failed); on the worktree']);
});

test('the tests_merge event of a conflict that ends the run (SF-538): the files in conflict, at most ten, the list cut by itself', () => {
  const line = (files: unknown): string[] => formatEvent(JSON.stringify({ ts: TS, iteration: 1, type: 'tests_merge', run: '2026-12-25T09:00:00.000Z', ref: 'origin/main', commit: '0123456789abcdef0123456789abcdef01234567', outcome: 'conflict', files }));
  const said = (files: string): string[] => [`10:11:12 [1] tests: not run, because the change conflicts with origin/main (0123456789ab) in ${files}; a Fix asks the Implementer to resolve it`];
  assert.deepEqual(line(['src/a.ts']), said('src/a.ts'));
  assert.deepEqual(line(['src/a.ts', 'src/b.ts']), said('src/a.ts, src/b.ts'));
  const twelve = Array.from({ length: 12 }, (_, index) => `src/${index + 1}.ts`);
  assert.deepEqual(line(twelve), said(`${twelve.slice(0, 10).join(', ')} and 2 more`));
  // Long names: the list is cut, the sentence is whole. A name with a line break stays on the line.
  const long = Array.from({ length: 12 }, (_, index) => `src/${'x'.repeat(40)}/${index + 1}.ts`);
  assert.deepEqual(line(long), said(`${long.join(', ').slice(0, 199)}… and 2 more`));
  assert.deepEqual(line(['src/a\nb.ts']), said('src/a b.ts'));
  // No file named: today's line.
  assert.deepEqual(line([]), ['10:11:12 [1] tests: the change does not merge cleanly into origin/main (0123456789ab); on the worktree']);
});

test('the test lane\'s events (SF-348): a test step\'s and a merge check\'s wait with its holder, and their runs without the lane with the reason, each on one line', () => {
  const run = '2026-12-04T09:00:00.000Z';
  const holder = 'app/T-2 merge check (pid 4321) since 2026-12-04T09:12:00.000Z';
  const reason = 'the test lane could not be taken: flock exited with 1 on <state dir>/test-lane-merge-check.lock';
  assert.deepEqual(describeEvent(JSON.stringify({ ts: TS, iteration: 2, type: 'tests_waiting', run, holder })), {
    ts: TS, iteration: 2, type: 'tests_waiting', lines: [`10:11:12 [2] tests: waits for the test lane, held by ${holder}`],
  });
  assert.deepEqual(formatEvent(JSON.stringify({ ts: TS, iteration: 3, type: 'merge_check_waiting', holder: 'coordinator script' })), ['10:11:12 [3] merge check: waits for the test lane, held by coordinator script']);
  assert.deepEqual(formatEvent(JSON.stringify({ ts: TS, iteration: 2, type: 'tests_lane_skipped', run, reason })), [`10:11:12 [2] tests: runs without the test lane: ${reason}`]);
  assert.deepEqual(formatEvent(JSON.stringify({ ts: TS, iteration: 3, type: 'merge_check_lane_skipped', reason })), [`10:11:12 [3] merge check: runs without the test lane: ${reason}`]);
  // The lane for GitHub's machines, by the name its reason begins with.
  const github = 'the lane for GitHub\'s machines could not be taken: flock (util-linux) is not installed';
  assert.deepEqual(formatEvent(JSON.stringify({ ts: TS, iteration: 2, type: 'tests_lane_skipped', run, reason: github })), [`10:11:12 [2] tests: runs without the lane for GitHub's machines: ${github}`]);
  // A holder or a reason with a line break prints on one line.
  const [waits] = formatEvent(JSON.stringify({ ts: TS, iteration: 2, type: 'tests_waiting', run, holder: 'a script\nwith two lines' }));
  const [skips] = formatEvent(JSON.stringify({ ts: TS, iteration: 3, type: 'merge_check_lane_skipped', reason: 'flock failed:\nno such file' }));
  for (const line of [waits!, skips!]) {
    assert.ok(!line.includes('\n'), line);
  }
  assert.match(waits!, /^10:11:12 \[2\] tests: waits for the test lane, held by a script.+with two lines$/u);
  assert.match(skips!, /^10:11:12 \[3\] merge check: runs without the test lane: flock failed:.+no such file$/u);
});

test('the events of a run on GitHub (SF-541), each on one line that is never cut; tests_started and tests of a run on this machine print nothing', () => {
  const run = '2026-12-24T09:00:00.000Z';
  const url = `https://github.com/acme/${'long-'.repeat(50)}name/actions/runs/1001`;
  const line = (type: string, fields: Record<string, unknown>): string[] => formatEvent(JSON.stringify({ ts: TS, iteration: 2, type, run, ...fields }));
  const says = (type: string, fields: Record<string, unknown>, text: string): void => assert.deepEqual(line(type, fields), [`10:11:12 [2] ${text}`]);
  const github = { url, commit: 'a'.repeat(40) };
  const failed = { ...github, failed: 'Part 3 and Part 7' };
  says('tests_waiting', { holder: 'GitHub' }, 'tests: waits for GitHub to start them');
  says('tests_waiting', { holder: 'app/T-2, which lands first' }, 'tests: waits for app/T-2, which lands first');
  says('tests_waiting', { holder: 'app/T-2, which tests on GitHub first' }, 'tests: waits for app/T-2, which tests on GitHub first');
  const reason = `the guard refuses the push: ${'x'.repeat(260)}`;
  says('tests_github_skipped', { reason }, `tests: run on this machine, not on GitHub: ${reason}`);
  says('tests_started', { command: 'npm test', github }, `tests: run on GitHub: ${url}`);
  const ended = { command: 'npm test', exit_code: 1, timed_out: false, tail: '' };
  says('tests', { ...ended, outcome: 'passed', exit_code: 0, duration_ms: 612_000, github }, `tests: passed on GitHub in 10 min 12 s: ${url}`);
  says('tests', { ...ended, outcome: 'failed', duration_ms: 543_000, github: failed }, `tests: failed after 9 min 3 s (Part 3 and Part 7 failed on GitHub): ${url}`);
  const lost = `GitHub gave no result: no usable answer from GitHub for 5 min (${'y'.repeat(200)}); they run on this machine now`;
  says('tests', { ...ended, outcome: 'unavailable', exit_code: null, duration_ms: 300_000, reason: lost, github }, `tests: ${lost}`);
  says('tests', { ...ended, outcome: 'accepted_failing', duration_ms: 543_000, github: failed }, 'tests: accepted by the user without passing (Part 3 and Part 7 failed on GitHub)');
  for (const outcome of ['passed', 'failed', 'unavailable', 'accepted_failing']) {
    assert.deepEqual(line('tests', { ...ended, outcome, duration_ms: 1000 }), [], outcome);
  }
  assert.deepEqual(line('tests_started', { command: 'npm test' }), []);
});

test('a reused pass (SF-349-2): the tests_reused line with the earlier run\'s iteration and duration', () => {
  const reused = { iteration: 1, started_at: '2026-12-04T08:00:00.000Z', duration_ms: 898_000 };
  assert.deepEqual(describeEvent(JSON.stringify({ ts: TS, iteration: 2, type: 'tests_reused', run: '2026-12-04T09:00:00.000Z', command: 'npm test', tree: 'a'.repeat(40), reused })), {
    ts: TS, iteration: 2, type: 'tests_reused', lines: ['10:11:12 [2] tests: passed without a run: the same tree and command passed on iteration 1 (14 min 58 s)'],
  });
});

test('the merge_checked event (SF-349-2): one line for each outcome and for a reused run, the base commit cut to 12 characters', () => {
  const base = '0123456789abcdef0123456789abcdef01234567';
  const checked = (fields: Record<string, unknown>): string[] => formatEvent(JSON.stringify({ ts: TS, iteration: 3, type: 'merge_checked', base_commit: base, duration_ms: 125_000, command: 'npm test', tree: 'b'.repeat(40), ...fields }));
  assert.deepEqual(checked({ outcome: 'passed', reused: { iteration: 2, started_at: '2026-12-04T08:00:00.000Z', duration_ms: 898_000 } }), ['10:11:12 [3] merge check: passed without a run: the same tree and command passed on iteration 2 (14 min 58 s)']);
  assert.deepEqual(checked({ outcome: 'passed' }), ['10:11:12 [3] merge check: passed on 0123456789ab in 2 min 5 s']);
  assert.deepEqual(checked({ outcome: 'failed' }), ['10:11:12 [3] merge check: failed on 0123456789ab after 2 min 5 s']);
  assert.deepEqual(checked({ outcome: 'failed', base_commit: null, duration_ms: 3_000 }), ['10:11:12 [3] merge check: failed before a run, after 3 s']);
  assert.deepEqual(checked({ outcome: 'conflict' }), ['10:11:12 [3] merge check: the change conflicts with 0123456789ab']);
  assert.deepEqual(checked({ outcome: 'timed_out' }), ['10:11:12 [3] merge check: timed out on 0123456789ab after 2 min 5 s']);
  assert.deepEqual(checked({ outcome: 'aborted' }), ['10:11:12 [3] merge check: cancelled after 2 min 5 s']);
  // Without a base commit no line prints "undefined".
  for (const outcome of ['passed', 'conflict', 'timed_out']) {
    const [line] = checked({ outcome, base_commit: null });
    assert.ok(!line!.includes('undefined'), line);
  }
  assert.deepEqual(checked({ outcome: 'conflict', base_commit: null }), ['10:11:12 [3] merge check: the change conflicts with its base']);
  // An event written before SF-349-2, without tree and command, reads the same.
  assert.deepEqual(formatEvent(JSON.stringify({ ts: TS, iteration: 3, type: 'merge_checked', base_commit: base, outcome: 'passed', duration_ms: 125_000 })), ['10:11:12 [3] merge check: passed on 0123456789ab in 2 min 5 s']);
});
