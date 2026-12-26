// Recorded job streams for dashboard captures.
/// <reference path="../web/types.d.ts" />

export const DAY = '2026-12-10';
export const at = (time: string, day = DAY): string => `${day}T${time}:00.000Z`;
export const GATE_ROUNDS_MESSAGE = "The gate's fix rounds without progress since its first fix reached 5, the limit of SF_GATE_MAX_ROUNDS (5); the fix was not applied. Open blocker or major findings: 2 (1 raised by the last review, 0 of them reopened; 1 carried from earlier rounds).";

// A job of a workspace's own steps. The first is between its steps, the second has ended.
export const RUNNING_STEP_STREAM: StreamEntry[] = [
  { k: '0', ts: at('10:42'), it: 0, who: 'factory', t: 'state', from: 'starting', to: 'running_step', code: null, msg: null },
  { k: '1', ts: at('10:58'), it: 0, who: 'claude', t: 'own_step', step: 'read_feedback', summary: 'Most readers liked the short greeting. Three asked for their name in it.', comments: 1, to_fix: 0, error: null, findings: [
    { severity: 'advice', path: 'docs/feedback.md', line: 12, text: '[question] Does this reader mean the start page?', source: 'read_feedback' },
  ] },
  { k: '2', ts: at('11:00'), it: 0, who: 'factory', t: 'note', text: 'Grouping the feedback by theme.' },
];
export const COMPLETED_STREAM: StreamEntry[] = [
  { k: '0', ts: at('10:42'), it: 0, who: 'factory', t: 'state', from: 'starting', to: 'running_step', code: null, msg: null },
  { k: '1', ts: at('10:48'), it: 0, who: 'claude', t: 'own_step', step: 'read_greetings', summary: 'The three greetings are a formal one, a casual one and one with the reader’s name.', comments: 0, to_fix: 0, error: null, findings: [] },
  { k: '2', ts: at('10:59'), it: 0, who: 'claude', t: 'own_step', step: 'compare_greetings', summary: 'The greeting with the reader’s name is the warmest and as short as the casual one.', comments: 0, to_fix: 0, error: null, findings: [] },
  { k: '3', ts: at('11:00'), it: 0, who: 'factory', t: 'state', from: 'running_step', to: 'completed', code: null, msg: null },
];

export const STREAM: StreamEntry[] = [
  { k: '0', ts: at('09:01'), it: 0, who: 'factory', t: 'prompt', kind: 'implement', text: 'Implement SF-1.', first: 'Implement SF-1.', task_changed: false },
  { k: '1', ts: at('09:20'), it: 0, who: 'implementer', t: 'text', text: 'Fixture stream message: the greeting now names the whole world.' },
  { k: '2', ts: at('09:30'), it: 1, who: 'factory', t: 'changes', files: 1, paths: ['src/greeting.ts'] },
  { k: '3', ts: at('09:45'), it: 1, who: 'codex', t: 'verdict', verdict: 'clean', effective: null, summary: 'No findings.', items: [] },
  { k: '4', ts: at('09:46'), it: 1, who: 'factory', t: 'note', text: 'placeholders removed: .claude' },
  // Give both checks the same run timestamp to exercise matching by check as well as time.
  { k: '5', ts: at('09:50'), it: 1, who: 'factory', t: 'tests', run: at('09:50'), command: 'npm test' },
  { k: '6', ts: at('09:50'), it: 1, who: 'factory', t: 'tests', run: at('09:50'), command: 'npm run e2e', check: 'e2e' },
  { k: '7', ts: at('10:02'), it: 1, who: 'factory', t: 'tests_result', run: at('09:50'), command: 'npm test', outcome: 'passed', exit_code: 0, timed_out: false, ms: 720_000, reason: null, tail: '# pass 214\n# fail 0', tail_truncated: true },
  { k: '8', ts: at('10:10'), it: 1, who: 'factory', t: 'tests_result', run: at('09:50'), command: 'npm run e2e', outcome: 'passed', exit_code: 0, timed_out: false, ms: 1_200_000, reason: null, tail: '12 specs, 12 passed', tail_truncated: true, check: 'e2e', failing: 0 },
  { k: '9', ts: at('10:12'), it: 1, who: 'mr', t: 'prompt', kind: 'mr', text: 'MR preparation for SF-1.', first: 'MR preparation for SF-1.', task_changed: false },
  { k: '10', ts: at('10:20'), it: 1, who: 'factory', t: 'state', from: 'preparing_mr', to: 'ready_for_human_review', code: null, msg: null },
];

const MOVED_RUN = 'https://github.com/fixture/fixture/actions/runs/1001';
const LOST_RUN = 'https://github.com/fixture/fixture/actions/runs/1002';
// Keep Round 1 open by omitting the merge request prompt.
// One GitHub pass is invalidated when the base moves. The other run returns no result.
export const E2E_STREAM: StreamEntry[] = [
  { k: '0', ts: at('09:01'), it: 0, who: 'factory', t: 'prompt', kind: 'implement', text: 'Implement SF-6.', first: 'Implement SF-6.', task_changed: false },
  { k: '1', ts: at('09:58'), it: 1, who: 'factory', t: 'changes', files: 1, paths: ['src/greeting.ts'] },
  { k: '2', ts: at('09:59'), it: 1, who: 'factory', t: 'note', text: 'Waiting for GitHub to start the tests' },
  { k: '3', ts: at('10:00'), it: 1, who: 'factory', t: 'tests', run: at('09:59'), command: 'npm test', github: { url: MOVED_RUN } },
  { k: '4', ts: at('10:06'), it: 1, who: 'factory', t: 'tests_result', run: at('09:59'), command: 'npm test', outcome: 'unavailable', exit_code: null, timed_out: false, ms: 360_000, reason: 'passed on GitHub, but origin/main moved meanwhile; they run again', tail: '', tail_truncated: false, github: { url: MOVED_RUN, moved: 'main' } },
  { k: '5', ts: at('10:07'), it: 1, who: 'factory', t: 'tests', run: at('10:06'), command: 'npm test', github: { url: LOST_RUN } },
  { k: '6', ts: at('10:13'), it: 1, who: 'factory', t: 'tests_result', run: at('10:06'), command: 'npm test', outcome: 'unavailable', exit_code: null, timed_out: false, ms: 360_000, reason: 'GitHub gave no result: no usable answer from GitHub for 5 min (GitHub did not answer in time); they run on this machine now', tail: '', tail_truncated: false, github: { url: LOST_RUN, no_result: 'no usable answer from GitHub for 5 min (GitHub did not answer in time)' } },
  { k: '7', ts: at('10:14'), it: 1, who: 'factory', t: 'tests', run: at('10:14'), command: 'npm test' },
  { k: '8', ts: at('10:14'), it: 1, who: 'factory', t: 'tests', run: at('10:14'), command: 'npm run e2e', check: 'e2e' },
  { k: '9', ts: at('10:26'), it: 1, who: 'factory', t: 'tests_result', run: at('10:14'), command: 'npm test', outcome: 'passed', exit_code: 0, timed_out: false, ms: 720_000, reason: null, tail: '# pass 214\n# fail 0', tail_truncated: true },
];
export const STOP_STREAM: StreamEntry[] = [
  { k: '0', ts: at('09:01'), it: 0, who: 'factory', t: 'prompt', kind: 'implement', text: 'Implement SF-5.', first: 'Implement SF-5.', task_changed: false },
  { k: '1', ts: at('10:40'), it: 3, who: 'codex', t: 'verdict', verdict: 'fix', effective: null, summary: 'Two findings remain.', items: [] },
  { k: '2', ts: at('10:41'), it: 3, who: 'factory', t: 'state', from: 'awaiting_review', to: 'needs_human', code: 'gate_rounds', msg: GATE_ROUNDS_MESSAGE, stop_code: 'gate_rounds', stop_kind: 'decision' },
];
