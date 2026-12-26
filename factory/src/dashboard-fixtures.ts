// The dashboard capture's fixture replies (src/dashboard-screenshots.ts): every read the page makes
// on the pages a capture takes, answered with synthetic data of fixed dates, typed by the page's own
// payload types (web/types.d.ts, which test/web-types/check.ts holds to the server's). One
// workspace, "fixture", with a ready job (one iteration, a Stream message, one modified text file,
// an MR draft, its last review's two comments), a working one, a pushed and merged one, one stopped
// at the Codex check's round limit (its stop card's three findings of both reviewers), three in MR
// preparation (one running the end-to-end tests with Cypress progress, one resolving conflicts, one
// writing the MR text), four handed over with their managed preview ready (seen here and from
// another device), starting and unavailable, and a planned ticket; the factory's own workspace
// (auto_land on) with a ready job the factory lands (its rail at the rebase) and an archived, landed
// earlier run of it (its rail through the updated install); the installed classic
// workflow's projection; two Goals weeks with points and timings (one Task of them the factory's own
// workspace's), the Stats of the same costs and
// runs, and one record on each other data page. No file of the factory's state is read: the data is
// all here, but the jobs' Streams (src/dashboard-fixture-streams.ts) and the workflow's
// (src/dashboard-fixture-workflow.ts), from the package's own classic template.
// Also the pages a capture takes, each with what it shows of this data once it is drawn (PAGES),
// and which pages a change of a dashboard file shows (WEB_PAGES, SHARED).
// A capture compiles this module from the reviewed worktree and runs it in a sandbox of its own
// (src/dashboard-capture-host.ts): the data side of the capture is the change's; only
// runFixtureWorker (src/dashboard-capture.ts) imports it there, and reads its exports as they are
// here: WEB_PAGES, SHARED, PAGES, fixtureReply and streamEvents.
/// <reference path="../web/types.d.ts" />
import { at, DAY, E2E_STREAM, GATE_ROUNDS_MESSAGE, STOP_STREAM, STREAM } from './dashboard-fixture-streams.js';
import { lastMessages, messageRuns, sentMessage, workflowFile, workflowView } from './dashboard-fixture-workflow.js';
import { DEFAULT_MR_FORM, shownTitle, titleRule, titleTypes } from './mr-form.js';
import { MAX_HEADER_CHARS } from './rules.js';
import { FACTORY_WORKSPACE } from './workspace-engine.js';

// The fixture's workspace.
export const FIXTURE_WORKSPACE = 'fixture';
const WS = FIXTURE_WORKSPACE;

// What a page shows once it is drawn: an element of selector that is visible and has content (text,
// a value or graphics), at least min of them, one holding text when given; value: an input whose
// value is not empty.
export interface Readiness {
  selector: string;
  text?: string;
  min?: number;
  value?: true;
}

// A page's readiness: one check, or a list of them when versions of the page draw the same data
// differently; the page is drawn once any of them holds.
export type PageReadiness = Readiness | readonly Readiness[];

// Every page a capture may take, by its URL hash, in the order the screenshots keep, and what it
// shows of the fixture's data: the e2e job's Cypress progress on its card, the workflow's step that reads
// a plan, Implement's effort and who checks a plan with the link to that step, each with its controls, that effort for all workspaces
// with the ones it reaches, when the Codex gate runs in full, a message after the merge with its last results, the workspace's file with Implement beside it, that effort in the columns of all three, both Goals weeks (on a
// Goals page with tiles, this week's landings tile beside last week's; on the older one with
// one weekly table, each week's button of its Tasks), the digest's Worklog row in Waits on you (the
// worklog's list read after the digest), the Stats tiles,
// Settings with the workspace's row and its Edit, its Skills with the steps that use two of them, the worklog's day, what Plan security took on the planned ticket's plan, New ticket's plan
// checker under its workspace (the classic workflow's: Claude), the ready job's Stream with its
// last review's comments and its design rationales, its MR title and added line, the stopped job's stop card, the e2e job's
// strip with its whole Cypress note, and the landing rails of the factory's own job and of its
// archived run, there with the message that went out.
const J = `#${WS}/SF-1`;
const S5 = `#${WS}/SF-5`;
const S6 = `#${WS}/SF-6`;
// The e2e run of the preparing job whose page is S6: its Cypress progress on the board and on its strip.
const E2E_BOARD = 'Cypress: 34 of 81 specs, about 34 min left';
const E2E_NOTE = 'Cypress: 34 of 81 specs, 23 min so far, about 34 min left (limit 75 min)';
const L = `#${FACTORY_WORKSPACE}/SF-6`;
const ARCHIVED_PAGE = `#archive/${FACTORY_WORKSPACE}/SF-6/${encodeURIComponent('2026-12-09T09:00:00.000Z')}/mr`;
// The fixture's one commit: the ready job's prepared commit (the one its push buttons approve), merge commit and base.
const BASE = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
export const PAGES: ReadonlyMap<string, PageReadiness> = new Map<string, PageReadiness>([
  // The board drawn with the preparing job's progress line (the cards are drawn together).
  ['#board', { selector: `#cols .card[data-open="${WS}/SF-6"] .meta.progress`, text: E2E_BOARD }],
  ['#home', { selector: `#home .card[data-open="${WS}/SF-1"]` }],
  ['#workflow', { selector: '[data-wfstep="plan_security"]' }],
  ['#workflow/implement', { selector: '.wf-inspector .fm:has([data-wf^="fm:steps.implement.effort="]) [data-wf="fm:steps.implement.effort:back"]' }],
  ['#workflow/plan:task_check', { selector: '.wf-inspector:has([data-wfact="plan_security"]) .fm:has([data-wf^="fm:planning.task_check.executor="]) [data-wf="fm:planning.task_check.executor:back"]' }],
  ['#workflow/_shared:implement', { selector: '.wf-inspector [data-wf="row:steps.implement.effort"] > p:last-child', text: 'Changes 1 of 2 workspaces' }],
  // The Codex gate's rows with the workspace's list of paths, up to its last one.
  ['#workflow/codex_gate', { selector: '.wf-inspector .wf-dl dd', text: '**/*.proto · set for this workspace' }],
  // A message's last results, under its text and its sample, beside the rail with the rows of both messages.
  ['#workflow/tell_team', { selector: '#workflow:has([data-wfrow="tell_boss"]):has([data-wfrow="tell_team"]) .wf-inspector:has(.wl-text ~ .wl-text) p:has(> a[href^="#archive/"])', text: 'sent', min: 2 }],
  // The file's text up to its last line, once the step at the cursor stands beside it: Implement, the first the file names.
  ['#workflow?view=yaml', { selector: '#workflow:has(.wf-inspector [data-wf^="fm:steps.implement.effort="]):has(.wf-inspector [data-wf="fm:steps.implement.effort:back"]) .wy-layer li:last-child .ln', text: '50' }],
  ['#workflow?view=compare', { selector: `.cw tr[data-at="steps.implement.effort"]:has([data-wf^="cell:_shared:"]):has([data-wf^="cell:${WS}:"]) [data-wf^="cell:${FACTORY_WORKSPACE}:"]`, text: 'max' }],
  ['#goals', [{ selector: '.gl-tiles .st-tile', text: 'last week 2' }, { selector: '[data-gl^="week-"]', min: 2 }]],
  // The Worklog's Approve in Waits on you; a page from before it, its Brief's first section.
  ['#digest', [{ selector: '#digest .dg-waits .dg-wait-worklog [data-wl="digest-link"]', text: 'Approve' }, { selector: '.dg-brief .dg-sec' }]],
  ['#stats', { selector: '#stats .st-tiles .st-tile-value' }],
  // The workspace's row with its Edit.
  ['#settings', { selector: `#settings [data-workspace="${WS}"] [data-ws-edit]` }],
  ['#settings/skills', { selector: '#set-skills .sk-use', text: WS, min: 2 }],
  ['#worklog', { selector: '.wl-dayitem' }],
  [`#${WS}/SF-4/ticket`, { selector: '#tk-check p.muted', text: 'Opus 5.5 · $0.31 · 2 min' }],
  ['#new-ticket', { selector: '#new-ticket form #new-ticket-checker', text: 'Claude' }],
  // The Stream drawn with the last review's two comments above it (one list per kind), and the Design
  // review's two rationales in Review results, which the screenshots still to confirm open (the text
  // a check asks for is every counted element's: each rationale names the file).
  [J, { selector: '#scrStream:has(#stream li.e):has(#last-review .findings ~ .findings) #review-results[open] [data-step="design_review"] .problem li.finding', text: 'src/greeting.ts', min: 2 }],
  // The stopped job's stop card with its three findings, the one both reviewers raised among them.
  [S5, { selector: '#stopblock:has(.sf-finding ~ .sf-finding ~ .sf-finding)', text: 'Claude and Codex' }],
  // The preparing job's strip: the running Tests step with the e2e run's whole note.
  [S6, { selector: '#jhead .strip .step.current', text: E2E_NOTE }],
  // The ready job's Merge request screen: the commit its push approves beside it in the actions' card (the
  // prepared commit's first 12 hex digits); an older screen, which shows none, with its title filled.
  [`${J}/mr`, [{ selector: '#mrActions .approved-commit', text: BASE.slice(0, 12) }, { selector: '#mrTitle', value: true }]],
  [`${J}/changes`, { selector: '#dbody .r .c.add' }],
  [`#${WS}/SF-9`, { selector: '#stopblock', text: 'Agent sign-in required' }],
  [`#${WS}/SF-10`, { selector: '#stopblock', text: 'Workflow agent sandbox could not start' }],
  [`#${WS}/SF-15`, { selector: '#stopblock', text: 'Pinned skill unavailable' }],
  [`#${WS}/SF-16`, { selector: '#stopblock', text: 'Workflow hook failed' }],
  // The factory's landing of its own job: the rail at the rebase; the archived earlier run's rail
  // through the updated install, and its message with the closed fold of its text.
  [`${L}/mr`, { selector: '#landingRail', text: 'Rebase on main' }],
  [ARCHIVED_PAGE, { selector: '#archived-mr:has(#landingRail) .mr-host:has(> details)', text: 'Tell team: sent' }],
  // The managed preview's card on the Merge request screen of four handed-over jobs: ready on this
  // machine (its link), ready seen from another device, starting and unavailable.
  [`#${WS}/SF-11/mr`, { selector: '[data-preview="ready"] a', text: 'Open preview' }],
  [`#${WS}/SF-12/mr`, { selector: '[data-preview="ready"] .hint', text: 'Available on the factory machine' }],
  [`#${WS}/SF-13/mr`, { selector: '[data-preview="starting"] .hint', text: 'Starting preview…' }],
  [`#${WS}/SF-14/mr`, { selector: '[data-preview="unavailable"] .hint', text: 'The preview port is already in use.' }],
]);
// The job pages of the stops of a workflow job's agents (the login hold, the sandbox refusal, a pinned
// skill's) and of a failed workflow hook.
const HELD_PAGES = [`#${WS}/SF-9`, `#${WS}/SF-10`, `#${WS}/SF-15`, `#${WS}/SF-16`];
// The Merge request screens of the four previews.
const PREVIEW_PAGES = ['SF-11', 'SF-12', 'SF-13', 'SF-14'].map((ticket) => `#${WS}/${ticket}/mr`);
// The job page of a workflow job stopped at a pinned skill that is missing or corrupt.
const SKILL_HOLD_PAGE = `#${WS}/SF-15`;

// The pages a file of factory/web/ shows, by its name; any other file there, and every file of
// factory/static/, shows the shared ones (SHARED: the three Merge request screens among them, the
// landing job's and the archived run's too, so a change of the shared styles shows each). Each a page
// of PAGES.
export const SHARED: readonly string[] = ['#board', '#workflow', '#goals', '#stats', J, S5, S6, `${J}/changes`, `${J}/mr`, `${L}/mr`, ARCHIVED_PAGE];
// The Merge request screens: the ready job's, the landing job's and the archived run's.
const MR_PAGES = [`${J}/mr`, `${L}/mr`, ARCHIVED_PAGE];
export const WEB_PAGES: Readonly<Record<string, readonly string[]>> = {
  'board.ts': ['#board'], 'board-cards.ts': ['#board', '#home'], 'coordinator.ts': ['#board'], 'home.ts': ['#board', '#home'],
  'workflow-view.ts': ['#workflow', '#workflow?view=compare'], 'workflow-compare.ts': ['#workflow?view=compare'], 'workflow-graph.ts': ['#workflow'], 'workflow-planning.ts': ['#workflow', `#${WS}/SF-4/ticket`], 'workflow-stops.ts': ['#workflow'], 'workflow-editor.ts': ['#workflow', '#workflow?view=yaml'], 'workflow-yaml.ts': ['#workflow?view=yaml'], 'workflow-step.ts': ['#workflow'],
  'workflow-landing.ts': ['#workflow', '#workflow/tell_team'], 'workflow-details.ts': ['#workflow/implement', '#workflow/plan:task_check', '#workflow/tell_team', '#workflow?view=compare'], 'workflow-settings.ts': ['#workflow/implement', '#workflow/plan:task_check', '#workflow/_shared:implement', '#workflow/codex_gate', '#workflow?view=compare'],
  'workflow-form.ts': ['#workflow/implement', '#workflow/plan:task_check', '#workflow/_shared:implement'], 'goals.ts': ['#goals'],
  'reports.ts': ['#digest', '#stats'], 'digest-brief.ts': ['#digest', '#settings'], 'digest-cards.ts': ['#digest'],
  'setup.ts': ['#new-ticket', '#settings'],
  'settings.ts': ['#settings', '#settings/skills'], 'skills.ts': ['#settings/skills'],
  'worklog.ts': ['#worklog', '#settings', '#digest'], 'worklog-day.ts': ['#worklog'],
  'ticket-page.ts': [`#${WS}/SF-4/ticket`], 'ticket-images.ts': [`#${WS}/SF-4/ticket`, '#new-ticket'], 'planner.ts': [`#${WS}/SF-4/ticket`],
  'composer.ts': [J, S5, ...MR_PAGES], 'last-review.ts': [J], 'stop-words.ts': [J, S5, '#board', ...HELD_PAGES, SKILL_HOLD_PAGE],
  'review-results.ts': [J, `${J}/mr`], 'job-page.ts': [J, S5, S6, `${J}/changes`, ...MR_PAGES], 'job-screens.ts': [J, S5, `${J}/changes`, ...MR_PAGES, ...HELD_PAGES, ...PREVIEW_PAGES],
  'job-rounds.ts': [J, S6, `${J}/mr`, `${J}/changes`], 'test-entries.ts': [S6], 'workflow-confirmation.ts': [S5], 'job-delivery.ts': [...MR_PAGES, ...PREVIEW_PAGES], 'landing-messages.ts': ['#workflow/tell_team', ARCHIVED_PAGE], 'routing.ts': SHARED,
  // The commit a push approves: beside the ready job's pushes on its Merge request screen, and in its confirmation.
  'push-approval.ts': [J, `${J}/mr`],
};

// The themes each page is drawn in, light first, and how long one page in one theme may take.
export const THEMES = ['light', 'dark'] as const;
export type Theme = (typeof THEMES)[number];
export const PAGE_TIMEOUT_MS = 10_000;

const MR_TITLE = 'feat(SF-1): Greet the whole world';
const MR_BODY = '## Summary\n\nThe greeting names the whole world.\n\n## Testing\n\n### Checks\n\n- Workspace tests passed.';
const TASK_TEXT = '---\nticket: SF-4\ntitle: Fixture planned ticket\nbase: main\n---\n\n# SF-4\n\nFixture task body: the planned ticket the capture opens.\n';

// A job of the board, from its ticket, state and the few fields that differ.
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
  review: null, now: { who: 'implementer', what: 'Editing src/greeting.ts', ts: at('11:05') },
  progress: { steps: [{ text: 'Code', done: false }, { text: 'Review', done: false }], phase: 'code', fix_round: 0, ready_from: at('11:40'), ready_to: at('12:10') },
});
const PUSHED = jobRow('SF-3', 'Say goodbye', 'pushed', {
  updated_at: at('16:00', '2026-12-09'), created_at: at('10:00', '2026-12-09'),
  mr: { host: 'github', number: 42, url: 'https://example.invalid/fixture/pull/42', state: 'merged', merge_commit: BASE, merged_at: at('16:00', '2026-12-09') },
});
// A job stopped at the Codex check's round limit, its stop card offering findings of both reviewers.
const STOPPED = jobRow('SF-5', 'Hold the run queue while a landing updates', 'needs_human', {
  iteration: 3, claude_review: true, review: null, error: { code: 'gate_rounds', message: GATE_ROUNDS_MESSAGE }, stop_code: 'gate_rounds', stop_kind: 'decision', stop_group: 'gate',
  actions: [
    { action: 'accept', label: 'Accept and prepare MR', primary: true, danger: false }, { action: 'goon', label: 'Tell it to go on', primary: false, danger: false },
    { action: 'say', label: 'Send', primary: false, danger: false }, { action: 'abort', label: 'Abort…', primary: false, danger: true },
  ],
  availability: { accept: '', goon: '', say: '', settle: '', abort: '' },
});
// Jobs in MR preparation: one runs the end-to-end tests (the Factory, with Cypress progress), one
// resolves conflicts (the Implementer), one writes the MR text (the MR writer).
const preparing = (ticket: string, title: string, now: { who: string; what: string }, extra: Partial<JobRow> = {}): JobRow => jobRow(ticket, title, 'preparing_mr', {
  review: 'clean', now: { ...now, ts: at('10:37') }, preparation_label: `${now.what.charAt(0).toUpperCase()}${now.what.slice(1)}`, ...extra,
});
const E2E_RUNNING = preparing('SF-6', 'Count the Cypress specs on the board', { who: 'Factory', what: 'running the end-to-end tests' }, { cypress_progress: E2E_BOARD });
// The factory's own workspace's ready job, which the factory lands by itself (auto_land): its
// landing claimed, the rebase onto main stopped at conflicts the agent resolves.
const LANDING = jobRow('SF-6', 'The factory lands its own ready jobs', 'ready_for_human_review', {
  workspace: FACTORY_WORKSPACE, branch: 'SF-6-the-factory-lands-its-own-ready-jobs', prepared_commit: BASE, claude_review: true, landing: 'pending',
  availability: { abort: '', say: '' }, actions: [{ action: 'abort', label: 'Abort…', primary: false, danger: true }],
});
// The e2e job's strip: the reviews clean, the tests passed, the e2e run with its whole Cypress note.
const E2E_FACTS: NonNullable<JobDetail['steps_facts']> = {
  gate_level: 'full', enabled: { claude_review: false, codex_gate: true, tests: true, e2e: true, mr_text: true }, active: ['e2e'], checks: { tests: 'passed', e2e: 'running' },
  mr_prompt: false, landing: { ownership: 'free', outcome: null }, cypress_progress: E2E_NOTE,
};
// The two stops of a workflow job's agents: its login hold, and its sandbox refusal's decision request.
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
// A workflow job whose pinned skill is missing or corrupt: an error that offers Restart and Abort alone.
const SKILL_MISSING = 'A skill pinned to this job is missing or corrupt. Restart with the current selection, or abort.';
const SKILL_HOLD = jobRow('SF-15', 'Pin the greeting skills', 'needs_human', {
  review: null, error: { code: 'skill_unavailable', message: SKILL_MISSING }, stop_code: 'skill_unavailable', stop_kind: 'error',
  actions: [{ action: 'restart', label: 'Restart…', primary: true, danger: false }, { action: 'abort', label: 'Abort…', primary: false, danger: true }], availability: { restart: '', abort: '' },
});
// A workflow job a failed hook stopped: Restart or Abort.
const HOOK_HOLD = jobRow('SF-16', 'Check the greeting', 'needs_human', {
  review: null, error: { code: 'hook_failed', message: 'A workflow hook failed.' }, stop_code: 'hook_failed', stop_kind: 'error',
  actions: [{ action: 'restart', label: 'Restart…', primary: true, danger: false }, { action: 'abort', label: 'Abort…', primary: false, danger: true }], availability: { restart: '', abort: '' },
});
// Four handed-over workflow jobs, each with its preview in one state (as the local port sees it;
// the second as the remote one does, without port and link), after a ready-to-test card.
const PREVIEW_OF = { created_at: at('09:00'), at: at('10:30'), saved: BASE };
const PREVIEW_CASES: ReadonlyArray<{ ticket: string; title: string; preview: NonNullable<JobDetail['preview']> }> = [
  { ticket: 'SF-11', title: 'Preview the greeting', preview: { ...PREVIEW_OF, status: 'ready', port: 4173, url: 'http://127.0.0.1:4173/' } },
  { ticket: 'SF-12', title: 'Preview the greeting from the phone', preview: { ...PREVIEW_OF, status: 'ready' } },
  { ticket: 'SF-13', title: 'Start the greeting preview', preview: { ...PREVIEW_OF, status: 'starting' } },
  { ticket: 'SF-14', title: 'Preview on a busy port', preview: { ...PREVIEW_OF, status: 'unavailable', reason: 'port_busy' } },
];
const PREVIEWS: Readonly<Record<string, NonNullable<JobDetail['preview']>>> = Object.fromEntries(PREVIEW_CASES.map(({ ticket, preview }) => [ticket, preview]));
const PREVIEW_READY: NonNullable<JobDetail['ready_to_test']> = {
  status: 'ready', run: at('09:00'), reason: null, tree: BASE, criteria: ['The greeting names the whole world.'], gaps: [], evidence: [],
};
// Whether a job is one of the four handed over with a preview (the fixture workspace's).
const previewedJob = (row: JobRow): boolean => row.workspace === WS && Object.hasOwn(PREVIEWS, row.ticket);
// Their Git host is off with why: a handed-over job without a merge request otherwise has its status
// read (a POST of mr-status) as its screen opens, which the read-only fixture server refuses.
const PREVIEW_JOBS = PREVIEW_CASES.map(({ ticket, title }) => jobRow(ticket, title, 'handed_over', {
  prepared_commit: BASE, handover: { at: PREVIEW_OF.at }, mr_host: { host: 'github', reason: 'the fixture reads no Git host' },
}));
const JOBS: JobRow[] = [
  READY, WORKING, PUSHED, STOPPED, E2E_RUNNING,
  preparing('SF-7', 'Rebase the greeting on main', { who: 'Implementer', what: 'resolving conflicts with main' }),
  preparing('SF-8', 'Describe the greeting change', { who: 'MR writer', what: 'writing the MR text' }),
  LOGIN_HOLD, SANDBOX_HOLD, SKILL_HOLD, HOOK_HOLD, LANDING, ...PREVIEW_JOBS,
];
// The stop each held job's Stream ends with.
const HELD_STREAMS: Readonly<Record<string, StreamEntry[]>> = Object.fromEntries([LOGIN_HOLD, SANDBOX_HOLD, SKILL_HOLD, HOOK_HOLD].map((row) => [row.ticket, [
  { k: '0', ts: at('10:40'), it: 1, who: 'factory', t: 'state', from: 'awaiting_review', to: 'needs_human', code: row.error!.code, msg: row.error!.message, stop_code: row.stop_code!, stop_kind: row.stop_kind! },
]]));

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
};

const TICKETS: TicketsPayload = {
  tickets: [PLANNED], archived: [], job_lands_after: [], chains: [],
  queue: { max_running: 3, running: 1, queued_total: 0, held: false, hold_reason: null, next: null, on_limit: 'resume-then-queue', limit_hold: null, manual_hold: false },
};

const HEALTH: HealthCheck[] = [{ label: 'Runners', status: 'ok', detail: 'Every runner answers.', since: at('08:00') }];

const COORDINATOR: CoordinatorState = { status: { text: 'Fixture status: one ticket ready for review.', at: at('10:30') }, questions: [], link: null, status_requested_at: null };

// The ready job's one iteration: a clean review and gate.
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
  // An e2e attempt of a workflow that opts into the comparison with the frozen target: its failure compared, the comparison one click away.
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

// The ready job's paired screenshots: three cases differ (Codex's verdict on two: expected, unexpected;
// none yet on the third), one is equal and one failed; their differences still to confirm.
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
// The ready job's Design review: one principle found wanting, the other passed, each with its rationale.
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

// The ready job's last review, its two comments shown.
const LAST_REVIEW: LastReviewView = {
  iteration: 1, summary: 'Two small things before you push.', sent: 0, dismissed: 0, error: null, timed_out: false, ended_at: at('10:18'),
  comments: [
    { id: 'C1', path: 'src/greeting.ts', line: 2, text: 'Fixture last review comment: name the constant for whom it greets.', kind: 'change' },
    { id: 'C2', path: 'src/greeting.ts', line: 2, text: 'Should the greeting end with an exclamation mark?', kind: 'question' },
  ],
};

// The stopped job's iteration: Claude's clean review, the gate's fix; and its stop card's offer:
// a Codex finding of the ledger, one both reviewers raised and Claude's nit.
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

// How a job reaches its target: the fixture's own jobs by hand, with their tests proved.
const MANUAL_DELIVERY: DeliveryView = {
  auto_land: false, update_pending: false, mode: 'manual', reason: null, test_passed_at: at('10:11'), conflict_files: [], steps: [],
  evidence: { tests: 'passed', e2e: 'not_required' },
};
// The factory's landing of its own job (LANDING), at the rebase onto main: stopped at conflicts the
// agent resolves in the Stream.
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
// The landed and archived earlier run of the landing job's ticket: merged, archived and the install updated.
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
// The archived runs that the last results of the workflow's message lead to, and every archived run with a reply.
const MESSAGE_RUNS = messageRuns(WS, ARCHIVED_MR);
const ARCHIVED_RUNS = [ARCHIVED_MR, ...MESSAGE_RUNS];
// The Board's landed Tasks: the archived run of the landing job's ticket.
const LANDINGS: LandingRow[] = [{ workspace: FACTORY_WORKSPACE, ticket: LANDING.ticket, title: 'The factory lands its own ready jobs', created_at: ARCHIVED_RUN, merged_at: at('11:00', '2026-12-09'), landing: null, archived_run: true }];

// A job's detail: the ready one's with its iteration, MR draft and last review; the stopped one's with
// its iteration, ledger and stop card; the e2e one's with its strip's facts; the landing one's with
// its iteration, MR text and rail; the handed-over ones' with their MR text, ready-to-test card and
// preview; the others' with none. A job is known by its workspace and ticket (the e2e job and the
// landing job share a ticket key in two workspaces).
function detail(row: JobRow): JobDetail {
  const is = (other: JobRow): boolean => row.workspace === other.workspace && row.ticket === other.ticket;
  const ready = is(READY);
  const stopped = is(STOPPED);
  const e2e = is(E2E_RUNNING);
  const landing = is(LANDING);
  const previewed = previewedJob(row);
  return {
    job: row, iterations: ready || landing ? [ITERATION] : stopped ? [STOPPED_ITERATION] : [], mr: ready || landing || previewed,
    mr_title: ready || previewed ? MR_TITLE : landing ? LANDING_TITLE : null, confirm_actions: [],
    ledger: stopped ? STOP_LEDGER : [], settle_ids: [], stop_findings: stopped ? STOP_FINDINGS : null, explanation: null, last_review: ready ? LAST_REVIEW : null,
    ...(ready ? { review_results: [...RESULTS, VISUAL_RESULT, DESIGN_RESULT], visual_confirmation: VISUAL_CONFIRMATION, visual_judgement: VISUAL_JUDGEMENT } : {}), ...(e2e ? { steps_facts: E2E_FACTS } : {}), delivery: landing ? LANDING_DELIVERY : MANUAL_DELIVERY,
    ...(previewed ? { ready_to_test: PREVIEW_READY, preview: PREVIEWS[row.ticket]! } : {}), workflow_confirmation: stopped ? STOP_CONFIRMATION : null,
  };
}

// The stopped job's workflow proposals: one pending ordinary batch of two, above its composer.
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

// The factory's form of a title, as mr-view sends it for the ticket.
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
// The landing job's MR text: the factory's, read-only while the factory lands it.
const LANDING_MR_VIEW: MrView = {
  ...MR_VIEW, title: LANDING_TITLE, body: LANDING_BODY, factory: { title: LANDING_TITLE, body: LANDING_BODY }, branch: LANDING.branch, branch_editable: false,
  branch_reason: 'The factory lands this job.', base_editable: false, base_reason: 'The factory lands this job.', editable: false, readonly_reason: 'The factory lands this job on its own.',
  target: { host: 'github', repository: 'fixture/software-factory' }, rules: { ...MR_VIEW.rules, title: titleOf(LANDING.ticket) }, commit: { title: LANDING_TITLE, body: LANDING_BODY },
};

const CHANGES_INDEX: ChangesIndex = { base: { ref: 'main', commit: BASE }, iterations: [{ n: 1, base_commit: BASE }] };
const CHANGES_LIST: ChangesList = { files: [{ path: 'src/greeting.ts', status: 'modified', additions: 1, deletions: 1, binary: false, unavailable: false }], more: false };
const FILE_BEFORE: FileVersion = { kind: 'text', text: '// The greeting.\nexport const greeting = "hello";\n' };
const FILE_AFTER: FileVersion = { kind: 'text', text: '// The greeting.\nexport const greeting = "hello, whole world";\n' };

const TICKET_PAGE: TicketPage = {
  ticket: PLANNED, task: { text: TASK_TEXT, sha256: 'f'.repeat(64), mtime: at('08:00'), jira_source: null }, check_automatic: true,
  plan: { starts_from: 'main', files: [{ path: 'src/greeting.ts', sensitive: false }], scoped: true, waits_for: [], size: 'small', kind: 'change', points: 2 },
  check: { check: { status: 'checked', output: { paraphrase: 'The planned ticket of the fixture.', findings: [], files: [{ path: 'src/greeting.ts', action: 'modify' }], verdict: 'ready' }, error: null, model: null, cost_usd: 0.4, ended_at: at('08:30'),
    own_steps: [{ id: 'plan_security', findings: 'fix', output: { summary: 'Read the plan and the greeting it changes.', findings: [] } }] }, stale: false, running: false, check_reason: null,
    step_lines: [{ text: 'Plan security read this plan and found nothing. Read the plan and the greeting it changes.', failed: false, run: { model: 'claude-opus-5-5', cost_usd: 0.31, ms: 125_000 } }] },
  check_rounds: 1, check_usd: 0.4, check_usd_complete: true, check_round_list: [{ ended_at: at('08:30'), mode: 'full', verdict: 'ready', cost_usd: 0.4 }],
  history: [{ ts: at('08:30'), kind: 'checked', by: 'factory', text: 'Checked: ready' }, { ts: at('08:00'), kind: 'created', by: 'context_owner', text: 'Task file written.' }], plan_approved_at: null, planner_session: null, prototypes: [],
};

// ---------- Goals and Stats: two weeks of the same tickets, costs and runs ----------

const measure = (value: number): GoalsMeasure => ({ value, known: 1, unknown: 0 });
const series = (sum: number, points: number, tasks: number): GoalsSeries => ({ sum, points, tasks, per_point: points === 0 ? null : sum / points, covered: 1, partial: 0, unknown: 0, unpointed: 0 });
// An elapsed time's series: none of its Tasks timed from an estimated first write.
const interval = (sum: number, points: number, tasks: number) => ({ ...series(sum, points, tasks), estimated: 0 });
const ACTIONS: GoalsActions = { say: 1, settle: 0, accept: 0, quick_fix: 0 };
// Every fixture Task's first write is recorded, not estimated from a Task check.
const RECORDED_WRITE = { first_write_estimated: false };

function goalsTicket(ticket: string, points: number, day: string, usd: number, hours: number, workspace = WS): GoalsTicket {
  return {
    ...RECORDED_WRITE, workspace, ticket, points, engine: 'classic', runs: 1, first_write: at('08:00', day), first_start: at('09:00', day), first_ready: at(`${String(9 + hours).padStart(2, '0')}:00`, day),
    landed_at: at('18:00', day), landing: 'merge_request', merged_at: at('18:00', day), to_merge_s: 9 * 3600, to_ready_s: hours * 3600,
    claude_usd: measure(usd), claude_tokens: measure(usd * 100_000), codex_tokens: measure(40_000), actions: ACTIONS, actions_partial: false, findings_at_accept: 0, findings_unknown: 0,
    question_responses: { implementer: { answered: 0, duration: measure(0) }, coordinator: { answered: 0, duration: measure(0) } }, plan_approval_count: 1, plan_approval_times: [at('08:30', day)],
  };
}

function goalsWeek(week: string, tickets: GoalsTicket[]): GoalsWeek {
  const points = tickets.reduce((sum, ticket) => sum + (ticket.points ?? 0), 0);
  const total = (pick: (ticket: GoalsTicket) => number): number => tickets.reduce((sum, ticket) => sum + pick(ticket), 0);
  const responses: GoalsWeekResponseSource = { answered: 0, duration: series(0, points, tickets.length), mean_s: null };
  return {
    week, completed: tickets.length, pointed: tickets.length, points,
    to_merge: interval(total((ticket) => ticket.to_merge_s ?? 0), points, tickets.length), to_ready: interval(total((ticket) => ticket.to_ready_s ?? 0), points, tickets.length),
    claude_usd: series(total((ticket) => ticket.claude_usd.value ?? 0), points, tickets.length), claude_tokens: series(total((ticket) => ticket.claude_tokens.value ?? 0), points, tickets.length),
    codex_tokens: series(total((ticket) => ticket.codex_tokens.value ?? 0), points, tickets.length),
    actions: { say: tickets.length, settle: 0, accept: 0, quick_fix: 0 }, actions_partial: 0, findings_at_accept: 0, findings_unknown: 0,
    question_responses: { implementer: responses, coordinator: responses }, plan_approval_count: tickets.length,
    human_mr_findings: { findings: 1, covered: 1, pending: 0, gaps: 0 }, recorded_linked_bugs: { known: 0, merge_time_known: 0, link_gaps: 0, maturity: 'immature' }, tickets,
  };
}

// The weeks by their Monday, newest first: this one (of DAY) and the one before, whose first Task is
// the factory's own workspace's (the Goals page's factory group).
const WEEKS: GoalsWeek[] = [
  goalsWeek('2026-12-07', [goalsTicket('SF-3', 3, '2026-12-09', 4.5, 3)]),
  goalsWeek('2026-11-30', [goalsTicket('SF-90', 5, '2026-12-02', 7.25, 5, FACTORY_WORKSPACE), goalsTicket('SF-91', 2, '2026-12-03', 2.1, 2)]),
];

// A group's Tasks with their median hours from the first Start to ready and to landed.
function goalsGroup(tickets: readonly GoalsTicket[]) {
  const median = (end: (ticket: GoalsTicket) => string | null): number | null => {
    const hours = tickets.flatMap((ticket) => {
      const ts = end(ticket);
      return ts === null ? [] : [(Date.parse(ts) - Date.parse(ticket.first_start)) / 3_600_000];
    }).sort((a, b) => a - b);
    const middle = Math.floor(hours.length / 2);
    return hours.length === 0 ? null : hours.length % 2 === 1 ? hours[middle]! : (hours[middle - 1]! + hours[middle]!) / 2;
  };
  return { completed: tickets.length, median_start_to_ready_h: median((ticket) => ticket.first_ready), median_start_to_landed_h: median((ticket) => ticket.landed_at) };
}

// The overview's 12 Mondays up to this week's, newest first, each week's Tasks split into the
// factory's own workspace's and the product workspaces'; the two weeks above hold the landings.
const GOALS_OVERVIEW = {
  overview: {
    first_pointed_week: WEEKS.at(-1)!.week,
    weeks: Array.from({ length: 12 }, (_, index) => {
      const monday = new Date(Date.parse(`${WEEKS[0]!.week}T00:00:00.000Z`) - index * 7 * 86_400_000).toISOString().slice(0, 10);
      const week = WEEKS.find((row) => row.week === monday);
      const tickets = week?.tickets ?? [];
      const actions = week?.actions ?? { say: 0, settle: 0, accept: 0, quick_fix: 0 };
      const done = actions.say + actions.settle + actions.accept + actions.quick_fix;
      return {
        week: monday, factory: goalsGroup(tickets.filter((ticket) => ticket.workspace === FACTORY_WORKSPACE)),
        product: goalsGroup(tickets.filter((ticket) => ticket.workspace !== FACTORY_WORKSPACE)), actions, actions_partial: week?.actions_partial ?? 0,
        actions_per_task: tickets.length === 0 ? null : done / tickets.length,
        claude_usd: week?.claude_usd ?? series(0, 0, 0), to_ready: week?.to_ready ?? interval(0, 0, 0), to_merge: week?.to_merge ?? interval(0, 0, 0),
      };
    }),
  },
};

const GOALS: GoalsPayload = {
  ...GOALS_OVERVIEW, generated_at: at('11:00'), workspace: null, workspaces: [WS, FACTORY_WORKSPACE], weeks: WEEKS, engines: { classic: WEEKS, workflow: [] },
  coverage: { completed: 3, pointed: 3, undated: [] }, notes: { truncated: 0, unreadable: 0, events_skipped: 0 }, budget_calibration: null,
};

const COST_ROLES: readonly StatsCostRole[] = ['implementer', 'claude_review', 'simplify', 'last_review', 'task_check', 'digest', 'explanation'];
const cost = (implementer: number, review: number): Record<StatsCostRole, number> => ({ ...Object.fromEntries(COST_ROLES.map((role) => [role, 0])), implementer, claude_review: review }) as Record<StatsCostRole, number>;
const TOKENS: StatsGateTokens = { input: 30_000, cached_input: 10_000, output: 4_000 };
const STATS_DAYS: StatsDayRow[] = ['2026-12-02', '2026-12-03', '2026-12-04', '2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10'].map((day, index) => ({
  day, cost: cost([6.1, 1.6, 0.8, 2.4, 1.2, 3.9, 1.1][index]!, [1.15, 0.5, 0.2, 0.6, 0.3, 0.6, 0.15][index]!), codex_tokens: TOKENS, started: index % 3 === 0 ? 2 : 1,
}));
const findings = (blocker: number, major: number, nit: number): StatsFindings => ({ blocker, major, nit });
const arm = (name: 'on' | 'off'): StatsArmRow => ({ arm: name, jobs: 2, delivered: 2, aborted: 0, cost_usd: 8, cost_complete: true, usd_per_delivered: 4, median_iterations: 2, codex_findings: 3, codex_findings_per_job: 1.5 });
const opinion: StatsSecondOpinion = { iterations: 4, caught: 1, findings: 2, fixed: 2, cases: [] };

const STATS: StatsPayload = {
  generated_at: at('11:00'), period: { from: '2026-12-04', to: DAY }, workspaces: [WS], now: { running: 1, waiting_for_you: 1, paused: 0, queued: 0 },
  totals: { cost_usd: 20.6, codex_tokens: { input: 210_000, cached_input: 70_000, output: 28_000 }, jobs_started: 10, jobs_finished: { total: 3, pushed: 3, aborted: 0, failed: 0 }, median_time_to_ready_s: 3 * 3600, median_iterations: 2 },
  days_rows: STATS_DAYS,
  roles: [
    { role: 'implementer', cost_usd: 17.1, complete: true, tokens: { input: 900_000, output: 60_000 }, runs: 14 },
    { role: 'claude_review', cost_usd: 3.5, complete: true, tokens: { input: 300_000, output: 20_000 }, runs: 6 },
    { role: 'codex_gate', cost_usd: null, complete: true, tokens: TOKENS, runs: 7 },
  ],
  by_workspace: [{ workspace: WS, cost: { implementer: 17.1, claude_review: 3.5, simplify: 0, last_review: 0, task_check: 0, explanation: 0 }, total_usd: 20.6, codex_tokens: 308_000, jobs_started: 10, median_time_to_ready_s: 3 * 3600 }],
  stages: [
    { stage: 'claude_review', runs: 6, failed: 0, findings: findings(0, 2, 3), fixed: 2, tickets: 3, cost_usd: 3.5, tokens: { input: 300_000, output: 20_000 } },
    { stage: 'codex_gate', runs: 7, failed: 0, findings: findings(1, 3, 4), fixed: 4, tickets: 3, cost_usd: null, tokens: TOKENS },
  ],
  task_check_modes: [{ mode: 'full', runs: 3, failed: 0, cost_usd: 1.2, cost_complete: true, usd_per_run: 0.4, started: 3, over_two: 0, over_two_share: 0 }],
  second_opinion: { codex_after_claude: opinion, claude_after_codex: opinion },
  arms: [arm('on'), arm('off')],
  arms_fix_session: [{ ...arm('on'), arm: 'fresh', mean_iterations: 2, fix_round_usd: 1.5, fix_round_complete: true }],
  arms_findings_checklist: [{ ...arm('on'), arm: 'with', codex_fix_verdicts: 2, codex_fix_verdicts_per_job: 1, mean_iterations: 2, implementer_usd: 6, implementer_complete: true, implementer_usd_per_delivered: 3 }],
  simplify: { offered: 1, taken: 1, skipped: 0 },
  jobs: [{
    workspace: WS, ticket: 'SF-3', archived: false, title: 'Say goodbye', state: 'pushed', created_at: at('10:00', '2026-12-09'), iterations: 2, cost_usd: 4.5, cost_complete: true,
    codex_tokens: 40_000, claude: findings(0, 1, 1), codex: findings(0, 1, 2), time_to_ready_s: 3 * 3600, plan_checks: 1, plan_check_usd: 0.4, plan_check_usd_complete: true,
  }],
  warnings: [], notes: { truncated: 0, unreadable: 0, events_skipped: 0, digest_excluded: false },
};

// ---------- The other data pages: one record each ----------

// The digest: two hand-overs waiting (one six days old), a risk, the dailies of both workspaces
// (done today, an item of 20 tickets), two pauses older than a week, five colleagues' landings.
const en = (text: string): { text: string; en: string } => ({ text, en: text });
const theme = (topic: string, text: string, tickets: string[]): DigestItem => ({ topic: en(topic), text: en(text), tickets });
const colleague = (n: number, time: string, day: string, subject: string): DigestLanded => ({
  sha: `c0ffee${n}0`, full_sha: `c0ffee${n}0${'0'.repeat(30)}`, author: 'Colleague', mine: false, date: at(time, day), subject, ticket: `SF-${30 + n}`, dirs: ['src'], stat: '2 files, +10 −2',
});
const progress = (ticket: string, title: string, state: JobState, since: string, workspace = WS): DigestInProgress => ({ workspace, app: workspace, ticket, title, state, stop_code: null, iteration: 2, since });
const DIGEST: DigestRecord = {
  id: '20261210T080000Z', started_at: at('08:00'), ended_at: at('08:02'), period: { from: at('08:00', '2026-12-09'), to: at('08:00') }, language: 'en',
  daily_days: { yesterday: { from: at('00:00', '2026-12-09'), to: at('00:00') }, today: { from: at('00:00'), to: at('08:00') } },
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
    { app: WS, workspaces: [WS], commits: [{ sha: BASE.slice(0, 8), ref: 'main', date: at('16:00', '2026-12-09'), subject: 'feat(SF-3): Say goodbye', workspace: WS }], jobs: [] },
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
const DIGESTS: DigestList = { running: false, digests: [{ id: DIGEST.id, trigger: 'scheduled', ended_at: DIGEST.ended_at }] };

// Two skills in use and one that is not, a listed one that is not installed, and the factory's own
// workspace, whose workflow could not be read.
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

// ---------- The replies ----------

// One event of the change feed (GET api/stream): its name and its data, sent as JSON.
export interface FixtureEvent {
  event: string;
  data: unknown;
}

// The feed's events on connect: the health checks, the coordinator, the jobs, the workspaces and the
// tickets; for a page that follows a job (job: "<ws>/<ticket>"), its detail too.
export function streamEvents(job: string | null): FixtureEvent[] {
  const events: FixtureEvent[] = [
    { event: 'health', data: HEALTH }, { event: 'coordinator', data: {} }, { event: 'jobs', data: { jobs: JOBS, landings: LANDINGS, remote: false } satisfies JobsPayload },
    { event: 'workspaces', data: WORKSPACES }, { event: 'tickets', data: TICKETS },
  ];
  const row = JOBS.find((each) => `${each.workspace}/${each.ticket}` === job);
  return row === undefined ? events : [...events, { event: 'job', data: detail(row) }];
}

// The jobs' Reports by their reads' paths: a Stream's round reads its Done section for its row and its end.
const REPORTS: Readonly<Record<string, string>> = {
  [`/api/jobs/${WS}/${READY.ticket}/iterations/1/report`]: '# Report: SF-1, iteration 1\n\n## Done\n\n- **Greeting:** `greeting()` names the whole world.\n- The page shows it in two places:\n  - the header of each screen\n- The old text is gone.\n\n## Checks\n\nnpm test: pass\n',
  [`/api/jobs/${WS}/${E2E_RUNNING.ticket}/iterations/1/report`]: '# Report: SF-6, iteration 1\n\n## Done\n\n- **Progress:** the card counts the specs with `specsDone()`.\n- The note shows in two places:\n  - the card on the board\n- The old text is gone.\n\n## Checks\n\nnpm test: pass\n',
  [`/api/jobs/${WS}/${STOPPED.ticket}/iterations/3/report`]: '# Report: SF-5, iteration 3\n\n## Done\n\nThe landing holds the run queue while it updates.\n\n## Checks\n\nnpm test: pass\n',
};

// A reply of the fixture, of an explicit kind: JSON (body: the value, sent as
// application/json; charset=utf-8), or text (body: the text, sent as contentType).
export type FixtureReply = { kind: 'json'; body: unknown } | { kind: 'text'; body: string; contentType: string };
export const json = (body: unknown): FixtureReply => ({ kind: 'json', body });
export const text = (body: string, contentType: string): FixtureReply => ({ kind: 'text', body, contentType });

// The reply to a GET of the page (path: after the origin, without its query), or undefined for a
// path it does not read: a 404. The Report as Markdown text, as the real route sends it; every
// other reply JSON.
export function fixtureReply(path: string, query: URLSearchParams): FixtureReply | undefined {
  const found = jsonReply(path, query);
  return Object.hasOwn(REPORTS, path) ? text(REPORTS[path]!, 'text/markdown; charset=utf-8') : found === undefined ? undefined : json(found);
}

// The JSON value of a reply (fixtureReply), or undefined for a path the page does not read.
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
    const stream = ready ? STREAM : row.ticket === STOPPED.ticket ? STOP_STREAM : row === E2E_RUNNING ? E2E_STREAM : HELD_STREAMS[row.ticket] ?? [];
    switch (job[3]) {
      case undefined: return detail(row);
      case 'stream': return { entries: query.get('from') === '0' ? stream : [], next: stream.length, end: true } satisfies StreamPage;
      case 'changes': return query.has('from') ? (ready ? CHANGES_LIST : { files: [], more: false }) : CHANGES_INDEX;
      case 'file': return query.get('at') === 'base' ? FILE_BEFORE : FILE_AFTER;
      default: return ready ? MR_VIEW : row === LANDING ? LANDING_MR_VIEW : previewedJob(row) ? { ...MR_VIEW, branch: row.branch, branch_editable: false, editable: false, readonly_reason: 'The branch is in your checkout.' } : undefined;
    }
  }
  const replies: Readonly<Record<string, () => unknown>> = {
    '/api/jobs': () => ({ jobs: JOBS, landings: LANDINGS, remote: false } satisfies JobsPayload),
    '/api/health': () => HEALTH,
    '/api/coordinator': () => COORDINATOR,
    '/api/goals': () => GOALS,
    '/api/stats': () => STATS,
    '/api/workflows': () => workflowView(query.get('workspace') ?? WS, [WS, FACTORY_WORKSPACE], lastMessages(MESSAGE_RUNS)),
    '/api/digests': () => DIGESTS,
    [`/api/digests/${DIGEST.id}`]: () => DIGEST,
    '/api/workspaces': () => WORKSPACES,
    [`/api/workspaces/${WS}/workflow-overlay`]: () => workflowFile(WS),
    '/api/skills': () => SKILLS,
    '/api/skills/fixture-skill': () => SKILL_TEXT,
    '/api/worklog': () => WORKLOG,
    [`/api/worklog/${WORKLOG_DAY.date}`]: () => WORKLOG_DAY,
    [`/api/tickets/${WS}/SF-4/page`]: () => TICKET_PAGE,
    [`/api/tickets/${WS}/SF-4/planner`]: () => ({ session: null, prototypes: [] }),
  };
  return Object.hasOwn(replies, path) ? replies[path]!() : undefined;
}
