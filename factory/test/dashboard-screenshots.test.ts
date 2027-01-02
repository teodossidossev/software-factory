// The dashboard screenshots a dashboard change carries (src/dashboard-screenshots.ts): which pages a
// change shows (its files, a rename's old path too, the older meta.json's changed_files only without
// files), the factory's own workspace only; the capture kept as one attempt only when every page and
// theme is there as a PNG within its bounds (src/result-evidence.ts saveDashboardScreenshots); the
// published capture verified on every read against the labels it recorded (a partial set, a linked,
// hard-linked or corrupt PNG, an older iteration's capture and one without recorded labels count as
// none); the host's capture through bwrap (a pass-through bwrap here: a nested one cannot run where
// the tests do) with the change's own fixture worker, the driver and a fake Chrome
// (test/support/fake-chrome.ts), the worktree's pages, readiness checks and replies used, its
// failures (compile, exports, selection, the fixture worker's exit, overflow, invalid messages,
// errors and time) and its cancel, the scratch folder gone after each; the readiness of Stats, New
// ticket, the planned ticket, the Board and others; where a Chrome is installed, every page of this
// checkout's dashboard captured with it through the pass-through bwrap (and #workflow on an older api/workflows answer without action_settings), and where the real bubblewrap starts too, one capture in both for real, with a
// worktree script run in the worker's own sandbox; and the fixture replies.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, cp, link, mkdir, mkdtemp, readdir, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { PACKAGE_ROOT } from '../src/package-root.js';
import {
  browserMount, CaptureAborted, capturedSince, captureSandboxArgs, changedPathsOf, chromePath, dashboardEligiblePaths, dashboardHashes, dashboardLabels, INSTALLED_MAPPING, PAGE_TIMEOUT_MS, type PageReadiness, PAGES, type Readiness,
  publishedSince, screenshotsApply, installMount, screenshotsReady, sweepScratch, verifiedScreenshots,
} from '../src/dashboard-screenshots.js';
import { captureDashboard } from '../src/dashboard-capture-host.js';
import { pageScripts, readinessScript } from '../src/dashboard-capture.js';
import { DASHBOARD_SCRIPTS } from '../src/dashboard.js';
import { fixtureReply, streamEvents, THEMES } from '../src/dashboard-fixtures.js';
import { FIRST_FILE } from '../src/dashboard-fixture-workflow.js';
import { kindId } from '../src/findings-kinds.js';
import { chatLink } from '../src/coordinator.js';
import { isDraft } from '../src/task-file.js';
import type { DeliveryView } from '../src/dashboard-delivery.js';
import type { MessageView } from '../src/dashboard-messages.js';
import { workflowFileProblem } from '../src/dashboard-own-workflow-editor.js';
import { readWorkflowFile, type WorkflowFilePayload, type WorkflowViewPayload } from '../src/dashboard-workflow.js';
import { loadConfig } from '../src/config.js';
import { saveRegistry, type Workspace } from '../src/registry.js';
import type { WorkflowListPayload } from '../src/dashboard-workflow-catalog.js';
import type { OpenedOverlay } from '../src/workflow-overlay.js';
import type { ArchivedMrView } from '../src/dashboard-reads.js';
import { type IterationMeta, type Job, JobStore } from '../src/jobs.js';
import { type DashboardScreenshotsPorts, DashboardScreenshotsStep } from '../src/execution/dashboard-screenshots-step.js';
import { answerNext, waitingStop } from '../src/execution/reader-fix.js';
import type { RunningReview } from '../src/execution/shared.js';
import { NO_TEST_COMMAND } from '../src/execution/workflow-dispatch-pickup.js';
import { judgementStop } from '../src/own-step-result.js';
import { parseResult, type ReviewResult } from '../src/review-results.js';
import { type DashboardShot, MAX_DASHBOARD_ATTEMPT_BYTES, saveDashboardScreenshots } from '../src/result-evidence.js';
import { MAX_SCREENSHOT_BYTES, PNG_SIGNATURE } from '../src/e2e-artifacts.js';
import { readCommandAttempt } from '../src/review-result-store.js';
import { hiddenMounts } from '../src/test-command.js';
import { testEntry } from '../src/test-entries.js';
import { served } from './support/dashboard-client.js';
import { fetchesIn, ONE_PIXEL_PNG, seedFixturePackage, writeFakeChrome } from './support/fake-chrome.js';
import { loadPage, type Page } from './support/fake-dom.js';
import { BWRAP_CANNOT_START, bubblewrapStarts } from './support/harness.js';

const root = await mkdtemp(join(tmpdir(), 'sf-dashboard-shots-'));
after(() => rm(root, { recursive: true, force: true }));
// The Chrome or Chromium this host has (the capture's candidates), found before any test is
// registered: a top-level await between tests lets the runner end the file, and remove root, while
// the later tests still run.
const realChrome = await chromePath({}).catch(() => undefined);
// Whether Chrome's socket fits under this host's temporary folder: the tests' scratch parent, the
// capture's scratch folder and its tmp, then Chrome's own folder (a Unix socket's path: 107 bytes).
const socketFits = join(realpathSync(tmpdir()), 'sfd-XXXXXX', 'sf-dashboard-XXXXXX', 'driver', 'tmp', 'com.google.Chrome.XXXXXX', 'SingletonSocket').length <= 107;
const browserSkip = (): string | false => (realChrome === undefined ? 'no Chrome or Chromium is installed here'
  : !socketFits ? 'the temporary folder\'s path is too long for Chrome\'s socket (set a shorter TMPDIR)' : false);
// The same for a Chrome that a test starts itself, whose folder stands right under the temporary one.
const pageSkip = realChrome === undefined ? 'no Chrome or Chromium is installed here'
  : join(tmpdir(), 'com.google.Chrome.XXXXXX', 'SingletonSocket').length > 107 ? 'the temporary folder\'s path is too long for Chrome\'s socket (set a shorter TMPDIR)' : false;
const J = '#fixture/SF-1';
// The Board with a search that leaves a card in each group of Needs you and one with the coordinator.
const GARDEN = '#board?q=garden';
const ALL = [...PAGES.keys()];
const S2 = '#fixture/SF-2';
const S3 = '#fixture/SF-3';
const S5 = '#fixture/SF-5';
// The stop of a workspace without a test command, which another ticket shares.
const UNTESTED = '#fixture/SF-45';
const S6 = '#fixture/SF-6';
// The factory's landing job's Merge request screen and its archived run's, in PAGES order.
const LANDING_MR = ['#software-factory/SF-6/mr', '#archive/software-factory/SF-6/2026-12-09T09%3A00%3A00.000Z/mr'];
// The archived run of own steps, whose page shows their results.
const RESULTS = '#archive/fixture/SF-36/2026-12-10T09%3A00%3A00.000Z/mr';
// The jobs of a workspace's own steps, in PAGES order: the Stream of the running step, then the Result of
// the completed workflow.
const RUNNING_STEP = '#fixture/SF-17';
const COMPLETED = '#fixture/SF-18';
// The two stops of a workflow step's command.
const COMMANDS = ['#fixture/SF-19', '#fixture/SF-20'];
const QUESTION = '#fixture/SF-23';
// The question that offers the drafts of a step.
const DRAFTS = '#fixture/SF-47';
// The stop at a judgement, which the stop words and the step in place draw.
const JUDGED = '#fixture/SF-30';
// The question at a used-up edge.
const CAPPED = '#fixture/SF-31';
// The stop after Implement whose step has saved its answer.
const ANSWER_SAVED = '#fixture/SF-43';
const OWN_WORKFLOW = [RUNNING_STEP, COMPLETED];
// The Stream of a handed-over job, whose panel takes a message.
const HANDED_OVER = '#fixture/SF-11';
// The Merge request screens of the four managed previews, in PAGES order.
const PREVIEW_MR = ['SF-11', 'SF-12', 'SF-13', 'SF-14'].map((ticket) => `#fixture/${ticket}/mr`);
// The shared pages: the job at work (S2) and the preparing one (S6) too, as app.css draws the message
// row of the one and the Tests cell of the other, and every Merge request screen, so a change of
// factory/static/ shows each.
const SHARED = ['#board', '#workflow', '#stats', J, S2, S5, S6, `${J}/mr`, `${J}/changes`, ...LANDING_MR];
// The pages of two workflows of the list: one that can be used, and one that names a missing skill.
const SYMPHONY = '#workflows?ws=fixture&id=symphony';
const READ_GUIDE = '#workflows?ws=fixture&id=read-guide';
const QUICK_CHECK = '#workflows?ws=fixture&id=quick-check';
const SYMPHONY_EDIT = '#workflows?ws=fixture&id=symphony&mode=edit';
// The setups of New workflow and Import workflow.
const NEW_WORKFLOW = '#workflows?ws=fixture&mode=new';
const IMPORT_WORKFLOW = '#workflows?ws=fixture&mode=import';
// The step of a job that Codex reads, in the settings of the second workspace.
const CODEX_STEP = '#workflow/software-factory:change_wording';
// Its step that reads the Task before the Implementer begins.
const READER = '#workflow/software-factory:read_task';
// The comparison at that step's rows.
const COMPARE_READER = `${READER}?view=compare`;
// The pages of Settings, in the order of its menu. Workflows, its other page, is #workflows.
const SETTINGS = ['#settings/workspaces', '#settings/skills', '#settings/digest', '#settings/worklog'];
const FACTORY = { name: 'software-factory' };
// The installed mapping, for the selections below.
const dashboardHashesOf = (paths: readonly string[]): string[] => dashboardHashes(paths, INSTALLED_MAPPING);

// The page of a checked plan and that of a draft.
const PLANS = ['#fixture/SF-4/ticket', '#fixture/SF-52/ticket'];

test('each file of factory/web/ shows its pages; every other file there and every file of factory/static/ the shared ones; other paths none; each page once, in PAGES order', () => {
  const cases: Array<[string, string[]]> = [
    // A change that deletes home.ts still asks for its page.
    ['board.ts', ['#board', GARDEN]], ['board-cards.ts', ['#board', GARDEN]], ['coordinator.ts', ['#board', GARDEN]], ['home.ts', ['#board']],
    // The list of the workflows, whose names a new one asks for, and the same names and marks in New ticket.
    ['workflows.ts', ['#workflows', NEW_WORKFLOW, IMPORT_WORKFLOW, '#new-ticket']],
    // "Make default" in its rows.
    ['workflow-default.ts', ['#workflows']],
    // The page of one of them: its steps, which the scripts of the settings draw, a file with a problem and
    // a file of differences, whose values have their sources. The editor and the two setups are modes of it.
    ['workflow-file.ts', [SYMPHONY, READ_GUIDE, QUICK_CHECK, SYMPHONY_EDIT, NEW_WORKFLOW, IMPORT_WORKFLOW]],
    ['workflow-file-editor.ts', [SYMPHONY_EDIT, NEW_WORKFLOW, IMPORT_WORKFLOW]],
    ['workflow-file-start.ts', [NEW_WORKFLOW, IMPORT_WORKFLOW]],
    // The page's head with the button of the third view, and that view, from its top and at one step.
    ['workflow-view.ts', ['#workflow', '#workflow?view=compare', COMPARE_READER, SYMPHONY]], ['workflow-compare.ts', ['#workflow?view=compare', COMPARE_READER]], ['workflow-graph.ts', ['#workflow']],
    // The planning rows, and a model in words, which the planned ticket's page writes too.
    ['workflow-planning.ts', ['#workflow', READER, SYMPHONY, '#fixture/SF-4/ticket']],
    // The workspace's file as the page's second view: what keeps it, and what draws it.
    ['workflow-editor.ts', ['#workflow', '#workflow?view=yaml', SYMPHONY_EDIT]], ['workflow-yaml.ts', ['#workflow?view=yaml', READ_GUIDE, SYMPHONY_EDIT]],
    // "Add a step", a row of the rail.
    ['workflow-step.ts', ['#workflow', READER]],
    // The rows of the form's values and their controls: the pages of one step, of the plan check and of
    // that step's values for all workspaces; the rows alone also of the Codex gate, whose lists have no control.
    // The part after the job, and a message's details, which the details' own script opens too.
    ['workflow-landing.ts', ['#workflow', '#workflow/tell_team']],
    // The comparison has the words of the rows, and a panel of the details once a cell is open.
    ['workflow-details.ts', ['#workflow/implement', '#workflow/plan:task_check', '#workflow/tell_team', READER, '#workflow?view=compare', COMPARE_READER, SYMPHONY]], ['workflow-settings.ts', ['#workflow/implement', '#workflow/plan:task_check', '#workflow/_shared:implement', '#workflow/codex_gate', CODEX_STEP, READER, '#workflow?view=compare', COMPARE_READER, SYMPHONY, QUICK_CHECK]], ['workflow-form.ts', ['#workflow/implement', '#workflow/plan:task_check', '#workflow/_shared:implement', READER]],
    // The page of Stats and Recurring findings, which it leads to and counts, and what Stats draws of the
    // weekly delivery; its warnings and jobs share a script with the Digest.
    ['stats-page.ts', ['#stats', '#settings/checks']], ['checks.ts', ['#stats', '#settings/checks']], ['goals.ts', ['#stats']], ['reports.ts', ['#digest', '#stats']],
    // The Digest page's words and Copy and the controls of Digest settings share one script; the
    // Digest's cards and footer have their own.
    ['digest-brief.ts', ['#digest', '#settings/digest']], ['digest-cards.ts', ['#digest']],
    // The pages of Settings: the script that shows them, and the one that draws Skills;
    // setup.ts and worklog.ts keep New ticket and Worklog; worklog.ts draws the Digest's Worklog row too.
    ['settings.ts', SETTINGS], ['skills.ts', ['#settings/skills']],
    ['worklog.ts', ['#digest', '#settings/worklog', '#worklog']], ['worklog-day.ts', ['#worklog']], ['ticket-page.ts', PLANS], ['ticket-images.ts', [...PLANS, '#new-ticket']], ['planner.ts', PLANS], ['setup.ts', ['#settings/workspaces', '#settings/digest', ...PLANS, '#new-ticket']],
    // New ticket's form, and a ticket's plan with its source.
    ['planning-source.ts', ['#fixture/SF-4/ticket', '#new-ticket']],
    // The stop card's files show the stopped job too (SF-5, its gate_rounds stop); the stop words and
    // the job's screens also the workflow agents' two stops (SF-9, SF-10), a pinned skill's stop (SF-15),
    // a failed hook's (SF-16) and the board; the Merge request screen's files every Merge request
    // screen: the ready job's, the landing job's and the archived run's.
    // The composer's also those of a workflow without an Implementer, which has its actions there: the
    // running step's, the completed job's, a command's two stops and the question's. All three also the
    // stop after Implement, whose words, block and button they draw. The composer also draws the panel of
    // a handed-over job. The card of a stop is its own script's, on the page of each kind of stop.
    // A question's words are the card's own, with drafts and without.
    ['job-stop.ts', [S5, UNTESTED, '#fixture/SF-9', '#fixture/SF-10', '#fixture/SF-15', '#fixture/SF-16', ...COMMANDS, QUESTION, DRAFTS, JUDGED, CAPPED, ANSWER_SAVED]],
    ['job-drafts.ts', [QUESTION, DRAFTS]],
    ['composer.ts', [J, S2, S5, UNTESTED, `${J}/mr`, RUNNING_STEP, COMPLETED, ...COMMANDS, QUESTION, DRAFTS, CAPPED, ANSWER_SAVED, ...LANDING_MR, HANDED_OVER]], ['last-review.ts', [J, COMPLETED]], ['stop-words.ts', ['#board', J, S5, UNTESTED, '#fixture/SF-9', '#fixture/SF-10', '#fixture/SF-15', '#fixture/SF-16', ...COMMANDS, QUESTION, DRAFTS, JUDGED, CAPPED, ANSWER_SAVED]], ['review-results.ts', [J, S5, `${J}/mr`, RUNNING_STEP, COMPLETED, ...COMMANDS, DRAFTS, RESULTS]],
    // What an archived run of own steps left, on the page that the script of the merge request opens.
    ['archived-results.ts', [RESULTS]],
    // The preparing job's strip shows how far the e2e run is (SF-6), and the job at work a long record
    // at its end with the message row in one line (SF-2); the job's screens and the
    // Merge request screen's layout also the Merge request screens of the four managed previews
    // (SF-11 to SF-14). The page's head, its screens and its rounds each show what they draw of the jobs
    // of own steps, which have no Changes and no Merge request view.
    ['job-page.ts', [J, S2, S5, S6, `${J}/mr`, `${J}/changes`, ...OWN_WORKFLOW, DRAFTS, ...LANDING_MR]],
    ['job-screens.ts', [...PLANS, J, S5, `${J}/mr`, `${J}/changes`, '#fixture/SF-9', '#fixture/SF-10', '#fixture/SF-15', '#fixture/SF-16', ...OWN_WORKFLOW, ANSWER_SAVED, ...LANDING_MR, ...PREVIEW_MR]],
    // The row of steps in the head of every job, those of a workflow without an Implementer, and the
    // Board, whose cards say the step.
    ['job-own-steps.ts', ['#board', J, S6, `${J}/mr`, `${J}/changes`, RUNNING_STEP, COMPLETED, ...COMMANDS, DRAFTS, JUDGED, CAPPED]],
    // The files of the completed job's command, and of the archived run's.
    ['step-files.ts', [COMPLETED, RESULTS]],
    // The confirmation of workflow proposals: the stopped job's pending batch above its composer.
    ['workflow-confirmation.ts', [S5]],
    // Rounds and waiting: the pushed job, whose explanation opens it, and the stopped job, which has
    // rounds and an open stop. The explanations also on Stats. The script draws the line and the card at
    // the end of each round too, so it has the pages of the rounds.
    ['round-causes.ts', [J, S2, S3, S5, S6, `${J}/mr`, `${J}/changes`, RUNNING_STEP, COMPLETED]],['watcher.ts', ['#stats', S3]],
    // The test runs in the Stream: the preparing job's, which has the ones on GitHub.
    ['test-entries.ts', [S6]],
    ['job-rounds.ts', [J, S2, S5, S6, `${J}/mr`, `${J}/changes`, RUNNING_STEP, COMPLETED]], ['job-delivery.ts', [`${J}/mr`, ...LANDING_MR, RESULTS, ...PREVIEW_MR]], ['landing-messages.ts', ['#workflow/tell_team', LANDING_MR[1]!]], ['push-approval.ts', [J, `${J}/mr`]],
    ['routing.ts', ['#board', '#workflow', '#stats', J, S2, S5, S6, `${J}/mr`, `${J}/changes`, ...LANDING_MR]],
  ];
  for (const [name, hashes] of cases) {
    assert.deepEqual(dashboardHashesOf([`factory/web/${name}`]), hashes, name);
  }
  const shared = ALL.filter((hash) => SHARED.includes(hash));
  for (const path of ['factory/web/core.ts', 'factory/web/types.d.ts', 'factory/web/DESIGN.md', 'factory/web/nested/board.ts', 'factory/static/app.css', 'factory/static/dashboard.html']) {
    assert.deepEqual(dashboardHashesOf([path]), shared, path);
  }
  assert.deepEqual(dashboardHashesOf(['factory/static/app.css']).filter((hash) => hash.endsWith('/mr')), [`${J}/mr`, ...LANDING_MR]);
  for (const path of ['factory/src/dashboard.ts', 'web/board.ts', 'factory/webx/board.ts', 'factory/staticx.css', 'README.md']) {
    assert.deepEqual(dashboardHashesOf([path]), [], path);
  }
  // A change of the scripts that open the pages under the top bar shows every kind of page.
  const pages = ['header', 'routing', 'board', 'job-page', 'planning-source', 'reports', 'stats-page', 'worklog', 'settings'].map((name) => `factory/web/${name}.ts`);
  assert.equal(ALL.includes('#home'), false);
  const kinds = ['#board', GARDEN, J, `${J}/changes`, `${J}/mr`, PLANS[0]!, LANDING_MR[1]!, '#stats', '#settings/checks', '#digest', '#worklog', '#workflow', ...SETTINGS, '#new-ticket'];
  assert.deepEqual(kinds.filter((hash) => !dashboardHashesOf(pages).includes(hash)), []);
  // Each page once, in PAGES order, whatever the order of the files.
  assert.deepEqual(dashboardHashesOf(['factory/web/job-page.ts', 'factory/web/goals.ts', 'factory/web/board.ts', 'factory/web/home.ts', 'factory/web/board.ts']), ['#board', GARDEN, '#stats', J, S2, S5, S6, `${J}/mr`, `${J}/changes`, ...OWN_WORKFLOW, DRAFTS, ...LANDING_MR]);
  assert.deepEqual(dashboardHashesOf(['factory/web/skills.ts', 'factory/static/app.css']), [...shared, '#settings/skills'].filter((hash, index, all) => all.indexOf(hash) === index).sort((a, b) => ALL.indexOf(a) - ALL.indexOf(b)));
  assert.deepEqual(dashboardLabels(['#board', J]), ['#board [light]', '#board [dark]', `${J} [light]`, `${J} [dark]`]);
  // Recurring findings stands right after #stats in PAGES, ready with the chips of its three kinds beside
  // their examples, the line of the workspace without a grouping and the closed explanation under it; then
  // #settings, ready once the fixture workspace's row has its Edit.
  assert.deepEqual([ALL.includes('#skills') || ALL.includes('#goals'), ALL.slice(ALL.indexOf('#stats'), ALL.indexOf('#stats') + 3), PAGES.get('#settings/checks'), PAGES.get('#settings')], [
    false, ['#stats', '#settings/checks', '#settings'],
    { selector: '#checks-body:has(.ck-none ~ .ck-help:not([open])) .ck-sec .ck-facts:has(~ .ck-examples li) .st-chip', min: 3 },
    { selector: '#settings [data-workspace="fixture"] [data-ws-edit]' },
  ]);
  // Its pages right after it, in the menu's order: Workspaces ready with the fixture workspace's Edit,
  // Skills with the lines of the fixture's two skills in use, which it shows at first, and its help
  // closed, the two forms once a saved value fills them.
  assert.deepEqual(ALL.slice(ALL.indexOf('#settings') + 1, ALL.indexOf('#settings') + 5), SETTINGS);
  assert.deepEqual(SETTINGS.map((hash) => PAGES.get(hash)), [
    { selector: '#set-workspaces [data-workspace="fixture"] [data-ws-edit]' },
    { selector: '#set-skills-body:has([data-sk="used:used"][aria-pressed="true"]):has(.sk-help:not([open])) .sk-use', text: 'fixture', min: 2 },
    { selector: '#set-digest #digest-at', value: true }, { selector: '#set-worklog #worklog-hours', value: true },
  ]);
});

test('a fixture\'s own mapping selects: its pages in its PAGES order, a worktree-only page included; a page it chooses that its PAGES lacks is refused, naming the page', () => {
  const mapping = { WEB_PAGES: { 'core.ts': ['#zeta', '#alpha'], 'gone.ts': ['#nowhere'] }, SHARED: ['#alpha'], PAGES: new Map([['#alpha', { selector: '.a' }], ['#zeta', { selector: '.z' }]]) };
  assert.deepEqual(dashboardHashes(['factory/web/core.ts'], mapping), ['#alpha', '#zeta']);
  assert.deepEqual(dashboardHashes(['factory/static/app.css', 'factory/src/x.ts'], mapping), ['#alpha']);
  assert.deepEqual(dashboardHashes([], mapping), []);
  assert.throws(() => dashboardHashes(['factory/web/gone.ts'], mapping), (error: Error & { code?: string }) => error.code === 'dashboard_screenshots_missing' && error.message === 'the page #nowhere a changed file shows is not one the fixture\'s PAGES knows.');
});

test('the changed paths: the files with a rename\'s old path; the older changed_files only when the meta has no files, even an empty files list wins', () => {
  const file = (path: string, from?: string) => ({ path, status: from === undefined ? 'modified' as const : 'renamed' as const, ...(from !== undefined ? { from } : {}), sensitive: 'no' as const, scope: 'none' as const, additions: 1, deletions: 0 });
  const renamed = changedPathsOf({ files: [file('factory/src/old-goals.ts', 'factory/web/goals.ts')], changed_files: [{ path: 'factory/web/board.ts', added: 1, removed: 0 }] });
  assert.deepEqual(renamed, ['factory/src/old-goals.ts', 'factory/web/goals.ts']);
  assert.deepEqual(dashboardHashesOf(renamed), ['#stats']);
  assert.deepEqual(changedPathsOf({ changed_files: [{ path: 'factory/web/board.ts', added: 1, removed: 0 }] }), ['factory/web/board.ts']);
  assert.deepEqual(changedPathsOf({ files: [], changed_files: [{ path: 'factory/web/board.ts', added: 1, removed: 0 }] }), []);
});

// A job directory with meta.json of iteration (files: its file list; legacy: changed_files only).
async function jobWith(name: string, iteration: number, paths: string[], legacy = false): Promise<{ jobs: JobStore; job: { workspace: string; ticket: string; iteration: number } }> {
  const jobs = new JobStore(join(root, name));
  const job = { workspace: 'software-factory', ticket: 'SF-9', iteration };
  for (let number = 1; number <= iteration; number += 1) {
    const meta: Partial<IterationMeta> = {
      iteration: number, changed_files: paths.map((path) => ({ path, added: 1, removed: 0 })),
      ...(legacy ? {} : { files: paths.map((path) => ({ path, status: 'modified' as const, sensitive: 'no' as const, scope: 'none' as const, additions: 1, deletions: 0 })) }),
    };
    await mkdir(jobs.iterationDir(job.workspace, job.ticket, number), { recursive: true });
    await writeFile(join(jobs.iterationDir(job.workspace, job.ticket, number), 'meta.json'), JSON.stringify(meta));
  }
  return { jobs, job };
}

test('the factory\'s own workspace only, unless a product; the eligible paths are the iteration\'s files in factory/web/ and factory/static/ (a rename\'s old path, legacy changed_files); an iteration not published yet or without a dashboard file has none', async () => {
  assert.equal(screenshotsApply(FACTORY), true);
  assert.equal(screenshotsApply({ name: 'software-factory', product: true }), false);
  assert.equal(screenshotsApply({ name: 'app' }), false);
  const { jobs, job } = await jobWith('select', 1, ['factory/web/goals.ts', 'factory/src/a.ts', 'factory/static/app.css']);
  assert.deepEqual(await dashboardEligiblePaths(jobs, job, FACTORY), ['factory/web/goals.ts', 'factory/static/app.css']);
  assert.deepEqual(await dashboardEligiblePaths(jobs, job, { name: 'app' }), []);
  assert.deepEqual(await dashboardEligiblePaths(jobs, job, { name: 'software-factory', product: true }), []);
  assert.deepEqual(await dashboardEligiblePaths(jobs, { ...job, iteration: 0 }, FACTORY), []);
  const legacy = await jobWith('legacy', 1, ['factory/web/skills.ts'], true);
  assert.deepEqual(await dashboardEligiblePaths(legacy.jobs, legacy.job, FACTORY), ['factory/web/skills.ts']);
  const renamed = new JobStore(join(root, 'renamed'));
  const moved = { workspace: 'software-factory', ticket: 'SF-9', iteration: 1 };
  await mkdir(renamed.iterationDir(moved.workspace, moved.ticket, 1), { recursive: true });
  await writeFile(join(renamed.iterationDir(moved.workspace, moved.ticket, 1), 'meta.json'), JSON.stringify({
    iteration: 1, changed_files: [], files: [{ path: 'factory/src/old-board.ts', from: 'factory/web/board.ts', status: 'renamed', sensitive: 'no', scope: 'none', additions: 0, deletions: 0 }],
  }));
  assert.deepEqual(await dashboardEligiblePaths(renamed, moved, FACTORY), ['factory/web/board.ts']);
  const none = await jobWith('none', 1, ['factory/src/a.ts']);
  assert.deepEqual(await screenshotsReady(none.jobs, none.job, FACTORY), { eligible: false, capture: undefined });
  assert.deepEqual(await screenshotsReady(jobs, job, FACTORY), { eligible: true, capture: undefined });
  // An iteration whose meta.json cannot be read throws: the caller stops, it never skips the capture.
  await assert.rejects(dashboardEligiblePaths(jobs, { ...job, iteration: 2 }, FACTORY));
  await assert.rejects(screenshotsReady(jobs, { ...job, iteration: 2 }, FACTORY));
});

// A PNG of size bytes (its signature, then filler).
const png = (size: number, fill = 1): Buffer => Buffer.concat([PNG_SIGNATURE, Buffer.alloc(size - PNG_SIGNATURE.length, fill)]);
const shotsOf = (labels: readonly string[], size = 64): DashboardShot[] => labels.map((label, index) => ({ label, png: png(size, index + 1) }));

test('a capture is kept only whole: every page and theme once, each a PNG of at most 2 MiB, 8 MiB together; a refusal names why and leaves no folder', async () => {
  const { jobs, job } = await jobWith('keep', 1, ['factory/web/goals.ts', 'factory/web/board.ts']);
  const dir = jobs.dir(job.workspace, job.ticket);
  const labels = dashboardLabels(['#board', '#goals']);
  const refused = async (shots: DashboardShot[], expected: readonly string[], reason: RegExp): Promise<void> => {
    await assert.rejects(saveDashboardScreenshots(dir, 1, '2026-12-13T10:00:00.000Z', expected, shots), (error: Error & { code?: string }) => error.code === 'dashboard_screenshots_missing' && reason.test(error.message));
  };
  await refused(shotsOf(labels.slice(0, 3)), labels, /3 taken/);
  await refused([...shotsOf(labels.slice(0, 3)), shotsOf([labels[0]!])[0]!], labels, /not exactly one of each/);
  await refused(shotsOf([...labels.slice(0, 3), '#skills [light]']), labels, /not exactly one of each/);
  await refused(shotsOf(labels).map((shot, index) => (index === 1 ? { ...shot, png: Buffer.from('GIF89a not a png') } : shot)), labels, /#board \[dark\] is not a PNG/);
  await refused(shotsOf(labels).map((shot, index) => (index === 2 ? { ...shot, png: png(MAX_SCREENSHOT_BYTES + 1) } : shot)), labels, /#goals \[light\] is over 2 MiB/);
  const many = dashboardLabels(['#board', '#goals', '#stats']);
  await refused(shotsOf(many, MAX_SCREENSHOT_BYTES - 1), many, /over 8 MiB together/);
  await refused(shotsOf(['#board [sepia]']), ['#board [sepia]'], /not a set of page and theme labels/);
  await refused([], [], /not a set/);
  // Labels that are not pairs of one page, light then dark, are no capture's.
  await refused(shotsOf(['#board [dark]', '#board [light]']), ['#board [dark]', '#board [light]'], /not a set/);
  await refused(shotsOf(['#board [light]', '#goals [dark]']), ['#board [light]', '#goals [dark]'], /not a set/);
  assert.equal(5 * (MAX_SCREENSHOT_BYTES - 1) > MAX_DASHBOARD_ATTEMPT_BYTES, true);
  // Nothing of a refusal stays.
  assert.deepEqual(await readdir(dir).catch(() => []), ['iterations']);
  // At the bounds: kept, in the order of the labels, whatever the order of the shots.
  const result = await saveDashboardScreenshots(dir, 1, '2026-12-13T10:00:00.000Z', labels, shotsOf(labels, MAX_SCREENSHOT_BYTES).reverse());
  assert.deepEqual(result.evidence.map((entry) => [entry.path.split('/').at(-1), entry.note, entry.producer, entry.kind]), labels.map((label, index) => [`dashboard-${index + 1}.png`, label, 'dashboard_screenshots', 'screenshot']));
  assert.deepEqual([result.step, result.status, result.iteration, result.findings, result.omissions, result.dashboard_expected_labels], ['dashboard_screenshots', 'pass', 1, [], [], labels]);
  assert.deepEqual(await readCommandAttempt(jobs, job, 'dashboard_screenshots', 1, result.attempt), result);
  const verified = await verifiedScreenshots(jobs, job);
  assert.deepEqual(verified?.shots.map((shot) => shot.label), labels);
  assert.deepEqual(verified?.shots.map((shot) => shot.png.equals(png(MAX_SCREENSHOT_BYTES, labels.indexOf(shot.label) + 1))), [true, true, true, true]);
});

test('the published capture is verified on each read: a partial set, a linked, hard-linked or corrupt PNG, an older iteration\'s capture is none; only the newest counts, an older complete one never stands in for it', async () => {
  const { jobs, job } = await jobWith('verify', 2, ['factory/web/board.ts']);
  const dir = jobs.dir(job.workspace, job.ticket);
  const labels = dashboardLabels(['#board']);
  // An older iteration's capture does not count for the job's iteration.
  await saveDashboardScreenshots(dir, 1, '2026-12-13T09:00:00.000Z', labels, shotsOf(labels));
  assert.equal(await verifiedScreenshots(jobs, job), undefined);
  assert.notEqual(await verifiedScreenshots(jobs, { ...job, iteration: 1 }), undefined);
  // A capture is checked against the labels it recorded: one of other pages (a worktree-only page) is complete as it is.
  const other = dashboardLabels(['#only-here']);
  assert.deepEqual((await verifiedScreenshots(jobs, job, (await saveDashboardScreenshots(dir, 2, '2026-12-13T09:10:00.000Z', other, shotsOf(other))).attempt))?.shots.map((shot) => shot.label), other);
  const first = await saveDashboardScreenshots(dir, 2, '2026-12-13T09:20:00.000Z', labels, shotsOf(labels));
  const second = await saveDashboardScreenshots(dir, 2, '2026-12-13T09:30:00.000Z', labels, shotsOf(labels).map((shot) => ({ ...shot, png: png(80) })));
  assert.equal((await verifiedScreenshots(jobs, job))?.result.attempt, second.attempt);
  assert.equal((await verifiedScreenshots(jobs, job, first.attempt))?.result.attempt, first.attempt);
  assert.equal(publishedSince(await verifiedScreenshots(jobs, job), '2026-12-13T09:25:00.000Z'), true);
  assert.equal(publishedSince(await verifiedScreenshots(jobs, job), '2026-12-13T09:35:00.000Z'), false);
  const fileOf = (attempt: string, n: number): string => join(dir, 'evidence', 'dashboard_screenshots', attempt, `dashboard-${n}.png`);
  // The newest one's second file a link: it is none, and the complete older one never stands in for it.
  await rm(fileOf(second.attempt, 2));
  await writeFile(join(root, 'elsewhere.png'), png(80));
  await symlink(join(root, 'elsewhere.png'), fileOf(second.attempt, 2));
  assert.equal(await verifiedScreenshots(jobs, job), undefined);
  assert.equal((await verifiedScreenshots(jobs, job, first.attempt))?.result.attempt, first.attempt);
  await rm(fileOf(second.attempt, 2));
  await writeFile(fileOf(second.attempt, 2), png(80));
  assert.equal((await verifiedScreenshots(jobs, job))?.result.attempt, second.attempt);
  // A hard link and corrupt bytes: none.
  await rm(fileOf(second.attempt, 1));
  await writeFile(join(root, 'hard.png'), png(64, 1));
  await link(join(root, 'hard.png'), fileOf(second.attempt, 1));
  assert.equal(await verifiedScreenshots(jobs, job), undefined);
  await rm(fileOf(second.attempt, 1));
  await writeFile(fileOf(second.attempt, 1), Buffer.from('not a png at all'));
  assert.equal(await verifiedScreenshots(jobs, job), undefined);
  await writeFile(fileOf(second.attempt, 1), png(64, 1));
  assert.equal((await verifiedScreenshots(jobs, job))?.result.attempt, second.attempt);
  // A linked evidence folder: none.
  await rm(join(dir, 'evidence', 'dashboard_screenshots', second.attempt), { recursive: true });
  await symlink(join(dir, 'evidence', 'dashboard_screenshots', first.attempt), join(dir, 'evidence', 'dashboard_screenshots', second.attempt));
  assert.equal(await verifiedScreenshots(jobs, job), undefined);
  assert.equal(await verifiedScreenshots(jobs, { ...job, iteration: 0 }), undefined);
});

// The result file of a capture, in its job's directory.
const resultFile = (dir: string, iteration: number, attempt: string): string => join(dir, `dashboard-screenshots-${iteration}.result-${attempt}.json`);

test('a complete capture without recorded labels is none for verification and reuse, and an older one with labels is never taken instead: the step takes the screenshots again, and with the labels it goes on without a capture', async () => {
  const { jobs, job: { workspace, ticket, iteration } } = await jobWith('no-labels', 1, ['factory/web/board.ts']);
  const job = { workspace, ticket, iteration, worktree: join(root, 'no-labels-worktree') } as Job;
  const dir = jobs.dir(workspace, ticket);
  const labels = dashboardLabels(['#board']);
  await saveDashboardScreenshots(dir, 1, '2026-12-13T09:00:00.000Z', labels, shotsOf(labels));
  const saved = await saveDashboardScreenshots(dir, 1, '2026-12-13T09:10:00.000Z', labels, shotsOf(labels));
  const file = resultFile(dir, 1, saved.attempt);
  const whole = await readFile(file, 'utf8');
  const { dashboard_expected_labels: recorded, ...rest } = JSON.parse(whole) as Record<string, unknown>;
  assert.deepEqual(recorded, labels);

  // The step with a job whose capture is cancelled as soon as it starts: whether it went on or captured.
  const continued = async (): Promise<{ next: boolean; captures: boolean }> => {
    const reviews = new Map<string, RunningReview>();
    let next = false;
    let ended = (): void => undefined;
    const over = new Promise<void>((resolve) => { ended = resolve; });
    const step = new DashboardScreenshotsStep({
      store: { jobs }, sessions: { reviews, live: new Map() }, runner: { runnerJob: () => job }, stop: { isStopping: () => false },
      locks: { locked: async (work: () => Promise<void>) => { await work(); ended(); } },
      settings: { config: { stateDir: join(root, 'no-labels-state'), worktreeRoot: root }, resolve: () => Promise.resolve(FACTORY) },
    } as unknown as DashboardScreenshotsPorts);
    await step.continue(job, { ...FACTORY, workCheckout: root } as Workspace, true, () => { next = true; return Promise.resolve(); });
    const running = reviews.get(`${workspace}/${ticket}`);
    if (running !== undefined) {
      running.controller.abort();
      await over;
    }
    return { next, captures: running !== undefined };
  };

  assert.equal((await verifiedScreenshots(jobs, job))?.result.attempt, saved.attempt);
  assert.equal(await capturedSince(jobs, job, FACTORY, '2026-12-13T09:05:00.000Z'), true);
  assert.deepEqual(await continued(), { next: true, captures: false });
  // The same capture without its labels: its result still reads, and each file is there.
  await writeFile(file, JSON.stringify(rest));
  assert.deepEqual((await readCommandAttempt(jobs, job, 'dashboard_screenshots', 1, saved.attempt))?.evidence, saved.evidence);
  assert.equal(await verifiedScreenshots(jobs, job), undefined);
  assert.equal(await verifiedScreenshots(jobs, job, saved.attempt), undefined);
  assert.deepEqual(await screenshotsReady(jobs, job, FACTORY), { eligible: true, capture: undefined });
  assert.equal(await capturedSince(jobs, job, FACTORY, '2026-12-13T08:00:00.000Z'), false);
  assert.deepEqual(await continued(), { next: false, captures: true });
});

test('a malformed newer result is none, and an older complete one is never taken instead; evidence out of its recorded order is none', async () => {
  const { jobs, job } = await jobWith('malformed', 1, ['factory/web/board.ts']);
  const dir = jobs.dir(job.workspace, job.ticket);
  const labels = dashboardLabels(['#board']);
  const older = await saveDashboardScreenshots(dir, 1, '2026-12-13T09:00:00.000Z', labels, shotsOf(labels));
  assert.equal((await verifiedScreenshots(jobs, job))?.result.attempt, older.attempt);
  // A newer result whose labels are malformed: none, and the older complete one is not taken instead.
  const newer = await saveDashboardScreenshots(dir, 1, '2026-12-13T09:10:00.000Z', labels, shotsOf(labels));
  for (const broken of [[], ['#board [light]'], ['#board [light]', '#board [light]'], ['#board [dark]', '#board [light]'], ['#board [light]', '#goals [dark]'], ['board [light]', 'board [dark]'], 'x']) {
    const value = JSON.parse(await readFile(resultFile(dir, 1, newer.attempt), 'utf8')) as Record<string, unknown>;
    await writeFile(resultFile(dir, 1, newer.attempt), JSON.stringify({ ...value, dashboard_expected_labels: broken }));
    assert.equal(await verifiedScreenshots(jobs, job), undefined, JSON.stringify(broken));
  }
  // Recorded labels in another order than its evidence: none.
  const two = dashboardLabels(['#board', '#goals']);
  const swapped = await saveDashboardScreenshots(dir, 1, '2026-12-13T09:20:00.000Z', two, shotsOf(two));
  const value = JSON.parse(await readFile(resultFile(dir, 1, swapped.attempt), 'utf8')) as Record<string, unknown>;
  await writeFile(resultFile(dir, 1, swapped.attempt), JSON.stringify({ ...value, dashboard_expected_labels: dashboardLabels(['#goals', '#board']) }));
  assert.equal(await verifiedScreenshots(jobs, job), undefined);
  await writeFile(resultFile(dir, 1, swapped.attempt), JSON.stringify(value));
  assert.deepEqual((await verifiedScreenshots(jobs, job))?.shots.map((shot) => shot.label), two);
});

// A pass-through bwrap (a nested real one cannot run here): runs the command after "--" from --chdir's folder.
async function passThroughBwrap(): Promise<string> {
  const path = join(root, 'bwrap');
  await writeFile(path, '#!/bin/sh\ndir=.\nwhile [ "$#" -gt 0 ]; do\n  if [ "$1" = "--chdir" ]; then dir="$2"; shift 2; continue; fi\n  if [ "$1" = "--" ]; then shift; break; fi\n  shift\ndone\ncd "$dir" && exec "$@"\n');
  await chmod(path, 0o755);
  return path;
}

// A worktree with factory/web and factory/static, its web scripts compiling (or, broken, not), and
// its fixture package: this checkout's (seedFixturePackage), or with fixtures, a module of its own.
async function worktree(name: string, broken = false, fixtures?: string): Promise<string> {
  const dir = join(root, name);
  await mkdir(join(dir, 'factory', 'web'), { recursive: true });
  await mkdir(join(dir, 'factory', 'static'), { recursive: true });
  await writeFile(join(dir, 'factory', 'tsconfig.web.json'), JSON.stringify({ compilerOptions: { target: 'es2023', strict: true, types: [], lib: ['es2023', 'dom'], rootDir: 'web' }, include: ['web'] }));
  await writeFile(join(dir, 'factory', 'web', 'core.ts'), broken ? 'const x: number = "no";\n' : '"use strict";\nconst shown: number = 1;\nvoid shown;\n');
  await writeFile(join(dir, 'factory', 'static', 'dashboard.html'), '<!doctype html><title>fixture</title>');
  if (fixtures === undefined) {
    await seedFixturePackage(dir);
  } else {
    await mkdir(join(dir, 'factory', 'src'), { recursive: true });
    await mkdir(join(dir, 'factory', 'workflows'), { recursive: true });
    await writeFile(join(dir, 'factory', 'package.json'), JSON.stringify({ name: 'fixture-package', type: 'module' }));
    await writeFile(join(dir, 'factory', 'src', 'dashboard-fixtures.ts'), fixtures);
  }
  return dir;
}

// A fixture module of a worktree's own: its exports as given (each a TypeScript expression, or
// omitted), and the body of its fixtureReply before its undefined.
function fixtureModule(parts: { webPages?: string; shared?: string; pages?: string; reply?: string; events?: string }): string {
  return [
    parts.webPages !== undefined ? `export const WEB_PAGES: Record<string, string[]> = ${parts.webPages};` : '',
    parts.shared !== undefined ? `export const SHARED: string[] = ${parts.shared};` : '',
    parts.pages !== undefined ? `export const PAGES = ${parts.pages};` : '',
    `export function fixtureReply(path: string, query: URLSearchParams): unknown {\n  void query;\n  ${parts.reply ?? ''}\n  return undefined;\n}`,
    `export function streamEvents(job: string | null): unknown {\n  return ${parts.events ?? '[{ event: \'jobs\', data: { job } }]'};\n}`,
  ].join('\n');
}

// A complete fixture module: core.ts shows the worktree-only page #only-here, drawn once
// #only-here-ready holds; reply: the body of its fixtureReply.
const OWN_PAGES = 'new Map<string, unknown>([[\'#only-here\', { selector: \'#only-here-ready\', min: 1 }]])';
const ownFixture = (reply = ''): string => fixtureModule({ webPages: '{ \'core.ts\': [\'#only-here\'] }', shared: '[\'#only-here\']', pages: OWN_PAGES, reply });

const scratchLeft = async (tmp: string): Promise<string[]> => (await readdir(tmp)).filter((name) => name.startsWith('sf-dashboard-'));

test('the capture: the worktree\'s scripts compiled, then each page in each theme from the worker in order; a page error, a compile error and a missing browser stop it with why; a cancel is no stop; no scratch folder stays', { timeout: 120_000 }, async () => {
  const bwrap = await passThroughBwrap();
  const tmp = join(root, 'capture-tmp');
  await mkdir(tmp);
  const ok = await writeFakeChrome(root, 'ok');
  const paths = ['factory/web/board.ts', 'factory/web/composer.ts', 'factory/src/a.ts'];
  const hashes = ['#board', GARDEN, J, S2, S5, UNTESTED, `${J}/mr`, RUNNING_STEP, COMPLETED, ...COMMANDS, QUESTION, DRAFTS, CAPPED, ANSWER_SAVED, ...LANDING_MR, HANDED_OVER];
  const captured = await captureDashboard({ worktree: await worktree('wt-ok'), paths, hidden: [], signal: new AbortController().signal, env: { SF_DASHBOARD_CHROME: ok.path }, tmp, bwrap });
  assert.deepEqual(captured.expectedLabels, dashboardLabels(hashes));
  assert.deepEqual(captured.shots.map((shot) => shot.label), dashboardLabels(hashes));
  assert.equal(captured.shots.every((shot) => shot.png.equals(ONE_PIXEL_PNG)), true);
  assert.deepEqual(await scratchLeft(tmp), []);
  const failing = async (options: Partial<Parameters<typeof captureDashboard>[0]>, reason: RegExp): Promise<void> => {
    await assert.rejects(captureDashboard({ worktree: await worktree('wt-ok'), paths, hidden: [], signal: new AbortController().signal, env: { SF_DASHBOARD_CHROME: ok.path }, tmp, bwrap, ...options }),
      (error: Error & { code?: string }) => error.code === 'dashboard_screenshots_missing' && reason.test(error.message));
    assert.deepEqual(await scratchLeft(tmp), []);
  };
  await failing({ env: { SF_DASHBOARD_CHROME: (await writeFakeChrome(root, 'error')).path } }, /the page #board \[light\] logged an error: uncaught Error: fixture boom/);
  await failing({ worktree: await worktree('wt-broken', true) }, /^compiling the dashboard's scripts failed \(web\/core\.ts\(1,7\): error TS2322/);
  await failing({ env: { SF_DASHBOARD_CHROME: 'chrome' } }, /SF_DASHBOARD_CHROME is not the absolute path/);
  await failing({ paths: [] }, /^no changed dashboard file to capture\.$/);
  // A cancel kills both children (here the driver waiting on a screenshot that never comes): no stop's error.
  const controller = new AbortController();
  const hang = await writeFakeChrome(root, 'hang');
  const cancelled = captureDashboard({ worktree: await worktree('wt-ok'), paths, hidden: [], signal: controller.signal, env: { SF_DASHBOARD_CHROME: hang.path }, tmp, bwrap });
  setTimeout(() => controller.abort(), 3000);
  await assert.rejects(cancelled, (error: unknown) => error instanceof CaptureAborted);
  assert.deepEqual(await scratchLeft(tmp), []);
});

test('a page\'s time covers all of its capture: a protocol command that never answers (the tab\'s attach in its setup, its screenshot) fails the capture after 10 s, naming the command, long before the capture\'s own 180 s', { timeout: 120_000 }, async () => {
  const bwrap = await passThroughBwrap();
  const tmp = join(root, 'stall-tmp');
  await mkdir(tmp);
  for (const [mode, command] of [['stall', 'Target.attachToTarget'], ['hang', 'Page.captureScreenshot']] as const) {
    const chrome = await writeFakeChrome(join(root, `stalled-${mode}`), mode);
    const started = Date.now();
    await assert.rejects(captureDashboard({ worktree: await worktree('wt-stall'), paths: ['factory/web/board.ts'], hidden: [], signal: new AbortController().signal, env: { SF_DASHBOARD_CHROME: chrome.path }, tmp, bwrap }),
      (error: Error & { code?: string }) => error.code === 'dashboard_screenshots_missing' && error.message === `the page #board [light] did not finish within 10 s (waiting on ${command})`);
    const took = Date.now() - started;
    assert.ok(took >= PAGE_TIMEOUT_MS && took < PAGE_TIMEOUT_MS + 20_000, `${mode}: ${took} ms`);
    assert.deepEqual(await scratchLeft(tmp), []);
  }
});

// A capture of worktree name (fixtures: its own module) through a pass-through bwrap and a fake
// Chrome that GETs fetch after each navigation: the capture or its error, and the fake's log.
async function captureOf(name: string, options: { fixtures?: string; paths?: string[]; fetch?: string[]; mode?: 'ok' | 'hang'; signal?: AbortSignal } = {}): Promise<{ captured?: Awaited<ReturnType<typeof captureDashboard>>; error?: Error & { code?: string }; log: string; tmp: string }> {
  const tmp = join(root, `${name}-tmp`);
  await mkdir(tmp, { recursive: true });
  const chrome = await writeFakeChrome(join(root, `${name}-chrome`), options.mode ?? 'ok');
  await chrome.setFetch(options.fetch ?? []);
  try {
    const captured = await captureDashboard({ worktree: await worktree(name, false, options.fixtures), paths: options.paths ?? ['factory/web/core.ts'], hidden: [], signal: options.signal ?? new AbortController().signal, env: { SF_DASHBOARD_CHROME: chrome.path }, tmp, bwrap: await passThroughBwrap() });
    return { captured, log: await readFile(chrome.log, 'utf8').catch(() => ''), tmp };
  } catch (error) {
    return { error: error as Error & { code?: string }, log: await readFile(chrome.log, 'utf8').catch(() => ''), tmp };
  }
}

const body = (fetch: { body: string }): string => Buffer.from(fetch.body, 'base64').toString('utf8');

test('the data side comes from the change: a worktree-only page, its readiness selector and its reply are used in both themes; the labels are the worktree\'s pages in the installed themes', { timeout: 120_000 }, async () => {
  const { captured, error, log, tmp } = await captureOf('wt-own', { fixtures: ownFixture('if (path === \'/api/only\') { return { kind: \'json\', body: { only: \'here\', query } }; }'), fetch: ['/api/only?x=1', '/api/nowhere'] });
  assert.equal(error, undefined, error?.message);
  assert.deepEqual(captured!.expectedLabels, ['#only-here [light]', '#only-here [dark]']);
  assert.deepEqual(captured!.shots.map((shot) => shot.label), captured!.expectedLabels);
  assert.equal(log.split('\n').filter((line) => line.startsWith('navigate ') && line.endsWith('#only-here')).length, 2);
  assert.equal(log.split('\n').filter((line) => line.startsWith('evaluate ') && line.includes('#only-here-ready')).length >= 2, true);
  const fetches = fetchesIn(log);
  assert.equal(fetches.length, 4);
  for (const theme of [0, 1]) {
    const [only, missing] = [fetches[theme * 2]!, fetches[theme * 2 + 1]!];
    assert.deepEqual([only.status, only.type], [200, 'application/json; charset=utf-8']);
    assert.deepEqual(JSON.parse(body(only)), { only: 'here', query: {} });
    assert.deepEqual([missing.path, missing.status], ['/api/nowhere', 404]);
  }
  assert.deepEqual(await scratchLeft(tmp), []);
});

test('this checkout\'s fixtures through the capture: the round\'s Report as its exact Markdown bytes, a file version as JSON, the change feed\'s events on connect with the job\'s detail, and no pins read (404)', { timeout: 120_000 }, async () => {
  const report = '/api/jobs/fixture/SF-1/iterations/1/report';
  const file = '/api/jobs/fixture/SF-1/file?at=base&of=1&path=src%2Fgreeting.ts';
  const { error, log } = await captureOf('wt-real-fixtures', { paths: ['factory/web/board.ts'], fetch: [report, file, '/api/stream?job=fixture%2FSF-1', '/api/pins'] });
  assert.equal(error, undefined, error?.message);
  const [reportShot, fileShot, stream, pins] = fetchesIn(log).slice(0, 4);
  const expected = fixtureReply(report, new URLSearchParams());
  assert.equal(expected?.kind, 'text');
  assert.deepEqual([reportShot!.status, reportShot!.type, body(reportShot!)], [200, 'text/markdown; charset=utf-8', expected!.kind === 'text' ? expected!.body : '']);
  assert.deepEqual([fileShot!.status, fileShot!.type, JSON.parse(body(fileShot!))], [200, 'application/json; charset=utf-8', { kind: 'text', text: '// The greeting.\nexport const greeting = "hello";\n' }]);
  assert.deepEqual([stream!.status, stream!.type], [200, 'text/event-stream']);
  const events = [...body(stream!).matchAll(/^event: (.+)$/gmu)].map((match) => match[1]);
  assert.deepEqual(events, streamEvents('fixture/SF-1').map((event) => event.event));
  assert.equal(pins!.status, 404);
});

test('compile, export and selection failures stop the capture before Chrome starts, each naming why; no scratch folder stays', { timeout: 180_000 }, async () => {
  const cases: Array<[string, string, string[], RegExp]> = [
    ['compile', ownFixture().replace('void query;', 'const wrong: number = \'no\';\n  void wrong;'), ['factory/web/core.ts'], /^compiling factory\/src\/dashboard-fixtures\.ts failed \(src\/dashboard-fixtures\.ts\(\d+,\d+\): error TS2322/],
    ['missing', fixtureModule({ webPages: '{}', shared: '[]' }), ['factory/web/core.ts'], /^the fixture worker failed: the fixture module factory\/src\/dashboard-fixtures\.ts has no export PAGES\.$/],
    ['no-mapping', fixtureModule({ pages: OWN_PAGES }), ['factory/web/core.ts'], /^the fixture worker failed: the fixture module factory\/src\/dashboard-fixtures\.ts has no export WEB_PAGES\.$/],
    ['shared-alone', fixtureModule({ shared: '[]', pages: OWN_PAGES }), ['factory/web/core.ts'], /^the fixture worker failed: the fixture module factory\/src\/dashboard-fixtures\.ts has no export WEB_PAGES\.$/],
    ['web-pages-alone', fixtureModule({ webPages: '{}', pages: OWN_PAGES }), ['factory/web/core.ts'], /^the fixture worker failed: the fixture module factory\/src\/dashboard-fixtures\.ts has no export SHARED\.$/],
    ['shared', fixtureModule({ webPages: '{}', shared: '[\'no hash\'] as string[]', pages: OWN_PAGES }), ['factory/web/core.ts'], /exports SHARED, but not as a list of page hashes\.$/],
    ['pages', fixtureModule({ webPages: '{}', shared: '[]', pages: '[[\'#a\', { selector: \'.a\' }]]' }), ['factory/web/core.ts'], /exports PAGES, but not as a Map of page hashes to their readiness checks\.$/],
    ['readiness', fixtureModule({ webPages: '{}', shared: '[]', pages: 'new Map<string, unknown>([[\'#a\', { selector: \'\' }]])' }), ['factory/web/core.ts'], /exports PAGES, but not as a Map/],
    ['empty-checks', fixtureModule({ webPages: '{}', shared: '[]', pages: 'new Map<string, unknown>([[\'#a\', []]])' }), ['factory/web/core.ts'], /exports PAGES, but not as a Map/],
    ['min', fixtureModule({ webPages: '{}', shared: '[]', pages: 'new Map<string, unknown>([[\'#a\', { selector: \'.a\', min: 0 }]])' }), ['factory/web/core.ts'], /exports PAGES, but not as a Map/],
    ['unknown', fixtureModule({ webPages: '{ \'core.ts\': [\'#nowhere\'] }', shared: '[]', pages: OWN_PAGES }), ['factory/web/core.ts'], /^the page #nowhere a changed file shows is not one the fixture's PAGES knows\.$/],
    ['empty', fixtureModule({ webPages: '{ \'core.ts\': [] }', shared: '[]', pages: OWN_PAGES }), ['factory/web/core.ts'], /^the changed files show no page the fixture knows$/],
    ['throws', 'throw new Error(\'boom at load\');\nexport {};\n', ['factory/web/core.ts'], /^the fixture worker failed: the fixture module factory\/src\/dashboard-fixtures\.ts could not be loaded: boom at load\.$/],
  ];
  for (const [name, fixtures, paths, reason] of cases) {
    const { error, log, tmp } = await captureOf(`wt-fail-${name}`, { fixtures, paths });
    assert.equal(error?.code, 'dashboard_screenshots_missing', name);
    assert.match(error!.message, reason, name);
    assert.equal(log, '', `${name}: Chrome started`);
    assert.equal(error!.message.includes(root), false, name);
    assert.deepEqual(await scratchLeft(tmp), [], name);
  }
});

test('a fixture worker that exits mid-capture, overflows a line, sends an invalid message or an error, or does not answer within 5 s fails the whole capture with that reason; a cancel stops both children; no scratch folder stays', { timeout: 180_000 }, async () => {
  const reply = (path: string, code: string): string => `if (path === '${path}') { ${code} }`;
  const cases: Array<[string, string, RegExp]> = [
    ['exit', reply('/api/x', 'process.stderr.write(\'going away\\n\'); process.exit(3);'), /^the fixture worker exited \(exit 3: going away\)\.$/],
    ['overflow', reply('/api/x', 'return { kind: \'json\', body: \'x\'.repeat(1024 * 1024) };'), /^the fixture worker's answers held a line over 1 MiB\.$/],
    ['not-json', reply('/api/x', 'process.stdout.write(\'not json\\n\'); return new Promise(() => undefined);'), /^the fixture worker's answers held a line that is not JSON in UTF-8\.$/],
    ['wrong-id', reply('/api/x', 'process.stdout.write(JSON.stringify({ type: \'reply\', id: 999, reply: null }) + \'\\n\'); return new Promise(() => undefined);'), /^the fixture worker sent an invalid message \(an answer that is not to \/api\/x\)\.$/],
    ['bad-kind', reply('/api/x', 'return { kind: \'xml\', body: \'<x/>\' };'), /^the fixture worker failed answering \/api\/x: the reply to \/api\/x is not a json or text reply\.$/],
    ['plain-string', reply('/api/x', 'return \'# Report\';'), /^the fixture worker failed answering \/api\/x: the reply to \/api\/x is not a json or text reply\.$/],
    ['plain-object', reply('/api/x', 'return { pins: [] };'), /^the fixture worker failed answering \/api\/x: the reply to \/api\/x is not a json or text reply\.$/],
    ['throws', reply('/api/x', 'throw new Error(\'reply boom\');'), /^the fixture worker failed answering \/api\/x: reply boom\.$/],
    ['slow', reply('/api/x', 'return new Promise(() => undefined);'), /^the fixture worker did not answer \/api\/x within 5 s\.$/],
  ];
  for (const [name, code, reason] of cases) {
    const started = Date.now();
    const { error, log, tmp } = await captureOf(`wt-worker-${name}`, { fixtures: ownFixture(code), fetch: ['/api/x'] });
    assert.equal(error?.code, 'dashboard_screenshots_missing', name);
    assert.match(error!.message, reason, name);
    assert.ok(log.includes('Page.navigate'), `${name}: the capture had started`);
    assert.equal(error!.message.includes(root), false, name);
    assert.deepEqual(await scratchLeft(tmp), [], name);
    if (name === 'slow') {
      assert.ok(Date.now() - started >= 5_000, `${name}: ${Date.now() - started} ms`);
    }
  }
  // A cancel while the fixture worker holds a reply: no stop's error, both children gone.
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 2500);
  const { error, tmp } = await captureOf('wt-worker-cancel', { fixtures: ownFixture(reply('/api/x', 'return new Promise(() => undefined);')), fetch: ['/api/x'], signal: controller.signal });
  assert.ok(error instanceof CaptureAborted, error?.message);
  assert.deepEqual(await scratchLeft(tmp), []);
});

// A pass-through bwrap that first writes each call's arguments, one per line, then an end line, to log.
async function recordingBwrap(log: string): Promise<string> {
  const path = join(root, 'recording-bwrap');
  await writeFile(path, `#!/bin/sh\nprintf '%s\\n' "$@" >> '${log}'\nprintf '%s\\n' '--call-end--' >> '${log}'\ndir=.\nwhile [ "$#" -gt 0 ]; do\n  if [ "$1" = "--chdir" ]; then dir="$2"; shift 2; continue; fi\n  if [ "$1" = "--" ]; then shift; break; fi\n  shift\ndone\ncd "$dir" && exec "$@"\n`);
  await chmod(path, 0o755);
  return path;
}

test('a capture with the factory\'s installation and the browser under hidden parents: #workflow is drawn; both steps get Node\'s package.json, dist, node_modules and workflows bound back read-only; the worker gets the browser\'s own files one by one, never the unlisted credentials.txt in its locales, nor its locales or folder whole', { timeout: 120_000 }, async () => {
  const log = join(root, 'bwrap-calls.log');
  const bwrap = await recordingBwrap(log);
  const tmp = join(root, 'hidden-tmp');
  await mkdir(tmp);
  const chromeHome = join(root, 'hidden-home');
  const chrome = await writeFakeChrome(join(chromeHome, 'apps'), 'ok');
  const folder = dirname(chrome.path);
  await mkdir(join(folder, 'locales'));
  await writeFile(join(folder, 'locales', 'en-US.pak'), '');
  await writeFile(join(folder, 'locales', 'credentials.txt'), 'secret');
  // The installation (factory/ of this checkout) under a hidden parent: the checkout's own folder.
  const factory = realpathSync(fileURLToPath(PACKAGE_ROOT));
  const hashes = ['#workflow', '#workflow?view=compare', COMPARE_READER, SYMPHONY];
  const captured = await captureDashboard({ worktree: await worktree('wt-hidden'), paths: ['factory/web/workflow-view.ts'], hidden: [dirname(factory), chromeHome], signal: new AbortController().signal, env: { SF_DASHBOARD_CHROME: chrome.path }, tmp, bwrap });
  assert.deepEqual(captured.shots.map((shot) => shot.label), dashboardLabels(hashes));
  assert.deepEqual(await scratchLeft(tmp), []);
  const calls = (await readFile(log, 'utf8')).split('--call-end--\n').filter((call) => call !== '').map((call) => call.split('\n').filter((line) => line !== ''));
  // The stage, then the fixture worker and the driver, siblings.
  assert.equal(calls.length, 3);
  const bound = (args: string[], path: string): boolean => args.some((arg, index) => arg === '--ro-bind' && args[index + 1] === path && args[index + 2] === path);
  const writable = (args: string[], path: string): boolean => args.some((arg, index) => arg === '--bind' && args[index + 1] === path && args[index + 2] === path);
  const linked = (args: string[], path: string, target: string): boolean => args.some((arg, index) => arg === '--symlink' && args[index + 1] === target && args[index + 2] === path);
  for (const args of calls) {
    assert.equal(args[args.indexOf(dirname(factory)) - 1], '--tmpfs');
    assert.deepEqual(args.slice(0, 4), ['--die-with-parent', '--unshare-pid', '--unshare-net', '--new-session']);
    for (const name of ['package.json', 'dist', 'node_modules', 'workflows']) {
      // One that is a link (a worktree's node_modules, as the factory's test run links it) made again as a link, never bound at its own path.
      const path = join(factory, name);
      const real = realpathSync(path);
      assert.ok(real === path ? bound(args, path) : linked(args, path, real) && !bound(args, path), name);
    }
  }
  const [stage, fixture, driver] = calls as [string[], string[], string[]];
  const scratch = stage[stage.indexOf('--bind') + 1]!;
  assert.deepEqual(stage.slice(stage.indexOf('--') + 3, stage.indexOf('--') + 4), ['--stage']);
  // The fixture worker: pkg read-only, its own scratch writable, the rest of the scratch folder (the driver's) hidden; no browser file.
  assert.equal(fixture[fixture.indexOf(scratch) - 1], '--tmpfs');
  assert.ok(bound(fixture, join(scratch, 'pkg')) && writable(fixture, join(scratch, 'fixture')));
  assert.deepEqual(fixture.slice(fixture.indexOf('--') + 3), ['--fixture-worker', join(scratch, 'pkg', 'dist', 'src', 'dashboard-fixtures.js')]);
  assert.equal(fixture[fixture.indexOf(chromeHome) - 1], '--tmpfs');
  for (const path of [join(scratch, 'driver'), join(scratch, 'web'), join(folder, 'chrome'), join(folder, 'locales', 'en-US.pak')]) {
    assert.equal(fixture.includes(path), false, path);
  }
  // The driver: the compiled scripts read-only, its own scratch writable, pkg and the fixture's scratch hidden; the browser's own files one by one.
  assert.equal(driver[driver.indexOf(scratch) - 1], '--tmpfs');
  assert.ok(bound(driver, join(scratch, 'web')) && writable(driver, join(scratch, 'driver')));
  assert.equal(driver[driver.indexOf(chromeHome) - 1], '--tmpfs');
  assert.ok(bound(driver, join(folder, 'chrome')) && bound(driver, join(folder, 'locales', 'en-US.pak')));
  for (const path of [folder, join(folder, 'locales'), join(folder, 'locales', 'credentials.txt'), join(folder, 'mode'), join(folder, 'calls.log'), factory, join(scratch, 'pkg'), join(scratch, 'fixture')]) {
    assert.equal(driver.includes(path), false, path);
  }
});

// An element of a page modelled for readinessScript: the selectors it matches, its text, drawn or not
// (a box of none, as inside a closed <details>).
interface Modelled { selectors: string[]; text: string; drawn?: boolean }

// readinessScript run under node:vm on a page of the modelled elements.
function holds(ready: PageReadiness, elements: Modelled[]): boolean {
  const node = (element: Modelled) => ({
    innerText: element.text, getBoundingClientRect: () => (element.drawn === false ? { width: 0, height: 0 } : { width: 120, height: 40 }),
    closest: () => null, matches: () => false, querySelector: () => null,
  });
  const nodes = elements.map((element) => ({ element, node: node(element) }));
  const document = { querySelectorAll: (selector: string) => nodes.filter(({ element }) => element.selectors.includes(selector)).map(({ node: shown }) => shown) };
  return runInNewContext(readinessScript(ready), { document, getComputedStyle: () => ({ visibility: 'visible', display: 'block' }) }) as boolean;
}

test('Stats is ready once the count of the recurring findings, its fourth read, stands beside the charts of its first, the warnings and the jobs of its second and a row of its third; the pushed job once its explanation is open; New ticket, the planned ticket, the Board, a job\'s screens and the Digest once what each check asks for is drawn', () => {
  const stats = PAGES.get('#stats')!;
  const READS = ['[data-chart="time"] svg', '.st-warn', '.wt-rows > li', '.st-jobtable tbody tr + tr'];
  const filled = (parts: readonly string[]): string => `#stats${parts.map((part) => `:has(${part})`).join('')} .st-findings-count`;
  const COUNT = '3 kinds that the reviews keep finding';
  assert.deepEqual(stats, { selector: filled(READS), text: COUNT });
  assert.equal(holds(stats, [{ selectors: [filled(READS)], text: COUNT }]), true);
  for (const missing of READS) {
    assert.equal(holds(stats, [{ selectors: [filled(READS.filter((part) => part !== missing))], text: COUNT }]), false, `without ${missing}`);
  }
  assert.equal(holds(stats, [{ selectors: [filled(READS)], text: 'Loading…' }]), false, 'the first three reads alone');
  assert.equal(holds(stats, [{ selectors: ['#stats .st-tiles .st-tile-value'], text: '1' }]), false, 'the tiles alone');
  // The pushed job: drawn once its part of the rounds is open with the quotes and who read them.
  const READ_BY = '#round-causes[open] .wt:has(.wt-quote) p';
  assert.deepEqual(PAGES.get(S3), { selector: READ_BY, text: 'Read by claude-sonnet-5-5 after round 2' });
  assert.equal(holds(PAGES.get(S3)!, [{ selectors: [READ_BY], text: 'Read by claude-sonnet-5-5 after round 2 · $0.12' }]), true);
  assert.equal(holds(PAGES.get(S3)!, [{ selectors: ['#round-causes .wt p'], text: 'Read by claude-sonnet-5-5 after round 2 · $0.12' }]), false, 'the part is closed');
  // New ticket: drawn once the step of the plan check names Claude (the fixture's classic workflow), the
  // choices stand there and the workflow that cannot be used says why.
  const STEP = '#new-ticket form:has(#ticket-workflows .nt-choice):has(#ticket-workflow-about .nt-off) #nt-rail .nt-step b';
  assert.deepEqual(PAGES.get('#new-ticket'), { selector: STEP, text: 'Claude checks the plan' });
  const steps = (check: string, drawn = true): Modelled[] => ['You and ChatGPT talk it through', check, 'It waits in the queue'].map((text) => ({ selectors: [STEP], text, drawn }));
  assert.equal(holds(PAGES.get('#new-ticket')!, [{ selectors: ['#new-ticket form:has(#ticket-workflows .nt-choice) #nt-rail .nt-step b'], text: 'Claude checks the plan' }]), false, 'no reason');
  assert.equal(holds(PAGES.get('#new-ticket')!, steps('Claude checks the plan')), true);
  assert.equal(holds(PAGES.get('#new-ticket')!, steps('The plan is checked')), false, 'the step while the workflow is read');
  assert.equal(holds(PAGES.get('#new-ticket')!, steps('Claude checks the plan', false)), false, 'hidden');
  // The planned ticket: drawn once the plan check's card says what Plan security took.
  const planned = PAGES.get('#fixture/SF-4/ticket')!;
  assert.deepEqual(planned, { selector: '#tk-check p.muted', text: 'gpt-5.6-codex · 2 min' });
  const small: Modelled = { selectors: ['#tk-check p.muted'], text: 'gpt-5.6-codex · 2 min' };
  const body: Modelled = { selectors: ['#ticket'], text: 'Fixture task body: the planned ticket the capture opens.' };
  assert.equal(holds(planned, [body, small]), true);
  assert.equal(holds(planned, [body]), false);
  assert.equal(holds(planned, [body, { ...small, text: '2 min' }]), false);
  assert.equal(holds(planned, [body, { ...small, drawn: false }]), false);
  // The draft: its text is there beside the card with the ready action, in one selector.
  const draft = PAGES.get('#fixture/SF-52/ticket')!;
  const PLAN_TEXT = '#ticket .form2:has(.tk-next [data-tk="ready"]) .tk-task .md p';
  assert.deepEqual(draft, { selector: PLAN_TEXT, text: '“Reviews and checks” on Stats' });
  const words: Modelled = { selectors: [PLAN_TEXT], text: '“Reviews and checks” on Stats shows the reviews of the code.' };
  assert.equal(holds(draft, [words]), true);
  assert.equal(holds(draft, [{ ...words, selectors: ['#ticket .form2 .tk-task .md p'] }]), false, 'no card yet');
  assert.equal(holds(draft, [{ ...words, text: 'Loading the ticket…' }]), false);
  assert.equal(holds(draft, [{ ...words, drawn: false }]), false);
  // A page of one check: the board, whose one selector asks for the judgement on the card of the running
  // workflow step, for the queued Task under Next with the chip of the completed workflow, for the card of
  // the stop after Implement, whatever it says, and for the Cypress progress. With any of them missing it
  // matches nothing.
  const board = PAGES.get('#board')!;
  const progress = '.card[data-open="fixture/SF-6"] .meta.progress';
  const [step17, queued24] = [':has(.card[data-open="fixture/SF-17"] .judgement)',':has(.grp-next .card[data-ticket="fixture/SF-24"] .dchip.dep-completed)'];
  const saved43 = ':has(.card[data-open="fixture/SF-43"])';
  const card: Modelled = { selectors: [`#cols${step17}${queued24}${saved43} ${progress}`], text: 'Cypress: 34 of 81 specs, about 34 min left' };
  assert.equal(holds(board, [card]), true);
  assert.equal(holds(board, [{ ...card, selectors: [`#cols${queued24}${saved43} ${progress}`] }]), false, 'no judgement on the card of the running step');
  assert.equal(holds(board, [{ ...card, selectors: [`#cols${step17}${saved43} ${progress}`] }]), false, 'no chip of the completed workflow');
  assert.equal(holds(board, [{ ...card, selectors: [`#cols${step17}${queued24} ${progress}`] }]), false, 'no card of the stop after Implement');
  assert.equal(holds(board, [{ ...card, selectors: ['#cols .card[data-open="fixture/SF-17"]'] }]), false, 'no Cypress progress');
  assert.equal(holds(board, [{ ...card, drawn: false }]), false);
  assert.equal(holds(board, [{ ...card, text: 'Cypress: 3 of 81 specs' }]), false);
  // The Board with the search: its one selector asks for all five groups, so it holds with a card in
  // each and with none of them missing. Without " of " the search is not applied yet.
  const garden = PAGES.get(GARDEN)! as { selector: string; text: string };
  const asked = [...garden.selector.matchAll(/:has\(\.grp-([a-z]+) \.card\)/gu)].map((match) => match[1]!);
  // It asks for the closed Drafts in a narrow Waiting, too.
  const drafts = ':has(#col-waiting.narrow [data-group="waiting:drafts"][aria-expanded="false"])';
  // And for the card of the two matching stops, with the row of each.
  const pair = ['SF-45', 'SF-46'].map((ticket) => `:has(.card.shared .member[data-open="fixture/${ticket}"])`);
  assert.deepEqual([asked, garden.selector.replace(/:has\(\.grp-[a-z]+ \.card\)/gu, '')], [['answer', 'decide', 'review', 'checkout', 'coordinator'], `#cols${drafts}${pair.join('')} #count-you`]);
  const heading = (groups: readonly string[], text = '5 of 17', closed = true, rows = pair): Modelled[] => {
    const drawn = `#cols${closed ? drafts : ''}${groups.map((name) => `:has(.grp-${name} .card)`).join('')}${rows.join('')} #count-you`;
    return [{ selectors: [drawn], text }];
  };
  assert.equal(holds(garden, heading(asked)), true);
  for (const row of pair) {
    assert.equal(holds(garden, heading(asked, '5 of 17', true, pair.filter((other) => other !== row))), false, `without ${row}`);
  }
  assert.equal(holds(garden, heading(asked, '5 of 17', false)), false, 'no closed Drafts in a narrow Waiting');
  for (const missing of asked) {
    assert.equal(holds(garden, heading(asked.filter((name) => name !== missing))), false, `no card in ${missing}`);
  }
  assert.equal(holds(garden, heading(asked, '17')), false);
  // The job at work and the stopped one: drawn once the Stream has moved to where it opens, and not
  // while the same record stands at its top.
  const { text: lastWords } = PAGES.get(S2)! as { text: string };
  for (const [hash, part, text] of [[S2, '#stream li.e:last-child', lastWords],
    [UNTESTED, '#stopblock:has(.stop-parts #retry-button):has(#msg:enabled):has(#say-button):has(#stop-message:not([open]))', '1 more ticket of fixture waits for the same line.']] as const) {
    assert.equal(holds(PAGES.get(hash)!, [{ selectors: [part, `#streamwrap[data-stream-opened] ${part}`], text }]), true, hash);
    assert.equal(holds(PAGES.get(hash)!, [{ selectors: [part], text }]), false, `${hash} before its opening`);
  }
  // The stopped job: its verdict and its card come with two reads, so one selector asks for both, and for
  // the line that the verdict has only beside the card.
  const stoppedPage = PAGES.get(S5)! as { selector: string; text: string };
  for (const needed of ['[data-stream-opened]', ':has(#stopblock .sf-finding ~ .sf-finding ~ .sf-finding)', ':has(#stopblock #sf-batch)', ':has(#stopblock #stop-message)', ':has(li.e-changes [data-changes="3"])', ' li.e-verdict ']) {
    assert.ok(stoppedPage.selector.includes(needed), needed);
  }
  assert.equal(holds(stoppedPage, [{ selectors: [stoppedPage.selector], text: 'Its 2 findings stand in the decision below.' }]), true);
  assert.equal(holds(stoppedPage, [{ selectors: [stoppedPage.selector], text: 'The record names the holder.' }]), false);
  // The preparing job's page: its running Tests step with how far the specs are.
  const strip = PAGES.get('#fixture/SF-6')!;
  const step: Modelled = { selectors: ['#jhead .strip .step.current'], text: 'Tests\n34 of 81, about 34 min left' };
  assert.equal(holds(strip, [step]), true);
  assert.equal(holds(strip, [{ ...step, text: 'Tests\ne2e running' }]), false);
  // The ready job's Merge request screen: drawn once the text, "Before you push" and the actions card stand
  // there, the card with the commit that its push approves and why the job is not in the checkout.
  const mr = PAGES.get('#fixture/SF-1/mr')! as { selector: string; text: string };
  assert.equal(mr.text, 'Archive as merged…');
  for (const needed of ['#mrTitle', '#mrAttention', '#mr-open-button ~ .approved-commit', '#handover-button ~ .mr-why']) {
    assert.ok(mr.selector.includes(`:has(${needed})`), needed);
  }
  assert.equal(holds(mr, [{ selectors: [mr.selector], text: mr.text }]), true);
  assert.equal(holds(mr, [{ selectors: [mr.selector], text: 'Merged — archive' }]), false);
  assert.equal(holds(mr, [{ selectors: [mr.selector], text: mr.text, drawn: false }]), false);
  // The Digest: once Waits on you has the links of both waiting tickets and the Worklog's row, which come
  // with three reads; a page from before it, once its Brief's first section is drawn.
  const digest = PAGES.get('#digest')! as ReadonlyArray<{ selector: string; text?: string }>;
  const HAS_TICKET = /:has\(a\.dg-wkey\[href="#fixture\/(SF-\d+)"\]\)/gu;
  const linked = [...digest[0]!.selector.matchAll(HAS_TICKET)].map((match) => match[1]!);
  assert.deepEqual([linked, digest[0]!.selector.replace(HAS_TICKET, '')], [['SF-5', 'SF-1'], '#digest .dg-waits .dg-wait-worklog [data-wl="digest-link"]']);
  const waits = (tickets: readonly string[], text = 'Open Worklog'): Modelled[] => [
    ...tickets.map((ticket) => ({ selectors: [`a.dg-wkey[href="#fixture/${ticket}"]`], text: ticket })),
    { selectors: linked.every((ticket) => tickets.includes(ticket)) ? [digest[0]!.selector] : [], text },
  ];
  assert.equal(holds(digest, waits(linked)), true);
  assert.equal(holds(digest, waits(linked).slice(0, -1)), false, 'the linked tickets alone');
  for (const tickets of [[], ['SF-5'], ['SF-1']]) {
    assert.equal(holds(digest, waits(tickets)), false, `the Worklog's row with ${tickets.length} of the two tickets`);
  }
  assert.equal(holds(digest, waits(linked, 'Approve')), false);
  assert.equal(holds(digest, []), false);
  assert.equal(holds(digest, [{ selectors: ['.dg-brief .dg-sec'], text: 'Yesterday' }]), true);
  // The Worklog: once the card of the failed days says their cause.
  const worklog = PAGES.get('#worklog') as Readiness;
  const cause = (text: string): Modelled => ({ selectors: [worklog.selector], text });
  assert.equal(holds(worklog, [cause('4 days failed for one reason: the factory is signed out of Jira.')]), true);
  assert.equal(holds(worklog, [cause('4 days failed for one reason: no calendar today')]), false);
});

// Why the real capture test skips.
const realSkip = (): string | false => (!bubblewrapStarts() ? BWRAP_CANNOT_START : browserSkip());

test('with the real browser (through a pass-through bwrap): every page of this checkout\'s dashboard is drawn on the fixture and captured in both themes, in three captures, Stats and Workflow included', { skip: browserSkip(), timeout: 300_000 }, async (t) => {
  const factory = realpathSync(fileURLToPath(PACKAGE_ROOT));
  const tree = join(realpathSync(root), 'wt-pages');
  for (const name of ['web', 'static', 'tsconfig.web.json']) {
    await cp(join(factory, name), join(tree, 'factory', name), { recursive: true });
  }
  await seedFixturePackage(tree);
  // A short scratch parent: Chrome refuses a profile socket path longer than a Unix socket's.
  const tmp = realpathSync(await mkdtemp(join(tmpdir(), 'sfd-')));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  // Every file WEB_PAGES names: every page but #settings, which no file shows; its four pages stand
  // for it. In three captures of a third of the files each, because the pictures of every page together
  // are more than one capture's answer holds, and those of the job pages alone nearly fill it; a page
  // that several thirds name is in each of them.
  const paths = Object.keys(INSTALLED_MAPPING.WEB_PAGES).map((name) => `factory/web/${name}`);
  const third = Math.ceil(paths.length / 3);
  const bwrap = await passThroughBwrap();
  const taken = new Set<string>();
  for (const files of [paths.slice(0, third), paths.slice(third, 2 * third), paths.slice(2 * third)]) {
    const { shots } = await captureDashboard({ worktree: tree, paths: files, hidden: [], signal: new AbortController().signal, env: { SF_DASHBOARD_CHROME: realChrome! }, tmp, bwrap });
    assert.deepEqual(shots.map((shot) => shot.label), dashboardLabels(dashboardHashesOf(files)));
    for (const shot of shots) {
      assert.ok(shot.png.length > 10_000 && shot.png.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE), `${shot.label}: ${shot.png.length} bytes`);
      taken.add(shot.label);
    }
    assert.deepEqual(await scratchLeft(tmp), []);
  }
  assert.deepEqual([...taken].sort(), dashboardLabels(ALL.filter((hash) => hash !== '#settings')).sort());
});

// The capture takes what stands in 1280 × 900 px once the page is ready, without scrolling. The same page
// and replies here, so that the test can ask where a row stands and what covers it.
test('with the real browser: once the comparison at the step before Implement is ready, what that step finds stands whole in the picture\'s 1280 × 900 px in both themes, with the workspace that has the step, and nothing scrolls sideways', { skip: pageSkip, timeout: 120_000 }, async (t) => {
  const factory = fileURLToPath(PACKAGE_ROOT);
  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url!, 'http://127.0.0.1');
      const say = (type: string, body: string | Buffer): unknown => response.writeHead(200, { 'content-type': type }).end(body);
      if (url.pathname === '/api/stream') {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.write(streamEvents(url.searchParams.get('job')).map(({ event, data }) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(''));
      } else if (url.pathname.startsWith('/api/')) {
        const reply = fixtureReply(url.pathname, url.searchParams);
        assert.ok(reply !== undefined, url.pathname);
        say(reply.kind === 'json' ? 'application/json' : reply.contentType, reply.kind === 'json' ? JSON.stringify(reply.body) : reply.body);
      } else if (url.pathname.endsWith('.js')) {
        say('text/javascript', await readFile(join(factory, 'dist', 'web', url.pathname)));
      } else {
        const name = url.pathname === '/' ? 'dashboard.html' : url.pathname;
        say(name.endsWith('.css') ? 'text/css' : name.endsWith('.svg') ? 'image/svg+xml' : 'text/html; charset=utf-8', await readFile(join(factory, 'static', name)));
      }
    })().catch((error: unknown) => response.writeHead(500).end(String(error)));
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => { server.close(); server.closeAllConnections(); });
  const { port } = server.address() as AddressInfo;
  // Chrome ends at once where it cannot write its settings folder: a home of its own.
  const home = join(root, 'compare-chrome');
  await mkdir(home);
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ executablePath: realChrome!, args: ['--no-proxy-server'], env: { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache') } });
  t.after(() => browser.close());
  for (const colorScheme of THEMES) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, colorScheme });
    await page.goto(`http://127.0.0.1:${port}/${COMPARE_READER}`);
    await page.waitForFunction(readinessScript(PAGES.get(COMPARE_READER)!));
    // Run in the page as text, because the types of the tests have no document. A part counts as seen
    // when the middle of each of its sides, 2 px inside, shows it or what it holds.
    const seen = await page.evaluate(`(() => {
      const shows = (node) => {
        const { left, right, top, bottom } = node.getBoundingClientRect();
        const [x, y] = [(left + right) / 2, (top + bottom) / 2];
        return [[left + 2, y], [right - 2, y], [x, top + 2], [x, bottom - 2]].every(([across, down]) => node.contains(document.elementFromPoint(across, down)));
      };
      const row = document.querySelector('.cw tr[data-at="steps.read_task.findings"]');
      return {
        words: row.innerText.split(/\\s*[\\n\\t]\\s*/).filter((part) => part !== ''),
        cells: [...row.children].map(shows),
        columns: [...document.querySelectorAll('.cw thead th')].map((head) => [head.innerText.split('\\n')[0], shows(head)]),
        sideways: [document.documentElement, ...document.querySelectorAll('#workflow, #workflow *:not(.sr-only)')].filter((node) => node.scrollWidth > node.clientWidth + 1 && getComputedStyle(node).overflowX !== 'visible').map((node) => node.tagName + '.' + node.className),
      };
    })()`);
    assert.deepEqual(seen, {
      words: ['What it finds', 'no such step', 'no such step', 'a comment asking for a change stops the job only here'],
      cells: [true, true, true, true],
      columns: [['Value', true], ['Shared settings', true], ['fixture', true], ['software-factory', true]],
      sideways: [],
    }, colorScheme);
    await page.close();
  }
});

// A test-only page script: api/workflows answered as an older projection, its step nodes without
// action_settings and launch_settings (loaded before the dashboard's own scripts).
const OLDER_WORKFLOWS = `(() => {
  const original = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const response = await original(input, init);
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!/(^|\\/)api\\/workflows(\\?|$)/u.test(url)) {
      return response;
    }
    const data = await response.json() as { selection?: { nodes?: Array<Record<string, unknown>> } };
    for (const node of data.selection?.nodes ?? []) {
      if (node.type === 'step') {
        delete node.action_settings;
        delete node.launch_settings;
      }
    }
    return new Response(JSON.stringify(data), { status: response.status, headers: response.headers });
  };
})();
`;

test('with the real browser (through a pass-through bwrap): an older api/workflows answer, its steps without action_settings, still draws #workflow in both themes', { skip: browserSkip(), timeout: 300_000 }, async (t) => {
  const factory = realpathSync(fileURLToPath(PACKAGE_ROOT));
  const tree = join(realpathSync(root), 'wt-older-workflows');
  for (const name of ['web', 'static', 'tsconfig.web.json']) {
    await cp(join(factory, name), join(tree, 'factory', name), { recursive: true });
  }
  await writeFile(join(tree, 'factory', 'web', 'older-workflows.ts'), OLDER_WORKFLOWS);
  const html = join(tree, 'factory', 'static', 'dashboard.html');
  const page = await readFile(html, 'utf8');
  assert.ok(page.includes('<script src="core.js" defer></script>'));
  await writeFile(html, page.replace('<script src="core.js" defer></script>', '<script src="older-workflows.js"></script>\n  <script src="core.js" defer></script>'));
  await seedFixturePackage(tree);
  // A short scratch parent: Chrome refuses a profile socket path longer than a Unix socket's.
  const tmp = realpathSync(await mkdtemp(join(tmpdir(), 'sfd-')));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const hashes = ['#workflow', '#workflow?view=compare', COMPARE_READER, SYMPHONY];
  const { shots } = await captureDashboard({ worktree: tree, paths: ['factory/web/workflow-view.ts'], hidden: [], signal: new AbortController().signal, env: { SF_DASHBOARD_CHROME: realChrome! }, tmp, bwrap: await passThroughBwrap() });
  assert.deepEqual(shots.map((shot) => shot.label), dashboardLabels(hashes));
  for (const shot of shots) {
    assert.ok(shot.png.length > 10_000 && shot.png.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE), `${shot.label}: ${shot.png.length} bytes`);
  }
  assert.equal(shots[0]!.png.equals(shots[1]!.png), false);
  assert.deepEqual(await scratchLeft(tmp), []);
});

test('in the real bubblewrap with the real browser: #workflow is captured in both themes with the factory\'s installation and the browser under hidden parents; a worktree script in the worker\'s own sandbox reads the browser\'s shown files and the installation, never the unlisted credentials.txt in the browser\'s locales nor anything else of the hidden home or checkout', { skip: realSkip(), timeout: 300_000 }, async (t) => {
  const base = realpathSync(root);
  const log = join(base, 'real-bwrap-calls.log');
  const bwrap = join(base, 'real-bwrap');
  await writeFile(bwrap, `#!/bin/sh\nprintf '%s\\n' "$@" >> '${log}'\nprintf '%s\\n' '--call-end--' >> '${log}'\nexec bwrap "$@"\n`);
  await chmod(bwrap, 0o755);
  // A short scratch parent: Chrome refuses a profile socket path longer than a Unix socket's.
  const tmp = realpathSync(await mkdtemp(join(tmpdir(), 'sfd-')));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  // The browser copied whole under a home the job hides: an unlisted file in its locales, one beside it.
  const real = realpathSync(realChrome!);
  const home = join(base, 'real-home');
  const folder = join(home, 'apps', 'browser');
  await cp(dirname(real), folder, { recursive: true, verbatimSymlinks: true });
  await writeFile(join(folder, 'locales', 'credentials.txt'), 'secret');
  await writeFile(join(home, 'notes.txt'), 'secret');
  const locale = (await readdir(join(folder, 'locales'))).find((name) => name.endsWith('.pak'));
  assert.ok(locale !== undefined);
  // The installation is this checkout's factory/, hidden with the checkout; the worktree has its
  // dashboard sources and a script of its own that reports, for each path, whether it reads it.
  const factory = realpathSync(fileURLToPath(PACKAGE_ROOT));
  const checkout = dirname(factory);
  const tree = join(base, 'wt-real');
  for (const name of ['web', 'static', 'tsconfig.web.json']) {
    await cp(join(factory, name), join(tree, 'factory', name), { recursive: true });
  }
  await seedFixturePackage(tree);
  await writeFile(join(tree, 'probe.mjs'), 'import { readFileSync } from \'node:fs\';\nconst seen = {};\nfor (const path of process.argv.slice(2)) {\n  try {\n    readFileSync(path);\n    seen[path] = \'read\';\n  } catch (error) {\n    seen[path] = error.code;\n  }\n}\nprocess.stdout.write(JSON.stringify(seen));\n');
  const hashes = ['#workflow', '#workflow?view=compare', COMPARE_READER, SYMPHONY];
  const { shots } = await captureDashboard({ worktree: tree, paths: ['factory/web/workflow-view.ts'], hidden: [checkout, home], signal: new AbortController().signal, env: { SF_DASHBOARD_CHROME: join(folder, basename(real)) }, tmp, bwrap });
  assert.deepEqual(shots.map((shot) => shot.label), dashboardLabels(hashes));
  for (const shot of shots) {
    assert.ok(shot.png.length > 10_000 && shot.png.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE), `${shot.label}: ${shot.png.length} bytes`);
  }
  assert.equal(shots[0]!.png.equals(shots[1]!.png), false);
  assert.deepEqual(await scratchLeft(tmp), []);
  // The siblings' sandboxes as the capture ran them (the scratch folder made again, a file in each part), the worktree's script in each.
  const calls = (await readFile(log, 'utf8')).split('--call-end--\n').filter((call) => call !== '').map((call) => call.split('\n').filter((line) => line !== ''));
  assert.equal(calls.length, 3);
  const sandboxOf = (call: string[]): string[] => call.slice(0, call.indexOf('--'));
  const [fixtureBox, driverBox] = [sandboxOf(calls[1]!), sandboxOf(calls[2]!)];
  const scratch = dirname(driverBox[driverBox.indexOf('--bind') + 1]!);
  const part = (name: string): string => join(scratch, name, `${name}.txt`);
  const hiddenPaths = [join(folder, 'locales', 'credentials.txt'), join(home, 'notes.txt'), join(checkout, 'AGENTS.md'), join(factory, 'src', 'dashboard-screenshots.ts')];
  const shownPaths = [join(factory, 'package.json'), join(factory, 'workflows', 'classic.yaml')];
  const browserPaths = [join(folder, basename(real)), join(folder, 'locales', locale)];
  assert.equal([...hiddenPaths, ...shownPaths, ...browserPaths].every((path) => existsSync(path)), true);
  for (const name of ['web', 'pkg', 'driver', 'fixture']) {
    await mkdir(join(scratch, name), { recursive: true });
    await writeFile(part(name), name);
  }
  const probe = (sandbox: string[], hidden: string[], shown: string[]): void => {
    const ran = spawnSync('bwrap', [...sandbox, '--', realpathSync(process.execPath), join(tree, 'probe.mjs'), ...hidden, ...shown], { encoding: 'utf8', env: { PATH: process.env.PATH }, timeout: 30_000 });
    assert.equal(ran.status, 0, ran.stderr);
    assert.deepEqual(JSON.parse(ran.stdout), Object.fromEntries([...hidden.map((path) => [path, 'ENOENT']), ...shown.map((path) => [path, 'read'])]));
  };
  try {
    // The driver: the browser's files and its own parts; never the staged package or the fixture worker's scratch.
    probe(driverBox, [...hiddenPaths, part('pkg'), part('fixture')], [...shownPaths, ...browserPaths, part('web'), part('driver')]);
    // The fixture worker: the staged package and its own scratch; never the driver's scratch, the compiled scripts or the browser.
    probe(fixtureBox, [...hiddenPaths, ...browserPaths, part('driver'), part('web')], [...shownPaths, part('pkg'), part('fixture')]);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test('the browser: SF_DASHBOARD_CHROME when set (absolute and executable), else the first executable candidate; none names what to install or set', async () => {
  const ok = await writeFakeChrome(root, 'ok');
  assert.equal(await chromePath({ SF_DASHBOARD_CHROME: ok.path }, []), ok.path);
  assert.equal(await chromePath({}, [join(root, 'missing'), ok.path]), ok.path);
  await writeFile(join(root, 'not-executable'), '');
  await assert.rejects(chromePath({ SF_DASHBOARD_CHROME: join(root, 'not-executable') }, [ok.path]), /SF_DASHBOARD_CHROME is not the absolute path of an executable/);
  await assert.rejects(chromePath({}, [join(root, 'missing')]), /No Chrome or Chromium was found .*set SF_DASHBOARD_CHROME/);
});

test('the sandbox: everything read-only but the scratch folder, no network; each mount by depth, so the worktree, the paths shown again (the installation, the browser\'s files) and the scratch folder lie over the hidden folders holding them and the hidden paths inside them over those; the hidden folders read-only last', () => {
  const args = captureSandboxArgs({
    worktree: '/state/worktrees/sf/SF-9', scratch: '/home/u/tmp/sf-dashboard-x', cwd: '/home/u/tmp/sf-dashboard-x',
    shown: ['/home/u/sf/factory/dist', '/home/u/apps/chrome/chrome', '/home/u/apps/chrome/locales'],
    hidden: [
      { path: '/state', directory: true }, { path: '/home/u', directory: true }, { path: '/state/worktrees/sf/SF-9/.env', directory: false },
      { path: '/home/u/apps/chrome/locales/.secrets', directory: true }, { path: '/home/u/sf/factory/dist/token', directory: false },
    ],
  });
  assert.deepEqual(args, [
    '--die-with-parent', '--unshare-pid', '--unshare-net', '--new-session', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp',
    '--tmpfs', '/state', '--tmpfs', '/home/u',
    '--ro-bind', '/state/worktrees/sf/SF-9', '/state/worktrees/sf/SF-9', '--bind', '/home/u/tmp/sf-dashboard-x', '/home/u/tmp/sf-dashboard-x',
    '--ro-bind', '/dev/null', '/state/worktrees/sf/SF-9/.env',
    '--ro-bind', '/home/u/sf/factory/dist', '/home/u/sf/factory/dist', '--ro-bind', '/home/u/apps/chrome/chrome', '/home/u/apps/chrome/chrome', '--ro-bind', '/home/u/apps/chrome/locales', '/home/u/apps/chrome/locales',
    '--tmpfs', '/home/u/apps/chrome/locales/.secrets', '--ro-bind', '/dev/null', '/home/u/sf/factory/dist/token',
    '--remount-ro', '/state', '--remount-ro', '/home/u', '--remount-ro', '/home/u/apps/chrome/locales/.secrets',
    '--chdir', '/home/u/tmp/sf-dashboard-x',
  ]);
  // Nothing to show again: no mount but the worktree's and the scratch folder's.
  assert.deepEqual(captureSandboxArgs({ worktree: '/w', scratch: '/tmp/s', cwd: '/tmp/s', hidden: [] }).filter((arg) => arg === '--ro-bind' || arg === '--bind').length, 3);
});

test('the browser: only its own files are shown again when a hidden folder holds it, one by one, its resource folders never whole (only their .pak, .dat, .bin and .so files and WidevineCdm\'s manifest), never another entry (an unlisted file, a link, a subfolder); a denial inside its folder kept; a browser or folder that is itself hidden is refused; a linked browser by its real folder', async () => {
  const home = join(root, 'browser-home');
  const folder = join(home, 'apps', 'chrome');
  for (const dir of [join(folder, 'locales', '.secrets'), join(folder, 'locales', 'sub'), join(folder, 'WidevineCdm'), join(folder, 'swiftshader'), join(folder, 'notes'), join(home, '.ssh')]) {
    await mkdir(dir, { recursive: true });
  }
  for (const name of ['chrome', 'chrome_crashpad_handler', 'resources.pak', 'libEGL.so', 'libvulkan.so.1', 'icudtl.dat', 'v8_context_snapshot.bin', 'credentials', 'token', 'id_rsa.pub', 'notes.txt',
    'locales/en-US.pak', 'locales/bg.pak', 'locales/credentials.txt', 'locales/sub/x.pak', 'locales/.secrets/key.pak', 'WidevineCdm/manifest.json', 'WidevineCdm/other.json', 'WidevineCdm/LICENSE', 'swiftshader/libEGL.so', 'swiftshader/notes.txt']) {
    await writeFile(join(folder, name), '');
  }
  await writeFile(join(home, '.ssh', 'id_rsa'), 'secret');
  await symlink(join(home, '.ssh'), join(folder, 'libssh.so'));
  await symlink(join(home, '.ssh', 'id_rsa'), join(folder, 'locales', 'key.pak'));
  // A resource folder that is a link: none of it.
  await symlink(join(home, '.ssh'), join(folder, 'MEIPreload'));
  await writeFile(join(home, 'chrome'), '');
  await symlink(join(folder, 'chrome'), join(home, 'chrome-link'));
  const own = ['chrome', 'chrome_crashpad_handler', 'icudtl.dat', 'libEGL.so', 'libvulkan.so.1', 'resources.pak', 'v8_context_snapshot.bin',
    'WidevineCdm/manifest.json', 'locales/bg.pak', 'locales/en-US.pak', 'swiftshader/libEGL.so'].map((name) => join(folder, name));
  // The private /tmp here a folder that holds none of them (the test's files are all in the host's /tmp).
  const mountsOf = async (chrome: string, paths: string[], privateTmp = '/no-private-tmp'): Promise<{ shown: string[]; inside: Array<{ path: string; directory: boolean }> }> =>
    browserMount(chrome, paths, await hiddenMounts(paths, join(root, 'no-worktree')), privateTmp);
  // An executable right under a folder holding hidden paths (the home folder) that is not hidden itself: nothing bound, the hidden paths stay hidden.
  assert.deepEqual(await mountsOf(join(home, 'chrome'), [join(home, '.ssh')]), { shown: [], inside: [] });
  assert.deepEqual(await mountsOf(join(folder, 'chrome'), ['/run', join(home, '.ssh')]), { shown: [], inside: [] });
  // A browser under the private /tmp: its own files bound back over it; /tmp itself refused.
  assert.deepEqual(await mountsOf(join(folder, 'chrome'), [join(folder, 'locales', '.secrets'), join(folder, 'token')], root), { shown: own, inside: [] });
  await assert.rejects(mountsOf(join(home, 'chrome'), [], home), (error: Error & { code?: string }) => error.code === 'dashboard_screenshots_missing' && /^the browser's folder is one the job's sandbox hides/.test(error.message));
  // The whole home folder hidden (a denied parent of the browser's folder, which holds an unlisted credential, a link and a folder of notes; its locales an unlisted credentials.txt, a link and a subfolder): only the browser's own files shown again.
  const paths = [join(home), join(folder, 'locales', '.secrets'), join(home, '.ssh')];
  const held = await mountsOf(join(folder, 'chrome'), paths);
  assert.deepEqual(held, { shown: own, inside: [] });
  const args = captureSandboxArgs({ worktree: join(root, 'no-worktree'), scratch: join(root, 'scratch'), cwd: join(root, 'scratch'), hidden: [...await hiddenMounts(paths, join(root, 'no-worktree')), ...held.inside], shown: held.shown });
  for (const unlisted of ['credentials', 'token', 'id_rsa.pub', 'notes.txt', 'notes', 'libssh.so', 'locales', 'locales/credentials.txt', 'locales/key.pak', 'locales/sub', 'locales/sub/x.pak', 'locales/.secrets/key.pak',
    'WidevineCdm', 'WidevineCdm/other.json', 'WidevineCdm/LICENSE', 'swiftshader', 'swiftshader/notes.txt', 'MEIPreload']) {
    assert.equal(args.includes(join(folder, unlisted)), false, unlisted);
  }
  assert.equal(args.includes(folder), false);
  // A browser file, or a resource folder, the job's denial names itself stays hidden.
  assert.equal((await mountsOf(join(folder, 'chrome'), [...paths, join(folder, 'resources.pak')])).shown.includes(join(folder, 'resources.pak')), false);
  assert.deepEqual((await mountsOf(join(folder, 'chrome'), [...paths, join(folder, 'locales')])).shown.filter((path) => path.includes('locales')), []);
  // A link to the browser: its real folder's files.
  assert.deepEqual((await mountsOf(join(home, 'chrome-link'), paths)).shown, own);
  // The executable's folder or the executable hidden itself: refused, naming no path.
  for (const hidden of [[join(home, 'apps', 'chrome')], [join(home, 'apps', 'chrome', 'chrome')], [home]]) {
    const chrome = hidden[0] === home ? join(home, 'chrome') : join(home, 'apps', 'chrome', 'chrome');
    await assert.rejects(mountsOf(chrome, hidden), (error: Error & { code?: string }) => error.code === 'dashboard_screenshots_missing' && /^the browser's folder is one the job's sandbox hides/.test(error.message) && !error.message.includes(root));
  }
});

test('the factory\'s installation: installed under a home folder the job hides (outside the checkout and the kept paths), Node, package.json, dist, node_modules and workflows are shown again read-only to both steps, the job\'s denials inside them hidden again, nothing else of the home folder; one the denials name itself is refused', async () => {
  const home = join(root, 'install-home');
  const install = join(home, 'tools', 'software-factory', 'factory');
  await mkdir(join(install, 'dist', 'src'), { recursive: true });
  await mkdir(join(install, 'workflows'), { recursive: true });
  await mkdir(join(install, 'node_modules', 'typescript', 'bin'), { recursive: true });
  await mkdir(join(home, '.nvm', 'bin'), { recursive: true });
  await mkdir(join(home, 'kept'), { recursive: true });
  for (const path of [join(install, 'package.json'), join(install, '.env'), join(install, 'dist', 'src', 'dashboard-screenshots.js'), join(install, 'dist', 'src', 'secret.json'), join(install, 'node_modules', 'typescript', 'bin', 'tsc'), join(home, '.nvm', 'bin', 'node'), join(home, '.netrc')]) {
    await writeFile(path, '');
  }
  const node = join(home, '.nvm', 'bin', 'node');
  // The job's denials: the home folder, a file inside the installation's dist; its worktree elsewhere.
  const paths = ['/run', home, join(install, 'dist', 'src', 'secret.json')];
  const worktreeDir = join(root, 'install-worktree');
  const hidden = await hiddenMounts(paths, worktreeDir);
  const mounted = await installMount(paths, hidden, '/no-private-tmp', node, install);
  assert.deepEqual(mounted, {
    shown: [node, join(install, 'package.json'), join(install, 'dist'), join(install, 'node_modules'), join(install, 'workflows')],
    inside: [{ path: join(install, 'dist', 'src', 'secret.json'), directory: false }],
    links: [],
  });
  for (const cwd of [join(worktreeDir, 'factory'), join(root, 'install-scratch')]) {
    const args = captureSandboxArgs({ worktree: worktreeDir, scratch: join(root, 'install-scratch'), cwd, hidden: [...hidden, ...mounted.inside], shown: mounted.shown });
    const at = (path: string): number => args.indexOf(path);
    assert.ok(at(home) > 0 && at(home) < at(join(install, 'dist')) && at(join(install, 'dist')) < args.lastIndexOf(join(install, 'dist', 'src', 'secret.json')));
    for (const path of [node, join(install, 'package.json'), join(install, 'dist'), join(install, 'node_modules'), join(install, 'workflows')]) {
      assert.deepEqual(args.slice(at(path) - 1, at(path) + 2), ['--ro-bind', path, path]);
    }
    for (const path of [install, join(install, '.env'), join(home, '.netrc'), join(home, 'tools')]) {
      assert.equal(args.includes(path), false, path);
    }
  }
  // Installed where nothing hides it: nothing shown again.
  assert.deepEqual(await installMount(['/run', join(home, 'kept')], await hiddenMounts(['/run', join(home, 'kept')], worktreeDir), '/no-private-tmp', node, install), { shown: [], inside: [], links: [] });
  // A denial that names a part of the installation itself: refused, naming no path.
  await assert.rejects(installMount([...paths, join(install, 'node_modules')], hidden, '/no-private-tmp', node, install),
    (error: Error & { code?: string }) => error.code === 'dashboard_screenshots_missing' && /^the factory's installation .* is one the job's sandbox hides/.test(error.message) && !error.message.includes(root));
});

test('the factory\'s installation with a linked node_modules (a worktree\'s, linked to a checkout\'s) under a hidden folder: the link made again in the package\'s real folder, pointing at its real path, after the hidden folder\'s tmpfs; the real folder bound back only where a hidden folder holds it, with the denials inside it hidden again; never bound at the link\'s path; a denial of the real folder refused', async () => {
  const home = join(root, 'linked-home');
  const install = join(home, 'worktrees', 'SF-1', 'factory');
  const checkout = join(root, 'linked-checkout', 'factory');
  const inHome = join(home, 'checkout', 'factory');
  for (const folder of [join(install, 'dist', 'src'), join(install, 'workflows'), join(checkout, 'node_modules', 'typescript', 'bin'), join(inHome, 'node_modules', 'typescript', 'bin'), join(home, 'bin')]) {
    await mkdir(folder, { recursive: true });
  }
  for (const path of [join(install, 'package.json'), join(checkout, 'node_modules', '.secret'), join(inHome, 'node_modules', '.secret'), join(home, 'bin', 'node')]) {
    await writeFile(path, '');
  }
  const node = join(home, 'bin', 'node');
  const modules = join(install, 'node_modules');
  const worktreeDir = join(root, 'linked-worktree');
  const shownOf = (args: string[], path: string): boolean => args.some((arg, index) => arg === '--ro-bind' && args[index + 1] === path);
  // Linked to a checkout no hidden folder holds: the link made again, its target left to the read-only root (and the denial in it hidden there as everywhere).
  await symlink(join(checkout, 'node_modules'), modules);
  const paths = [home, join(checkout, 'node_modules', '.secret')];
  const hidden = await hiddenMounts(paths, worktreeDir);
  const outside = await installMount(paths, hidden, '/no-private-tmp', node, install);
  assert.deepEqual(outside, { shown: [node, join(install, 'package.json'), join(install, 'dist'), join(install, 'workflows')], inside: [], links: [{ path: modules, target: join(checkout, 'node_modules') }] });
  const args = captureSandboxArgs({ worktree: worktreeDir, scratch: join(root, 'linked-scratch'), cwd: join(root, 'linked-scratch'), hidden: [...hidden, ...outside.inside], shown: outside.shown, links: outside.links });
  assert.deepEqual(args.slice(args.indexOf('--symlink'), args.indexOf('--symlink') + 3), ['--symlink', join(checkout, 'node_modules'), modules]);
  assert.ok(args.indexOf(home) > 0 && args.indexOf(home) < args.indexOf('--symlink') && args.indexOf('--symlink') < args.indexOf('--remount-ro'));
  assert.equal(shownOf(args, modules) || shownOf(args, join(checkout, 'node_modules')), false);
  assert.deepEqual(args.slice(args.indexOf(join(checkout, 'node_modules', '.secret')) - 2, args.indexOf(join(checkout, 'node_modules', '.secret')) + 1), ['--ro-bind', '/dev/null', join(checkout, 'node_modules', '.secret')]);
  // Linked to a checkout inside the hidden folder too: the link, and the real folder bound back with its denial hidden again over it.
  await rm(modules);
  await symlink(join(inHome, 'node_modules'), modules);
  const inside = await installMount([home, join(inHome, 'node_modules', '.secret')], await hiddenMounts([home, join(inHome, 'node_modules', '.secret')], worktreeDir), '/no-private-tmp', node, install);
  assert.deepEqual(inside, {
    shown: [node, join(install, 'package.json'), join(install, 'dist'), join(inHome, 'node_modules'), join(install, 'workflows')],
    inside: [{ path: join(inHome, 'node_modules', '.secret'), directory: false }],
    links: [{ path: modules, target: join(inHome, 'node_modules') }],
  });
  // Under the private /tmp instead of a hidden folder: made again all the same; installed where nothing hides it: no link.
  assert.deepEqual((await installMount([], [], root, node, install)).links, [{ path: modules, target: join(inHome, 'node_modules') }]);
  const elsewhere = [join(root, 'linked-elsewhere')];
  assert.deepEqual(await installMount(elsewhere, await hiddenMounts(elsewhere, worktreeDir), '/no-private-tmp', node, install), { shown: [], inside: [], links: [] });
  // A denial that names the link's real folder: refused, naming no path.
  await assert.rejects(installMount([home, join(inHome, 'node_modules')], hidden, '/no-private-tmp', node, install),
    (error: Error & { code?: string }) => error.code === 'dashboard_screenshots_missing' && /^the factory's installation .* is one the job's sandbox hides/.test(error.message) && !error.message.includes(root));
});

test('a scratch folder left by a killed runner goes once it is stale; a fresh one and other folders stay', async () => {
  const tmp = join(root, 'sweep');
  await mkdir(join(tmp, 'sf-dashboard-old', 'web'), { recursive: true });
  await mkdir(join(tmp, 'sf-dashboard-new'), { recursive: true });
  await mkdir(join(tmp, 'other-old'), { recursive: true });
  const old = new Date(Date.now() - 60 * 60_000);
  await utimes(join(tmp, 'sf-dashboard-old'), old, old);
  await utimes(join(tmp, 'other-old'), old, old);
  await sweepScratch(tmp);
  assert.deepEqual((await readdir(tmp)).sort(), ['other-old', 'sf-dashboard-new']);
});

// The job page of a sample, as the scripts draw it from the fixture's replies and events.
async function openSample(ticket: string): Promise<Page> {
  const page = await loadPage(new URL('../../static/', import.meta.url), (path) => {
    const url = new URL(path, 'http://sample/');
    return fixtureReply(url.pathname, url.searchParams)?.body;
  });
  page.location.hash = `#fixture/${ticket}`;
  page.document.dispatch('DOMContentLoaded');
  await page.flush();
  streamEvents(`fixture/${ticket}`).forEach(({ event, data }) => page.streams.at(-1)!.emit(event, data));
  await page.flush();
  return page;
}

test('the fixture replies: every page\'s reads answered, the ready job\'s detail on its stream; an unknown path or job none; each stopped sample stands at the last entry of its Stream', async () => {
  const reads = [
    '/api/jobs', '/api/landings', '/api/health', '/api/coordinator', '/api/goals', '/api/stats', '/api/watcher', '/api/workflows', '/api/workflow-list', '/api/digests', '/api/skills', '/api/skills/fixture-skill', '/api/checks', '/api/worklog',
    '/api/workspaces', '/api/workspaces/fixture/workflow-overlay',
    '/api/tickets/fixture/SF-4/page', '/api/tickets/fixture/SF-4/planner', '/api/tickets/fixture/SF-52/page', '/api/tickets/fixture/SF-52/planner', '/api/jobs/fixture/SF-1', '/api/jobs/fixture/SF-1/stream', '/api/jobs/fixture/SF-1/changes', '/api/jobs/fixture/SF-1/mr-view',
    '/api/jobs/fixture/SF-3', '/api/jobs/fixture/SF-3/stream', '/api/jobs/fixture/SF-6', '/api/jobs/fixture/SF-6/stream',
    '/api/jobs/fixture/SF-17', '/api/jobs/fixture/SF-17/stream', '/api/jobs/fixture/SF-18', '/api/jobs/fixture/SF-18/stream', '/api/jobs/fixture/SF-18/changes',
    '/api/jobs/fixture/SF-19', '/api/jobs/fixture/SF-19/stream', '/api/jobs/fixture/SF-20', '/api/jobs/fixture/SF-20/stream',
    '/api/jobs/fixture/SF-23', '/api/jobs/fixture/SF-23/stream', '/api/jobs/fixture/SF-47', '/api/jobs/fixture/SF-47/stream', '/api/jobs/fixture/SF-30', '/api/jobs/fixture/SF-30/stream',
    '/api/jobs/fixture/SF-31', '/api/jobs/fixture/SF-31/stream', '/api/jobs/fixture/SF-43', '/api/jobs/fixture/SF-43/stream',
    '/api/jobs/fixture/SF-11', '/api/jobs/fixture/SF-11/stream',
  ];
  for (const path of reads) {
    assert.equal(fixtureReply(path, new URLSearchParams())?.kind, 'json', path);
  }
  // A JSON reply's body.
  const jsonOf = (path: string, query = ''): unknown => {
    const reply = fixtureReply(path, new URLSearchParams(query));
    assert.equal(reply?.kind, 'json', path);
    return reply!.body;
  };
  assert.equal(fixtureReply('/api/nowhere', new URLSearchParams()), undefined);
  // Point is gone (SF-431): the fixture answers no pins read.
  assert.equal(fixtureReply('/api/pins', new URLSearchParams()), undefined);
  assert.equal(fixtureReply('/api/jobs/fixture/SF-77', new URLSearchParams()), undefined);
  // The Board's groups: a question with the chat's link, a status of this moment, and the search's cards
  // of each group; in the workspace that lands by itself one stop is the coordinator's and one the user's,
  // and two in the other one stopped for the same thing, in the factory's words.
  const asks = jsonOf('/api/coordinator') as CoordinatorState;
  assert.deepEqual([asks.questions.length, chatLink(asks.link!), Date.now() - Date.parse(asks.status!.at) < 60_000], [1, asks.link, true]);
  const board = (jsonOf('/api/jobs') as { jobs: JobRow[] }).jobs;
  assert.deepEqual(board.filter((row) => row.title?.includes('garden')).map((row) => [row.workspace, row.ticket, row.state, row.home_user_only]).sort(), [
    ['fixture', 'SF-11', 'handed_over', false], ['fixture', 'SF-25', 'ready_for_human_review', false], ['fixture', 'SF-45', 'needs_human', false], ['fixture', 'SF-46', 'needs_human', false],
    ['software-factory', 'SF-41', 'needs_human', true], ['software-factory', 'SF-42', 'needs_human', false],
  ]);
  for (const row of board.filter(({ ticket }) => ticket === 'SF-45' || ticket === 'SF-46')) {
    const { stop_code, stop_kind, stop_group, actions } = served({ ...row });
    assert.deepEqual([row.error, row.stop_code, row.stop_kind, row.stop_group, row.actions], [{ code: 'tests_unavailable', message: NO_TEST_COMMAND }, stop_code, stop_kind, stop_group, actions], row.ticket);
  }
  // The Worklog: each open day can be read, the four that failed for one reason before the one that waits.
  const { open } = jsonOf('/api/worklog') as WorklogList;
  assert.deepEqual(open.map((day) => [day.state, day.cause?.server]), [...Array.from({ length: 4 }, () => ['failed', 'atlassian']), ['pending', undefined]]);
  assert.equal(new Set(open.slice(0, 4).map((day) => day.cause!.id)).size, 1);
  for (const { date, state } of open) {
    const read = jsonOf(`/api/worklog/${date}`) as WorklogDay;
    assert.deepEqual([read.date, read.state], [date, state]);
  }
  const plans = (streamEvents(null).find(({ event }) => event === 'tickets')!.data as TicketsPayload).tickets;
  assert.deepEqual(plans.filter((row) => row.planner_waiting_since !== null).map((row) => row.title.includes('garden')), [true]);
  assert.deepEqual(['paused', 'failed', 'completed', 'pushed'].filter((state) => !board.some((row) => row.state === state)), []);
  // The ready job offers Send, and the handed-over one takes a message: its page is ready once "Ask for
  // changes" is the only thing under a field that is on.
  const asking = ['SF-1', 'SF-11'].map((ticket) => (jsonOf(`/api/jobs/fixture/${ticket}`) as JobDetail).job);
  assert.deepEqual(asking.map((row) => [row.state, row.availability.say, row.actions.filter(({ action }) => action === 'say').map(({ label }) => label)]), [['ready_for_human_review', '', ['Send']], ['handed_over', '', []]]);
  assert.deepEqual(PAGES.get(HANDED_OVER), { selector: '#handover-panel:has(#msg:enabled) .ho-askrow > #say-button:only-child', text: 'Ask for changes' });
  // The two jobs of own steps as the server sends them: early_step at the running one alone, its
  // choices, the note of the completed one, their results from before the first change, no changes.
  const own = (jsonOf('/api/jobs') as { jobs: JobRow[] }).jobs.filter((row) => row.state === 'running_step' || row.state === 'completed');
  assert.deepEqual(own.map((row) => [row.ticket, row.state, row.early_step, row.iteration, row.actions.map(({ action }) => action)]), [
    ['SF-17', 'running_step', true, 0, ['pause', 'abort']], ['SF-18', 'completed', undefined, 0, ['archive']],
  ]);
  assert.deepEqual(own.map((row) => typeof row.completion_note), ['undefined', 'string']);
  // The completed one has the last words of its last step, on the Board and on its page, which is
  // ready once the Result with its two tagged comments, the link to the earlier step and the note stands
  // over the folded steps and Archive, without tabs. The others have the mark of a workflow without an
  // Implementer on their page alone.
  const [compared] = (jsonOf('/api/jobs/fixture/SF-18/stream', 'from=0') as StreamPage).entries.flatMap((entry) => (entry.t === 'own_step' && entry.step === 'compare_greetings' ? [entry.summary] : []));
  assert.ok(compared);
  assert.deepEqual(own.map((row) => row.own_workflow), [undefined, { result: compared }]);
  assert.deepEqual(['SF-17', 'SF-18', 'SF-19', 'SF-20', 'SF-23', 'SF-47', 'SF-30', 'SF-31', 'SF-1'].map((ticket) => (jsonOf(`/api/jobs/fixture/${ticket}`) as JobDetail).job.own_workflow), [{ result: null },{ result: compared }, { result: null }, { result: null }, { result: null }, { result: null }, { result: null }, { result: null }, undefined]);
  assert.deepEqual([Date.parse(own[1]!.updated_at) - Date.parse(own[1]!.created_at), PAGES.get(COMPLETED)], [2 * 3600_000, {
    selector: '#job:not(:has([role="tab"])) #scrStream:has(#last-review[aria-label="Result"] li.of-kind ~ li.of-kind):has(#last-review .also [data-own-jump])'
      + ':has(#last-review .also ~ .summary):has(#archive-button) #stream > .round:not(.open) .rsum',
    text: '4 of 5 steps done',
  }]);
  // Each of these details has the mark and, beside a job with an Implementer, the latest saved visit of
  // each step: of the completed one the answer said nothing, and every visit has its result.
  const finished = jsonOf('/api/jobs/fixture/SF-18') as JobDetail;
  assert.deepEqual(finished.own_steps!.visits!.map(({ step, said }) => [step, said]), [['read_greetings', true], ['count_letters', true], ['go_on', false], ['compare_greetings', true]]);
  assert.deepEqual(finished.own_steps!.visits!.map(({ step, attempt }) => finished.review_results!.find((row) => row.step_id === step && row.attempt === attempt)?.findings.length), [3, 0, 0, 2]);
  assert.deepEqual(['SF-17', 'SF-18', 'SF-19', 'SF-20', 'SF-23', 'SF-47', 'SF-30', 'SF-31', 'SF-1'].map((ticket) => (jsonOf(`/api/jobs/fixture/${ticket}`) as JobDetail).own_steps?.alone), [...Array.from({ length: 8 }, () => true), undefined]);
  // Its command's files: the Stream, the result and step_files name one session, under which each file
  // says what it is; the chart and the text open, and the text has the size that the row says. The
  // sound's bytes and any other address have no reply.
  const shown = jsonOf('/api/jobs/fixture/SF-18') as JobDetail;
  const [counted] = (jsonOf('/api/jobs/fixture/SF-18/stream', 'from=0') as StreamPage).entries.flatMap((entry) => (entry.t === 'own_step' && entry.files !== undefined ? [entry] : []));
  const saved = shown.review_results!.find((row) => row.step_id === 'count_letters')!;
  assert.deepEqual([shown.step_files, saved.attempt, saved.own!.files!.map(({ path, bytes }) => ({ path, bytes }))], [{ latest: { count_letters: counted!.attempt } }, counted!.attempt, counted!.files]);
  assert.equal((jsonOf('/api/jobs/fixture/SF-17') as JobDetail).step_files, undefined);
  const fileReply = (path: string, view: string, changed: Record<string, string> = {}): ReturnType<typeof fixtureReply> =>
    fixtureReply('/api/jobs/fixture/SF-18/step-file', new URLSearchParams({ run: shown.job.created_at, attempt: counted!.attempt!, iteration: '0', path, view, ...changed }));
  assert.deepEqual(counted!.files!.map(({ path }) => [path, (fileReply(path, 'info')!.body as StepFileInfo).type]), [['charts/letters.png', 'image/png'], ['greetings.wav', 'audio/wav'], ['letters.csv', 'text/plain; charset=utf-8']]);
  const [chart, tone, csv] = counted!.files!.map(({ path }) => fileReply(path, 'preview'));
  assert.deepEqual([chart?.kind === 'text' && chart.contentType, tone, csv], ['image/svg+xml', undefined, { kind: 'text', body: 'greeting,letters\nformal,24\ncasual,5\nwith a name,11\n', contentType: 'text/plain; charset=utf-8' }]);
  assert.equal(counted!.files![2]!.bytes, Buffer.byteLength(csv!.body as string));
  for (const [name, value] of [['run', '2026-12-10T08:00:00.000Z'], ['attempt', 'x'], ['iteration', '1'], ['path', 'x'], ['view', 'x']] as const) {
    assert.equal(fileReply('letters.csv', 'info', { [name]: value }), undefined, name);
  }
  // The running one stands right after a judgement, which its card names. It has the cost of two sessions.
  assert.deepEqual(own.map((row) => row.own_step), [{ id: 'read_feedback', kind: 'skill', state: 'running', visits: 2, number: 1, total: 20 }, undefined]);
  assert.deepEqual([own[0]!.now, own[0]!.cost_usd], [{ who: 'check_tone', what: 'asks for 2 changes', ts: '2026-12-10T11:00:00.000Z' }, 0.8]);
  for (const [row, steps] of [[own[0]!, ['read_feedback', 'check_tone']], [own[1]!, ['read_greetings', 'count_letters', 'go_on', 'compare_greetings']]] as const) {
    const key = `fixture/${row.ticket}`;
    assert.deepEqual(streamEvents(key).at(-1), { event: 'job', data: jsonOf(`/api/jobs/${key}`) });
    const { entries } = jsonOf(`/api/jobs/${key}/stream`, 'from=0') as StreamPage;
    assert.deepEqual(entries.flatMap((entry) => (entry.t === 'own_step' ? [entry.step] : [])), steps);
    const first = entries[0]!;
    assert.deepEqual([first.t === 'state' && first.to, entries.every(({ it }) => it === 0)], ['running_step', true]);
  }
  // The two jobs at a command's stop, with Retry and Abort, and where nobody knows how the command
  // ended with a person's two answers between them. The question offers the two answers and Abort, and
  // the judgement Retry and Abort. The used-up edge offers the answers, Restart and Abort.
  const stops = (jsonOf('/api/jobs') as { jobs: JobRow[] }).jobs.filter((row) => [...COMMANDS, QUESTION, DRAFTS, JUDGED, CAPPED].includes(`#fixture/${row.ticket}`));
  assert.deepEqual(stops.map((row) => [row.ticket, row.state, row.early_step, row.error?.code, row.stop_code, row.actions.map(({ action }) => action)]), [
    ['SF-19', 'needs_human', true, 'own_command_failed', 'own_command_failed', ['retry', 'abort']], ['SF-20', 'needs_human', true, 'own_command_unknown', 'own_command_unknown', ['retry', 'answer-yes', 'answer-no', 'abort']],
    ['SF-23', 'needs_human', true, 'workflow_question', 'workflow_question', ['answer-yes', 'answer-no', 'abort']],
    ['SF-47', 'needs_human', true, 'workflow_question', 'workflow_question', ['answer-yes', 'answer-no', 'abort']],
    ['SF-30','needs_human', true, 'own_step_failed', 'own_step_failed', ['retry', 'abort']],
    ['SF-31', 'needs_human', true, 'workflow_edge_question', 'workflow_edge_question', ['answer-yes', 'answer-no', 'restart', 'abort']],
  ]);
  // The question with drafts offers the comments of the visit before it, each one a change that the Stream
  // and the result of the visit have too. The visit left one file, whose address answers with its kind and
  // its text, and any other address with nothing. Its page is ready with the six drafts unticked, the first
  // answer off and the file's row read.
  const choosing = jsonOf('/api/jobs/fixture/SF-47') as JobDetail;
  const { step: picks, source: offered, again } = choosing.question!;
  const wrote = (jsonOf('/api/jobs/fixture/SF-47/stream', 'from=0') as StreamPage).entries.flatMap((entry) => (entry.t === 'own_step' && entry.step === offered!.step ? [entry] : []));
  assert.deepEqual([wrote.length, wrote[0]!.attempt, wrote[0]!.findings.map(({ text, path, line }) => ({ text, path, line }))], [1, offered!.attempt, offered!.drafts]);
  assert.deepEqual([offered!.drafts.length, offered!.drafts.every(({ text }) => text.startsWith('[change] ')), again], [6, true, { cap: 3, spent: false }]);
  assert.deepEqual([choosing.own_steps!.current, choosing.own_steps!.steps.map(({ id }) => id)], [4, ['facts', 'interface', 'tests', offered!.step, picks]]);
  assert.ok(choosing.job.error!.message.startsWith(`The step ${picks} asks: `));
  assert.ok(choosing.job.updated_at > board.find((row) => row.ticket === 'SF-43')!.updated_at);
  const drafted = wrote[0]!.files![0]!;
  assert.deepEqual([choosing.step_files, wrote[0]!.files!.length], [{ latest: { [offered!.step]: offered!.attempt } }, 1]);
  const draftReply = (view: string, changed: Record<string, string> = {}): ReturnType<typeof fixtureReply> =>
    fixtureReply('/api/jobs/fixture/SF-47/step-file', new URLSearchParams({ run: choosing.job.created_at, attempt: offered!.attempt, iteration: '0', path: drafted.path, view, ...changed }));
  assert.deepEqual(draftReply('info'), { kind: 'json', body: { kind: 'text', type: 'text/plain; charset=utf-8' } });
  const draftText = draftReply('preview');
  assert.deepEqual([draftText?.kind === 'text' && draftText.contentType, Buffer.byteLength(draftText!.body as string)], ['text/plain; charset=utf-8', drafted.bytes]);
  for (const [name, value] of [['run', '2026-12-10T08:00:00.000Z'], ['attempt', counted!.attempt!], ['iteration', '1'], ['path', 'letters.csv'], ['view', 'x']] as const) {
    assert.equal(draftReply('info', { [name]: value }), undefined, name);
  }
  assert.deepEqual(PAGES.get(DRAFTS), {
    selector: '#streamwrap[data-stream-opened] #stream:has([data-own-step="drafts"] [aria-label="Read text of drafts.md"]) '
      + '#stopblock:has(#draft-question:not([open])):has(.dr-row:nth-child(6) input:not(:checked)):has(#msg:enabled):has(#answer-yes-button:disabled):has(#answer-none-button:enabled):has(#answer-no-button:enabled)',
    text: 'Which drafts become tickets?',
  });
  // The used-up edge as the server sends it: the user's alone, with the sentence of its step, edge and
  // cap, in the row, in the detail and in the Stream. The row and the detail mark the step in place.
  const capped = stops.find((row) => row.ticket === 'SF-31')!;
  const { own_steps: cappedSteps } = jsonOf('/api/jobs/fixture/SF-31') as JobDetail;
  assert.deepEqual([capped.stop_kind, capped.home_user_only, capped.own_step], ['decision', true, { id: 'listen', kind: 'command', state: 'asks', visits: 2, capped: true, number: 2, total: 3 }]);
  assert.deepEqual([cappedSteps!.current, cappedSteps!.steps.map(({ id, state, visits, capped: mark }) => [id, state, visits, mark])], [1, [['score', 'passed', 2, undefined], ['listen', 'asks', 2, true], ['publish', 'waiting', 0, undefined]]]);
  const [used] = cappedSteps!.steps[1]!.edges;
  assert.equal(capped.error!.message, `The step listen sent the work back to ${used!.to} ${used!.cap} time, the most this workflow allows. Is its result good enough to go on?`);
  const lastAsked = (jsonOf('/api/jobs/fixture/SF-31/stream', 'from=0') as StreamPage).entries.at(-1)!;
  assert.deepEqual([lastAsked.t === 'state' && [lastAsked.code, lastAsked.msg], lastAsked.ts], [['workflow_edge_question', capped.error!.message], capped.updated_at]);
  // The judgement's row as the server sends one: only the user may decide it, at the first of the three
  // steps of the workflow symphony. Its Stream has the same message.
  const judged = stops.find((row) => row.ticket === 'SF-30')!;
  assert.deepEqual([judged.error!.message, judged.stop_kind, judged.home_user_only, judged.own_step], [
    judgementStop('idea', 2, false), 'error', true, { id: 'idea', kind: 'skill', state: 'failed', visits: 1, number: 1, total: 3 },
  ]);
  const { own_steps: judgedSteps } = jsonOf('/api/jobs/fixture/SF-30') as JobDetail;
  const symphony = (jsonOf('/api/workflow', 'workspace=fixture&id=symphony') as { selection: Extract<WorkflowViewSelection, { state: 'ok' }> }).selection.nodes.filter((node) => node.type === 'step');
  assert.deepEqual([judgedSteps!.steps.map(({ id, changes }) => [id, changes]), symphony.map(({ id, findings }) => [id, findings])], [
    [['idea', true], ['like_it', undefined], ['score', undefined]], [['idea', 'fail'], ['like_it', null], ['score', 'comments']],
  ]);
  const stopped = (jsonOf('/api/jobs/fixture/SF-30/stream', 'from=0') as StreamPage).entries.at(-1)!;
  assert.deepEqual([stopped.t === 'state' && stopped.msg, stopped.ts], [judged.error!.message, judged.updated_at]);
  // The stop after Implement as the server sends it: the message of an answer that was saved in a row with
  // a question and a step left, behind the error, with the server's own actions, and the same in its
  // Stream. It has waited the longest of the stops in its workspace, so its card is the first of its group.
  const held = board.find((row) => row.ticket === 'SF-43')!;
  const next = answerNext('publish_greeting', 0, { left: ['read_aloud'], asked: [], changes: 0, mixed: true, halted: false });
  const { code, message } = waitingStop(new Error('ENOSPC: no space left on device, write'), next);
  assert.deepEqual(held.error, { code, message: `The review's verdict could not be applied: ${message}` });
  const server = served({ ...held });
  assert.deepEqual([held.stop_code, held.stop_kind, held.actions, held.iteration], [server.stop_code, server.stop_kind, server.actions, 1]);
  assert.deepEqual(board.filter((row) => row.state === 'needs_human' && row.workspace === 'fixture').sort((a, b) => a.updated_at.localeCompare(b.updated_at))[0]!.ticket, 'SF-43');
  assert.deepEqual((jsonOf('/api/jobs/fixture/SF-43/stream', 'from=0') as StreamPage).entries.map((entry) => entry.t === 'state' && [entry.to, entry.code, entry.msg, entry.ts]), [['needs_human', code, held.error!.message, held.updated_at]]);
  assert.deepEqual(PAGES.get(ANSWER_SAVED), { selector: '#stopblock:has(#msg:enabled):has(#review-button)', text: 'Retry review goes on with the next step.' });
  // The other stops are ready once their controls stand in the card.
  assert.deepEqual(['#fixture/SF-9', ...COMMANDS, QUESTION, JUDGED, CAPPED].map((hash) => (PAGES.get(hash) as Readiness).selector), [
    '#stopblock:has(#goon-button)', '#stopblock:has(#retry-button)', '#stopblock:has(#answer-yes-button):has(#answer-no-button)',
    '#stopblock:has(#msg:enabled):has(#answer-yes-button.primary):has(#answer-no-button)',
    '#job:has(#stream [data-own-step="idea"] .findings > li:nth-child(2)) #stopblock:has(#retry-button)',
    '#job:has(#job-own-steps [aria-current="step"]) #stopblock:has(#msg:enabled):has(#answer-yes-button.primary):has(#answer-no-button)',
  ]);
  // Every stopped sample has its present stop at the end of its Stream, with the time and the code of the
  // detail, so the card takes that entry's place and the stop stands there once.
  for (const ticket of ['SF-5', 'SF-9', 'SF-10', 'SF-15', 'SF-16', 'SF-45', 'SF-46']) {
    const { job: row } = jsonOf(`/api/jobs/fixture/${ticket}`) as JobDetail;
    const { entries } = jsonOf(`/api/jobs/fixture/${ticket}/stream`, 'from=0') as StreamPage;
    const waits = entries.filter((entry) => entry.t === 'state' && entry.to === 'needs_human' && entry.ts === row.updated_at);
    assert.deepEqual([waits.length, waits[0] === entries.at(-1), waits[0]?.t === 'state' && waits[0].code], [1, true, row.error!.code], ticket);
    const page = await openSample(ticket);
    assert.deepEqual([page.$('stream').querySelectorAll('.stop-card').length, page.$('stream').querySelectorAll('li.e').filter((node) => node.dataset.k === waits[0]!.k).length], [1, 1], ticket);
    assert.equal(page.$('stopblock').closest('li.e')!.dataset.k, waits[0]!.k, ticket);
  }
  // The stopped sample with findings has three rounds, each with a Report that its line quotes and with the
  // same two files in Changes. The verdict of the last one counts three findings, and the card below offers
  // two of them.
  const three = await openSample('SF-5');
  const rounds = three.$('stream').querySelectorAll('.round');
  assert.deepEqual(rounds.map((round) => ['.rname', '.rsum'].map((part) => round.querySelector(part)!.textContent)), [
    ['Round 1', 'The landing holds the run queue while it updates.'], ['Round 2', 'The record of the hold names its holder, and a job that starts meanwhile waits.'],
    ['Round 3', 'A failed smoke check takes the failure hold before the landing\'s hold goes.'],
  ]);
  for (const n of [1, 2, 3]) {
    const report = fixtureReply(`/api/jobs/fixture/SF-5/iterations/${n}/report`, new URLSearchParams());
    assert.deepEqual(report?.kind === 'text' ? [report.contentType, report.body.split('\n')[0]] : [], ['text/markdown; charset=utf-8', `# Report: SF-5, iteration ${n}`]);
  }
  assert.deepEqual((jsonOf('/api/jobs/fixture/SF-5/changes') as { iterations: Array<{ n: number }> }).iterations.map(({ n }) => n), [1, 2, 3]);
  assert.deepEqual((jsonOf('/api/jobs/fixture/SF-5/changes', 'from=2&to=3') as { files: Array<{ path: string }> }).files.map(({ path }) => path), ['src/queue-hold.ts', 'test/queue-hold.test.ts']);
  const words = (selector: string): Array<string | undefined> => three.$('stream').querySelectorAll(selector).map((node) => node.textContent);
  assert.deepEqual([words('.e-changes .bh'), words('.e-changes .pathlink'), words('.e-verdict .bh'), words('.e-verdict .muted').slice(1), words('.e-verdict .finding'), words('.e-verdict .linkish')], [
    ['Round 3 ended: 2 files changedOpen these changes c'], ['src/queue-hold.ts', 'test/queue-hold.test.ts'], ['Codex check · round 3 asks for fixes3 findings'],
    ['Its 2 findings stand in the decision below.'], [], ['Show the notes (1)'],
  ]);
  assert.deepEqual(three.$('stopblock').querySelectorAll('[data-sfpick]').map((box) => box.checked), [true, true, false]);
  // Each of their steps has its result beside the entry, which the parser of a saved result reads
  // whole: its step, status, end and cost, the words, the count of changes and the comments of the entry,
  // and the time it took.
  const ends = ['SF-17', 'SF-18', 'SF-19', 'SF-20', 'SF-30', 'SF-31'].map((ticket) => {
    const saved = (jsonOf(`/api/jobs/fixture/${ticket}`) as { review_results: unknown[] }).review_results;
    const results = saved.map((value) => parseResult(JSON.parse(JSON.stringify(value))) as ReviewResult);
    assert.deepEqual(results, saved, ticket);
    const { entries } = jsonOf(`/api/jobs/fixture/${ticket}/stream`, 'from=0') as StreamPage;
    assert.deepEqual(
      results.map(({ step_id: id, own: end, findings }) => [id, end!.summary, end!.error, end!.exit_code, end!.answer, end!.ended_at, end!.changes_requested, findings]),
      entries.flatMap((entry) => (entry.t === 'own_step' ? [[entry.step, entry.summary, entry.error, entry.exit_code, entry.answer, entry.ts, entry.changes_requested, entry.findings]] : [])), ticket,
    );
    assert.deepEqual(results.map(({ metrics }) => metrics.seconds), results.map(({ own: end }) => (Date.parse(end!.ended_at) - Date.parse(end!.started_at)) / 1000), ticket);
    // Who read and what it used are the same in the result and in the entry.
    assert.deepEqual(results.map(({ metrics }) => [metrics.executor, metrics.executor === 'codex' ? metrics.tokens : undefined]), entries.flatMap((entry) => (entry.t === 'own_step' ? [[entry.executor, entry.tokens]] : [])), ticket);
    return results.map(({ step_id: id, status, own: end, metrics }) => [id, status, end!.exit_code, end!.answer, metrics.cost_usd, metrics.seconds, end!.changes_requested]);
  });
  assert.deepEqual(ends, [
    [['read_feedback', 'pass', undefined, undefined, 0.4, 360, undefined], ['check_tone', 'fail', undefined, undefined, 0.4, 120, 2]],
    [['read_greetings', 'pass', undefined, undefined, 0.4, 360, undefined], ['count_letters', 'pass', 0, undefined, 0, 60, undefined], ['go_on', 'pass', undefined, 'yes', 0, 180, undefined], ['compare_greetings', 'pass', undefined, undefined, null, 420, undefined]],
    [['count_letters', 'fail', 2, undefined, 0, 60, undefined]], [['publish_page', 'fail', null, undefined, 0, 600, undefined]],
    [['idea', 'fail', undefined, undefined, 0.4, 300, 2]],
    [['score', 'pass', 0, undefined, 0, 300, undefined], ['listen', 'fail', 1, undefined, 0, 60, undefined], ['score', 'pass', 0, undefined, 0, 300, undefined], ['listen', 'fail', 1, undefined, 0, 60, undefined]],
  ]);
  // Codex read the completed one's last step: 1,200 tokens and no dollars, so the job has the cost of
  // its first step alone.
  const [byCodex] = (jsonOf('/api/jobs/fixture/SF-18/stream', 'from=0') as StreamPage).entries.flatMap((entry) => (entry.t === 'own_step' && entry.executor === 'codex' ? [entry] : []));
  assert.deepEqual([byCodex!.step, byCodex!.who, byCodex!.tokens!.input + byCodex!.tokens!.output, own[1]!.cost_usd], ['compare_greetings', 'codex', 1200, 0.4]);
  assert.deepEqual(jsonOf('/api/jobs/fixture/SF-18/changes'), { base: { ref: 'main', commit: null }, iterations: [] });
  // The Digest's Today has the completed run, at the moment its Stream says it completed, and the digest was made after it.
  const digest = jsonOf(`/api/digests/${(jsonOf('/api/digests') as DigestList).digests[0]!.id}`) as DigestRecord;
  const completed = digest.daily_sources.flatMap((source) => source.jobs ?? []).filter((row) => row.state === 'completed');
  const { entries } = jsonOf('/api/jobs/fixture/SF-18/stream', 'from=0') as StreamPage;
  const end = entries.find((entry) => entry.t === 'state' && entry.to === 'completed')!.ts;
  assert.deepEqual(completed.map(({ workspace, ticket, title, at }) => [workspace, ticket, title, at]), [['fixture', 'SF-18', 'Compare three ways to greet', end]]);
  assert.ok(completed.every(({ at }) => at > digest.daily_days!.today.from && at <= digest.daily_days!.today.to));
  // The board's first queued Task lands after the completed workflow, and is the next one to start. The
  // second one waits for a person. The third plan is outside the queue, and the last two are the drafts, of which
  // the search for "garden" finds the first one alone.
  const tickets = streamEvents(null).find(({ event }) => event === 'tickets')!.data as TicketsPayload;
  const needsYou = 'plan needs you: [major] Decision 1: a decision is missing: whether the greeting names the reader';
  assert.deepEqual(tickets.tickets.map((row) => [row.ticket, row.queue_position, row.queue_reason, row.lands_after]), [
    ['SF-4', 2, needsYou, []], ['SF-24', 1, null, [{ workspace: 'fixture', ticket: 'SF-18', state: 'completed' }]], ['SF-29', null, null, []], ['SF-44', null, null, []], ['SF-52', null, null, []],
  ]);
  assert.deepEqual(tickets.tickets.filter((row) => row.draft).map((row) => [row.ticket, row.job, /garden/i.test(row.title)]), [['SF-44', null, true], ['SF-52', null, false]]);
  // The draft's page has the same row, its text under the mark, the saved points and a saved conversation of ChatGPT.
  const written = jsonOf('/api/tickets/fixture/SF-52/page') as TicketPage;
  assert.deepEqual(written.ticket, tickets.tickets.at(-1));
  assert.deepEqual([isDraft(written.task.text), written.plan.points, written.ticket.planning_chat], [true, 3, 'https://chatgpt.com/c/fixture-52']);
  assert.match(written.task.text, /\npoints: 3\n[\s\S]*\n## Goal\n/);
  assert.deepEqual([tickets.queue?.queued_total, tickets.queue?.next], [2, { workspace: 'fixture', ticket: 'SF-24' }]);
  // Its page has the same row. The row and the check are stale and not ready with one major finding; the round and the history say not ready.
  const waiting = jsonOf('/api/tickets/fixture/SF-4/page') as TicketPage;
  assert.deepEqual(waiting.ticket, tickets.tickets[0]);
  const { state, stale, blockers, majors } = waiting.ticket.check!;
  assert.deepEqual([state, stale, blockers, majors], ['not_ready', true, 0, 1]);
  assert.deepEqual([waiting.check?.stale, waiting.check?.check?.output?.verdict, waiting.check?.check?.output?.findings.map(({ severity, where }) => [severity, where])], [true, 'not_ready', [['major', 'Decision 1']]]);
  assert.deepEqual([waiting.check_round_list?.map(({ verdict }) => verdict), waiting.history[0]?.text], [['not_ready'], 'Checked: not ready']);
  // The step that read the plan beside it, with what its session took.
  assert.deepEqual(waiting.check?.step_lines, [
    { text: 'Plan security (Codex) read this plan and found nothing. Read the plan and the greeting it changes. 48200 tokens.', failed: false, run: { model: 'gpt-5.6-codex', cost_usd: null, ms: 125_000 } },
  ]);
  // Settings: the fixture workspace's row and the software-factory one.
  assert.deepEqual((jsonOf('/api/workspaces') as WorkspacesPayload).workspaces.map((row) => row.name), ['fixture', 'software-factory']);
  // The skills: two in use and one that is not, one missing, one workspace not read.
  const skills = jsonOf('/api/skills') as SkillsPayload;
  assert.deepEqual([skills.skills.map(({ name, used_by }) => [name, used_by.length]), skills.missing.map(({ name }) => name), skills.unread], [[['fixture-skill', 1], ['tdd', 1], ['writing-for-agents', 0]], ['prototype'], ['software-factory']]);
  // The kinds of finding as the server sends them: one of each sort, the most frequent first, each with
  // its own ID and three examples of its tickets; the other workspace has none.
  const [kinds, withoutKinds] = jsonOf('/api/checks') as WorkspaceKinds[];
  assert.deepEqual(withoutKinds, { workspace: 'software-factory', state: 'none', date: null, findings: null, tickets: null, kinds: [] });
  assert.deepEqual([kinds!.workspace, kinds!.state, kinds!.kinds.map(({ check, findings, tickets }) => [check, findings, tickets])], ['fixture', 'kinds', [['review', 9, 6], ['rule', 5, 3], ['code', 3, 2]]]);
  for (const { id, sentence, examples, tickets } of kinds!.kinds) {
    assert.deepEqual([id, examples.length, new Set(examples.map(({ ticket }) => ticket)).size <= tickets], [kindId(sentence), 3, true], sentence);
  }
  // The preparing jobs on the board: the Factory running the e2e specs with its progress, the
  // Factory running the tests, the MR writer; SF-6's detail with its label and the strip's whole note.
  const rows = (jsonOf('/api/jobs') as { jobs: JobRow[] }).jobs.filter((row) => row.state === 'preparing_mr');
  assert.deepEqual(rows.map((row) => [row.ticket, row.now?.who, row.preparation_label, row.cypress_progress]), [
    ['SF-6', 'Factory', 'Running the end-to-end tests', 'Cypress: 34 of 81 specs, about 34 min left'],
    ['SF-7', 'Factory', 'Running the tests', undefined],
    ['SF-8', 'MR writer', 'Writing the MR text', undefined],
  ]);
  const e2e = jsonOf('/api/jobs/fixture/SF-6') as JobDetail;
  assert.deepEqual([e2e.job.preparation_label, e2e.steps_facts?.cypress_progress, e2e.steps_facts?.checks, e2e.steps_facts?.enabled.e2e], [
    'Running the end-to-end tests', 'Cypress: 34 of 81 specs, 23 min so far, about 34 min left (limit 75 min)', { tests: 'passed', e2e: 'running' }, true,
  ]);
  assert.deepEqual(streamEvents('fixture/SF-6').at(-1), { event: 'job', data: e2e });
  // Its Stream: the wait for GitHub, a pass there that no longer counts and a run there without a
  // result, then the runs on the factory machine; the entries numbered in their order.
  const runs = (jsonOf('/api/jobs/fixture/SF-6/stream', 'from=0') as { entries: StreamEntry[] }).entries;
  assert.deepEqual(runs.map((entry) => entry.k), runs.map((_, index) => String(index)));
  assert.deepEqual(runs.flatMap((entry) => (entry.t === 'note' ? [entry.text] : entry.t === 'tests_result' ? [[entry.outcome, ...Object.keys(entry.github ?? {})].join(' ')] : [])), [
    'Waiting for GitHub to start the tests', 'unavailable url moved', 'unavailable url no_result', 'passed',
  ]);
  // The server makes the same of their reasons.
  for (const entry of runs) {
    if (entry.t === 'tests_result' && entry.github !== undefined) {
      const made = testEntry({ type: 'tests', reason: entry.reason, github: { url: entry.github.url } });
      assert.deepEqual(made?.t === 'tests_result' ? made.github : undefined, entry.github);
    }
  }
  // The factory's landing job: its rail at the rebase; its archived run by its created_at only, the
  // rail through the updated install; the jobs' landed Task links that archived run.
  const landing = jsonOf('/api/jobs/software-factory/SF-6') as { delivery: DeliveryView };
  assert.deepEqual([landing.delivery.mode, landing.delivery.steps.find((step) => step.state === 'current')?.label], ['automatic', 'Rebase on main']);
  assert.equal((jsonOf('/api/jobs/software-factory/SF-6/mr-view') as { editable: boolean }).editable, false);
  const archived = jsonOf('/api/jobs/software-factory/SF-6/archived-mr', 'run=2026-12-09T09:00:00.000Z') as ArchivedMrView;
  assert.deepEqual([archived.delivery.mode, archived.delivery.steps.at(-1)], ['automatic', { label: 'Factory updated', state: 'done', detail: 'Pull, build, restart and the smoke test.' }]);
  assert.equal(fixtureReply('/api/jobs/software-factory/SF-6/archived-mr', new URLSearchParams('run=2026-12-10T09:00:00.000Z')), undefined);
  // Its message went out, and its page waits for that line and the fold of the text.
  assert.deepEqual((archived.messages as MessageView[]).map(({ step, status, attempts, text }) => [step, status, attempts, text]), [['tell_team', 'sent', 1, 'SF-6 is merged: The factory lands its own ready jobs https://example.invalid/software-factory/pull/405']]);
  assert.deepEqual(PAGES.get(LANDING_MR[1]!), { selector: '#archived-mr:has(#landingRail) .mr-host:has(> details)', text: 'Tell team: sent' });
  // The archived run of own steps: what each step left, by its created_at only, on a page that waits for
  // the comment, the controls of the four files and the step that was left out. Its files answer for
  // this run and the visit that left them alone. Jobs has the same run, counted as completed.
  const results = jsonOf('/api/jobs/fixture/SF-36/archived-mr', 'run=2026-12-10T09:00:00.000Z') as ArchivedResultsView;
  assert.deepEqual([results.kind, results.steps!.map(({ step, state }) => [step, state])], ['results', [
    ['read_greetings', 'saved'], ['count_letters', 'saved'], ['shorten', 'left_out'], ['go_on', 'saved'], ['compare_greetings', 'saved'],
  ]]);
  assert.equal(fixtureReply('/api/jobs/fixture/SF-36/archived-mr', new URLSearchParams('run=2026-12-09T09:00:00.000Z')), undefined);
  assert.deepEqual(PAGES.get(RESULTS), {
    selector: '#archived-mr:has([data-own-step="read_greetings"] .findings):has([data-own-step="read_greetings"] [aria-label="Read text of greetings.md"]):has([data-own-step="count_letters"] img[data-loaded]):has([data-own-step="count_letters"] audio)'
      + ':has([data-own-step="count_letters"] [aria-label="Read text of letters.csv"]) [data-own-step="shorten"]',
    text: 'Left out.',
  });
  const left = results.steps![1]!.result!;
  const archivedFile = (path: string, changed: Record<string, string> = {}): ReturnType<typeof fixtureReply> => fixtureReply('/api/jobs/fixture/SF-36/step-file', new URLSearchParams({ run: results.created_at, attempt: left.attempt, iteration: '0', path, view: 'info', ...changed }));
  assert.deepEqual([left.exit_code, left.files!.map(({ path }) => (archivedFile(path)!.body as StepFileInfo).kind)], [0, ['picture', 'sound', 'text']]);
  assert.deepEqual([archivedFile('letters.csv', { run: '2026-12-09T09:00:00.000Z' }), archivedFile('letters.csv', { attempt: results.steps![0]!.result!.attempt })], [undefined, undefined]);
  // The session's text: what it is, its three lines, and no reply under the command's visit or any other address.
  const greeted = results.steps![0]!.result!;
  const greetingsFile = (changed: Record<string, string> = {}): ReturnType<typeof fixtureReply> => archivedFile('greetings.md', { attempt: greeted.attempt, ...changed });
  const greetings = '- Formal: Good day. We are happy you came.\n- Casual: Hello!\n- With a name: Hello, reader!\n';
  assert.deepEqual(greeted.files, [{ path: 'greetings.md', bytes: Buffer.byteLength(greetings) }]);
  assert.deepEqual([greetingsFile(), greetingsFile({ view: 'preview' })], [{ kind: 'json', body: { kind: 'text', type: 'text/plain; charset=utf-8' } }, { kind: 'text', body: greetings, contentType: 'text/plain; charset=utf-8' }]);
  for (const [name, value] of [['run', '2026-12-09T09:00:00.000Z'], ['attempt', left.attempt], ['iteration', '1'], ['path', 'letters.csv'], ['view', 'x']] as const) {
    assert.equal(greetingsFile({ [name]: value }), undefined, name);
  }
  const period = jsonOf('/api/stats', 'weeks=6&workspace=fixture') as StatsPayload;
  assert.deepEqual(period.jobs.filter((job) => job.state === 'completed').map((job) => [job.ticket, job.archived, job.created_at, job.completed_at]), [['SF-36', true, results.created_at, '2026-12-10T09:25:00.000Z']]);
  assert.deepEqual([period.totals.jobs_finished, period.completed_runs?.weeks.map(({ count }) => count), period.completed_runs?.median_elapsed_s], [{ total: 4, pushed: 3, aborted: 0, failed: 0, completed: 1 }, [1, 0, 0, 0, 0, 0], 1500]);
  assert.deepEqual((jsonOf('/api/jobs') as { landings: Array<{ ticket: string; archived_run: boolean }> }).landings.map((row) => [row.ticket, row.archived_run]), [['SF-6', true]]);
  assert.deepEqual(jsonOf('/api/jobs/fixture/SF-1/file', 'at=base&of=1&path=src%2Fgreeting.ts'), { kind: 'text', text: '// The greeting.\nexport const greeting = "hello";\n' });
  // The round's Report: Markdown text, as the real route sends it.
  const report = fixtureReply('/api/jobs/fixture/SF-1/iterations/1/report', new URLSearchParams());
  assert.deepEqual(report?.kind === 'text' ? [report.contentType, report.body.split('\n')[0]] : [], ['text/markdown; charset=utf-8', '# Report: SF-1, iteration 1']);
  const stream = jsonOf('/api/jobs/fixture/SF-1/stream', 'from=0') as { entries: Array<{ text?: string }> };
  assert.equal(stream.entries.some((entry) => entry.text?.startsWith('Fixture stream message') === true), true);
  type Group = { completed: number; median_start_to_ready_h: number | null; median_start_to_landed_h: number | null };
  const goals = jsonOf('/api/goals') as {
    weeks: Array<{ week: string; points: number; tickets: unknown[] }>;
    overview: { first_pointed_week: string | null; last_week_by_now: GoalsPayload['overview']['last_week_by_now']; weeks: Array<{ week: string; factory: Group; product: Group; actions_per_task: number | null }> };
  };
  assert.deepEqual(goals.weeks.map((week) => [week.week, week.points, week.tickets.length]).slice(0, 3), [['2026-12-07', 5, 2], ['2026-11-30', 7, 2], ['2026-11-23', 10, 3]]);
  // The overview: 12 Mondays newest first, each week's Tasks split into the factory's and the product workspaces', with their medians.
  assert.equal(goals.overview.first_pointed_week, '2026-09-21');
  assert.equal(goals.overview.weeks.length, 12);
  assert.deepEqual(goals.overview.weeks.map((week) => week.week).slice(0, 3), ['2026-12-07', '2026-11-30', '2026-11-23']);
  assert.equal(goals.overview.weeks.at(-1)!.week, '2026-09-21');
  const none = { completed: 0, median_start_to_ready_h: null, median_start_to_landed_h: null };
  assert.deepEqual(goals.overview.weeks.slice(0, 4).map((week) => [week.factory, week.product, week.actions_per_task]), [
    [{ completed: 1, median_start_to_ready_h: 2, median_start_to_landed_h: 5 }, { completed: 1, median_start_to_ready_h: 3, median_start_to_landed_h: 9 }, 1],
    [{ completed: 1, median_start_to_ready_h: 5, median_start_to_landed_h: 9 }, { completed: 1, median_start_to_ready_h: 2, median_start_to_landed_h: 9 }, 1],
    [{ completed: 2, median_start_to_ready_h: 3.5, median_start_to_landed_h: 9 }, { completed: 1, median_start_to_ready_h: 9, median_start_to_landed_h: 26 }, 5 / 3],
    [none, none, null],
  ]);
  // A week has messages of the user and of the coordinator, and each week's numbers are its tickets'.
  const weekly = goals as unknown as GoalsPayload;
  assert.equal(weekly.weeks.some((week) => week.actions_user > 0 && week.actions_chat > 0), true);
  for (const week of weekly.weeks) {
    const sums = (['actions_user', 'actions_chat'] as const).map((sender) => week.tickets.reduce((sum, ticket) => sum + ticket[sender], 0));
    const shown = weekly.overview.weeks.find((one) => one.week === week.week)!;
    assert.deepEqual([[week.actions_user, week.actions_chat], [shown.actions_user, shown.actions_chat]], [sums, sums], week.week);
  }
  // The last week up to the same time has one of its two tickets, the factory's.
  assert.deepEqual(goals.overview.last_week_by_now, { completed: 1, actions_per_task: 1, cost_per_point: 1.45, factory_median_start_to_landed_h: 9 });
  assert.deepEqual((jsonOf('/api/goals', 'workspace=fixture') as GoalsPayload).overview.last_week_by_now, { completed: 0, actions_per_task: null, cost_per_point: null, factory_median_start_to_landed_h: null });
  // Both reads of Stats follow the asked workspace, and the jobs the asked weeks: results between week
  // six and twelve, a job from before both that has not ended, open warnings and one about an archived job.
  assert.equal(goals.overview.weeks.slice(6).some((week) => week.factory.completed + week.product.completed > 0), true);
  const ofOne = jsonOf('/api/goals', 'workspace=fixture') as GoalsPayload;
  assert.deepEqual([ofOne.workspace, ofOne.local_date, ofOne.budget_calibration?.workspace, ofOne.weeks.every((week) => week.tickets.every((ticket) => ticket.workspace === 'fixture'))], ['fixture', '2026-12-10', 'fixture', true]);
  const stats = (query: string): StatsPayload => jsonOf('/api/stats', query) as StatsPayload;
  const [six, twelve] = [stats('weeks=6'), stats('weeks=12')];
  assert.deepEqual([six.period, twelve.period], [{ from: '2026-11-02', to: '2026-12-10' }, { from: '2026-09-21', to: '2026-12-10' }]);
  assert.ok(six.jobs.length > 2 && six.jobs.length < twelve.jobs.length && six.warnings.length < twelve.warnings.length);
  for (const { jobs, warnings } of [six, twelve]) {
    assert.ok(jobs.some((job) => job.ticket === 'SF-15' && job.created_at < '2026-09-21'));
    assert.deepEqual([...new Set(warnings.map(({ target }) => target?.kind === 'job' && target.archived))].sort(), [false, true]);
  }
  assert.equal(stats('weeks=12&workspace=fixture').jobs.every((job) => job.workspace === 'fixture'), true);
  // The plan checks, $0.40 for each started job, stand beside the jobs' own cost, which is split four to
  // one: in the roles, the total, the days, the workspaces and the row of their mode. So do the two
  // readings of the watcher, which api/watcher lists: one of a job whose page has it, one that failed. The
  // renewal of its proposals, $0.32, belongs to no workspace, so it counts with all of them alone.
  const close = (got: number | null | undefined, wanted: number, name: string): void => assert.ok(typeof got === 'number' && Math.abs(got - wanted) < 1e-9, `${name}: ${got}, not ${wanted}`);
  const pushed = jsonOf('/api/jobs/fixture/SF-3') as JobDetail;
  for (const [query, startedJobs, usd, read, tickets] of [
    ['weeks=6', 9, 52.45, 0.43, ['SF-3', 'SF-80']], ['weeks=6&workspace=fixture', 5, 26.6, 0.12, ['SF-3']], ['weeks=6&workspace=software-factory', 4, 25.85, 0.31, ['SF-80']],
    ['weeks=12', 12, 89.25, 0.43, ['SF-3', 'SF-80']], ['weeks=12&workspace=fixture', 5, 26.6, 0.12, ['SF-3']], ['weeks=12&workspace=software-factory', 7, 62.65, 0.31, ['SF-80']],
  ] as const) {
    const { roles, totals, days_rows: days, by_workspace: own, task_check_modes: modes, period: asked } = stats(query);
    const readings = jsonOf('/api/watcher', query) as WatcherPayload;
    assert.deepEqual([readings.period, readings.on, readings.readings.map(({ ticket }) => ticket)], [asked, true, tickets], query);
    close(readings.cost.usd, read, `${query}: the readings`);
    for (const { workspace: _workspace, ticket, title: _title, archived: _archived, ...shown } of readings.readings) {
      assert.deepEqual(ticket === 'SF-3' ? shown : shown.error, ticket === 'SF-3' ? pushed.watcher : 'no claim had a proof', query);
    }
    const { proposals } = readings;
    assert.ok(proposals !== null && proposals !== 'unreadable' && proposals.proposals !== null);
    assert.deepEqual([proposals.cost, proposals.proposals.map(({ where }) => where)], [{ usd: 0.32, complete: true }, ['ticket', 'setting', 'ticket']], query);
    const renewal = query.includes('workspace=') ? 0 : 0.32;
    const checks = 0.4 * startedJobs;
    const add = (amounts: readonly number[]): number => amounts.reduce((total, amount) => total + amount, 0);
    const role = (name: string) => roles.find((row) => row.role === name);
    assert.deepEqual([totals.jobs_started, role('task_check')?.runs, modes.map(({ mode, runs }) => [mode, runs])], [startedJobs, startedJobs, [['full', startedJobs]]], query);
    close(role('implementer')?.cost_usd, usd * 0.8, `${query}: Implement`);
    close(role('claude_review')?.cost_usd, usd * 0.2, `${query}: the review`);
    close(role('watcher')?.cost_usd, read + renewal, `${query}: the watcher`);
    assert.equal(role('watcher')?.runs, tickets.length + (renewal === 0 ? 0 : 1), query);
    close(totals.cost_usd, usd + checks + read + renewal, `${query}: the total`);
    close(add(roles.map((row) => row.cost_usd ?? 0)), totals.cost_usd, `${query}: the roles`);
    close(add(days.flatMap((row) => Object.values(row.cost))), totals.cost_usd, `${query}: the days`);
    close(add(own.map((row) => row.total_usd)), totals.cost_usd - renewal, `${query}: the workspaces`);
    for (const row of own) {
      close(add(Object.values(row.cost)), row.total_usd, `${query}: ${row.workspace}`);
      close(row.cost.task_check, 0.4 * row.jobs_started, `${query}: the plan checks of ${row.workspace}`);
    }
    for (const row of days) {
      close(row.cost.task_check, 0.4 * row.started, `${query}: the plan checks of ${row.day}`);
    }
    close(role('task_check')?.cost_usd, checks, `${query}: the plan checks`);
    close(modes[0]!.cost_usd, checks, `${query}: the mode`);
    close(modes[0]!.usd_per_run, 0.4, `${query}: a plan check`);
  }
  assert.doesNotMatch(JSON.stringify(goals), /"engines?":/);
  const workflow = jsonOf('/api/workflows') as WorkflowViewPayload;
  assert.ok(workflow.selection?.state === 'ok');
  assert.equal(workflow.selection.nodes.some((node) => node.id === 'implement'), true);
  // The list of the workflows: both workspaces, each with the choices that its New ticket has, three files
  // with a day among them. Its page waits for the shared link, both sections, the file with a problem,
  // "Make default", which only Symphony has: it can be used, is not the default and does not start from
  // it as Quick check does, and "Delete", which every own file has. Classic follows the shared settings,
  // which both workspaces have. There is nothing to download.
  const listed = jsonOf('/api/workflow-list') as WorkflowListPayload;
  assert.deepEqual(listed.workspaces.map(({ workspace, rows }) => [workspace, rows!.map(({ id, source, default: usual, problem, changed_at: changed, follows_shared: follows, follows_default: starts }) => [id, source, usual, problem !== null, changed !== null, follows, starts])]), [
    ['fixture', [
      ['classic', 'template', true, false, false, true, false], ['symphony', 'own', false, false, true, false, false], ['read-guide', 'own', false, true, true, false, false], ['quick-check', 'own', false, false, true, false, true],
    ]],
    ['software-factory', [['classic', 'template', true, false, false, true, false]]],
  ]);
  for (const { workspace, rows } of listed.workspaces) {
    assert.deepEqual((jsonOf('/api/workflows', `workspace=${workspace}`) as WorkflowViewPayload).ticket_workflows, rows!.map(({ id, description, code, default: usual, problem }) => ({ id, description, code, default: usual, problem })), workspace);
  }
  assert.deepEqual(PAGES.get('#workflows'), {
    selector: '#workflows:has(.wfl-bar [data-wfl="pick"]):has(.wfl-bar > [data-wfl="shared"]):has([data-card="own"] .wfl-more [data-wfl="default fixture symphony"]):has([data-card="own"] + [data-card="factory"]):has([data-wfl="settings fixture classic"]):has([data-wfl="settings software-factory classic"]) .wfl-row:has([data-wfl="more fixture read-guide"]) .nt-err', text: 'names a skill that is not installed',
  });
  assert.deepEqual(PAGES.get('#workflow'), { selector: '#workflow:has([data-wfstep="plan_security"]) .jhead .title', text: 'Classic in fixture' });
  assert.equal(ALL.indexOf('#workflows') + 1, ALL.indexOf('#workflow'));
  assert.equal(fixtureReply('/api/workflow-export', new URLSearchParams('workspace=fixture&id=symphony')), undefined);
  // The page of one of them: the first waits for the details of its first step and its last step on the
  // rail, the second for the reason over the file and the line of the skill. The default is only named.
  assert.deepEqual(PAGES.get(SYMPHONY), { selector: '#workflow-file:has([data-wfstep="idea"][aria-pressed="true"]):has([data-wfstep="score"]) .wf-inspector .wf-stepid', text: 'Step ID idea' });
  assert.deepEqual(PAGES.get(READ_GUIDE), { selector: '#workflow-file:has(.card2 .err-text) .wf-yaml li.hl', text: 'skills: [new-reader]' });
  // The third for the source of the value that it changes, at the step that is open first.
  assert.deepEqual(PAGES.get(QUICK_CHECK), { selector: '#workflow-file:has([data-wfstep="implement"][aria-pressed="true"]) .wf-inspector .wf-dl dd', text: 'low · set in this file' });
  assert.deepEqual(ALL.slice(ALL.indexOf('#workflow?view=compare'), ALL.indexOf('#digest') + 1), ['#workflow?view=compare', COMPARE_READER, SYMPHONY, READ_GUIDE, QUICK_CHECK, SYMPHONY_EDIT, NEW_WORKFLOW, IMPORT_WORKFLOW, '#digest']);
  // The editor waits for the numbered text, its two buttons and the words beside Save.
  assert.deepEqual(PAGES.get(SYMPHONY_EDIT), { selector: '#workflow-file:has(.wy-layer li[data-line="2"] .ln):has([data-wfe="check"]):has([data-wfe="save"]) .fm-bar .acts p', text: 'Running jobs keep the workflow they started with.' });
  // The setups wait for the list of the workflows, which has the names in use: New for its name, its
  // heading and the four starts, Import for its file button and its name.
  assert.deepEqual([NEW_WORKFLOW, IMPORT_WORKFLOW].map((hash) => PAGES.get(hash)), [
    { selector: '#workflow-file form:has(#wfs-name):has(legend) .nt-choice', min: 4 }, { selector: '#workflow-file form:has(#wfs-name) [data-wfe="choose"]', text: 'Choose YAML file' },
  ]);
  assert.deepEqual(['workspace=fixture&id=classic', 'workspace=software-factory&id=classic'].map((query) => jsonOf('/api/workflow', query)), [{ default: true }, { default: true }]);
  for (const query of ['', 'workspace=fixture&id=nope', 'workspace=software-factory&id=symphony', 'workspace=constructor&id=symphony']) {
    assert.equal(fixtureReply('/api/workflow', new URLSearchParams(query)), undefined, query);
  }
  // The settings of all workspaces: their file sets Implement's effort, which the first of the two takes.
  const all = jsonOf('/api/workflows', 'workspace=_shared') as WorkflowViewPayload;
  assert.ok(all.selection?.state === 'ok');
  assert.deepEqual([workflow.workspaces, workflow.selection.workspace, workflow.form?.reach], [['fixture', 'software-factory'], 'fixture', undefined]);
  assert.deepEqual([all.workspaces, all.selection.workspace, all.selection.shared, all.selection.overlay, all.can_edit_overlay], [workflow.workspaces, '_shared', true, false, true]);
  assert.deepEqual(all.selection.choices?.['steps.implement.effort'], { agent: 'claude', own: true, below: { value: null, from: 'default', setting: null } });
  assert.deepEqual(all.form?.reach, [{ workspace: 'fixture', reads: true, own: [] }, { workspace: 'software-factory', reads: true, own:['steps.implement.effort'] }]);
  // Both offer "Add a step" before and after Implement.
  const places = (side: string, row = 'implement'): object => ({ side, anchor: 'implement', row });
  assert.deepEqual([workflow.selection, all.selection].map(({ own_step_places: stands }) => stands), Array(2).fill([places('before'), places('after')]));
  assert.deepEqual([workflow, all].map(({ form }) => form?.own_step), ['runs', 'runs']);
  // The workspace's file, as the YAML view reads it: with a comment and a line longer than the page
  // is wide, of the workflow the page shows, its check among it; a file of its own, not the shared one's.
  const file = jsonOf('/api/workspaces/fixture/workflow-overlay') as OpenedOverlay;
  assert.equal(file.sha256, createHash('sha256').update(file.content!).digest('hex'));
  assert.ok(file.check?.valid === true);
  assert.deepEqual(file.check.projection, workflow.selection);
  const lines = file.content!.split('\n');
  assert.deepEqual([lines[0]!.startsWith('#'), lines.some((line) => line.startsWith('#') && line.length > 200), file.check.places.length], [true, true, lines.length]);
  assert.equal(file.check.places[lines.indexOf('    effort: medium')], 'steps.implement.effort');
  assert.equal(fixtureReply('/api/workspaces/_shared/workflow-overlay', new URLSearchParams()), undefined);
  // Its section reviews in the answer, the ten paths among it, which neither the shared file nor the
  // second workspace has; and the number of its last line, which its page waits for.
  const { gate_level: level, gate_full_paths: full, sensitive_paths: sensitive } = workflow.selection.job_reviews;
  assert.deepEqual([level.value, level.from, full.value.length, full.from, sensitive.value.length, sensitive.from], ['full', 'overlay', 10, 'overlay', 2, 'overlay']);
  assert.match(file.content!, /\nreviews:\n {2}claude_review: ticket\n/);
  const second = jsonOf('/api/workflows', 'workspace=software-factory') as WorkflowViewPayload;
  assert.ok(second.selection?.state === 'ok');
  for (const { job_reviews: reviews } of [all.selection, second.selection]) {
    assert.ok(Object.values(reviews).every(({ from }) => from === 'default'));
  }
  assert.equal((PAGES.get('#workflow?view=yaml') as { text: string }).text, String(lines.length));
  // The second workspace has another effort for Implement, a step before it that judges the Task, and one
  // more step after it, whose findings are comments, so the comparison has a value and two steps to tell
  // apart; it is ready with the effort in all three columns, and at the first step with what that finds too.
  assert.deepEqual(second.selection.own_step_places, [places('before'), places('after', 'change_wording')]);
  const stepsOf = ({ selection }: WorkflowViewPayload) => (selection?.state === 'ok' ? selection.nodes.flatMap((node) => (node.type === 'step' ? [node] : [])) : []);
  assert.deepEqual([all, workflow, second].map((answer) => stepsOf(answer).find(({ id }) => id === 'implement')?.effort), ['medium', 'medium', 'max']);
  assert.deepEqual([all, workflow, second].map((answer) => stepsOf(answer).filter(({ origin }) => origin === 'inserted').map(({ id, findings, added_in: file }) => [id, findings, file])), [[], [], [['read_task', 'fail', 'overlay'], ['change_wording', 'comments', 'overlay']]]);
  // Its page stands right behind the one of the step after Implement, and waits for the step pressed on
  // the rail, "Add a step" right before Implement, the choice of what it finds and both sentences of its
  // details.
  assert.deepEqual(second.selection.choices?.['steps.read_task.findings'], { values: ['comments', 'fail'], own: true, below: { value: 'comments', from: 'default', setting: null } });
  assert.deepEqual(stepsOf(second).filter(({ id }) => id === 'read_task').map(({ executor_handler, skills, optional, enabled, before_implement: early }) => [executor_handler, skills, optional, enabled, early]), [['claude', ['codebase-design'], true, true, true]]);
  assert.equal(ALL.indexOf(READER), ALL.indexOf(CODEX_STEP) + 1);
  assert.deepEqual(PAGES.get(READER), {
    selector: '#workflow:has([data-wfstep="read_task"][aria-pressed="true"]):has(.ws-add > [data-wf="step:add-before:implement"]):has(.ws-add + [data-wfrow="implement"]) .wf-inspector:has([data-wf^="fm:steps.read_task.findings="]) .wf-purpose', text: 'Claude reads the Task and the code by the skill codebase-design. A comment asking for a change stops the job before the first change.',
  });
  // Codex reads for that step, with the factory's Codex settings. Its page waits for the tag, on the
  // rail and in the details.
  assert.deepEqual(stepsOf(second).filter(({ id }) => id === 'change_wording').map(({ executor_handler, launch_settings, action_settings }) => [executor_handler, launch_settings, action_settings]), [['codex', { model: 'SF_CODEX_MODEL', effort: 'SF_CODEX_EFFORT' }, []]]);
  assert.deepEqual(PAGES.get(CODEX_STEP), {
    selector: '#workflow:has([data-wfrow="change_wording"] .wp-tag.wp-a-codex) .wf-inspector .wf-purpose:has(> .wp-tag.wp-a-codex)', text: 'Codex reads the change',
  });
  assert.deepEqual(PAGES.get('#workflow?view=compare'), {
    selector: '.cw tr[data-at="steps.implement.effort"]:has([data-wf^="cell:_shared:"]):has([data-wf^="cell:fixture:"]) [data-wf^="cell:software-factory:"]', text: 'max',
  });
  assert.deepEqual(PAGES.get(COMPARE_READER), {
    selector: '.cw:has(tr[data-at="steps.implement.effort"] [data-wf^="cell:_shared:"]):has(tr[data-at="steps.implement.effort"] [data-wf^="cell:fixture:"]) tr[data-at="steps.read_task.findings"] [data-wf^="cell:software-factory:"]',
    text: 'a comment asking for a change stops the job',
  });
  // Its step that reads the plan, on and with a switch, without which the rail and the plan check's
  // details do not count as drawn.
  assert.deepEqual(workflow.selection.planning!.steps?.map(({ id, parent, added_in: file, enabled, optional, skills }) => [id, parent, file, enabled, optional, skills]), [['plan_security', 'task_check', 'overlay', true, true, ['security-audit']]]);
  assert.deepEqual([all, second].map(({ selection }) => selection?.state === 'ok' && selection.planning!.steps), [undefined, undefined]);
  assert.deepEqual(['#workflow', '#workflow/plan:task_check'].map((page) => /\[data-wf(?:step|act)="plan_security"\]/.exec((PAGES.get(page) as { selector: string }).selector)?.[0]), ['[data-wfstep="plan_security"]', '[data-wfact="plan_security"]']);
  // Its two messages after the merge, one without an address and one with it; neither the shared file nor
  // the second workspace has one, so their answers say nothing of an address. The page of a message waits
  // for the rows of both.
  assert.deepEqual(workflow.selection.landing!.messages.map(({ id, to, text }) => [id, to, text]), [['tell_boss', 'SF_BOSS_SECRET', '{ticket} is merged.'], ['tell_team', 'SF_TEAM_SECRET', '{ticket} is merged: {title} {link}']]);
  assert.deepEqual([workflow.addresses, all.addresses, second.addresses], [{ SF_TEAM_SECRET: true, SF_BOSS_SECRET: false }, undefined, undefined]);
  assert.deepEqual([all.selection, second.selection].map(({ landing }) => landing!.messages), [[], []]);
  assert.deepEqual((PAGES.get('#workflow/tell_team') as { selector: string }).selector.match(/data-wfrow="\w+"/g), ['data-wfrow="tell_boss"', 'data-wfrow="tell_team"']);
  // The last results: one that was sent and one that failed, each of a run whose own page has the same one.
  assert.deepEqual([workflow, all, second].map(({ last_messages: last }) => last && Object.entries(last).map(([id, items]) => [id, items.map(({ ticket, status, attempts }) => [ticket, status, attempts])])), [
    [['tell_boss', []], ['tell_team', [['SF-22', 'sent', 1], ['SF-21', 'failed', 3]]]], undefined, undefined,
  ]);
  for (const { ticket, run, ...result } of workflow.last_messages!.tell_team!) {
    const page = jsonOf(`/api/jobs/fixture/${ticket}/archived-mr`, `run=${encodeURIComponent(run)}`) as ArchivedMrView;
    assert.deepEqual([page.workspace, page.ticket, page.created_at, (page.messages as MessageView[]).map(({ text: _text, ...rest }) => rest)], ['fixture', ticket, run, [result]]);
  }
  // The page of one step comes right after the whole page, then the plan check's, that step's for all
  // workspaces, the Codex gate's, a message's, that of the step that Codex reads, the file, and the comparison.
  assert.deepEqual(ALL.slice(ALL.indexOf('#workflow'), ALL.indexOf('#workflow') + 10), ['#workflow', '#workflow/implement', '#workflow/plan:task_check', '#workflow/_shared:implement', '#workflow/codex_gate', '#workflow/tell_team', CODEX_STEP, READER, '#workflow?view=yaml', '#workflow?view=compare']);
  assert.deepEqual(streamEvents(null).map((event) => event.event), ['health', 'coordinator', 'jobs', 'workspaces', 'tickets']);
  assert.deepEqual(streamEvents('fixture/SF-1').map((event) => event.event).at(-1), 'job');
});

test('the fixture\'s three workflow files are answered as the dashboard answers the same files beside the same settings: the steps of the first, the reason and the line of the skill of the second, the default with another effort for the third', async () => {
  const [config, skills] = [join(root, 'workflow-files'), join(root, 'workflow-skills')];
  const before = process.env.SF_SKILLS_DIR;
  const answers = ['symphony', 'read-guide', 'quick-check'].map((id) => fixtureReply('/api/workflow', new URLSearchParams({ workspace: 'fixture', id }))!.body as WorkflowFilePayload);
  await mkdir(join(config, 'workflows', 'fixture'), { recursive: true });
  await saveRegistry({ workspaces: { fixture: { read_checkout: '/fixture' }, 'software-factory': { read_checkout: '/fixture' } } }, config);
  for (const { id, saved_text: text } of answers) {
    await writeFile(join(config, 'workflows', 'fixture', `${id}.yaml`), text!);
  }
  await writeFile(join(config, 'workflows', 'fixture.yaml'), FIRST_FILE);
  const installed = ['invent-melody', 'write-score', 'check-voices', 'security-audit'];
  for (const name of installed) {
    await mkdir(join(skills, 'skills', name), { recursive: true });
    await writeFile(join(skills, 'skills', name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name}\n---\n`);
  }
  await writeFile(join(skills, '.skill-lock.json'), JSON.stringify({ skills: Object.fromEntries(installed.map((name) => [name, {}])) }));
  process.env.SF_SKILLS_DIR = join(skills, 'skills');
  try {
    for (const answer of answers) {
      // As a server with the editor reads them: each file can be saved from the page.
      const real = await readWorkflowFile('fixture', answer.id, config, loadConfig({}), workflowFileProblem) as WorkflowFilePayload;
      assert.deepEqual([real.saved_sha256, real.edit_problem], [createHash('sha256').update(real.saved_text!).digest('hex'), null], answer.id);
      const { description: _description, ...expected } = JSON.parse(JSON.stringify(real)) as WorkflowFilePayload;
      const { description, ...shown } = JSON.parse(JSON.stringify(answer)) as WorkflowFilePayload;
      assert.deepEqual(shown, expected, answer.id);
      assert.notEqual(description, '', answer.id);
    }
    const [symphony, guide, quick] = answers.map(({ selection }) => selection);
    const usual = (fixtureReply('/api/workflows', new URLSearchParams())!.body as WorkflowViewPayload).selection;
    assert.ok(quick?.state === 'ok' && usual?.state === 'ok');
    // The file's own effort at Implement, and the settings of the demo for the rest.
    const steps = ({ nodes }: { nodes: typeof quick.nodes }) => nodes.flatMap((node) => (node.type === 'step' ? [[node.id, node.effort, node.model]] : []));
    assert.deepEqual(steps(quick), steps(usual).map(([id, effort, model]) => [id, id === 'implement' ? 'low' : effort, model]));
    assert.equal(steps(usual).find(([id]) => id === 'implement')![1], 'medium');
    assert.deepEqual(quick.job_reviews, usual.job_reviews);
    assert.ok(symphony?.state === 'ok' && guide?.state === 'invalid');
    // Only the third holds differences, and the settings of the demo extend no own file.
    assert.deepEqual([symphony.differences, quick.differences, quick.base_id], [undefined, true, undefined]);
    assert.deepEqual(symphony.nodes.flatMap((node) => (node.type === 'step' ? [node.id] : [])), ['idea', 'like_it', 'score']);
    assert.deepEqual([guide.diagnostic.message, answers[1]!.saved_text!.split('\n')[guide.diagnostic.line! - 1]], ['This workflow names a skill that is not installed.', '      skills: [new-reader] # not installed on every machine']);
  } finally {
    if (before === undefined) {
      delete process.env.SF_SKILLS_DIR;
    } else {
      process.env.SF_SKILLS_DIR = before;
    }
  }
});

test('the worker serves exactly the scripts dashboard.html loads: the dashboard\'s own, in its order', async () => {
  const html = await readFile(new URL('../../static/dashboard.html', import.meta.url), 'utf8');
  assert.deepEqual([...pageScripts(html)], DASHBOARD_SCRIPTS.map((name) => `/${name}`));
  assert.deepEqual([...pageScripts('<script src="../x.js"></script><script src="/abs.js"></script><script src="ok-1.js" defer></script>')], ['/ok-1.js']);
});
