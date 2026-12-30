// Recorded job streams for dashboard captures.
/// <reference path="../web/types.d.ts" />
import { judgementError, judgementStop } from './own-step-result.js';

export const DAY = '2026-12-10';
export const at = (time: string, day = DAY): string => `${day}T${time}:00.000Z`;
export const GATE_ROUNDS_MESSAGE = "The gate's fix rounds without progress since its first fix reached 5, the limit of SF_GATE_MAX_ROUNDS (5); the fix was not applied. Open blocker or major findings: 2 (1 raised by the last review, 0 of them reopened; 1 carried from earlier rounds).";

// Jobs of a workspace's own steps. The first is back at its first step after a judgement, the second has ended.
export const TONE_JUDGED_AT = at('11:00');
export const RUNNING_STEP_STREAM: StreamEntry[] = [
  { k: '0', ts: at('10:52'), it: 0, who: 'factory', t: 'state', from: 'starting', to: 'running_step', code: null, msg: null },
  { k: '1', ts: at('10:58'), it: 0, who: 'claude', t: 'own_step', step: 'read_feedback', summary: 'The readers liked the short greeting.', comments: 0, to_fix: 0, error: null, findings: [] },
  { k: '2', ts: TONE_JUDGED_AT, it: 0, who: 'claude', t: 'own_step', step: 'check_tone', summary: '', comments: 2, to_fix: 0, changes_requested: 2, error: 'It asks for 2 changes.', findings: [
    { severity: 'advice', path: 'docs/feedback.md', line: 8, text: '[change] Three readers want their name in the greeting. Say so in the summary.', source: 'check_tone' },
    { severity: 'advice', path: 'docs/feedback.md', line: 21, text: '[change] Say how many readers liked the short greeting.', source: 'check_tone' },
  ] },
];
// The files of the completed job's command: what each one is, and what opens of it. A capture reply is
// text alone, so the chart opens as a drawing. The sound has no preview: its player loads nothing by itself.
const LETTERS: ReadonlyArray<readonly [greeting: string, letters: number]> = [['formal', 24], ['casual', 5], ['with a name', 11]];
const LETTERS_CSV = ['greeting,letters', ...LETTERS.map((row) => row.join(','))].join('\n').concat('\n');
const LETTERS_CHART = [
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 480 360" font-family="sans-serif" font-size="30" fill="#1f2937">',
  '<rect width="480" height="360" fill="#ffffff"/><text x="24" y="48" font-weight="bold">Letters</text>',
  ...LETTERS.map(([greeting, letters], index) =>
    `<text x="24" y="${108 + index * 92}">${greeting}</text><rect x="24" y="${120 + index * 92}" width="${letters * 15}" height="36" rx="4" fill="#2563eb"/><text x="${36 + letters * 15}" y="${149 + index * 92}">${letters}</text>`),
  '</svg>',
].join('');
interface StepFileFixture { path: string; bytes: number; info: StepFileInfo; preview?: readonly [body: string, contentType: string] }
const LETTER_FILES: readonly StepFileFixture[] = [
  { path: 'charts/letters.png', bytes: 18_452, info: { kind: 'picture', type: 'image/png' }, preview: [LETTERS_CHART, 'image/svg+xml'] },
  // Three seconds of 16 bits at 16 kHz.
  { path: 'greetings.wav', bytes: 96_044, info: { kind: 'sound', type: 'audio/wav' } },
  { path: 'letters.csv', bytes: Buffer.byteLength(LETTERS_CSV), info: { kind: 'text', type: 'text/plain; charset=utf-8' }, preview: [LETTERS_CSV, 'text/plain; charset=utf-8'] },
];
const LETTERS_SESSION = '20261210T104800000Z-00000002';
// The last visit of each step that left files, for the detail of the job with this Stream.
export const latestFiles = (stream: readonly StreamEntry[]): Pick<JobDetail, 'step_files'> => {
  const visits = stream.flatMap((entry) => (entry.t === 'own_step' && entry.attempt !== undefined && (entry.files ?? []).length > 0 ? [[entry.step, entry.attempt]] : []));
  return visits.length === 0 ? {} : { step_files: { latest: Object.fromEntries(visits) } };
};
// A read of one of a visit's files. The run is the job's own, which the caller compares.
type StepFileReply = { info: StepFileInfo } | { preview: readonly [body: string, contentType: string] } | undefined;
const fileOf = (session: string, files: readonly StepFileFixture[]) => (query: URLSearchParams): StepFileReply => {
  const file = query.get('attempt') === session && query.get('iteration') === '0' ? files.find(({ path }) => path === query.get('path')) : undefined;
  return file === undefined ? undefined : query.get('view') === 'info' ? { info: file.info } : query.get('view') === 'preview' && file.preview !== undefined ? { preview: file.preview } : undefined;
};
export const letterFile = fileOf(LETTERS_SESSION, LETTER_FILES);

// An answer of several lines, as a user writes one with a list.
const GO_ON_WORDS = [
  'Look at the shortest one first. Then say for each one:', '- who would greet a reader like this', '- whether it sounds warm', '- whether it fits a letter', '- whether it fits the front page',
  '- what it says when the name is missing', '- how it reads on a phone', '- how it sounds read aloud', 'The chart is clear, so leave the numbers out.', 'Keep the answer to one sentence.', 'The other two stay in the list for later.',
].join('\n');
export const COMPLETED_STREAM: StreamEntry[] = [
  { k: '0', ts: at('10:42'), it: 0, who: 'factory', t: 'state', from: 'starting', to: 'running_step', code: null, msg: null },
  { k: '1', ts: at('10:48'), it: 0, who: 'claude', t: 'own_step', step: 'read_greetings', summary: 'The three greetings are a formal one, a casual one and one with the reader’s name.', comments: 3, to_fix: 0, attempt: '20261210T104200000Z-00000001', error: null, findings: [
    { severity: 'advice', path: 'docs/greetings.md', line: 4, text: '[change] The formal greeting has two sentences. Keep the first one.', source: 'read_greetings' },
    { severity: 'advice', path: 'docs/greetings.md', line: 9, text: '[question] Is the casual greeting meant for a letter too?', source: 'read_greetings' },
    { severity: 'advice', path: null, line: null, text: '[follow_up] The list does not say which greeting is the oldest.', source: 'read_greetings' },
  ] },
  { k: '2', ts: at('10:49'), it: 0, who: 'factory', t: 'own_step', step: 'count_letters', summary: LETTERS.map((row) => row.join(' ')).join('\n'), comments: 0, to_fix: 0, files: LETTER_FILES.map(({ path, bytes }) => ({ path, bytes })), attempt: LETTERS_SESSION, exit_code: 0, error: null, findings: [] },
  { k: '3', ts: at('10:52'), it: 0, who: 'you', t: 'own_step', step: 'go_on', summary: GO_ON_WORDS, comments: 0, to_fix: 0, answer: 'yes', error: null, findings: [] },
  { k: '4', ts: at('10:59'), it: 0, who: 'codex', t: 'own_step', step: 'compare_greetings', summary: 'The greeting with the reader’s name is the warmest and as short as the casual one.', comments: 2, to_fix: 0, attempt: '20261210T105200000Z-00000004', executor: 'codex', tokens: { input: 1050, cached_input: 640, output: 150 }, error: null, findings: [
    { severity: 'advice', path: 'src/start/greeting-card.ts', line: 12, text: '[change] Say “Hello” alone when the name is missing. The card shows a comma with nothing after it.', source: 'compare_greetings' },
    { severity: 'advice', path: 'src/menu.ts', line: 40, text: '[follow_up] The menu still has the formal greeting. Use the same one there.', source: 'compare_greetings' },
  ] },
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

// The first step of the workflow symphony asks for changes, and no edge leads on.
export const JUDGED_AT = at('10:36');
export const JUDGED_MESSAGE = judgementStop('idea', 2, false);
export const JUDGED_STREAM: StreamEntry[] = [
  { k: '0', ts: at('10:31'), it: 0, who: 'factory', t: 'state', from: 'starting', to: 'running_step', code: null, msg: null },
  { k: '1', ts: JUDGED_AT, it: 0, who: 'claude', t: 'own_step', step: 'idea', summary: 'A short melody in C, eight bars long.', comments: 2, to_fix: 0, changes_requested: 2, error: judgementError(2), findings: [
    { severity: 'advice', path: null, line: null, text: '[change] The melody has no end. Give it one.', source: 'idea' },
    { severity: 'advice', path: null, line: null, text: '[change] The second bar repeats the first. Change one of them.', source: 'idea' },
  ] },
  { k: '2', ts: JUDGED_AT, it: 0, who: 'factory', t: 'state', from: 'running_step', to: 'needs_human', code: 'own_step_failed', msg: JUDGED_MESSAGE, stop_code: 'own_step_failed', stop_kind: 'error' },
];

// The steps of these jobs' workflows, by ticket, as the streams above leave them.
const ownStep = (id: string, kind: OwnStepView['kind'], state: OwnStepView['state'] = 'waiting', extra: Partial<OwnStepView> = {}): OwnStepView =>
  ({ id, kind, state, visits: state === 'waiting' || state === 'left_out' ? 0 : 1, edges: [], ...extra });
const OWN_STEPS: Readonly<Record<string, OwnStepsView>> = {
  'SF-17': { current: 0, steps: [
    ownStep('read_feedback', 'skill', 'running', { visits: 2 }),
    ownStep('check_tone', 'skill', 'failed', { changes: true, edges: [{ to: 'read_feedback', back: true, status: 'fail', cap: 3 }] }),
    ownStep('group_by_theme', 'skill'), ownStep('read_summary', 'skill'), ownStep('check_size', 'command'),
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
  'SF-47': { current: 4, steps: [
    ...['facts', 'interface', 'tests'].map((id) => ownStep(id, 'skill', 'passed')), ownStep('drafts', 'skill', 'passed'),
    ownStep('choose', 'question', 'asks', { edges: [{ to: 'drafts', back: true, status: 'fail', cap: 3 }] }),
  ] },
  'SF-30': { current: 0, steps: [ownStep('idea', 'skill', 'failed', { changes: true }), ownStep('like_it', 'question'), ownStep('score', 'skill')] },
  'SF-31': { current: 1, steps: [
    ownStep('score', 'command', 'passed', { visits: 2, exit_code: 0 }),
    ownStep('listen', 'command', 'asks', { visits: 2, capped: true, edges: [{ to: 'score', back: true, status: 'fail', cap: 1 }] }), ownStep('publish', 'skill'),
  ] },
};
// The step in place, for the job's row.
export function ownStepOf(ticket: string): Pick<JobRow, 'own_step'> {
  const view = OWN_STEPS[ticket];
  const step = view?.steps[view.current ?? -1];
  return view === undefined || step === undefined ? {} : { own_step: { id: step.id, kind: step.kind, state: step.state, visits: step.visits, ...(step.capped === true ? { capped: true as const } : {}), number: view.steps.indexOf(step) + 1, total: view.steps.length } };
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
    const codex = entry.executor === 'codex';
    return [{
      schema_version: 1 as const, step: 'skill' as const, step_id: entry.step, attempt: entry.attempt ?? id('0'), iteration: 0, status: entry.error === null ? 'pass' as const : 'fail' as const,
      reason: null, classic_reason: null, reused_from: null, omissions: [], evidence: [], findings: entry.findings,
      own: {
        workflow_attempt: id('1'), started_at: started, ended_at: ended, summary: entry.summary, error: entry.error, left_out: 0, routable: entry.exit_code !== null,
        ...(entry.exit_code === undefined ? {} : { exit_code: entry.exit_code }), ...(entry.answer === undefined ? {} : { answer: entry.answer }),
        ...(entry.changes_requested === undefined ? {} : { changes_requested: entry.changes_requested }),
        ...(entry.files === undefined ? {} : { files: entry.files.map((file) => ({ ...file, sha256: 'a'.repeat(64) })) }),
      },
      metrics: {
        seconds: (Date.parse(ended) - Date.parse(started)) / 1000, cost_usd: codex ? null : session ? SESSION_COST : 0, tokens: entry.tokens ?? null,
        model: codex ? 'gpt-5.6-codex' : session ? 'claude-opus-5-5' : null, model_version: null, effort: session ? 'high' : null, role: 'advisory' as const, ...(codex ? { executor: 'codex' as const } : {}),
      },
    }];
  });
}
// What the detail of such a job says of its steps. None of these workflows has an Implementer.
export function ownStepsView(ticket: string, stream: readonly StreamEntry[]): OwnStepsView {
  const visits = new Map<string, NonNullable<OwnStepsView['visits']>[number]>();
  for (const { step_id: step = '', iteration, attempt, own } of ownResults(stream)) {
    // The latest visit of a step takes its place in the order of the visits.
    visits.delete(step);
    visits.set(step, { step, iteration, attempt, said: own?.answer === undefined && own?.summary.trim() !== '' });
  }
  return { ...OWN_STEPS[ticket]!, alone: true, visits: [...visits.values()] };
}
// A workflow step that asks, after the one before it has left its result.
export const QUESTION = 'The step go_on asks: The short greeting came out best. Shall we write it on the front page?';
export const QUESTION_STREAM: StreamEntry[] = [
  { k: '0', ts: at('10:49'), it: 0, who: 'factory', t: 'state', from: 'starting', to: 'running_step', code: null, msg: null },
  { k: '1', ts: at('11:00'), it: 0, who: 'claude', t: 'own_step', step: 'compare_greetings', summary: 'Readers remember the short greeting. The long one says the same twice.', comments: 0, to_fix: 0, error: null, findings: [] },
  { k: '2', ts: at('11:00'), it: 0, who: 'factory', t: 'state', from: 'running_step', to: 'needs_human', code: 'workflow_question', msg: QUESTION, stop_code: 'workflow_question', stop_kind: 'decision' },
];
// A question that offers the drafts of the step before it, which left a file too.
const DRAFTS_MD = '# Drafts for the start page\n\nSix drafts, 10 points, in the order in which they can land.\n';
const DRAFTS_SESSION = '20261210T105300000Z-00000004';
const DRAFT_FILES: readonly StepFileFixture[] = [
  { path: 'drafts.md', bytes: Buffer.byteLength(DRAFTS_MD), info: { kind: 'text', type: 'text/plain; charset=utf-8' }, preview: [DRAFTS_MD, 'text/plain; charset=utf-8'] },
];
export const draftFile = fileOf(DRAFTS_SESSION, DRAFT_FILES);
const DRAFTS: NonNullable<NonNullable<JobDetail['question']>['source']>['drafts'] = ([
  ['src/start/start-page.ts', 118, 'D1. Show the new name when the reader changes · 1 point. The page reads the name once and keeps it, so a change of the reader is seen only after a reload.'],
  ['src/start/greeting-card.ts', 44, 'D2. Take the unused field “name” out of the card · 1 point. Nothing sets it since the card reads the reader itself.'],
  ['src/greeting/store.ts', 73, 'D3. Keep one copy of the greeting instead of three · 3 points. The start page, the card and the footer each hold their own, and two of them can differ.'],
  ['src/greeting/store.ts', 141, 'D4. Say when the greeting could not be read · 2 points. A failed read shows an empty line today.'],
  ['test/start-page.test.ts', 20, 'D5. Test a change of the reader · 1 point. Goes with D1.'],
  ['src/start/start-page.ts', 260, 'D6. Split the start page in two files · 2 points. The upper half does not need the lower one.'],
] as const).map(([path, line, text]) => ({ path, line, text: `[change] ${text}` }));
export const DRAFTS_QUESTION = 'The step choose asks: Which drafts become tickets? The next step writes one ticket for each of them, in this order.';
export const DRAFTS_ASKED_AT = at('11:03');
export const DRAFTS_OFFER: NonNullable<JobDetail['question']> = { step: 'choose', answers: 0, source: { step: 'drafts', attempt: DRAFTS_SESSION, drafts: DRAFTS }, again: { cap: 3, spent: false } };
const looked = (k: string, time: string, step: string, summary: string): StreamEntry => ({ k, ts: at(time), it: 0, who: 'claude', t: 'own_step', step, summary, comments: 0, to_fix: 0, error: null, findings: [] });
export const DRAFTS_STREAM: StreamEntry[] = [
  { k: '0', ts: at('10:53'), it: 0, who: 'factory', t: 'state', from: 'starting', to: 'running_step', code: null, msg: null },
  looked('1', '10:56', 'facts', 'The start page reads the greeting in three places.'), looked('2', '10:58', 'interface', 'The card and the footer show the same greeting in different words.'),
  looked('3', '11:00', 'tests', 'No test changes the reader while the page is open.'),
  {
    k: '4', ts: DRAFTS_ASKED_AT, it: 0, who: 'claude', t: 'own_step', step: 'drafts', summary: 'Six drafts, 10 points. D1 and D5 belong together. D3 makes D2 needless if it goes first.', comments: 6, to_fix: 0, error: null,
    files: DRAFT_FILES.map(({ path, bytes }) => ({ path, bytes })), attempt: DRAFTS_SESSION, findings: DRAFTS.map((draft) => ({ severity: 'advice', ...draft, source: 'drafts' })),
  },
  { k: '5', ts: DRAFTS_ASKED_AT, it: 0, who: 'factory', t: 'state', from: 'running_step', to: 'needs_human', code: 'workflow_question', msg: DRAFTS_QUESTION, stop_code: 'workflow_question', stop_kind: 'decision' },
];
// A check has sent the work back as often as its workflow allows, and has failed again. The Stream is
// short, so that its stop stays in sight above the message box.
export const CAP_ASKED_AT = at('11:00');
export const CAP_QUESTION = 'The step listen sent the work back to score 1 time, the most this workflow allows. Is its result good enough to go on?';
const ran = (k: string, time: string, step: string, exit_code: number, error: string | null = null): StreamEntry =>
  ({ k, ts: at(time), it: 0, who: 'factory', t: 'own_step', step, summary: '', comments: 0, to_fix: 0, exit_code, error, findings: [] });
const listened = (k: string, time: string): StreamEntry => ran(k, time, 'listen', 1, 'It ended with exit code 1.');
export const CAP_STREAM: StreamEntry[] = [
  { k: '0', ts: at('10:48'), it: 0, who: 'factory', t: 'state', from: 'starting', to: 'running_step', code: null, msg: null },
  ran('1', '10:53', 'score', 0), listened('2', '10:54'), ran('3', '10:59', 'score', 0), listened('4', '11:00'),
  { k: '5', ts: CAP_ASKED_AT, it: 0, who: 'factory', t: 'state', from: 'running_step', to: 'needs_human', code: 'workflow_edge_question', msg: CAP_QUESTION, stop_code: 'workflow_edge_question', stop_kind: 'decision' },
];

// The Stream of a job that stopped in its first review round: the stop alone.
export const heldStream = ({ error, stop_code, stop_kind }: Pick<JobRow, 'error' | 'stop_code' | 'stop_kind'>, ts = at('10:40')): StreamEntry[] => [
  { k: '0', ts, it: 1, who: 'factory', t: 'state', from: 'awaiting_review', to: 'needs_human', code: error!.code, msg: error!.message, stop_code: stop_code!, stop_kind: stop_kind! },
];
// A row after Implement with a question and a step left. The answer was saved, but its line in the Stream
// was not, so the job stopped. The first line has the error, and answerNext writes the second.
export const ANSWER_SAVED_AT = at('10:30');
export const ANSWER_SAVED_MESSAGE = [
  "The review's verdict could not be applied: ENOSPC: no space left on device, write",
  'The answer of the step publish_greeting is saved. Retry review goes on with the next step. A message goes to the Implementer, and the reviews follow without the steps that are left.',
].join('\n');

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

// A job at work: a record longer than the window, so that its page shows where the Stream opens.
export const WORKING_LAST = 'The page shows the greeting. A test for an empty greeting fails still: the title moves up by one line. I give the line its own height.';
const WORKING_WORDS: ReadonlyArray<readonly [time: string, text: string]> = [
  ['09:04', 'I read the start page, the card of the greeting and the store that both can use.'],
  ['09:09', 'The start page has no place for the greeting yet. I put it under the title, where the reader looks first, and read it from the same store as the card does.'],
  ['09:16', 'The store gives the greeting only after its first read. Until then the line keeps its height and stays empty, so that nothing on the page moves.'],
  ['09:24', 'The greeting stands on the page. Next come the three sorts of it: a formal one, a casual one and one with the name of the reader.'],
  ['09:31', 'The name can be missing. Then the page shows the casual greeting, as the card does.'],
  ['09:38', 'I wrote a test for each sort. The one with the name fails: the page asks for it before the reader is known.'],
  ['09:45', 'The page waits for the reader with the greeting alone. The title and the rest of the page do not wait. The three tests pass.'],
  ['09:52', 'A long name ran under the picture on a phone. The line breaks before it.'],
  ['10:01', 'The footer took its text from the old greeting. I read it from the store too, so that both say the same.'],
  ['10:08', 'The greeting changes at midnight on a page that stays open. A test with a clock of its own shows it.'],
  ['10:17', 'In the dark theme the greeting was too pale. It has the colour of the title.'],
  ['10:26', 'I looked at the page in both themes, on a wide window and on a phone. The greeting is easy to read in all four.'],
  ['10:34', 'A reader who works with the keyboard comes to the title first, then to the greeting. That is the order of the page.'],
  ['10:42', 'The tests of the start page ran twice as long as before. Each one read the store anew. They share one read.'],
  ['10:51', 'I took the old greeting and its two helpers away. Nothing else used them.'],
  ['11:04', WORKING_LAST],
];
export const WORKING_STREAM: StreamEntry[] = [
  { k: '0', ts: at('09:01'), it: 0, who: 'factory', t: 'prompt', kind: 'implement', text: 'Implement SF-2.', first: 'Implement SF-2.', task_changed: false },
  ...WORKING_WORDS.map(([time, text], index): StreamEntry => ({ k: String(index + 1), ts: at(time), it: 0, who: 'implementer', t: 'text', text })),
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

// The stopped job: three rounds, then a verdict whose first two findings the card of the stop offers. The
// third is not in that offer, so the verdict keeps it.
export const QUEUE_HOLD_FILES = ['src/queue-hold.ts', 'test/queue-hold.test.ts'] as const;
const [HOLD, HOLD_TEST] = QUEUE_HOLD_FILES;
type StopItem = StreamItem & { severity: 'major' | 'nit' };
export const STOP_ITEMS: readonly [StopItem, StopItem, StopItem] = [
  { id: 'R4', severity: 'major', path: HOLD, problem: 'After a restart a failed smoke check releases the landing\'s hold before taking the failure hold, so a queued job can start in the gap.', expected: 'Replace the landing\'s hold with the failure hold in one step under the queue lock.' },
  { id: null, severity: 'major', path: HOLD, problem: 'A finish that stops between writing the record and releasing the hold leaves the run queue held.', expected: 'Release the hold before the record says finished, so a replay always ends with the release.' },
  { id: null, severity: 'nit', path: HOLD, problem: 'The record names the ticket alone, which two workspaces can share.', expected: 'Name the workspace beside the ticket.' },
];
export const STOP_SUMMARY = 'The record names the holder. Two moments between two writes are still open.';
const stopFix = (n: number, summary: string, items: readonly Pick<StopItem, 'id' | 'severity' | 'path' | 'problem' | 'expected'>[]): Extract<StreamEntry, { t: 'prompt' }> => {
  const text = `/implement .software-factory/SF-5.md Fix ${n}`;
  const list = items.map((item, index) => `${index + 1}. [${item.id}, ${item.severity}] \`${item.path}\`: ${item.problem} Expected: ${item.expected}`);
  return { k: '', ts: null, it: n, who: 'factory', t: 'prompt', kind: 'fix', text, first: text, task_changed: false, fix_n: n, fix: [`## Fix ${n}`, '', `Review by Codex: ${summary}`, '', ...list].join('\n') };
};
export const STOP_STREAM: StreamEntry[] = [
  { k: '0', ts: at('09:01'), it: 0, who: 'factory', t: 'prompt', kind: 'implement', text: '/implement .software-factory/SF-5.md', first: '/implement .software-factory/SF-5.md', task_changed: false },
  { k: '1', ts: at('09:22'), it: 1, who: 'factory', t: 'changes', files: 2, paths: [...QUEUE_HOLD_FILES] },
  { ...stopFix(1, 'The hold does not say who holds it.', [
    { id: 'R1', severity: 'major', path: HOLD, problem: 'The hold does not say who holds it.', expected: 'Write the ticket of the landing into the record.' },
    { id: 'R2', severity: 'major', path: HOLD_TEST, problem: 'No test starts a job while a landing holds the queue.', expected: 'A test that starts one and sees it wait.' },
  ]), k: '2', ts: at('09:30') },
  { k: '3', ts: at('09:48'), it: 2, who: 'factory', t: 'changes', files: 2, paths: [...QUEUE_HOLD_FILES] },
  { ...stopFix(2, 'A failed smoke check leaves a gap.', [STOP_ITEMS[0]]), k: '4', ts: at('10:05') },
  { k: '5', ts: at('10:34'), it: 3, who: 'factory', t: 'changes', files: 2, paths: [...QUEUE_HOLD_FILES] },
  { k: '6', ts: at('10:40'), it: 3, who: 'codex', t: 'verdict', verdict: 'fix', effective: null, summary: STOP_SUMMARY, items: [...STOP_ITEMS] },
  { k: '7', ts: at('10:41'), it: 3, who: 'factory', t: 'state', from: 'awaiting_review', to: 'needs_human', code: 'gate_rounds', msg: GATE_ROUNDS_MESSAGE, stop_code: 'gate_rounds', stop_kind: 'decision' },
];
