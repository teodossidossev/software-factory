// The pages that the dashboard captures show, the check by which each is ready, and the pages that each
// file of the dashboard asks for.
import { RESULTS_PAGE } from './dashboard-fixture-archive.js';
import { FIXTURE_WORKSPACE } from './dashboard-fixture-stats.js';
import { WORKING_LAST } from './dashboard-fixture-streams.js';
import { FACTORY_WORKSPACE } from './workspace-engine.js';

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
const S2 = `#${WS}/SF-2`;
const S3 = `#${WS}/SF-3`;
const S5 = `#${WS}/SF-5`;
const S6 = `#${WS}/SF-6`;
const HANDED_OVER_PAGE = `#${WS}/SF-11`;
const RUNNING_STEP_PAGE = `#${WS}/SF-17`;
const COMPLETED_PAGE = `#${WS}/SF-18`;
const COMMAND_STOP_PAGES = [`#${WS}/SF-19`, `#${WS}/SF-20`];
const QUESTION_PAGE = `#${WS}/SF-23`;
// A question that offers the drafts of an earlier step.
const DRAFTS_PAGE = `#${WS}/SF-47`;
const JUDGED_PAGE = `#${WS}/SF-30`;
const CAP_PAGE = `#${WS}/SF-31`;
const ANSWER_SAVED_PAGE = `#${WS}/SF-43`;
// Its workspace has no test command, and another ticket waits for the same line.
const UNTESTED_PAGE = `#${WS}/SF-45`;
export const QUEUED_TICKET = 'SF-24';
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
export const E2E_BOARD = 'Cypress: 34 of 81 specs, about 34 min left';
const E2E_CELL = '34 of 81, about 34 min left';
export const E2E_NOTE = 'Cypress: 34 of 81 specs, 23 min so far, about 34 min left (limit 75 min)';
const L = `#${FACTORY_WORKSPACE}/SF-6`;
const ARCHIVED_PAGE = `#archive/${FACTORY_WORKSPACE}/SF-6/${encodeURIComponent('2026-12-09T09:00:00.000Z')}/mr`;
// Use the same prepared commit in the ready job's push action and its screenshot check.
export const BASE = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
// Capture uses this order, independent of the order of changed files.
export const PAGES: ReadonlyMap<string, PageReadiness> = new Map<string, PageReadiness>([
  // One selector asks for the judgement on the running step's card, the queued Task's fulfilled chip and
  // the card of the saved answer too, because any one check of a list is enough.
  ['#board', { selector: `#cols:has(.card[data-open="${WS}/SF-17"] .judgement):has(.grp-next .card[data-ticket="${WS}/${QUEUED_TICKET}"] .dchip.dep-completed):has(.card[data-open="${WS}/SF-43"]) .card[data-open="${WS}/SF-6"] .meta.progress`, text: E2E_BOARD }],
  // The search leaves a card in each group of Needs you and one with the coordinator, all in sight at once,
  // and closed Drafts alone in Waiting. In Decide two tickets share a card, with a row for each.
  ['#board?q=garden', { selector: `#cols:has(#col-waiting.narrow [data-group="waiting:drafts"][aria-expanded="false"]):has(.grp-answer .card):has(.grp-decide .card):has(.grp-review .card):has(.grp-checkout .card):has(.grp-coordinator .card):has(.card.shared .member[data-open="${WS}/SF-45"]):has(.card.shared .member[data-open="${WS}/SF-46"]) #count-you`, text: ' of ' }],
  // The toolbar, the user's own workflows above the one of the factory with a line for each workspace, and
  // "Make default" in the menu of a usable workflow stand beside the workflow with a problem, which has More.
  ['#workflows', { selector: `#workflows:has(.wfl-bar [data-wfl="pick"]):has(.wfl-bar > [data-wfl="shared"]):has([data-card="own"] .wfl-more [data-wfl="default ${WS} symphony"]):has([data-card="own"] + [data-card="factory"]):has([data-wfl="settings ${WS} classic"]):has([data-wfl="settings ${FACTORY_WORKSPACE} classic"]) .wfl-row:has([data-wfl="more ${WS} read-guide"]) .nt-err`, text: 'names a skill that is not installed' }],
  // The settings are named by the default that was read.
  ['#workflow', { selector: '#workflow:has([data-wfstep="plan_security"]) .jhead .title', text: `Classic in ${WS}` }],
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
  // The digest, the jobs and the worklog are three reads, so one selector asks for the linked tickets and the Worklog's row together.
  ['#digest', [{ selector: `#digest .dg-waits:has(a.dg-wkey[href="#${WS}/SF-5"]):has(a.dg-wkey[href="#${WS}/SF-1"]) .dg-wait-worklog [data-wl="digest-link"]`, text: 'Open Worklog' }, { selector: '.dg-brief .dg-sec' }]],
  // The four reads come apart, so one selector asks for the charts of the first beside both parts of the second,
  // a row of the third and the row of Recurring findings, whose words are the count of the fourth.
  ['#stats', { selector: '#stats:has([data-chart="time"] svg):has(.st-warn):has(.wt-rows > li):has(.st-jobtable tbody tr + tr) .st-findings-count', text: '3 kinds that the reviews keep finding' }],
  // The three chips, each at a kind with its examples, over the line of the workspace without a grouping and
  // the closed explanation.
  ['#settings/checks', { selector: '#checks-body:has(.ck-none ~ .ck-help:not([open])) .ck-sec .ck-facts:has(~ .ck-examples li) .st-chip', min: 3 }],
  ['#settings', { selector: `#settings [data-workspace="${WS}"] [data-ws-edit]` }],
  ['#settings/workspaces', { selector: `#set-workspaces [data-workspace="${WS}"] [data-ws-edit]` }],
  // The rows of the skills in use, which show at first, over the closed help.
  ['#settings/skills', { selector: '#set-skills-body:has([data-sk="used:used"][aria-pressed="true"]):has(.sk-help:not([open])) .sk-use', text: WS, min: 2 }],
  ['#settings/digest', { selector: '#set-digest #digest-at', value: true }],
  ['#settings/worklog', { selector: '#set-worklog #worklog-hours', value: true }],
  // The card comes with the list and the chosen day, and its button for all of them with the days of one cause.
  ['#worklog', { selector: '#worklog .wl-cause:has([data-wl="run-all"]) h3', text: 'the factory is signed out of Jira' }],
  [`#${WS}/SF-4/ticket`, { selector: '#tk-check p.muted', text: 'gpt-5.6-codex · 2 min' }],
  // The list and the page of the plan are two reads, so one selector asks for the card beside the plan's text.
  [`#${WS}/SF-52/ticket`, { selector: '#ticket .form2:has(.tk-next [data-tk="ready"]) .tk-task .md p', text: '“Reviews and checks” on Stats' }],
  // The choices, why one of them is off, and the step of the plan check.
  ['#new-ticket', { selector: '#new-ticket form:has(#ticket-workflows .nt-choice):has(#ticket-workflow-about .nt-off) #nt-rail .nt-step b', text: 'Claude checks the plan' }],
  // Wait for both comment groups and the design rationales in the opened Review results.
  // Pending screenshot confirmation opens Review results automatically. The row at the lower edge has the
  // ready state, the three ways forward and why the change is not in the checkout.
  [J, { selector: '#scrStream:has(#stream li.e):has(#last-review .findings ~ .findings):has(.ready-chip ~ #mr-screen-button ~ #ask-button ~ .rd-why ~ #ready-handover-button) #review-results[open] [data-step="design_review"] .problem li.finding', text: 'src/greeting.ts', min: 2 }],
  // The record and a stop card are drawn before the Stream has moved to where it opens.
  [S2, { selector: '#streamwrap[data-stream-opened] #stream li.e:last-child', text: WORKING_LAST }],
  [S3, { selector: '#round-causes[open] .wt:has(.wt-quote) p', text: 'Read by claude-sonnet-5-5 after round 2' }],
  [S5, { selector: '#streamwrap[data-stream-opened] #stopblock:has(.sf-finding ~ .sf-finding ~ .sf-finding):has(#sf-batch):has(#stop-message)', text: 'Claude and Codex' }],
  [UNTESTED_PAGE, { selector: '#streamwrap[data-stream-opened] #stopblock:has(.stop-parts #retry-button):has(#msg:enabled):has(#say-button):has(#stop-message:not([open]))', text: '1 more ticket of fixture waits for the same line.' }],
  [S6, { selector: '#jhead .strip .step.current', text: E2E_CELL }],
  // The text, "Before you push" and the actions stand there together, with the refusal beside the hand-over.
  [`${J}/mr`, { selector: '#scrMr:has(#mrTitle):has(#mrAttention) #mrActions:has(#mr-open-button ~ .approved-commit):has(#handover-button ~ .mr-why) #merged-archive-button', text: 'Archive as merged…' }],
  [`${J}/changes`, { selector: '#dbody .r .c.add' }],
  [`#${WS}/SF-9`, { selector: '#stopblock:has(#goon-button)', text: 'Agent sign-in required' }],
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
  [COMMAND_STOP_PAGES[0]!, { selector: '#stopblock:has(#retry-button)', text: 'Workflow command failed' }],
  [COMMAND_STOP_PAGES[1]!, { selector: '#stopblock:has(#answer-yes-button):has(#answer-no-button)', text: 'Workflow command has no result' }],
  [QUESTION_PAGE, { selector: '#stopblock:has(#msg:enabled):has(#answer-yes-button.primary):has(#answer-no-button)', text: 'Shall we write it on the front page?' }],
  // The Stream has moved to the card, whose six drafts, field and answers stand in it, and the file of the
  // step that wrote them is read.
  [DRAFTS_PAGE, { selector: '#streamwrap[data-stream-opened] #stream:has([data-own-step="drafts"] [aria-label="Read text of drafts.md"]) #stopblock:has(#draft-question:not([open])):has(.dr-row:nth-child(6) input:not(:checked)):has(#msg:enabled):has(#answer-yes-button:disabled):has(#answer-none-button:enabled):has(#answer-no-button:enabled)', text: 'Which drafts become tickets?' }],
  [JUDGED_PAGE, { selector: '#job:has(#stream [data-own-step="idea"] .findings > li:nth-child(2)) #stopblock:has(#retry-button)', text: 'Idea asks for 2 changes' }],
  [CAP_PAGE, { selector: '#job:has(#job-own-steps [aria-current="step"]) #stopblock:has(#msg:enabled):has(#answer-yes-button.primary):has(#answer-no-button)', text: 'Is its result good enough to go on?' }],
  // The live stop stands with its way on and with the button that its sentence names.
  [ANSWER_SAVED_PAGE, { selector: '#stopblock:has(#msg:enabled):has(#review-button)', text: 'Retry review goes on with the next step.' }],
  [`${L}/mr`, { selector: '#landingRail', text: 'Rebase on main' }],
  [ARCHIVED_PAGE, { selector: '#archived-mr:has(#landingRail) .mr-host:has(> details)', text: 'Tell team: sent' }],
  // The files of its session and of its command are drawn after their reads.
  [RESULTS_PAGE, { selector: `#archived-mr:has([data-own-step="read_greetings"] .findings):has([data-own-step="read_greetings"] [aria-label="Read text of greetings.md"])${[
    'img[data-loaded]', 'audio', '[aria-label="Read text of letters.csv"]',
  ].map((file) => `:has([data-own-step="count_letters"] ${file})`).join('')} [data-own-step="shorten"]`, text: 'Left out.' }],
  // The hand-over panel takes a message, and "Ask for changes" stands alone under the field.
  [HANDED_OVER_PAGE, { selector: '#handover-panel:has(#msg:enabled) .ho-askrow > #say-button:only-child', text: 'Ask for changes' }],
  [`${HANDED_OVER_PAGE}/mr`, { selector: '[data-preview="ready"] a', text: 'Open preview' }],
  [`#${WS}/SF-12/mr`, { selector: '[data-preview="ready"] .hint', text: 'Available on the factory machine' }],
  [`#${WS}/SF-13/mr`, { selector: '[data-preview="starting"] .hint', text: 'Starting preview…' }],
  [`#${WS}/SF-14/mr`, { selector: '[data-preview="unavailable"] .hint', text: 'The preview port is already in use.' }],
]);
const PLAN_PAGES = [`#${WS}/SF-4/ticket`, `#${WS}/SF-52/ticket`];
const HELD_PAGES = [`#${WS}/SF-9`, `#${WS}/SF-10`, `#${WS}/SF-15`, `#${WS}/SF-16`];
const PREVIEW_PAGES = ['SF-11', 'SF-12', 'SF-13', 'SF-14'].map((ticket) => `#${WS}/${ticket}/mr`);
// The decision card of each kind of stop, beside the one with findings that S5 shows.
const STOP_PAGES = [...HELD_PAGES, ...COMMAND_STOP_PAGES, QUESTION_PAGE, DRAFTS_PAGE, JUDGED_PAGE, CAP_PAGE, ANSWER_SAVED_PAGE, UNTESTED_PAGE];

// Use SHARED for unmapped web files and every static file. All hashes must be in PAGES.
export const SHARED: readonly string[] = ['#board', '#workflow', '#stats', J, S2, S5, S6, `${J}/changes`, `${J}/mr`, `${L}/mr`, ARCHIVED_PAGE];
const MR_PAGES = [`${J}/mr`, `${L}/mr`, ARCHIVED_PAGE];
export const WEB_PAGES: Readonly<Record<string, readonly string[]>> = {
  'board.ts': ['#board', '#board?q=garden'], 'board-cards.ts': ['#board', '#board?q=garden'], 'coordinator.ts': ['#board', '#board?q=garden'],
  // A change that deletes the script still asks for its pages.
  'home.ts': ['#board'],
  'workflows.ts': ['#workflows', ...START_PAGES, '#new-ticket'], 'workflow-default.ts': ['#workflows'], 'workflow-file.ts': [SYMPHONY_PAGE, READ_GUIDE_PAGE, QUICK_CHECK_PAGE, SYMPHONY_EDIT_PAGE, ...START_PAGES],
  'workflow-file-editor.ts': [SYMPHONY_EDIT_PAGE, ...START_PAGES], 'workflow-file-start.ts': START_PAGES,
  'workflow-view.ts': ['#workflow', '#workflow?view=compare', COMPARE_READER_PAGE, SYMPHONY_PAGE], 'workflow-compare.ts': ['#workflow?view=compare', COMPARE_READER_PAGE], 'workflow-graph.ts': ['#workflow'], 'workflow-planning.ts': ['#workflow', READER_PAGE, SYMPHONY_PAGE, `#${WS}/SF-4/ticket`], 'workflow-stops.ts': ['#workflow'], 'workflow-editor.ts': ['#workflow', '#workflow?view=yaml', SYMPHONY_EDIT_PAGE], 'workflow-yaml.ts': ['#workflow?view=yaml', READ_GUIDE_PAGE, SYMPHONY_EDIT_PAGE], 'workflow-step.ts': ['#workflow', READER_PAGE],
  'workflow-landing.ts': ['#workflow', '#workflow/tell_team'], 'workflow-details.ts': ['#workflow/implement', '#workflow/plan:task_check', '#workflow/tell_team', READER_PAGE, '#workflow?view=compare', COMPARE_READER_PAGE, SYMPHONY_PAGE], 'workflow-settings.ts': ['#workflow/implement', '#workflow/plan:task_check', '#workflow/_shared:implement', '#workflow/codex_gate', CODEX_STEP_PAGE, READER_PAGE, '#workflow?view=compare', COMPARE_READER_PAGE, SYMPHONY_PAGE, QUICK_CHECK_PAGE],
  'workflow-form.ts': ['#workflow/implement', '#workflow/plan:task_check', '#workflow/_shared:implement', READER_PAGE], 'stats-page.ts': ['#stats', '#settings/checks'], 'goals.ts': ['#stats'],
  'reports.ts': ['#digest', '#stats'], 'digest-brief.ts': ['#digest', '#settings/digest'], 'digest-cards.ts': ['#digest'],
  'setup.ts': ['#new-ticket', '#settings/workspaces', '#settings/digest', ...PLAN_PAGES], 'planning-source.ts': ['#new-ticket', `#${WS}/SF-4/ticket`],
  'settings.ts': ['#settings/workspaces', '#settings/skills', '#settings/digest', '#settings/worklog'], 'skills.ts': ['#settings/skills'], 'checks.ts': ['#stats', '#settings/checks'],
  'worklog.ts': ['#worklog', '#settings/worklog', '#digest'], 'worklog-day.ts': ['#worklog'],
  'ticket-page.ts': PLAN_PAGES, 'ticket-images.ts': [...PLAN_PAGES, '#new-ticket'], 'planner.ts': PLAN_PAGES,
  'composer.ts': [J, S2, S5, ...MR_PAGES, RUNNING_STEP_PAGE, COMPLETED_PAGE, ...COMMAND_STOP_PAGES, QUESTION_PAGE, DRAFTS_PAGE, CAP_PAGE, ANSWER_SAVED_PAGE, UNTESTED_PAGE, HANDED_OVER_PAGE], 'last-review.ts': [J, COMPLETED_PAGE], 'stop-words.ts': [J, S5, '#board', ...STOP_PAGES],
  'job-stop.ts': [S5, ...STOP_PAGES], 'job-drafts.ts': [QUESTION_PAGE, DRAFTS_PAGE],
  'archived-results.ts': [RESULTS_PAGE], 'review-results.ts': [J, `${J}/mr`, RUNNING_STEP_PAGE, COMPLETED_PAGE, ...COMMAND_STOP_PAGES, DRAFTS_PAGE, RESULTS_PAGE], 'job-page.ts': [J, S2, S5, S6, `${J}/changes`, ...MR_PAGES, ...OWN_WORKFLOW_PAGES, DRAFTS_PAGE], 'job-screens.ts': [J, S5, `${J}/changes`, ...MR_PAGES, ...HELD_PAGES, ...PREVIEW_PAGES, ...OWN_WORKFLOW_PAGES, ANSWER_SAVED_PAGE, ...PLAN_PAGES],
  'job-own-steps.ts': ['#board', J, S6, `${J}/changes`, `${J}/mr`, RUNNING_STEP_PAGE, COMPLETED_PAGE, ...COMMAND_STOP_PAGES, DRAFTS_PAGE, JUDGED_PAGE, CAP_PAGE], 'step-files.ts': [COMPLETED_PAGE, RESULTS_PAGE],
  'job-rounds.ts': [J, S2, S5, S6, `${J}/mr`, `${J}/changes`, RUNNING_STEP_PAGE, COMPLETED_PAGE], 'test-entries.ts': [S6], 'workflow-confirmation.ts': [S5], 'round-causes.ts': [S3, S5], 'watcher.ts': ['#stats', S3], 'job-delivery.ts': [...MR_PAGES, ...PREVIEW_PAGES, `${COMPLETED_PAGE}/mr`, RESULTS_PAGE], 'landing-messages.ts': ['#workflow/tell_team', ARCHIVED_PAGE], 'routing.ts': SHARED,
  'push-approval.ts': [J, `${J}/mr`],
};

export const THEMES = ['light', 'dark'] as const;
export type Theme = (typeof THEMES)[number];
export const PAGE_TIMEOUT_MS = 10_000;
