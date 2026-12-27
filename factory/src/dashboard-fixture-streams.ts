// Recorded job streams for dashboard captures.
/// <reference path="../web/types.d.ts" />

export const DAY = '2026-12-10';
export const at = (time: string, day = DAY): string => `${day}T${time}:00.000Z`;
export const GATE_ROUNDS_MESSAGE = "The gate's fix rounds without progress since its first fix reached 5, the limit of SF_GATE_MAX_ROUNDS (5); the fix was not applied. Open blocker or major findings: 2 (1 raised by the last review, 0 of them reopened; 1 carried from earlier rounds).";

// Jobs of a workspace's own steps. The first went back once and is at its third step, the second has ended.
export const RUNNING_STEP_STREAM: StreamEntry[] = [
  { k: '0', ts: at('10:42'), it: 0, who: 'factory', t: 'state', from: 'starting', to: 'running_step', code: null, msg: null },
  { k: '1', ts: at('10:48'), it: 0, who: 'claude', t: 'own_step', step: 'read_feedback', summary: 'The readers liked the short greeting.', comments: 0, to_fix: 0, error: null, findings: [] },
  { k: '2', ts: at('10:50'), it: 0, who: 'factory', t: 'own_step', step: 'check_tone', summary: 'feedback.md: 3 wishes, summary: 0 wishes', comments: 0, to_fix: 0, exit_code: 1, error: 'It ended with exit code 1.', findings: [] },
  { k: '3', ts: at('10:58'), it: 0, who: 'claude', t: 'own_step', step: 'read_feedback', summary: 'Most readers liked the short greeting. Three asked for their name in it.', comments: 1, to_fix: 0, error: null, findings: [
    { severity: 'advice', path: 'docs/feedback.md', line: 12, text: '[question] Does this reader mean the start page?', source: 'read_feedback' },
  ] },
  { k: '4', ts: at('10:59'), it: 0, who: 'factory', t: 'own_step', step: 'check_tone', summary: 'feedback.md: 3 wishes, summary: 3 wishes', comments: 0, to_fix: 0, exit_code: 0, error: null, findings: [] },
  { k: '5', ts: at('11:00'), it: 0, who: 'factory', t: 'note', text: 'Grouping the feedback by theme.' },
];
export const COMPLETED_STREAM: StreamEntry[] = [
  { k: '0', ts: at('10:42'), it: 0, who: 'factory', t: 'state', from: 'starting', to: 'running_step', code: null, msg: null },
  { k: '1', ts: at('10:48'), it: 0, who: 'claude', t: 'own_step', step: 'read_greetings', summary: 'The three greetings are a formal one, a casual one and one with the reader’s name.', comments: 0, to_fix: 0, error: null, findings: [] },
  { k: '2', ts: at('10:49'), it: 0, who: 'factory', t: 'own_step', step: 'count_letters', summary: 'formal 24\ncasual 5\nwith a name 11', comments: 0, to_fix: 0, files: [{ path: 'letters.csv', bytes: 96 }, { path: 'charts/letters.png', bytes: 48_213 }], exit_code: 0, error: null, findings: [] },
  { k: '3', ts: at('10:52'), it: 0, who: 'you', t: 'own_step', step: 'go_on', summary: 'Look at the shortest one first.', comments: 0, to_fix: 0, answer: 'yes', error: null, findings: [] },
  { k: '4', ts: at('10:59'), it: 0, who: 'claude', t: 'own_step', step: 'compare_greetings', summary: 'The greeting with the reader’s name is the warmest and as short as the casual one.', comments: 0, to_fix: 0, error: null, findings: [] },
  { k: '5', ts: at('11:00'), it: 0, who: 'factory', t: 'state', from: 'running_step', to: 'completed', code: null, msg: null },
];

// The command of a workflow step that failed, and one that ended without an exit code.
export interface CommandStop { code: string; ended: string; message: string; step: string; exit_code: number | null; error: string; lines: string }
export const COMMAND_FAILED_STOP: CommandStop = {
  code: 'own_command_failed', ended: at('10:43'), step: 'count_letters', exit_code: 2, error: 'It ended with exit code 2.', lines: 'wc: greetings.txt: No such file or directory',
  message: 'The step count_letters failed. It ended with exit code 2. Its last lines: “wc: greetings.txt: No such file or directory”. Run sf retry to run its command again.',
};
export const COMMAND_UNKNOWN_STOP: CommandStop = {
  code: 'own_command_unknown', ended: at('10:52'), step: 'publish_page', exit_code: null, error: 'It reached its time limit of 10 minutes.', lines: 'Copying 3 files',
  message: 'The step publish_page has no result. It reached its time limit of 10 minutes. What its command did is not known. Check that first, because sf retry runs it again.',
};
export const commandStream = ({ code, ended, message, step, exit_code, error, lines }: CommandStop): StreamEntry[] => [
  { k: '0', ts: at('10:42'), it: 0, who: 'factory', t: 'state', from: 'starting', to: 'running_step', code: null, msg: null },
  { k: '1', ts: ended, it: 0, who: 'factory', t: 'own_step', step, summary: lines, comments: 0, to_fix: 0, exit_code, error, findings: [] },
  { k: '2', ts: ended, it: 0, who: 'factory', t: 'state', from: 'running_step', to: 'needs_human', code, msg: message, stop_code: code, stop_kind: 'error' },
];

// The steps of these jobs' workflows, by ticket, as the streams above leave them.
const ownStep = (id: string, kind: OwnStepView['kind'], state: OwnStepView['state'] = 'waiting', extra: Partial<OwnStepView> = {}): OwnStepView =>
  ({ id, kind, state, visits: state === 'waiting' || state === 'left_out' ? 0 : 1, edges: [], ...extra });
export const OWN_STEPS: Readonly<Record<string, OwnStepsView>> = {
  'SF-17': { current: 2, steps: [
    ownStep('read_feedback', 'skill', 'passed', { visits: 2 }),
    ownStep('check_tone', 'command', 'passed', { visits: 2, exit_code: 0, edges: [{ to: 'read_feedback', back: true, status: 'fail', cap: 3 }] }),
    ownStep('group_by_theme', 'skill', 'running'), ownStep('read_summary', 'skill'), ownStep('check_size', 'command'),
    ownStep('shorten', 'skill', 'waiting', { condition: { id: 'check_size', status: 'fail' } }),
    ...['draft_greeting', 'read_aloud', 'check_length', 'check_punctuation', 'check_names', 'check_spelling', 'check_translation', 'write_formal',
      'write_casual', 'write_personal', 'compare_again', 'pick_greeting', 'read_notes', 'finish'].map((id) => ownStep(id, 'skill')),
  ] },
  'SF-18': { current: null, steps: [
    ownStep('read_greetings', 'skill', 'passed'), ownStep('count_letters', 'command', 'passed', { exit_code: 0 }),
    ownStep('shorten', 'skill', 'left_out', { condition: { id: 'count_letters', status: 'fail' } }),
    ownStep('go_on', 'question', 'passed', { answer: 'yes' }), ownStep('compare_greetings', 'skill', 'passed'),
  ] },
  'SF-19': { current: 0, steps: [ownStep('count_letters', 'command', 'failed', { exit_code: 2 })] },
  'SF-20': { current: 0, steps: [ownStep('publish_page', 'command', 'asks')] },
  'SF-23': { current: 1, steps: [ownStep('compare_greetings', 'skill', 'passed'), ownStep('go_on', 'question', 'asks')] },
};
// The step in place, for the job's row.
export function ownStepOf(ticket: string): Pick<JobRow, 'own_step'> {
  const view = OWN_STEPS[ticket];
  const step = view?.steps[view.current ?? -1];
  return view === undefined || step === undefined ? {} : { own_step: { id: step.id, kind: step.kind, state: step.state, visits: step.visits, number: view.steps.indexOf(step) + 1, total: view.steps.length } };
}

// The saved result beside each workflow step's entry. A step begins when the entry before it ends.
export const SESSION_COST = 0.4;
export function ownResults(stream: readonly StreamEntry[]): NonNullable<JobDetail['review_results']> {
  return stream.flatMap((entry, index) => {
    if (entry.t !== 'own_step') {
      return [];
    }
    const [started, ended] = [stream[index - 1]!.ts!, entry.ts!];
    const id = (suffix: string): string => `${started.replace(/[-:.]/gu, '')}-${suffix}000000${entry.k}`;
    const session = entry.exit_code === undefined && entry.answer === undefined;
    return [{
      schema_version: 1 as const, step: 'skill' as const, step_id: entry.step, attempt: id('0'), iteration: 0, status: entry.error === null ? 'pass' as const : 'fail' as const,
      reason: null, classic_reason: null, reused_from: null, omissions: [], evidence: [], findings: entry.findings,
      own: {
        workflow_attempt: id('1'), started_at: started, ended_at: ended, summary: entry.summary, error: entry.error, left_out: 0, routable: entry.exit_code !== null,
        ...(entry.exit_code === undefined ? {} : { exit_code: entry.exit_code }), ...(entry.answer === undefined ? {} : { answer: entry.answer }),
        ...(entry.files === undefined ? {} : { files: entry.files.map((file) => ({ ...file, sha256: 'a'.repeat(64) })) }),
      },
      metrics: {
        seconds: (Date.parse(ended) - Date.parse(started)) / 1000, cost_usd: session ? SESSION_COST : 0, tokens: null, model: session ? 'claude-opus-5-5' : null, model_version: null,
        effort: session ? 'high' : null, role: 'advisory' as const,
      },
    }];
  });
}
// A workflow step that asks, after the one before it has left its result.
export const QUESTION = 'The step go_on asks: The short greeting came out best. Shall we write it on the front page?';
export const QUESTION_STREAM: StreamEntry[] = [
  { k: '0', ts: at('10:49'), it: 0, who: 'factory', t: 'state', from: 'starting', to: 'running_step', code: null, msg: null },
  { k: '1', ts: at('11:00'), it: 0, who: 'claude', t: 'own_step', step: 'compare_greetings', summary: 'Readers remember the short greeting. The long one says the same twice.', comments: 0, to_fix: 0, error: null, findings: [] },
  { k: '2', ts: at('11:00'), it: 0, who: 'factory', t: 'state', from: 'running_step', to: 'needs_human', code: 'workflow_question', msg: QUESTION, stop_code: 'workflow_question', stop_kind: 'decision' },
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
