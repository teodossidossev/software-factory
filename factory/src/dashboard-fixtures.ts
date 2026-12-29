// Read-only dashboard capture data and page readiness checks. Capture builds this module
// from the reviewed worktree and runs it in its own sandbox, without live factory state.
// The fixture builds the Workflow page's data from the package's workflows/classic.yaml.
// The fixture worker requires WEB_PAGES, SHARED, PAGES, fixtureReply and streamEvents.
/// <reference path="../web/types.d.ts" />
import { ANSWER_SAVED_AT, ANSWER_SAVED_MESSAGE, at, CAP_ASKED_AT, CAP_QUESTION, CAP_STREAM, COMMAND_FAILED_STOP, COMMAND_UNKNOWN_STOP, type CommandStop, commandStream, COMPLETED_STREAM, DAY, E2E_STREAM, GATE_ROUNDS_MESSAGE, heldStream, JUDGED_AT, JUDGED_MESSAGE, JUDGED_STREAM, latestFiles, letterFile, OWN_STEPS, ownResults, ownStepOf, QUESTION, QUESTION_STREAM, RUNNING_STEP_STREAM, SESSION_COST, STOP_STREAM, STREAM, TONE_JUDGED_AT } from './dashboard-fixture-streams.js';
import { ARCHIVED_RESULTS, archivedFile, RESULTS_FILE_PATH, RESULTS_PAGE } from './dashboard-fixture-archive.js';
import { PUSHED_CAUSES, PUSHED_EXPLANATION, STOPPED_CAUSES } from './dashboard-fixture-causes.js';
import { CHECKS } from './dashboard-fixture-checks.js';
import { FIXTURE_WORKSPACE, goalsAnswer, statsAnswer, watcherAnswer } from './dashboard-fixture-stats.js';
import { lastMessages, messageRuns, sentMessage, workflowFile, workflowFilePage, workflowView } from './dashboard-fixture-workflow.js';
import { DEFAULT_MR_FORM, shownTitle, titleRule, titleTypes } from './mr-form.js';
import { MAX_HEADER_CHARS } from './rules.js';
import { FACTORY_WORKSPACE } from './workspace-engine.js';

export { FIXTURE_WORKSPACE };
const WS = FIXTURE_WORKSPACE;

// Count visible matches with text or graphics. With value, require a nonempty input instead.
// min defaults to one. If text is given, every counted match must contain it.
export interface Readiness {
  selector: string;
  text?: string;
  min?: number;
  value?: true;
}

// A page is ready when any one of its checks passes.
export type PageReadiness = Readiness | readonly Readiness[];

const J = `#${WS}/SF-1`;
const S3 = `#${WS}/SF-3`;
const S5 = `#${WS}/SF-5`;
const S6 = `#${WS}/SF-6`;
const RUNNING_STEP_PAGE = `#${WS}/SF-17`;
const COMPLETED_PAGE = `#${WS}/SF-18`;
const COMMAND_STOP_PAGES = [`#${WS}/SF-19`, `#${WS}/SF-20`];
const QUESTION_PAGE = `#${WS}/SF-23`;
const JUDGED_PAGE = `#${WS}/SF-30`;
const CAP_PAGE = `#${WS}/SF-31`;
const ANSWER_SAVED_PAGE = `#${WS}/SF-43`;
const QUEUED_TICKET = 'SF-24';
// The pages of two workflows of the list: one that can be used, and one that names a missing skill.
const SYMPHONY_PAGE = `#workflows?ws=${WS}&id=symphony`;
const READ_GUIDE_PAGE = `#workflows?ws=${WS}&id=read-guide`;
// The page of one that starts from the workspace's default, whose values say where they come from.
const QUICK_CHECK_PAGE = `#workflows?ws=${WS}&id=quick-check`;
// The editor of the first one's file.
const SYMPHONY_EDIT_PAGE = `${SYMPHONY_PAGE}&mode=edit`;
// The setups of a new workflow.
const NEW_WORKFLOW_PAGE = `#workflows?ws=${WS}&mode=new`;
const IMPORT_WORKFLOW_PAGE = `#workflows?ws=${WS}&mode=import`;
const START_PAGES = [NEW_WORKFLOW_PAGE, IMPORT_WORKFLOW_PAGE];
const OWN_WORKFLOW_PAGES = [RUNNING_STEP_PAGE, COMPLETED_PAGE, `${COMPLETED_PAGE}/changes`, `${COMPLETED_PAGE}/mr`];
// A step of a job that Codex reads, in the settings of the second workspace.
const CODEX_STEP_PAGE = `#workflow/${FACTORY_WORKSPACE}:change_wording`;
// Its step that reads the Task before the Implementer begins.
const READER_PAGE = `#workflow/${FACTORY_WORKSPACE}:read_task`;
// The comparison at that step's rows, which the picture from its top does not reach.
const COMPARE_READER_PAGE = `${READER_PAGE}?view=compare`;
const E2E_BOARD = 'Cypress: 34 of 81 specs, about 34 min left';
const E2E_NOTE = 'Cypress: 34 of 81 specs, 23 min so far, about 34 min left (limit 75 min)';
const L = `#${FACTORY_WORKSPACE}/SF-6`;
const ARCHIVED_PAGE = `#archive/${FACTORY_WORKSPACE}/SF-6/${encodeURIComponent('2026-12-09T09:00:00.000Z')}/mr`;
// Use the same prepared commit in the ready job's push action and its screenshot check.
const BASE = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
// Capture uses this order, independent of the order of changed files.
export const PAGES: ReadonlyMap<string, PageReadiness> = new Map<string, PageReadiness>([
  // One selector asks for the judgement on the running step's card, the queued Task's fulfilled chip and
  // the card of the saved answer too, because any one check of a list is enough.
  ['#board', { selector: `#cols:has(.card[data-open="${WS}/SF-17"] .judgement):has(.grp-next .card[data-ticket="${WS}/${QUEUED_TICKET}"] .dchip.dep-completed):has(.card[data-open="${WS}/SF-43"]) .card[data-open="${WS}/SF-6"] .meta.progress`, text: E2E_BOARD }],
  // The search leaves a card in each group of Needs you and one with the coordinator, all in sight at once.
  ['#board?q=garden', { selector: '#cols:has(.grp-answer .card):has(.grp-decide .card):has(.grp-review .card):has(.grp-checkout .card):has(.grp-coordinator .card) #count-you', text: ' of ' }],
  // The shared link, the sections of both workspaces, "Make default" of a usable workflow and "Delete" of
  // both own ones stand beside the workflow with a problem.
  ['#workflows', { selector: `#workflows:has([data-wfl="shared"]):has([data-wfl="default ${WS} symphony"]):has([data-wfl="delete ${WS} symphony"]):has([data-wfl="delete ${WS} read-guide"]):has([data-wfl="settings ${WS} classic"]):has([data-wfl="settings ${FACTORY_WORKSPACE} classic"]) .wfl-row .nt-err`, text: 'names a skill that is not installed' }],
  ['#workflow', { selector: '[data-wfstep="plan_security"]' }],
  ['#workflow/implement', { selector: '.wf-inspector .fm:has([data-wf^="fm:steps.implement.effort="]) [data-wf="fm:steps.implement.effort:back"]' }],
  ['#workflow/plan:task_check', { selector: '.wf-inspector:has([data-wfact="plan_security"]) .fm:has([data-wf^="fm:planning.task_check.executor="]) [data-wf="fm:planning.task_check.executor:back"]' }],
  ['#workflow/_shared:implement', { selector: '.wf-inspector [data-wf="row:steps.implement.effort"] > p:last-child', text: 'Changes 1 of 2 workspaces' }],
  ['#workflow/codex_gate', { selector: '.wf-inspector .wf-dl dd', text: '**/*.proto · set for this workspace' }],
  ['#workflow/tell_team', { selector: '#workflow:has([data-wfrow="tell_boss"]):has([data-wfrow="tell_team"]) .wf-inspector:has(.wl-text ~ .wl-text) p:has(> a[href^="#archive/"])', text: 'sent', min: 2 }],
  [CODEX_STEP_PAGE, { selector: '#workflow:has([data-wfrow="change_wording"] .wp-tag.wp-a-codex) .wf-inspector .wf-purpose:has(> .wp-tag.wp-a-codex)', text: 'Codex reads the change' }],
  // The step is chosen on the rail, its details say what it reads and what a comment does, and its form
  // has the choice of that. "Add a step" stands right before Implement.
  [READER_PAGE, { selector: '#workflow:has([data-wfstep="read_task"][aria-pressed="true"]):has(.ws-add > [data-wf="step:add-before:implement"]):has(.ws-add + [data-wfrow="implement"]) .wf-inspector:has([data-wf^="fm:steps.read_task.findings="]) .wf-purpose', text: 'Claude reads the Task and the code by the skill codebase-design. A comment asking for a change stops the job before the first change.' }],
  ['#workflow?view=yaml', { selector: '#workflow:has(.wf-inspector [data-wf^="fm:steps.implement.effort="]):has(.wf-inspector [data-wf="fm:steps.implement.effort:back"]) .wy-layer li:last-child .ln', text: '50' }],
  ['#workflow?view=compare', { selector: `.cw tr[data-at="steps.implement.effort"]:has([data-wf^="cell:_shared:"]):has([data-wf^="cell:${WS}:"]) [data-wf^="cell:${FACTORY_WORKSPACE}:"]`, text: 'max' }],
  // The three columns are read, after which the rows keep their place, and the step has what it finds.
  [COMPARE_READER_PAGE, { selector: `.cw:has(tr[data-at="steps.implement.effort"] [data-wf^="cell:_shared:"]):has(tr[data-at="steps.implement.effort"] [data-wf^="cell:${WS}:"]) tr[data-at="steps.read_task.findings"] [data-wf^="cell:${FACTORY_WORKSPACE}:"]`, text: 'a comment asking for a change stops the job' }],
  [SYMPHONY_PAGE, { selector: '#workflow-file:has([data-wfstep="idea"][aria-pressed="true"]):has([data-wfstep="score"]) .wf-inspector .wf-stepid', text: 'Step ID idea' }],
  [READ_GUIDE_PAGE, { selector: '#workflow-file:has(.card2 .err-text) .wf-yaml li.hl', text: 'skills: [new-reader]' }],
  [QUICK_CHECK_PAGE, { selector: '#workflow-file:has([data-wfstep="implement"][aria-pressed="true"]) .wf-inspector .wf-dl dd', text: 'low · set in this file' }],
  [SYMPHONY_EDIT_PAGE, { selector: '#workflow-file:has(.wy-layer li[data-line="2"] .ln):has([data-wfe="check"]):has([data-wfe="save"]) .fm-bar .acts p', text: 'Running jobs keep the workflow they started with.' }],
  [NEW_WORKFLOW_PAGE, { selector: '#workflow-file form:has(#wfs-name):has(legend) .nt-choice', min: 4 }],
  [IMPORT_WORKFLOW_PAGE, { selector: '#workflow-file form:has(#wfs-name) [data-wfe="choose"]', text: 'Choose YAML file' }],
  ['#digest', [{ selector: '#digest .dg-waits .dg-wait-worklog [data-wl="digest-link"]', text: 'Approve' }, { selector: '.dg-brief .dg-sec' }]],
  // The three reads come apart, so one selector asks for the charts of the first beside both parts of the second and a row of the third.
  ['#stats', { selector: '#stats:has([data-chart="time"] svg):has(.st-warn):has(.wt-rows > li) .st-jobtable tbody tr', min: 2 }],
  ['#settings', { selector: `#settings [data-workspace="${WS}"] [data-ws-edit]` }],
  ['#settings/workspaces', { selector: `#set-workspaces [data-workspace="${WS}"] [data-ws-edit]` }],
  ['#settings/skills', { selector: '#set-skills .sk-use', text: WS, min: 2 }],
  // The three sorts of kinds, and the second workspace, which has none.
  ['#settings/checks', { selector: '#set-checks-body:has(.ck-sec + .ck-sec code) .ck-kind', min: 3 }],
  ['#settings/digest', { selector: '#set-digest #digest-at', value: true }],
  ['#settings/worklog', { selector: '#set-worklog #worklog-hours', value: true }],
  ['#worklog', { selector: '.wl-dayitem' }],
  [`#${WS}/SF-4/ticket`, { selector: '#tk-check p.muted', text: 'gpt-5.6-codex · 2 min' }],
  ['#new-ticket', { selector: '#new-ticket form:has(#ticket-workflows .nt-err) #new-ticket-checker', text: 'Claude' }],
  // Wait for both comment groups and the design rationales in the opened Review results.
  // Pending screenshot confirmation opens Review results automatically.
  [J, { selector: '#scrStream:has(#stream li.e):has(#last-review .findings ~ .findings) #review-results[open] [data-step="design_review"] .problem li.finding', text: 'src/greeting.ts', min: 2 }],
  [S3, { selector: '#round-causes[open] .wt:has(.wt-quote) p', text: 'Read by claude-sonnet-5-5 after round 2' }],
  [S5, { selector: '#stopblock:has(.sf-finding ~ .sf-finding ~ .sf-finding)', text: 'Claude and Codex' }],
  [S6, { selector: '#jhead .strip .step.current', text: E2E_NOTE }],
  // Either the approved commit label or the filled title satisfies this check.
  [`${J}/mr`, [{ selector: '#mrActions .approved-commit', text: BASE.slice(0, 12) }, { selector: '#mrTitle', value: true }]],
  [`${J}/changes`, { selector: '#dbody .r .c.add' }],
  [`#${WS}/SF-9`, { selector: '#stopblock', text: 'Agent sign-in required' }],
  [`#${WS}/SF-10`, { selector: '#stopblock', text: 'Workflow agent sandbox could not start' }],
  [`#${WS}/SF-15`, { selector: '#stopblock', text: 'Pinned skill unavailable' }],
  [`#${WS}/SF-16`, { selector: '#stopblock', text: 'Workflow hook failed' }],
  [RUNNING_STEP_PAGE, { selector: '#job:has(#stream [data-own-step="check_tone"] .findings > li:nth-child(2)) #job-own-steps [aria-current="step"]', text: 'Read feedback' }],
  // The files of its command are drawn after their reads, and the chart loads after that.
  [COMPLETED_PAGE, { selector: `#scrStream:has(#last-review[aria-label="Result"] .summary ~ .summary):has(#archive-button) #stream:has([data-own-step="read_greetings"]):has([data-own-step="compare_greetings"])${[
    'img[data-loaded]', 'audio', '[aria-label="Read text of letters.csv"]',
  ].map((file) => `:has([data-own-step="count_letters"] ${file})`).join('')} li.e`, text: 'Workflow completed' }],
  [`${COMPLETED_PAGE}/changes`, { selector: '#scrChanges .dempty', text: 'There are no published changes. Workflow step results appear in the Stream.' }],
  [`${COMPLETED_PAGE}/mr`, { selector: '#scrMr .mr-none', text: 'This workflow ended without one. Its results are in the Stream.' }],
  [COMMAND_STOP_PAGES[0]!, { selector: '#stopblock', text: 'Workflow command failed' }],
  [COMMAND_STOP_PAGES[1]!, { selector: '#stopblock', text: 'Workflow command has no result' }],
  [QUESTION_PAGE, { selector: '#stopblock', text: 'Shall we write it on the front page?' }],
  [JUDGED_PAGE, { selector: '#job:has(#retry-button):has(#stream [data-own-step="idea"] .findings > li:nth-child(2)) #stopblock', text: 'Idea asks for 2 changes' }],
  [CAP_PAGE, { selector: '#job:has(#msg:not([hidden])):has(#answer-yes-button.primary ~ #answer-no-button):has(#job-own-steps [aria-current="step"]) #stopblock', text: 'Is its result good enough to go on?' }],
  // The live stop stands with its way on and with the button that its sentence names.
  [ANSWER_SAVED_PAGE, { selector: '#job:has(#msg:not([hidden])):has(#review-button) #stopblock', text: 'Retry review goes on with the next step.' }],
  [`${L}/mr`, { selector: '#landingRail', text: 'Rebase on main' }],
  [ARCHIVED_PAGE, { selector: '#archived-mr:has(#landingRail) .mr-host:has(> details)', text: 'Tell team: sent' }],
  // The files of its session and of its command are drawn after their reads.
  [RESULTS_PAGE, { selector: `#archived-mr:has([data-own-step="read_greetings"] .findings):has([data-own-step="read_greetings"] [aria-label="Read text of greetings.md"])${[
    'img[data-loaded]', 'audio', '[aria-label="Read text of letters.csv"]',
  ].map((file) => `:has([data-own-step="count_letters"] ${file})`).join('')} [data-own-step="shorten"]`, text: 'Left out.' }],
  [`#${WS}/SF-11/mr`, { selector: '[data-preview="ready"] a', text: 'Open preview' }],
  [`#${WS}/SF-12/mr`, { selector: '[data-preview="ready"] .hint', text: 'Available on the factory machine' }],
  [`#${WS}/SF-13/mr`, { selector: '[data-preview="starting"] .hint', text: 'Starting preview…' }],
  [`#${WS}/SF-14/mr`, { selector: '[data-preview="unavailable"] .hint', text: 'The preview port is already in use.' }],
]);
const HELD_PAGES = [`#${WS}/SF-9`, `#${WS}/SF-10`, `#${WS}/SF-15`, `#${WS}/SF-16`];
const PREVIEW_PAGES = ['SF-11', 'SF-12', 'SF-13', 'SF-14'].map((ticket) => `#${WS}/${ticket}/mr`);
const SKILL_HOLD_PAGE = `#${WS}/SF-15`;

// Use SHARED for unmapped web files and every static file. All hashes must be in PAGES.
export const SHARED: readonly string[] = ['#board', '#workflow', '#stats', J, S5, S6, `${J}/changes`, `${J}/mr`, `${L}/mr`, ARCHIVED_PAGE];
const MR_PAGES = [`${J}/mr`, `${L}/mr`, ARCHIVED_PAGE];
export const WEB_PAGES: Readonly<Record<string, readonly string[]>> = {
  'board.ts': ['#board', '#board?q=garden'], 'board-cards.ts': ['#board', '#board?q=garden'], 'coordinator.ts': ['#board', '#board?q=garden'],
  // A change that deletes the script still asks for its pages.
  'home.ts': ['#board'],
  'workflows.ts': ['#workflows', ...START_PAGES, '#new-ticket'], 'workflow-default.ts': ['#workflows'], 'workflow-file.ts': [SYMPHONY_PAGE, READ_GUIDE_PAGE, QUICK_CHECK_PAGE, SYMPHONY_EDIT_PAGE, ...START_PAGES],
  'workflow-file-editor.ts': [SYMPHONY_EDIT_PAGE, ...START_PAGES], 'workflow-file-start.ts': START_PAGES,
  'workflow-view.ts': ['#workflow', '#workflow?view=compare', COMPARE_READER_PAGE, SYMPHONY_PAGE], 'workflow-compare.ts': ['#workflow?view=compare', COMPARE_READER_PAGE], 'workflow-graph.ts': ['#workflow'], 'workflow-planning.ts': ['#workflow', READER_PAGE, SYMPHONY_PAGE, `#${WS}/SF-4/ticket`], 'workflow-stops.ts': ['#workflow'], 'workflow-editor.ts': ['#workflow', '#workflow?view=yaml', SYMPHONY_EDIT_PAGE], 'workflow-yaml.ts': ['#workflow?view=yaml', READ_GUIDE_PAGE, SYMPHONY_EDIT_PAGE], 'workflow-step.ts': ['#workflow', READER_PAGE],
  'workflow-landing.ts': ['#workflow', '#workflow/tell_team'], 'workflow-details.ts': ['#workflow/implement', '#workflow/plan:task_check', '#workflow/tell_team', READER_PAGE, '#workflow?view=compare', COMPARE_READER_PAGE, SYMPHONY_PAGE], 'workflow-settings.ts': ['#workflow/implement', '#workflow/plan:task_check', '#workflow/_shared:implement', '#workflow/codex_gate', CODEX_STEP_PAGE, READER_PAGE, '#workflow?view=compare', COMPARE_READER_PAGE, SYMPHONY_PAGE, QUICK_CHECK_PAGE],
  'workflow-form.ts': ['#workflow/implement', '#workflow/plan:task_check', '#workflow/_shared:implement', READER_PAGE], 'stats-page.ts': ['#stats'], 'goals.ts': ['#stats'],
  'reports.ts': ['#digest', '#stats'], 'digest-brief.ts': ['#digest', '#settings/digest'], 'digest-cards.ts': ['#digest'],
  'setup.ts': ['#new-ticket', '#settings/workspaces', '#settings/digest'], 'planning-source.ts': ['#new-ticket', `#${WS}/SF-4/ticket`],
  'settings.ts': ['#settings/workspaces', '#settings/skills', '#settings/checks', '#settings/digest', '#settings/worklog'], 'skills.ts': ['#settings/skills'], 'checks.ts': ['#settings/checks'],
  'worklog.ts': ['#worklog', '#settings/worklog', '#digest'], 'worklog-day.ts': ['#worklog'],
  'ticket-page.ts': [`#${WS}/SF-4/ticket`], 'ticket-images.ts': [`#${WS}/SF-4/ticket`, '#new-ticket'], 'planner.ts': [`#${WS}/SF-4/ticket`],
  'composer.ts': [J, S5, ...MR_PAGES, RUNNING_STEP_PAGE, COMPLETED_PAGE, ...COMMAND_STOP_PAGES, QUESTION_PAGE, CAP_PAGE, ANSWER_SAVED_PAGE], 'last-review.ts': [J, COMPLETED_PAGE], 'stop-words.ts': [J, S5, '#board', ...HELD_PAGES, SKILL_HOLD_PAGE, ...COMMAND_STOP_PAGES, QUESTION_PAGE, JUDGED_PAGE, CAP_PAGE, ANSWER_SAVED_PAGE],
  'archived-results.ts': [RESULTS_PAGE], 'review-results.ts': [J, `${J}/mr`, RUNNING_STEP_PAGE, COMPLETED_PAGE, ...COMMAND_STOP_PAGES, RESULTS_PAGE], 'job-page.ts': [J, S5, S6, `${J}/changes`, ...MR_PAGES, ...OWN_WORKFLOW_PAGES], 'job-screens.ts': [J, S5, `${J}/changes`, ...MR_PAGES, ...HELD_PAGES, ...PREVIEW_PAGES, ...OWN_WORKFLOW_PAGES, ANSWER_SAVED_PAGE],
  'job-own-steps.ts': ['#board', RUNNING_STEP_PAGE, COMPLETED_PAGE, ...COMMAND_STOP_PAGES, JUDGED_PAGE, CAP_PAGE], 'step-files.ts': [COMPLETED_PAGE, RESULTS_PAGE],
  'job-rounds.ts': [J, S6, `${J}/mr`, `${J}/changes`, RUNNING_STEP_PAGE, COMPLETED_PAGE], 'test-entries.ts': [S6], 'workflow-confirmation.ts': [S5], 'round-causes.ts': [S3, S5], 'watcher.ts': ['#stats', S3], 'job-delivery.ts': [...MR_PAGES, ...PREVIEW_PAGES, `${COMPLETED_PAGE}/mr`, RESULTS_PAGE], 'landing-messages.ts': ['#workflow/tell_team', ARCHIVED_PAGE], 'routing.ts': SHARED,
  'push-approval.ts': [J, `${J}/mr`],
};

export const THEMES = ['light', 'dark'] as const;
export type Theme = (typeof THEMES)[number];
export const PAGE_TIMEOUT_MS = 10_000;

const MR_TITLE = 'feat(SF-1): Greet the whole world';
const MR_BODY = '## Summary\n\nThe greeting names the whole world.\n\n## Testing\n\n### Checks\n\n- Workspace tests passed.';
const TASK_TEXT = '---\nticket: SF-4\ntitle: Fixture planned ticket\nbase: main\n---\n\n# SF-4\n\nFixture task body: the planned ticket the capture opens.\n';

function jobRow(ticket: string, title: string, state: JobState, extra: Partial<JobRow> = {}): JobRow {
  return {
    workspace: WS, ticket, title, branch: `${ticket}-fixture`, base: 'main', continues: null, state, iteration: 1, updated_at: at('11:00'), created_at: at('09:00'),
    error: null, worktree: null, prepared_commit: null, fixes: 0, gate_fixes: 0, gate_tokens: 0, files: 1, mr: null, mr_host: { host: 'github', reason: null },
    paused: null, limit: null, task_changed: false, turn_limit: null, handover: null, handoff_skipped: null, claude_review: false, progress: null,
    stop_code: null, stop_kind: null, stop_group: null, actions: [], availability: {}, home_user_only: false, planner: { owner: 'claude_code', chat: null, discuss: null },
    cost_usd: 1.25, review: 'clean', now: null, tool_calls: 12, stop: null, last_review: null, ...extra,
  };
}

const READY = jobRow('SF-1', 'Greet the whole world', 'ready_for_human_review', {
  prepared_commit: BASE, actions: [{ action: 'approve', label: 'Approve', primary: true, danger: false }, { action: 'abort', label: 'Abort…', primary: false, danger: true }],
  availability: { approve: '', abort: '', say: '' },
});
const WORKING = jobRow('SF-2', 'Show the greeting on the start page', 'working', {
  review: null, now: { who: 'Implementer', what: 'Run the tests of the greeting, the start page and the footer, and list only the ones that fail with their first message', ts: at('11:05') },
  progress: { steps: [{ text: 'Code', done: false }, { text: 'Review', done: false }], phase: 'code', fix_round: 0, ready_from: at('11:40'), ready_to: at('12:10') },
});
const PUSHED = jobRow('SF-3', 'Say goodbye', 'pushed', {
  updated_at: at('16:00', '2026-12-09'), created_at: at('10:00', '2026-12-09'), iteration: 2, cost_usd: 4.5,
  mr: { host: 'github', number: 42, url: 'https://example.invalid/fixture/pull/42', state: 'merged', merge_commit: BASE, merged_at: at('16:00', '2026-12-09') },
});
const STOPPED = jobRow('SF-5', 'Hold the run queue while a landing updates', 'needs_human', {
  iteration: 3, claude_review: true, review: null, error: { code: 'gate_rounds', message: GATE_ROUNDS_MESSAGE }, stop_code: 'gate_rounds', stop_kind: 'decision', stop_group: 'gate',
  actions: [
    { action: 'accept', label: 'Accept and prepare MR', primary: true, danger: false }, { action: 'goon', label: 'Tell it to go on', primary: false, danger: false },
    { action: 'say', label: 'Send', primary: false, danger: false }, { action: 'abort', label: 'Abort…', primary: false, danger: true },
  ],
  availability: { accept: '', goon: '', say: '', settle: '', abort: '' },
});
const preparing = (ticket: string, title: string, now: { who: string; what: string }, extra: Partial<JobRow> = {}): JobRow => jobRow(ticket, title, 'preparing_mr', {
  review: 'clean', now: { ...now, ts: at('10:37') }, preparation_label: `${now.what.charAt(0).toUpperCase()}${now.what.slice(1)}`, ...extra,
});
const E2E_RUNNING = preparing('SF-6', 'Count the Cypress specs on the board', { who: 'Factory', what: 'running the end-to-end tests' }, { cypress_progress: E2E_BOARD });
const LANDING = jobRow('SF-6', 'The factory lands its own ready jobs', 'ready_for_human_review', {
  workspace: FACTORY_WORKSPACE, branch: 'SF-6-the-factory-lands-its-own-ready-jobs', prepared_commit: BASE, claude_review: true, landing: 'pending',
  availability: { abort: '', say: '' }, actions: [{ action: 'abort', label: 'Abort…', primary: false, danger: true }],
});
const E2E_FACTS: NonNullable<JobDetail['steps_facts']> = {
  gate_level: 'full', enabled: { claude_review: false, codex_gate: true, tests: true, e2e: true, mr_text: true }, active: ['e2e'], checks: { tests: 'passed', e2e: 'running' },
  mr_prompt: false, landing: { ownership: 'free', outcome: null }, cypress_progress: E2E_NOTE,
};
const SIGN_IN = 'Sign in to the agent on this machine, then tell it to go on.';
const SANDBOX_REQUEST = 'The workflow agent sandbox could not start. Waiting for a decision: sf decision list fixture SF-10';
const LOGIN_HOLD = jobRow('SF-9', 'Count the greetings', 'needs_human', {
  review: null, error: { code: 'workflow_auth_refresh_required', message: SIGN_IN }, stop_code: 'workflow_auth_refresh_required', stop_kind: 'error',
  actions: [{ action: 'goon', label: 'Tell it to go on', primary: true, danger: false }, { action: 'abort', label: 'Abort…', primary: false, danger: true }], availability: { goon: '', abort: '', say: '' },
});
const SANDBOX_HOLD = jobRow('SF-10', 'Translate the greeting', 'needs_human', {
  review: null, error: { code: 'decision_requested', message: SANDBOX_REQUEST }, stop_code: 'decision_requested', stop_kind: 'decision',
  actions: [{ action: 'abort', label: 'Abort…', primary: false, danger: true }], availability: { abort: '' },
});
const SKILL_MISSING = 'A skill pinned to this job is missing or corrupt. Restart with the current selection, or abort.';
const SKILL_HOLD = jobRow('SF-15', 'Pin the greeting skills', 'needs_human', {
  review: null, error: { code: 'skill_unavailable', message: SKILL_MISSING }, stop_code: 'skill_unavailable', stop_kind: 'error',
  actions: [{ action: 'restart', label: 'Restart…', primary: true, danger: false }, { action: 'abort', label: 'Abort…', primary: false, danger: true }], availability: { restart: '', abort: '' },
});
const HOOK_HOLD = jobRow('SF-16', 'Check the greeting', 'needs_human', {
  review: null, error: { code: 'hook_failed', message: 'A workflow hook failed.' }, stop_code: 'hook_failed', stop_kind: 'error',
  actions: [{ action: 'restart', label: 'Restart…', primary: true, danger: false }, { action: 'abort', label: 'Abort…', primary: false, danger: true }], availability: { restart: '', abort: '' },
});
const RUNNING_STEP = jobRow('SF-17', 'Collect what the readers said about the greeting', 'running_step', {
  iteration: 0, files: 0, review: null, cost_usd: 2 * SESSION_COST, early_step: true, ...ownStepOf('SF-17'), worktree: '/fixture/SF-17',
  now: { who: 'check_tone', what: 'asks for 2 changes', ts: TONE_JUDGED_AT },
  actions: [{ action: 'pause', label: 'Pause', primary: true, danger: false }, { action: 'abort', label: 'Abort…', primary: false, danger: true }],
  availability: { pause: '', abort: '', say: 'the workflow step is running.', goon: 'the workflow step is running.' },
});
// The last step of the workflow has the last word.
const COMPARED = COMPLETED_STREAM.flatMap((entry) => (entry.t === 'own_step' && entry.step === 'compare_greetings' ? [entry.summary] : []))[0]!;
const COMPLETED = jobRow('SF-18', 'Compare three ways to greet', 'completed', {
  // The reading by Codex has no dollars, so the job costs what the first step did.
  own_workflow: { result: COMPARED }, iteration: 0, files: 0, review: null, cost_usd: SESSION_COST, worktree: '/fixture/SF-18',
  completion_note: 'The worktree /fixture/SF-18 and the branch SF-18-fixture stay: the worktree has local files or changes.',
  actions: [{ action: 'archive', label: 'Archive', primary: false, danger: false }], availability: { archive: '' },
});
const commandStop = (ticket: string, title: string, { code, ended, message }: CommandStop, answers: JobRow['actions'] = []): JobRow => jobRow(ticket, title, 'needs_human', {
  iteration: 0, files: 0, review: null, cost_usd: 0, early_step: true, ...ownStepOf(ticket), worktree: `/fixture/${ticket}`, updated_at: ended, error: { code, message }, stop_code: code, stop_kind: 'error',
  actions: [{ action: 'retry', label: 'Retry', primary: true, danger: false }, ...answers, { action: 'abort', label: 'Abort…', primary: false, danger: true }],
  availability: { retry: '', ...Object.fromEntries(answers.map(({ action }) => [action, ''])), abort: '' },
});
const COMMAND_FAILED = commandStop('SF-19', 'Count the letters of each greeting', COMMAND_FAILED_STOP);
const COMMAND_UNKNOWN = commandStop('SF-20', 'Show the greetings on the test page', COMMAND_UNKNOWN_STOP, [
  { action: 'answer-yes', label: 'It passed', primary: false, danger: false }, { action: 'answer-no', label: 'It failed', primary: false, danger: false },
]);
const JUDGED = jobRow('SF-30', 'Write a tune for the opening', 'needs_human', {
  iteration: 0, files: 0, review: null, cost_usd: SESSION_COST, early_step: true, home_user_only: true, ...ownStepOf('SF-30'), worktree: '/fixture/SF-30', updated_at: JUDGED_AT,
  error: { code: 'own_step_failed', message: JUDGED_MESSAGE }, stop_code: 'own_step_failed', stop_kind: 'error',
  actions: [{ action: 'retry', label: 'Retry', primary: true, danger: false }, { action: 'abort', label: 'Abort…', primary: false, danger: true }], availability: { retry: '', abort: '' },
});
const ASKING = jobRow('SF-23', 'Choose the greeting for the front page', 'needs_human', {
  iteration: 0, files: 0, review: null, cost_usd: SESSION_COST, early_step: true, home_user_only: true, ...ownStepOf('SF-23'), worktree: '/fixture/SF-23', updated_at: at('11:00'),
  error: { code: 'workflow_question', message: QUESTION }, stop_code: 'workflow_question', stop_kind: 'decision',
  actions: [{ action: 'answer-yes', label: 'Yes', primary: true, danger: false }, { action: 'answer-no', label: 'No', primary: false, danger: false }, { action: 'abort', label: 'Abort…', primary: false, danger: true }],
  availability: { 'answer-yes': '', 'answer-no': '', abort: '' },
});
const AT_CAP = jobRow('SF-31', 'Write a waltz for the summer party', 'needs_human', {
  iteration: 0, files: 0, review: null, cost_usd: 0, early_step: true, home_user_only: true, ...ownStepOf('SF-31'), worktree: '/fixture/SF-31', updated_at: CAP_ASKED_AT,
  error: { code: 'workflow_edge_question', message: CAP_QUESTION }, stop_code: 'workflow_edge_question', stop_kind: 'decision',
  actions: [
    { action: 'answer-yes', label: 'Yes', primary: true, danger: false }, { action: 'answer-no', label: 'No', primary: false, danger: false },
    { action: 'restart', label: 'Restart…', primary: false, danger: false }, { action: 'abort', label: 'Abort…', primary: false, danger: true },
  ],
  availability: { 'answer-yes': '', 'answer-no': '', restart: '', abort: '' },
});
// It has waited the longest in its group of Needs you, so its card is in sight without scrolling.
const ANSWER_SAVED = jobRow('SF-43', 'Publish the greeting for the readers', 'needs_human', {
  review: null, updated_at: ANSWER_SAVED_AT, error: { code: 'review_failed', message: ANSWER_SAVED_MESSAGE }, stop_code: 'review_failed', stop_kind: 'error',
  actions: [{ action: 'review', label: 'Retry review', primary: true, danger: false }, { action: 'say', label: 'Send', primary: false, danger: false }, { action: 'abort', label: 'Abort…', primary: false, danger: true }],
  availability: { review: '', say: '', abort: '' },
});
// The remote preview omits the local port and URL.
const PREVIEW_OF = { created_at: at('09:00'), at: at('10:30'), saved: BASE };
const PREVIEW_CASES: ReadonlyArray<{ ticket: string; title: string; preview: NonNullable<JobDetail['preview']> }> = [
  { ticket: 'SF-11', title: 'Preview the greeting in the garden', preview: { ...PREVIEW_OF, status: 'ready', port: 4173, url: 'http://127.0.0.1:4173/' } },
  { ticket: 'SF-12', title: 'Preview the greeting from the phone', preview: { ...PREVIEW_OF, status: 'ready' } },
  { ticket: 'SF-13', title: 'Start the greeting preview', preview: { ...PREVIEW_OF, status: 'starting' } },
  { ticket: 'SF-14', title: 'Preview on a busy port', preview: { ...PREVIEW_OF, status: 'unavailable', reason: 'port_busy' } },
];
const PREVIEWS: Readonly<Record<string, NonNullable<JobDetail['preview']>>> = Object.fromEntries(PREVIEW_CASES.map(({ ticket, preview }) => [ticket, preview]));
const PREVIEW_READY: NonNullable<JobDetail['ready_to_test']> = {
  status: 'ready', run: at('09:00'), reason: null, tree: BASE, criteria: ['The greeting names the whole world.'], gaps: [], evidence: [],
};
const previewedJob = (row: JobRow): boolean => row.workspace === WS && Object.hasOwn(PREVIEWS, row.ticket);
// Disable MR polling here because it would POST mr-status to the read-only fixture server.
const PREVIEW_JOBS = PREVIEW_CASES.map(({ ticket, title }) => jobRow(ticket, title, 'handed_over', {
  prepared_commit: BASE, handover: { at: PREVIEW_OF.at }, mr_host: { host: 'github', reason: 'the fixture reads no Git host' },
}));
// The search for "garden" leaves one card in each group of Needs you, with the handed-over job and the
// waiting plan below, and one with the coordinator. In the software-factory workspace the coordinator takes a stop,
// but not one that only the user may decide.
const GARDEN_READY = jobRow('SF-25', 'Greet the visitors of the garden', 'ready_for_human_review', {
  prepared_commit: BASE, iteration: 2, cost_usd: 3.4, pending_review_comments: 2,
  actions: [{ action: 'approve', label: 'Approve', primary: true, danger: false }, { action: 'abort', label: 'Abort…', primary: false, danger: true }],
  availability: { approve: '', abort: '', say: '' },
});
const factoryStop = (ticket: string, title: string, extra: Partial<JobRow>): JobRow => jobRow(ticket, title, 'needs_human', {
  workspace: FACTORY_WORKSPACE, iteration: 3, review: null, stop_kind: 'decision',
  actions: [{ action: 'accept', label: 'Accept and prepare MR', primary: true, danger: false }, { action: 'say', label: 'Send', primary: false, danger: false }, { action: 'abort', label: 'Abort…', primary: false, danger: true }],
  availability: { accept: '', say: '', abort: '' }, ...extra,
});
const GARDEN_USER_STOP = factoryStop('SF-41', 'Test the garden gate', {
  home_user_only: true, error: { code: 'tests_failed', message: 'The tests still fail after 2 Tests Fix rounds.' }, stop_code: 'tests_failed', stop_group: 'tests',
});
const GARDEN_STOP = factoryStop('SF-42', 'Water the garden after each landing', {
  error: { code: 'gate_rounds', message: GATE_ROUNDS_MESSAGE }, stop_code: 'gate_rounds', stop_group: 'gate',
});
// The folded groups beside the completed job.
const FOLDED_JOBS = [
  jobRow('SF-26', 'Greet in the evening', 'paused', {
    paused: { from: 'working', step: null, at: at('10:20') }, actions: [{ action: 'resume', label: 'Resume', primary: true, danger: false }, { action: 'abort', label: 'Abort…', primary: false, danger: true }],
    availability: { resume: '', abort: '' },
  }),
  jobRow('SF-27', 'Greet by e-mail', 'failed', {
    error: { code: 'worktree_failed', message: 'The worktree could not be made.' }, actions: [{ action: 'restart', label: 'Restart…', primary: true, danger: false }, { action: 'archive', label: 'Archive', primary: false, danger: false }],
    availability: { restart: '', archive: '' },
  }),
  jobRow('SF-28', 'Greet the readers by name', 'pushed', {
    mr: { host: 'github', number: 43, url: 'https://example.invalid/fixture/pull/43', state: 'open' }, mr_host: { host: 'github', reason: 'the fixture reads no Git host' },
  }),
];
const JOBS: JobRow[] = [
  READY, GARDEN_READY, GARDEN_USER_STOP, GARDEN_STOP, ...FOLDED_JOBS, WORKING, PUSHED, STOPPED, E2E_RUNNING,
  preparing('SF-7', 'Rebase the greeting on main', { who: 'Factory', what: 'running the tests' }),
  preparing('SF-8', 'Describe the greeting change', { who: 'MR writer', what: 'writing the MR text' }),
  LOGIN_HOLD, SANDBOX_HOLD, SKILL_HOLD, HOOK_HOLD, RUNNING_STEP, COMPLETED, COMMAND_FAILED, COMMAND_UNKNOWN, ASKING, JUDGED, AT_CAP, ANSWER_SAVED, LANDING, ...PREVIEW_JOBS,
];
const HELD_STREAMS: Readonly<Record<string, StreamEntry[]>> = {
  ...Object.fromEntries([LOGIN_HOLD, SANDBOX_HOLD, SKILL_HOLD, HOOK_HOLD].map((row) => [row.ticket, heldStream(row)])), [ANSWER_SAVED.ticket]: heldStream(ANSWER_SAVED, ANSWER_SAVED_AT),
};
const OWN_STREAMS: ReadonlyMap<JobRow, StreamEntry[]> = new Map([
  [RUNNING_STEP, RUNNING_STEP_STREAM], [COMPLETED, COMPLETED_STREAM], [COMMAND_FAILED, commandStream(COMMAND_FAILED_STOP)], [COMMAND_UNKNOWN, commandStream(COMMAND_UNKNOWN_STOP)],
  [ASKING, QUESTION_STREAM], [JUDGED, JUDGED_STREAM], [AT_CAP, CAP_STREAM],
]);

const WORKSPACES: WorkspacesPayload = {
  workspaces: [{
    name: WS, path: '/fixture', liveJobs: 5, problem: null, handoff: null, color: 'teal', app: WS, description: 'The capture\'s fixture workspace.',
    derived_description: null, digest: { track: true, my_work: true }, planning_source: 'planner', planning_problem: null,
    jira_available: false, suggested_key: 'SF-5', auto_planner: true,
  }, {
    name: FACTORY_WORKSPACE, path: '/software-factory', liveJobs: 1, problem: null, handoff: null, color: 'blue', app: FACTORY_WORKSPACE, description: 'The factory itself.',
    derived_description: null, digest: { track: true, my_work: true }, planning_source: 'planner', planning_problem: null, auto_land: true,
    jira_available: false, suggested_key: 'SF-7',
  }],
  handoff_default: 'off',
  digest: { times: ['08:00'], weekdays_only: true, language: 'en' },
};

const PLANNED: TicketRow = {
  workspace: WS, ticket: 'SF-4', title: 'Fixture planned ticket', base: 'main', draft: false, owner: 'claude_code', planning_chat: null, job: null, lands_after: [],
  attachments: [], conversation: { message: 'Plan SF-4.', url: null },
  check: { state: 'ready', check_reason: null, stale: false, running: false, blockers: 0, majors: 0, start_note: null },
  queue_position: null, queue_error: null, queue_reason: null, queue_force: false, queue_retry: null, planner_waiting_since: null, queue_queued_at: null,
  workflow: null,
};

// Its plan waits for a person, and its last check is stale: the ticket's page shows both.
const NEEDS_YOU: TicketRow = {
  ...PLANNED, check: { state: 'not_ready', check_reason: null, stale: true, running: false, blockers: 0, majors: 1, start_note: 'stale' },
  queue_position: 2, queue_queued_at: at('10:55'), queue_reason: 'plan needs you: [major] Decision 1: a decision is missing: whether the greeting names the reader',
};

// The Task after the completed workflow: nothing it lands after is open, so it stands under Next.
const QUEUED: TicketRow = {
  ...PLANNED, ticket: QUEUED_TICKET, title: 'Use the greeting that compared best', lands_after: [{ workspace: WS, ticket: COMPLETED.ticket, state: 'completed' }],
  conversation: { message: `Plan ${QUEUED_TICKET}.`, url: null }, queue_position: 1, queue_queued_at: at('10:50'),
};

// It names an own workflow, so the question that deletes Symphony lists it.
const WAITING_PLAN: TicketRow = {
  ...PLANNED, ticket: 'SF-29', title: 'Plan a greeting for the garden', conversation: { message: 'Plan SF-29.', url: null }, check: null, planner_waiting_since: at('10:50'),
  workflow: 'symphony',
};

const TICKETS: TicketsPayload = {
  tickets: [NEEDS_YOU, QUEUED, WAITING_PLAN], archived: [], job_lands_after: [], chains: [],
  queue: { max_running: 3, running: 1, queued_total: 2, held: false, hold_reason: null, next: { workspace: WS, ticket: QUEUED.ticket }, on_limit: 'resume-then-queue', limit_hold: null, manual_hold: false },
};

const HEALTH: HealthCheck[] = [{ label: 'Runners', status: 'ok', detail: 'Every runner answers.', since: at('08:00') }];

// The status is of the moment of the reply: only a fresh one counts as connected.
const coordinator = (): CoordinatorState => ({
  status: { text: 'Fixture status: one ticket ready for review.', at: new Date().toISOString() },
  questions: [{ id: 'q1', text: 'Two greetings are ready. Shall they land together?', at: at('10:40') }],
  link: 'https://claude.ai/code/session_fixture', status_requested_at: null,
});

const ITERATION: IterationRow = {
  number: 1, files: [{ additions: 1, deletions: 1 }], review: { verdict: 'clean', summary: 'The change does what the Task asks.', items: [] },
  gate: { verdict: 'clean', summary: 'No findings.', items: [], model: null }, gate_override: null, simplify: null,
};

type ResultRow = NonNullable<JobDetail['review_results']>[number];
const METRICS: ResultRow['metrics'] = { seconds: 42, cost_usd: null, tokens: null, model: null, model_version: null, effort: null, role: 'only' };
const TESTS_ATTEMPT = '20261210T101000000Z-0a1b2c3d';
const SHOTS_ATTEMPT = '20261210T101500000Z-1a2b3c4d';
const E2E_ATTEMPT = '20261210T101200000Z-2a3b4c5d';
const RESULTS: ResultRow[] = [
  {
    schema_version: 1, step: 'tests', attempt: TESTS_ATTEMPT, iteration: 1, status: 'pass', reason: null, classic_reason: null, reused_from: null, omissions: [], findings: [], metrics: METRICS,
    evidence: [{ kind: 'log', path: `evidence/tests/${TESTS_ATTEMPT}/output.log`, note: "the command's combined stdout and stderr, redacted", producer: 'tests', created_at: at('10:11') }],
  },
  {
    schema_version: 1, step: 'e2e', attempt: E2E_ATTEMPT, iteration: 1, status: 'fail', reason: 'exited with 1', classic_reason: null, reused_from: null, omissions: [], findings: [], metrics: METRICS,
    evidence: [
      { kind: 'log', path: `evidence/e2e/${E2E_ATTEMPT}/output.log`, note: "the command's combined stdout and stderr, redacted", producer: 'e2e', created_at: at('10:13') },
      { kind: 'comparison', path: `evidence/e2e/${E2E_ATTEMPT}/baseline-comparison.txt`, note: 'comparison with the frozen delivery target', producer: 'e2e', created_at: at('10:13') },
    ],
  },
  {
    schema_version: 1, step: 'dashboard_screenshots', attempt: SHOTS_ATTEMPT, iteration: 1, status: 'pass', reason: null, classic_reason: null, reused_from: null, omissions: [], findings: [], metrics: METRICS,
    evidence: (['light', 'dark'] as const).map((theme, index) => ({ kind: 'screenshot' as const, path: `evidence/dashboard_screenshots/${SHOTS_ATTEMPT}/dashboard-${index + 1}.png`, note: `#board [${theme}]`, producer: 'dashboard_screenshots', created_at: at('10:16') })),
  },
];

const VISUAL_ATTEMPT = '20261210T101700000Z-2a3b4c5d';
const VISUAL_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const visualCase = (index: number, id: string, label: string, status: 'equal' | 'different' | 'failed') => ({
  index, id, label, status, side: status === 'failed' ? 'change' as const : null, reason: status === 'failed' ? 'capture_failed' as const : null,
  files: Object.fromEntries((status === 'failed' ? ['failure'] : status === 'equal' ? ['base', 'change'] : ['base', 'change', 'diff']).map((role) => [role, `evidence/visual/${VISUAL_ATTEMPT}/${role}-${index}.png`])),
});
const VISUAL_CASES = [visualCase(1, 'board', 'Board', 'different'), visualCase(2, 'job-page', 'Job page', 'different'), visualCase(3, 'goals', 'Goals', 'different'),
  visualCase(4, 'settings', 'Settings', 'equal'), visualCase(5, 'workflow', 'Workflow', 'failed')];
const VISUAL_RESULT: ResultRow = {
  schema_version: 1, step: 'visual', attempt: VISUAL_ATTEMPT, iteration: 1, status: 'needs_human', reason: 'Visual capture is incomplete.', classic_reason: null, reused_from: null, omissions: [], findings: [], metrics: METRICS,
  evidence: VISUAL_CASES.flatMap((entry) => Object.entries(entry.files).map(([role, path]) => ({ kind: 'screenshot' as const, path, note: role, producer: 'visual', created_at: at('10:17') }))),
  visual: { target_commit: BASE, change_tree: BASE, profile_sha256: 'c'.repeat(64), cases: VISUAL_CASES },
};
const DESIGN_RESULT: ResultRow = {
  schema_version: 1, step: 'design_review', attempt: '20261210T101600000Z-3a4b5c6d', iteration: 1, status: 'findings', reason: null, classic_reason: null, reused_from: null, omissions: [], evidence: [],
  metrics: { ...METRICS, role: 'advisory' },
  findings: [
    { severity: 'major', path: 'src/greeting.ts', line: null, source: 'claude', text: '[redesign_from_first_principles] The greeting in src/greeting.ts still branches on the old locale flag beside the new one, and the Report gives no reason to keep both.' },
    { severity: 'advice', path: 'src/greeting.ts', line: null, source: 'claude', text: '[build_the_lever] The change edits one line of src/greeting.ts by hand; the Report says why it is one-off, and that is sufficient.' },
  ],
};
const VISUAL_CONFIRMATION: NonNullable<JobDetail['visual_confirmation']> = { sha256: VISUAL_SHA256, confirmed: null };
const VISUAL_JUDGEMENT: NonNullable<JobDetail['visual_judgement']> = {
  sha256: VISUAL_SHA256, verdicts: {
    board: { kind: 'expected', criterion: 'V1', text: '[visual] The board greets the whole world in one line.' },
    'job-page': { kind: 'unexpected', reason: 'The header lost its bottom border and the title moved down.' },
  },
};

const LAST_REVIEW: LastReviewView = {
  iteration: 1, summary: 'Two small things before you push.', sent: 0, dismissed: 0, error: null, timed_out: false, ended_at: at('10:18'),
  comments: [
    { id: 'C1', path: 'src/greeting.ts', line: 2, text: 'Fixture last review comment: name the constant for whom it greets.', kind: 'change' },
    { id: 'C2', path: 'src/greeting.ts', line: 2, text: 'Should the greeting end with an exclamation mark?', kind: 'question' },
  ],
};

const QUEUE_HOLD = 'src/queue-hold.ts';
const STOP_ITEMS: ReviewItem[] = [
  { severity: 'major', path: QUEUE_HOLD, problem: 'A finish that stops between writing the record and releasing the hold leaves the run queue held.', expected: 'Release the hold before the record says finished, so a replay always ends with the release.' },
];
const STOPPED_ITERATION: IterationRow = {
  number: 3, files: [{ additions: 40, deletions: 12 }], review: { verdict: 'clean', summary: 'The change does what the Task asks.', items: [] },
  gate: { verdict: 'fix', summary: 'Two findings remain.', items: STOP_ITEMS, model: null }, gate_override: null, simplify: null,
};
const STOP_LEDGER: LedgerEntry[] = [{
  id: 'R4', iteration: 2, severity: 'major', path: QUEUE_HOLD, reviewer: 'codex', status: 'open', response: '', evidence: '', dispute: null, settled: null,
  problem: 'After a restart a failed smoke check releases the landing\'s hold before taking the failure hold, so a queued job can start in the gap.',
  expected: 'Replace the landing\'s hold with the failure hold in one step under the queue lock.',
}];
const STOP_FINDINGS: StopFindings = {
  stop_id: '5f0c2d9e8a7b6c5d4e3f2a1b', offer_id: '9e8d7c6b5a4f3e2d1c0b9a8f', accept_unapplied: 1, earlier_fixes: false, saved_fix: false,
  findings: [
    { id: 'R4', severity: 'major', path: QUEUE_HOLD, problem: STOP_LEDGER[0]!.problem, expected: STOP_LEDGER[0]!.expected, reviewers: ['codex'], question: null, dispute: null, initially_ticked: true },
    { id: 'F3c1a7b9d2e4f', ...STOP_ITEMS[0]!, reviewers: ['claude', 'codex'], question: null, dispute: null, initially_ticked: true },
    { id: 'F8b2e6d4a0c1f', severity: 'nit', path: 'test/queue-hold.test.ts', problem: 'The test is named "releases the hold" but checks that the hold stays.', expected: 'Name the test for what it checks.', reviewers: ['claude'], question: null, dispute: null, initially_ticked: false },
  ],
};

const MANUAL_DELIVERY: DeliveryView = {
  auto_land: false, update_pending: false, mode: 'manual', reason: null, test_passed_at: at('10:11'), conflict_files: [], steps: [],
  evidence: { tests: 'passed', e2e: 'not_required' },
};
const LANDING_CONFLICTS = ['factory/src/execution/auto-land.ts', 'factory/web/job-screens.ts'];
const LANDING_STEP = (label: string, state: LandingStep['state'], detail: string | null = null): LandingStep => ({ label, state, detail });
const LANDING_DELIVERY: DeliveryView = {
  auto_land: true, update_pending: false, mode: 'automatic', reason: null, test_passed_at: at('16:35', '2026-12-09'), conflict_files: LANDING_CONFLICTS,
  evidence: { tests: 'passed', e2e: 'not_required' },
  steps: [
    LANDING_STEP('Tests passed', 'done'), LANDING_STEP('The merge request text is written', 'done'),
    LANDING_STEP('Rebase on main', 'current', `main moved on while the job ran. The rebase stopped with conflicts in ${LANDING_CONFLICTS.length} files; the agent resolves them in the stream.`),
    LANDING_STEP('Push the branch and open the merge request', 'waiting'), LANDING_STEP('Merge when the checks pass', 'waiting'),
    LANDING_STEP('Archive the job and its Task', 'waiting'),
  ],
};
const ARCHIVED_RUN = at('09:00', '2026-12-09');
const ARCHIVED_DELIVERY: DeliveryView = {
  ...LANDING_DELIVERY, conflict_files: [],
  steps: [
    LANDING_STEP('Tests passed', 'done'), LANDING_STEP('The merge request text is written', 'done'), LANDING_STEP('Rebase on main', 'done'),
    LANDING_STEP('Push the branch and open the merge request', 'done'), LANDING_STEP('Merge when the checks pass', 'done'),
    LANDING_STEP('Archive the job and its Task', 'done'), LANDING_STEP('Factory updated', 'done', 'Pull, build, restart and the smoke test.'),
  ],
};
const LANDING_TITLE = 'feat(SF-6): land the factory\'s own ready jobs from sf serve';
const LANDING_BODY = '## What\n\n`sf serve` lands the ready jobs of the `software-factory` workspace on its own.\n\n## Why\n\nEvery ready factory job waited for someone to push and merge it by hand.\n\n## Testing\n\n### Checks\n\n- Workspace tests passed.';
const ARCHIVED_MR: ArchivedMrView = {
  workspace: FACTORY_WORKSPACE, ticket: LANDING.ticket, created_at: ARCHIVED_RUN, branch: LANDING.branch, base: 'main', notes: '', text: `${LANDING_TITLE}\n\n${LANDING_BODY}\n`,
  mr: { host: 'github', number: 405, url: 'https://example.invalid/software-factory/pull/405', state: 'merged', merge_commit: BASE, merged_at: at('11:00', '2026-12-09') },
  delivery: ARCHIVED_DELIVERY, messages: [sentMessage(LANDING.ticket, 'The factory lands its own ready jobs', 'https://example.invalid/software-factory/pull/405', at('11:01', '2026-12-09'))],
};
const MESSAGE_RUNS = messageRuns(WS, ARCHIVED_MR);
const ARCHIVED_RUNS = [ARCHIVED_MR, ...MESSAGE_RUNS, ARCHIVED_RESULTS];
const LANDINGS: LandingRow[] = [{ workspace: FACTORY_WORKSPACE, ticket: LANDING.ticket, title: 'The factory lands its own ready jobs', created_at: ARCHIVED_RUN, merged_at: at('11:00', '2026-12-09'), landing: null, archived_run: true }];

// Match both workspace and ticket because the e2e and landing jobs share a ticket key.
function detail(row: JobRow): JobDetail {
  const is = (other: JobRow): boolean => row.workspace === other.workspace && row.ticket === other.ticket;
  const ready = is(READY);
  const stopped = is(STOPPED);
  const e2e = is(E2E_RUNNING);
  const landing = is(LANDING);
  const previewed = previewedJob(row);
  const steps = OWN_STREAMS.get(row);
  return {
    // Every workflow without an Implementer has its mark in the detail, also before it has a result.
    job: steps === undefined ? row : { own_workflow: { result: null }, ...row }, iterations: ready || landing ? [ITERATION] : stopped ? [STOPPED_ITERATION] : [], mr: ready || landing || previewed,
    mr_title: ready || previewed ? MR_TITLE : landing ? LANDING_TITLE : null, confirm_actions: [],
    ledger: stopped ? STOP_LEDGER : [], settle_ids: [], stop_findings: stopped ? STOP_FINDINGS : null, explanation: null, last_review: ready ? LAST_REVIEW : null,
    ...(ready ? { review_results: [...RESULTS, VISUAL_RESULT, DESIGN_RESULT], visual_confirmation: VISUAL_CONFIRMATION, visual_judgement: VISUAL_JUDGEMENT } : {}), ...(steps === undefined ? {} : { review_results: ownResults(steps), own_steps: OWN_STEPS[row.ticket]!, ...latestFiles(steps) }), ...(e2e ? { steps_facts: E2E_FACTS } : {}), delivery: landing ? LANDING_DELIVERY : MANUAL_DELIVERY,
    ...(previewed ? { ready_to_test: PREVIEW_READY, preview: PREVIEWS[row.ticket]! } : {}), workflow_confirmation: stopped ? STOP_CONFIRMATION : null,
    ...(stopped ? { round_causes: STOPPED_CAUSES } : {}), ...(is(PUSHED) ? { round_causes: PUSHED_CAUSES, watcher: PUSHED_EXPLANATION } : {}),
  };
}

const BATCH_ID = 'b'.repeat(64);
const STOP_CONFIRMATION: WorkflowConfirmationView = {
  batches: [{
    selector: `${WS}/SF-5@${BATCH_ID}`, kind: 'ordinary', disposition: 'pending', receipt: null,
    proposals: [
      { request_id: '1'.repeat(64), head: null, action: 'settle_findings', handler: 'settle_findings', reason: 'R2 is a verified major: the Implementer must fix it.', payload: [{ id: 'R2', choice: 'must_fix' }] },
      { request_id: '2'.repeat(64), head: null, action: 'skip', handler: 'skip', reason: 'The suggestions are style only.', payload: null },
    ],
  }],
  manual_follow_up: [],
};

const titleOf = (ticket: string): MrView['rules']['title'] => {
  const { source, flags } = titleRule(DEFAULT_MR_FORM.title, ticket);
  return { source, flags, shown: shownTitle(DEFAULT_MR_FORM.title, ticket) };
};
const MR_VIEW: MrView = {
  title: MR_TITLE, body: MR_BODY, factory: { title: MR_TITLE, body: MR_BODY }, edited: false, factory_new_at: null, branch: READY.branch, base: 'main',
  branch_editable: true, branch_reason: null, base_editable: true, base_reason: null, problems: [], pushed: false, pushed_at: null, editable: true, readonly_reason: null,
  target: { host: 'github', repository: 'fixture/fixture' },
  rules: {
    title: titleOf(READY.ticket), commit_types: titleTypes(DEFAULT_MR_FORM.title), max_header_chars: MAX_HEADER_CHARS,
    required_headings: ['## Summary', '## Testing'], exact_headings: false, manual_claim: { source: '^$', flags: '' },
  },
  commit: { title: MR_TITLE, body: MR_BODY }, commit_differs: false, push_commit: BASE, notes: '',
};
const LANDING_MR_VIEW: MrView = {
  ...MR_VIEW, title: LANDING_TITLE, body: LANDING_BODY, factory: { title: LANDING_TITLE, body: LANDING_BODY }, branch: LANDING.branch, branch_editable: false,
  branch_reason: 'The factory lands this job.', base_editable: false, base_reason: 'The factory lands this job.', editable: false, readonly_reason: 'The factory lands this job on its own.',
  target: { host: 'github', repository: 'fixture/software-factory' }, rules: { ...MR_VIEW.rules, title: titleOf(LANDING.ticket) }, commit: { title: LANDING_TITLE, body: LANDING_BODY },
};

const CHANGES_INDEX: ChangesIndex = { base: { ref: 'main', commit: BASE }, iterations: [{ n: 1, base_commit: BASE }] };
const EMPTY_CHANGES: ChangesIndex = { base: { ref: 'main', commit: null }, iterations: [] };
const CHANGES_LIST: ChangesList = { files: [{ path: 'src/greeting.ts', status: 'modified', additions: 1, deletions: 1, binary: false, unavailable: false }], more: false };
const FILE_BEFORE: FileVersion = { kind: 'text', text: '// The greeting.\nexport const greeting = "hello";\n' };
const FILE_AFTER: FileVersion = { kind: 'text', text: '// The greeting.\nexport const greeting = "hello, whole world";\n' };

const TICKET_PAGE: TicketPage = {
  ticket: NEEDS_YOU, task: { text: TASK_TEXT, sha256: 'f'.repeat(64), mtime: at('08:00'), jira_source: null }, check_automatic: true,
  plan: { starts_from: 'main', files: [{ path: 'src/greeting.ts', sensitive: false }], scoped: true, waits_for: [], size: 'small', kind: 'change', points: 2 },
  check: { check: { status: 'checked', output: { paraphrase: 'The planned ticket of the fixture.', files: [{ path: 'src/greeting.ts', action: 'modify' }], verdict: 'not_ready',
    findings: [{ kind: 'decision', severity: 'major', where: 'Decision 1', problem: 'The plan does not say whether the greeting names the reader.', expected: 'A decision on the name in the greeting.' }] }, error: null, model: null, cost_usd: 0.4, ended_at: at('08:30'),
    own_steps: [{ id: 'plan_security', findings: 'fix', output: { summary: 'Read the plan and the greeting it changes.', findings: [] } }] }, stale: true, running: false, check_reason: null,
    step_lines: [{ text: 'Plan security (Codex) read this plan and found nothing. Read the plan and the greeting it changes. 48200 tokens.', failed: false, run: { model: 'gpt-5.6-codex', cost_usd: null, ms: 125_000 } }] },
  check_rounds: 1, check_usd: 0.4, check_usd_complete: true, check_round_list: [{ ended_at: at('08:30'), mode: 'full', verdict: 'not_ready', cost_usd: 0.4 }],
  history: [{ ts: at('08:30'), kind: 'checked', by: 'factory', text: 'Checked: not ready' }, { ts: at('08:00'), kind: 'created', by: 'context_owner', text: 'Task file written.' }], plan_approved_at: null, planner_session: null, prototypes: [],
};

const en = (text: string): { text: string; en: string } => ({ text, en: text });
const theme = (topic: string, text: string, tickets: string[]): DigestItem => ({ topic: en(topic), text: en(text), tickets });
const colleague = (n: number, time: string, day: string, subject: string): DigestLanded => ({
  sha: `c0ffee${n}0`, full_sha: `c0ffee${n}0${'0'.repeat(30)}`, author: 'Colleague', mine: false, date: at(time, day), subject, ticket: `SF-${30 + n}`, dirs: ['src'], stat: '2 files, +10 −2',
});
const progress = (ticket: string, title: string, state: JobState, since: string, workspace = WS): DigestInProgress => ({ workspace, app: workspace, ticket, title, state, stop_code: null, iteration: 2, since });
const DIGEST: DigestRecord = {
  id: '20261210T120000Z', started_at: at('12:00'), ended_at: at('12:02'), period: { from: at('08:00', '2026-12-09'), to: at('12:00') }, language: 'en',
  daily_days: { yesterday: { from: at('00:00', '2026-12-09'), to: at('00:00') }, today: { from: at('00:00'), to: at('12:00') } },
  workspaces: [{
    name: WS, app: WS, track: true, fetch: { message: null, notes: [] }, error: null,
    git: {
      main: 'main', notes: [], branches: [],
      landed: [
        { sha: BASE.slice(0, 8), full_sha: BASE, author: 'Fixture', mine: true, date: at('16:00', '2026-12-09'), subject: 'feat(SF-3): Say goodbye', ticket: 'SF-3', dirs: ['src'], stat: '1 file, +3 −1' },
        colleague(1, '07:30', DAY, 'feat(SF-31): Reuse the form components'), colleague(2, '06:10', DAY, 'fix(SF-32): Open a project without an error'),
        colleague(3, '18:20', '2026-12-09', 'fix(SF-33): Follow the chosen language'), colleague(4, '15:00', '2026-12-09', 'feat(SF-34): Report slow queries'),
        colleague(5, '11:45', '2026-12-09', 'feat(SF-35): Configure the query limits'),
      ],
    },
  }],
  daily_sources: [
    { app: WS, workspaces: [WS], commits: [{ sha: BASE.slice(0, 8), ref: 'main', date: at('16:00', '2026-12-09'), subject: 'feat(SF-3): Say goodbye', workspace: WS }],
      jobs: [{ workspace: WS, ticket: 'SF-18', title: 'Compare three ways to greet', state: 'completed', at: COMPLETED.updated_at }] },
    { app: FACTORY_WORKSPACE, workspaces: [FACTORY_WORKSPACE], commits: [], jobs: [{ workspace: FACTORY_WORKSPACE, ticket: 'SF-6', title: 'Land after a test pass', state: 'merged', at: at('07:10') }] },
  ],
  output: {
    repos: [{
      name: WS, headline: en('A colleague made the form components reusable and fixed opening a project.'), merged: [{ sha: 'c0ffee10', problem: en('The form components can be reused.') }], branches: [],
      impact_on_me: [en('SF-2 needs the latest changes: SF-3 changed the same files, so a conflict is likely.')],
    }],
    cross_repo: [],
    dailies: [
      {
        app: WS, workspaces: [WS], yesterday: [theme('Goodbye', 'the fixture can say goodbye.', ['SF-3'])], today_done: [],
        problems: [en('SF-2 touches the same files as SF-3, so a conflict is likely.')], plan: [], next: [en('Update SF-2 with the latest changes and settle the conflict.')],
      },
      {
        app: FACTORY_WORKSPACE, workspaces: [FACTORY_WORKSPACE],
        yesterday: [
          theme('The new workflow engine', 'the base is ready, with results, evidence, checks and an editor.', Array.from({ length: 20 }, (_, index) => `SF-${100 + index}`)),
          theme('The Goals page', 'it shows time, cost, questions and approvals.', ['SF-90', 'SF-91']),
        ],
        today_done: [theme('Automatic landing', 'a test pass on the prepared change is accepted.', ['SF-6'])],
        problems: [], plan: [], next: [en('SF-1, the greeting: review it and get it ready.')],
      },
    ],
  },
  cost_usd: 0.12, error: null, notes: [],
  in_progress: [
    progress('SF-11', 'The job page shows the job round by round', 'handed_over', at('08:00', '2026-12-04')),
    progress('SF-12', 'Add the workflow arbiter', 'handed_over', at('07:00'), FACTORY_WORKSPACE),
    progress('SF-14', 'A command\'s effects survive a crash', 'working', at('07:40'), FACTORY_WORKSPACE),
    progress('SF-15', 'An older idea', 'paused', at('09:00', '2026-11-20')),
    progress('SF-16', 'Another older idea', 'paused', at('09:00', '2026-11-25')),
  ],
};
const DIGESTS: DigestList = { running: false, digests: [{ id: DIGEST.id, trigger: 'manual', ended_at: DIGEST.ended_at }] };

const usedAt = (...places: SkillPlace[]): SkillUse[] => [{ places, workspaces: [WS], all: false }];
const jobPlace = (step: string): SkillPlace => ({ step, label: null, agent: null });
const SKILLS: SkillsPayload = {
  skills: [
    { name: 'fixture-skill', source: null, updated: at('08:00'), description: 'The capture\'s fixture skill.', used_by: usedAt({ step: 'plan:task_check', label: 'Plan check', agent: 'codex' }, jobPlace('codex_gate')) },
    { name: 'tdd', source: 'fixture/skills', updated: at('08:00'), description: 'Build features or fix bugs test-first.', used_by: usedAt(jobPlace('implement'), jobPlace('fix'), jobPlace('mr_text')) },
    { name: 'writing-for-agents', source: 'fixture/skills', updated: null, description: 'Write documents for agents.', used_by: [] },
  ],
  missing: [{ name: 'prototype', used_by: usedAt({ step: 'plan:planner_session', label: 'Planner session', agent: null }) }],
  unread: [FACTORY_WORKSPACE],
  coordinator: { workspace: FACTORY_WORKSPACE, skills: { 'fixture-skill': 'on', tdd: 'name-only', 'writing-for-agents': 'off' } },
};
const SKILL_TEXT: SkillText ={ name: 'fixture-skill', text: '# Fixture skill\n\nWhat the fixture skill says.\n', truncated: false };

const WORKLOG_DAY_SUMMARY: WorklogDaySummary = { date: '2026-12-09', state: 'pending', total_minutes: 480, rows: 2, dismiss_reason: null, failure_reason: null };
const WORKLOG: WorklogList = {
  settings: { on: true, command: 'propose.sh', command_default: true, day_minutes: 480, site: null, hook: null, jira_account_id: null, command_ok: true, command_problem: null },
  open: [WORKLOG_DAY_SUMMARY], history: [], running: null,
};
const WORKLOG_DAY: WorklogDay = {
  date: '2026-12-09', state: 'pending', proposal: { meetings: [{ start: at('10:00', '2026-12-09'), end: at('10:30', '2026-12-09'), title: 'Stand-up', issue: 'FIX-2', status: 'not_logged' }], note: null },
  rows: [
    { id: 'r1', issue: 'FIX-1', minutes: 450, comment: 'Fixture work.', kind: 'task', jira: null, deleted: false, action: 'add', start: null },
    { id: 'r2', issue: 'FIX-2', minutes: 30, comment: 'Stand-up.', kind: 'meeting', jira: null, deleted: false, action: 'add', start: at('10:00', '2026-12-09') },
  ],
  left_out: [], dismiss_reason: null, failure: null, corrections: [], total_minutes: 480,
};

// The workflows of both workspaces, for the list and for New ticket.
const CLASSIC_ROW: WorkflowListRow = { id: 'classic', description: 'Implement, Review round, Prepare merge request', code: true, default: true, problem: null, source: 'template', changed_at: null, exportable: false, follows_shared: true, follows_default: false };
const WORKFLOW_ROWS: Readonly<Record<string, WorkflowListRow[]>> = {
  [WS]: [
    CLASSIC_ROW,
    { id: 'symphony', description: 'Idea, Like it, Score', code: false, default: false, problem: null, source: 'own', changed_at: at('09:20', '2026-12-04'), exportable: true, follows_shared: false, follows_default: false },
    { id: 'read-guide', description: 'Read guide', code: false, default: false, problem: 'This workflow names a skill that is not installed.', source: 'own', changed_at: at('10:05', '2026-12-08'), exportable: true, follows_shared: false, follows_default: false },
    { id: 'quick-check', description: 'Changes the code: an Implementer writes it, the reviews and the tests check it, and it is merged.', code: true, default: false, problem: null, source: 'own', changed_at: at('11:40', '2026-12-09'), exportable: true, follows_shared: false, follows_default: true },
  ],
  [FACTORY_WORKSPACE]: [CLASSIC_ROW],
};

function workflowRead(workspace: string, id: string): WorkflowFileAnswer | undefined {
  const row = Object.hasOwn(WORKFLOW_ROWS, workspace) ? WORKFLOW_ROWS[workspace]!.find((each) => each.id === id) : undefined;
  return row === undefined ? undefined : row.default ? { default: true } : workflowFilePage(workspace, Object.keys(WORKFLOW_ROWS), row);
}

export interface FixtureEvent {
  event: string;
  data: unknown;
}

export function streamEvents(job: string | null): FixtureEvent[] {
  const events: FixtureEvent[] = [
    { event: 'health', data: HEALTH }, { event: 'coordinator', data: {} }, { event: 'jobs', data: { jobs: JOBS, landings: LANDINGS, remote: false } satisfies JobsPayload },
    { event: 'workspaces', data: WORKSPACES }, { event: 'tickets', data: TICKETS },
  ];
  const row = JOBS.find((each) => `${each.workspace}/${each.ticket}` === job);
  return row === undefined ? events : [...events, { event: 'job', data: detail(row) }];
}

// The Stream takes its round summaries from the Done sections of these reports.
const REPORTS: Readonly<Record<string, string>> = {
  [`/api/jobs/${WS}/${READY.ticket}/iterations/1/report`]: '# Report: SF-1, iteration 1\n\n## Done\n\n- **Greeting:** `greeting()` names the whole world.\n- The page shows it in two places:\n  - the header of each screen\n- The old text is gone.\n\n## Checks\n\nnpm test: pass\n',
  [`/api/jobs/${WS}/${E2E_RUNNING.ticket}/iterations/1/report`]: '# Report: SF-6, iteration 1\n\n## Done\n\n- **Progress:** the card counts the specs with `specsDone()`.\n- The note shows in two places:\n  - the card on the board\n- The old text is gone.\n\n## Checks\n\nnpm test: pass\n',
  [`/api/jobs/${WS}/${STOPPED.ticket}/iterations/3/report`]: '# Report: SF-5, iteration 3\n\n## Done\n\nThe landing holds the run queue while it updates.\n\n## Checks\n\nnpm test: pass\n',
};

export type FixtureReply = { kind: 'json'; body: unknown } | { kind: 'text'; body: string; contentType: string };
export const json = (body: unknown): FixtureReply => ({ kind: 'json', body });
export const text = (body: string, contentType: string): FixtureReply => ({ kind: 'text', body, contentType });

// path excludes the query. Undefined makes the fixture server return 404.
export function fixtureReply(path: string, query: URLSearchParams): FixtureReply | undefined {
  if ([`/api/jobs/${WS}/${COMPLETED.ticket}/step-file`, RESULTS_FILE_PATH].includes(path)) {
    const file = path === RESULTS_FILE_PATH ? archivedFile(query) : query.get('run') === COMPLETED.created_at ? letterFile(query) : undefined;
    return file === undefined ? undefined : 'info' in file ? json(file.info) : text(...file.preview);
  }
  const found = jsonReply(path, query);
  return Object.hasOwn(REPORTS, path) ? text(REPORTS[path]!, 'text/markdown; charset=utf-8') : found === undefined ? undefined : json(found);
}

function jsonReply(path: string, query: URLSearchParams): unknown {
  if (path.endsWith('/archived-mr')) {
    return ARCHIVED_RUNS.find(({ workspace, ticket, created_at }) => path === `/api/jobs/${workspace}/${ticket}/archived-mr` && created_at === query.get('run'));
  }
  const job = /^\/api\/jobs\/([^/]+)\/([^/]+)(?:\/(stream|changes|file|mr-view))?$/u.exec(path);
  if (job !== null) {
    const row = JOBS.find((each) => each.workspace === decodeURIComponent(job[1]!) && each.ticket === decodeURIComponent(job[2]!));
    if (row === undefined) {
      return undefined;
    }
    const ready = row.ticket === READY.ticket;
    const stream = ready ? STREAM : row.ticket === STOPPED.ticket ? STOP_STREAM : row === E2E_RUNNING ? E2E_STREAM
      : OWN_STREAMS.get(row) ?? HELD_STREAMS[row.ticket] ?? [];
    switch (job[3]) {
      case undefined: return detail(row);
      case 'stream': return { entries: query.get('from') === '0' ? stream : [], next: stream.length, end: true } satisfies StreamPage;
      case 'changes': return query.has('from') ? (ready ? CHANGES_LIST : { files: [], more: false }) : row.iteration === 0 ? EMPTY_CHANGES : CHANGES_INDEX;
      case 'file': return query.get('at') === 'base' ? FILE_BEFORE : FILE_AFTER;
      default: return ready ? MR_VIEW : row === LANDING ? LANDING_MR_VIEW : previewedJob(row) ? { ...MR_VIEW, branch: row.branch, branch_editable: false, editable: false, readonly_reason: 'The branch is in your checkout.' } : undefined;
    }
  }
  const replies: Readonly<Record<string, () => unknown>> = {
    '/api/jobs': () => ({ jobs: JOBS, landings: LANDINGS, remote: false } satisfies JobsPayload),
    '/api/landings': () => ({ landings: [], archived: [] } satisfies LandingSearch),
    '/api/health': () => HEALTH,
    '/api/coordinator': coordinator,
    '/api/goals': () => goalsAnswer(query.get('workspace')),
    '/api/stats': () => statsAnswer(query.get('weeks') === '12' ? 12 : 6, query.get('workspace')),
    '/api/watcher': () => watcherAnswer(query.get('weeks') === '12' ? 12 : 6, query.get('workspace')),
    '/api/workflows': () => ({
      ...workflowView(query.get('workspace') ?? WS, [WS, FACTORY_WORKSPACE], lastMessages(MESSAGE_RUNS)),
      ticket_workflows: WORKFLOW_ROWS[query.get('workspace') ?? WS]?.map(({ source: _source, changed_at: _changed, exportable: _exportable, follows_shared: _shared, follows_default: _default, ...choice }) => choice),
    }),
    '/api/workflow': () => workflowRead(query.get('workspace') ?? '', query.get('id') ?? ''),
    '/api/workflow-list': () => ({ workspaces: Object.entries(WORKFLOW_ROWS).map(([workspace, rows]) => ({ workspace, rows })) } satisfies WorkflowListPayload),
    '/api/digests': () => DIGESTS,
    [`/api/digests/${DIGEST.id}`]: () => DIGEST,
    '/api/workspaces': () => WORKSPACES,
    [`/api/workspaces/${WS}/workflow-overlay`]: () => workflowFile(WS),
    '/api/skills': () => SKILLS,
    '/api/skills/fixture-skill': () => SKILL_TEXT,
    '/api/checks': () => CHECKS,
    '/api/worklog': () => WORKLOG,
    [`/api/worklog/${WORKLOG_DAY.date}`]: () => WORKLOG_DAY,
    [`/api/tickets/${WS}/SF-4/page`]: () => TICKET_PAGE,
    [`/api/tickets/${WS}/SF-4/planner`]: () => ({ session: null, prototypes: [] }),
  };
  return Object.hasOwn(replies, path) ? replies[path]!() : undefined;
}
