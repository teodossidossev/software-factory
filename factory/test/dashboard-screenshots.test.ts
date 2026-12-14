// The dashboard screenshots a dashboard change carries (src/dashboard-screenshots.ts): which pages a
// change shows (its files, a rename's old path too, the older meta.json's changed_files only without
// files), the factory's own workspace only; the capture kept as one attempt only when every page and
// theme is there as a PNG within its bounds (src/result-evidence.ts saveDashboardScreenshots); the
// published capture verified on every read (a partial set, a linked, hard-linked or corrupt PNG, an
// older iteration's capture count as none); the host's capture through bwrap (a pass-through bwrap
// here: a nested one cannot run where the tests do) with the worker and a fake Chrome
// (test/support/fake-chrome.ts), its failures and its cancel, the scratch folder gone after each;
// the Goals readiness on both versions of the page (with tiles, and with one weekly table); where a
// Chrome is installed, every page of this checkout's dashboard captured with it through the
// pass-through bwrap (and #workflow on an older api/workflows answer without action_settings), and where the real bubblewrap starts too, one capture in both for real, with a
// worktree script run in the worker's own sandbox; and the fixture replies.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, cp, link, mkdir, mkdtemp, readdir, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { PACKAGE_ROOT } from '../src/package-root.js';
import {
  browserMount, captureDashboard, CaptureAborted, captureSandboxArgs, changedPathsOf, chromePath, dashboardHashes, dashboardLabels, dashboardSelection, PAGE_TIMEOUT_MS, type PageReadiness, PAGES, publishedSince, screenshotsApply,
  installMount, screenshotsReady, sweepScratch, verifiedScreenshots,
} from '../src/dashboard-screenshots.js';
import { pageScripts, readinessScript } from '../src/dashboard-capture.js';
import { DASHBOARD_SCRIPTS } from '../src/dashboard.js';
import { fixtureReply, streamEvents } from '../src/dashboard-fixtures.js';
import { type IterationMeta, JobStore } from '../src/jobs.js';
import { type DashboardShot, MAX_DASHBOARD_ATTEMPT_BYTES, saveDashboardScreenshots } from '../src/result-evidence.js';
import { MAX_SCREENSHOT_BYTES, PNG_SIGNATURE } from '../src/e2e-artifacts.js';
import { readCommandAttempt } from '../src/review-result-store.js';
import { hiddenMounts } from '../src/test-command.js';
import { ONE_PIXEL_PNG, writeFakeChrome } from './support/fake-chrome.js';
import { BWRAP_CANNOT_START, bubblewrapStarts } from './support/harness.js';

const root = await mkdtemp(join(tmpdir(), 'sf-dashboard-shots-'));
after(() => rm(root, { recursive: true, force: true }));
// The Chrome or Chromium this host has (the capture's candidates), found before any test is
// registered: a top-level await between tests lets the runner end the file, and remove root, while
// the later tests still run.
const realChrome = await chromePath({}).catch(() => undefined);
// Whether Chrome's socket fits under this host's temporary folder: the tests' scratch parent, the
// capture's scratch folder and its tmp, then Chrome's own folder (a Unix socket's path: 107 bytes).
const socketFits = join(realpathSync(tmpdir()), 'sfd-XXXXXX', 'sf-dashboard-XXXXXX', 'tmp', 'com.google.Chrome.XXXXXX', 'SingletonSocket').length <= 107;
const browserSkip = (): string | false => (realChrome === undefined ? 'no Chrome or Chromium is installed here'
  : !socketFits ? 'the temporary folder\'s path is too long for Chrome\'s socket (set a shorter TMPDIR)' : false);
const J = '#fixture/SF-1';
const ALL = [...PAGES.keys()];
const SHARED = ['#board', '#workflow', '#goals', '#stats', J, `${J}/mr`, `${J}/changes`];
const FACTORY = { name: 'software-factory' };

test('each file of factory/web/ shows its pages; every other file there and every file of factory/static/ the shared ones; other paths none; each page once, in PAGES order', () => {
  const cases: Array<[string, string[]]> = [
    ['board.ts', ['#board']], ['coordinator.ts', ['#board']], ['home.ts', ['#board', '#home']],
    ['workflow-view.ts', ['#workflow']], ['workflow-graph.ts', ['#workflow']], ['workflow-planning.ts', ['#workflow']], ['workflow-editor.ts', ['#workflow']],
    ['goals.ts', ['#goals']], ['reports.ts', ['#digest', '#stats']], ['digest-brief.ts', ['#digest']], ['review-page.ts', ['#merge-requests']], ['skills.ts', ['#skills']],
    ['worklog.ts', ['#worklog']], ['worklog-day.ts', ['#worklog']], ['ticket-page.ts', ['#fixture/SF-4/ticket']], ['planner.ts', ['#fixture/SF-4/ticket']],
    ['composer.ts', [J]], ['last-review.ts', [J]], ['stop-words.ts', [J]], ['review-results.ts', [J, `${J}/mr`]],
    ['job-page.ts', [J, `${J}/mr`, `${J}/changes`]], ['job-screens.ts', [J, `${J}/mr`, `${J}/changes`]],
  ];
  for (const [name, hashes] of cases) {
    assert.deepEqual(dashboardHashes([`factory/web/${name}`]), hashes, name);
  }
  const shared = ALL.filter((hash) => SHARED.includes(hash));
  for (const path of ['factory/web/core.ts', 'factory/web/types.d.ts', 'factory/web/DESIGN.md', 'factory/web/nested/board.ts', 'factory/static/app.css', 'factory/static/dashboard.html']) {
    assert.deepEqual(dashboardHashes([path]), shared, path);
  }
  for (const path of ['factory/src/dashboard.ts', 'web/board.ts', 'factory/webx/board.ts', 'factory/staticx.css', 'README.md']) {
    assert.deepEqual(dashboardHashes([path]), [], path);
  }
  // Each page once, in PAGES order, whatever the order of the files.
  assert.deepEqual(dashboardHashes(['factory/web/job-page.ts', 'factory/web/goals.ts', 'factory/web/board.ts', 'factory/web/home.ts', 'factory/web/board.ts']), ['#board', '#home', '#goals', J, `${J}/mr`, `${J}/changes`]);
  assert.deepEqual(dashboardHashes(['factory/web/skills.ts', 'factory/static/app.css']), [...shared.slice(0, 4), '#skills', ...shared.slice(4)].filter((hash, index, all) => all.indexOf(hash) === index).sort((a, b) => ALL.indexOf(a) - ALL.indexOf(b)));
  assert.deepEqual(dashboardLabels(['#board', J]), ['#board [light]', '#board [dark]', `${J} [light]`, `${J} [dark]`]);
});

test('the changed paths: the files with a rename\'s old path; the older changed_files only when the meta has no files, even an empty files list wins', () => {
  const file = (path: string, from?: string) => ({ path, status: from === undefined ? 'modified' as const : 'renamed' as const, ...(from !== undefined ? { from } : {}), sensitive: 'no' as const, scope: 'none' as const, additions: 1, deletions: 0 });
  const renamed = changedPathsOf({ files: [file('factory/src/old-goals.ts', 'factory/web/goals.ts')], changed_files: [{ path: 'factory/web/board.ts', added: 1, removed: 0 }] });
  assert.deepEqual(renamed, ['factory/src/old-goals.ts', 'factory/web/goals.ts']);
  assert.deepEqual(dashboardHashes(renamed), ['#goals']);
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

test('the factory\'s own workspace only, unless a product; an iteration not published yet or without a dashboard file selects nothing', async () => {
  assert.equal(screenshotsApply(FACTORY), true);
  assert.equal(screenshotsApply({ name: 'software-factory', product: true }), false);
  assert.equal(screenshotsApply({ name: 'app' }), false);
  const { jobs, job } = await jobWith('select', 1, ['factory/web/goals.ts']);
  assert.deepEqual(await dashboardSelection(jobs, job, FACTORY), ['#goals']);
  assert.deepEqual(await dashboardSelection(jobs, job, { name: 'app' }), []);
  assert.deepEqual(await dashboardSelection(jobs, { ...job, iteration: 0 }, FACTORY), []);
  const legacy = await jobWith('legacy', 1, ['factory/web/skills.ts'], true);
  assert.deepEqual(await dashboardSelection(legacy.jobs, legacy.job, FACTORY), ['#skills']);
  const none = await jobWith('none', 1, ['factory/src/a.ts']);
  assert.deepEqual(await screenshotsReady(none.jobs, none.job, FACTORY), { hashes: [], capture: undefined });
  // An iteration whose meta.json cannot be read throws: the caller stops, it never skips the capture.
  await assert.rejects(dashboardSelection(jobs, { ...job, iteration: 2 }, FACTORY));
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
  assert.equal(5 * (MAX_SCREENSHOT_BYTES - 1) > MAX_DASHBOARD_ATTEMPT_BYTES, true);
  // Nothing of a refusal stays.
  assert.deepEqual(await readdir(dir).catch(() => []), ['iterations']);
  // At the bounds: kept, in the order of the labels, whatever the order of the shots.
  const result = await saveDashboardScreenshots(dir, 1, '2026-12-13T10:00:00.000Z', labels, shotsOf(labels, MAX_SCREENSHOT_BYTES).reverse());
  assert.deepEqual(result.evidence.map((entry) => [entry.path.split('/').at(-1), entry.note, entry.producer, entry.kind]), labels.map((label, index) => [`dashboard-${index + 1}.png`, label, 'dashboard_screenshots', 'screenshot']));
  assert.deepEqual([result.step, result.status, result.iteration, result.findings, result.omissions], ['dashboard_screenshots', 'pass', 1, [], []]);
  assert.deepEqual(await readCommandAttempt(jobs, job, 'dashboard_screenshots', 1, result.attempt), result);
  const verified = await verifiedScreenshots(jobs, job, labels);
  assert.deepEqual(verified?.shots.map((shot) => shot.label), labels);
  assert.deepEqual(verified?.shots.map((shot) => shot.png.equals(png(MAX_SCREENSHOT_BYTES, labels.indexOf(shot.label) + 1))), [true, true, true, true]);
});

test('the published capture is verified on each read: a partial set, a linked, hard-linked or corrupt PNG, an older iteration\'s capture is none; only the newest counts, an older complete one never stands in for it', async () => {
  const { jobs, job } = await jobWith('verify', 2, ['factory/web/board.ts']);
  const dir = jobs.dir(job.workspace, job.ticket);
  const labels = dashboardLabels(['#board']);
  // An older iteration's capture does not count for the job's iteration.
  await saveDashboardScreenshots(dir, 1, '2026-12-13T09:00:00.000Z', labels, shotsOf(labels));
  assert.equal(await verifiedScreenshots(jobs, job, labels), undefined);
  assert.notEqual(await verifiedScreenshots(jobs, { ...job, iteration: 1 }, labels), undefined);
  // A capture of other pages (a partial set for these labels) is none.
  await saveDashboardScreenshots(dir, 2, '2026-12-13T09:10:00.000Z', ['#board [light]'].concat('#goals [dark]'), shotsOf(['#board [light]', '#goals [dark]']));
  assert.equal(await verifiedScreenshots(jobs, job, labels), undefined);
  const first = await saveDashboardScreenshots(dir, 2, '2026-12-13T09:20:00.000Z', labels, shotsOf(labels));
  const second = await saveDashboardScreenshots(dir, 2, '2026-12-13T09:30:00.000Z', labels, shotsOf(labels).map((shot) => ({ ...shot, png: png(80) })));
  assert.equal((await verifiedScreenshots(jobs, job, labels))?.result.attempt, second.attempt);
  assert.equal((await verifiedScreenshots(jobs, job, labels, first.attempt))?.result.attempt, first.attempt);
  assert.equal(publishedSince(await verifiedScreenshots(jobs, job, labels), '2026-12-13T09:25:00.000Z'), true);
  assert.equal(publishedSince(await verifiedScreenshots(jobs, job, labels), '2026-12-13T09:35:00.000Z'), false);
  const fileOf = (attempt: string, n: number): string => join(dir, 'evidence', 'dashboard_screenshots', attempt, `dashboard-${n}.png`);
  // The newest one's second file a link: it is none, and the complete older one never stands in for it.
  await rm(fileOf(second.attempt, 2));
  await writeFile(join(root, 'elsewhere.png'), png(80));
  await symlink(join(root, 'elsewhere.png'), fileOf(second.attempt, 2));
  assert.equal(await verifiedScreenshots(jobs, job, labels), undefined);
  assert.equal((await verifiedScreenshots(jobs, job, labels, first.attempt))?.result.attempt, first.attempt);
  await rm(fileOf(second.attempt, 2));
  await writeFile(fileOf(second.attempt, 2), png(80));
  assert.equal((await verifiedScreenshots(jobs, job, labels))?.result.attempt, second.attempt);
  // A hard link and corrupt bytes: none.
  await rm(fileOf(second.attempt, 1));
  await writeFile(join(root, 'hard.png'), png(64, 1));
  await link(join(root, 'hard.png'), fileOf(second.attempt, 1));
  assert.equal(await verifiedScreenshots(jobs, job, labels), undefined);
  await rm(fileOf(second.attempt, 1));
  await writeFile(fileOf(second.attempt, 1), Buffer.from('not a png at all'));
  assert.equal(await verifiedScreenshots(jobs, job, labels), undefined);
  await writeFile(fileOf(second.attempt, 1), png(64, 1));
  assert.equal((await verifiedScreenshots(jobs, job, labels))?.result.attempt, second.attempt);
  // A linked evidence folder: none.
  await rm(join(dir, 'evidence', 'dashboard_screenshots', second.attempt), { recursive: true });
  await symlink(join(dir, 'evidence', 'dashboard_screenshots', first.attempt), join(dir, 'evidence', 'dashboard_screenshots', second.attempt));
  assert.equal(await verifiedScreenshots(jobs, job, labels), undefined);
  assert.equal(await verifiedScreenshots(jobs, job, []), undefined);
});

// A pass-through bwrap (a nested real one cannot run here): runs the command after "--" from --chdir's folder.
async function passThroughBwrap(): Promise<string> {
  const path = join(root, 'bwrap');
  await writeFile(path, '#!/bin/sh\ndir=.\nwhile [ "$#" -gt 0 ]; do\n  if [ "$1" = "--chdir" ]; then dir="$2"; shift 2; continue; fi\n  if [ "$1" = "--" ]; then shift; break; fi\n  shift\ndone\ncd "$dir" && exec "$@"\n');
  await chmod(path, 0o755);
  return path;
}

// A worktree with factory/web and factory/static, its web scripts compiling (or, broken, not).
async function worktree(name: string, broken = false): Promise<string> {
  const dir = join(root, name);
  await mkdir(join(dir, 'factory', 'web'), { recursive: true });
  await mkdir(join(dir, 'factory', 'static'), { recursive: true });
  await writeFile(join(dir, 'factory', 'tsconfig.web.json'), JSON.stringify({ compilerOptions: { target: 'es2023', strict: true, types: [], lib: ['es2023', 'dom'], rootDir: 'web' }, include: ['web'] }));
  await writeFile(join(dir, 'factory', 'web', 'core.ts'), broken ? 'const x: number = "no";\n' : '"use strict";\nconst shown: number = 1;\nvoid shown;\n');
  await writeFile(join(dir, 'factory', 'static', 'dashboard.html'), '<!doctype html><title>fixture</title>');
  return dir;
}

const scratchLeft = async (tmp: string): Promise<string[]> => (await readdir(tmp)).filter((name) => name.startsWith('sf-dashboard-'));

test('the capture: the worktree\'s scripts compiled, then each page in each theme from the worker in order; a page error, a compile error and a missing browser stop it with why; a cancel is no stop; no scratch folder stays', { timeout: 120_000 }, async () => {
  const bwrap = await passThroughBwrap();
  const tmp = join(root, 'capture-tmp');
  await mkdir(tmp);
  const ok = await writeFakeChrome(root, 'ok');
  const hashes = ['#board', J];
  const shots = await captureDashboard({ worktree: await worktree('wt-ok'), hashes, hidden: [], signal: new AbortController().signal, env: { SF_DASHBOARD_CHROME: ok.path }, tmp, bwrap });
  assert.deepEqual(shots.map((shot) => shot.label), dashboardLabels(hashes));
  assert.equal(shots.every((shot) => shot.png.equals(ONE_PIXEL_PNG)), true);
  assert.deepEqual(await scratchLeft(tmp), []);
  const failing = async (options: Partial<Parameters<typeof captureDashboard>[0]>, reason: RegExp): Promise<void> => {
    await assert.rejects(captureDashboard({ worktree: await worktree('wt-ok'), hashes, hidden: [], signal: new AbortController().signal, env: { SF_DASHBOARD_CHROME: ok.path }, tmp, bwrap, ...options }),
      (error: Error & { code?: string }) => error.code === 'dashboard_screenshots_missing' && reason.test(error.message));
    assert.deepEqual(await scratchLeft(tmp), []);
  };
  await failing({ env: { SF_DASHBOARD_CHROME: (await writeFakeChrome(root, 'error')).path } }, /the page #board \[light\] logged an error: uncaught Error: fixture boom/);
  await failing({ worktree: await worktree('wt-broken', true) }, /^compiling the dashboard's scripts failed \(web\/core\.ts\(1,7\): error TS2322/);
  await failing({ env: { SF_DASHBOARD_CHROME: 'chrome' } }, /SF_DASHBOARD_CHROME is not the absolute path/);
  await failing({ hashes: ['#nowhere'] }, /the page #nowhere is not one the capture knows/);
  await failing({ hashes: [] }, /no page to capture/);
  // A cancel kills the worker (here waiting on a screenshot that never comes): no stop's error.
  const controller = new AbortController();
  const hang = await writeFakeChrome(root, 'hang');
  const cancelled = captureDashboard({ worktree: await worktree('wt-ok'), hashes, hidden: [], signal: controller.signal, env: { SF_DASHBOARD_CHROME: hang.path }, tmp, bwrap });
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
    await assert.rejects(captureDashboard({ worktree: await worktree('wt-stall'), hashes: ['#board'], hidden: [], signal: new AbortController().signal, env: { SF_DASHBOARD_CHROME: chrome.path }, tmp, bwrap }),
      (error: Error & { code?: string }) => error.code === 'dashboard_screenshots_missing' && error.message === `the page #board [light] did not finish within 10 s (waiting on ${command})`);
    const took = Date.now() - started;
    assert.ok(took >= PAGE_TIMEOUT_MS && took < PAGE_TIMEOUT_MS + 20_000, `${mode}: ${took} ms`);
    assert.deepEqual(await scratchLeft(tmp), []);
  }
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
  const hashes = ['#workflow'];
  const shots = await captureDashboard({ worktree: await worktree('wt-hidden'), hashes, hidden: [dirname(factory), chromeHome], signal: new AbortController().signal, env: { SF_DASHBOARD_CHROME: chrome.path }, tmp, bwrap });
  assert.deepEqual(shots.map((shot) => shot.label), dashboardLabels(hashes));
  assert.deepEqual(await scratchLeft(tmp), []);
  const calls = (await readFile(log, 'utf8')).split('--call-end--\n').filter((call) => call !== '').map((call) => call.split('\n').filter((line) => line !== ''));
  assert.equal(calls.length, 2);
  const bound = (args: string[], path: string): boolean => args.some((arg, index) => arg === '--ro-bind' && args[index + 1] === path && args[index + 2] === path);
  const linked = (args: string[], path: string, target: string): boolean => args.some((arg, index) => arg === '--symlink' && args[index + 1] === target && args[index + 2] === path);
  for (const args of calls) {
    assert.equal(args[args.indexOf(dirname(factory)) - 1], '--tmpfs');
    for (const name of ['package.json', 'dist', 'node_modules', 'workflows']) {
      // One that is a link (a worktree's node_modules, as the factory's test run links it) made again as a link, never bound at its own path.
      const path = join(factory, name);
      const real = realpathSync(path);
      assert.ok(real === path ? bound(args, path) : linked(args, path, real) && !bound(args, path), name);
    }
  }
  const worker = calls[1]!;
  assert.equal(worker[worker.indexOf(chromeHome) - 1], '--tmpfs');
  assert.ok(bound(worker, join(folder, 'chrome')) && bound(worker, join(folder, 'locales', 'en-US.pak')));
  for (const path of [folder, join(folder, 'locales'), join(folder, 'locales', 'credentials.txt'), join(folder, 'mode'), join(folder, 'calls.log'), factory]) {
    assert.equal(worker.includes(path), false, path);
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

test('the Goals readiness holds on both versions of the page once both weeks are drawn: the tiles\' "Landed this week" beside last week\'s 2 (its weekly buttons in the closed table), or the older weekly table\'s two week buttons; one week alone, or a tile before last week, is not ready; a single check holds as before', () => {
  const goals = PAGES.get('#goals')!;
  const tile = (sub: string): Modelled => ({ selectors: ['.gl-tiles .st-tile'], text: `Landed this week\n1\n0 in the factory, 1 in products${sub}` });
  const week = (id: string, tickets: number, drawn = true): Modelled => ({ selectors: ['[data-gl^="week-"]', `[data-gl="week-${id}"]`], text: `Show ${tickets} Task${tickets === 1 ? '' : 's'}`, drawn });
  // The Goals page with tiles (the overview), its weekly table closed.
  assert.equal(holds(goals, [tile('; last week 2'), week('2026-12-07', 1, false), week('2026-11-30', 2, false)]), true);
  assert.equal(holds(goals, [tile(''), week('2026-12-07', 1, false)]), false);
  // The older Goals page: one weekly table, each week's button shown.
  assert.equal(holds(goals, [week('2026-12-07', 1), week('2026-11-30', 2)]), true);
  assert.equal(holds(goals, [week('2026-12-07', 1)]), false);
  assert.equal(holds(goals, []), false);
  // A page of one check.
  const board = PAGES.get('#board')!;
  const card: Modelled = { selectors: ['#cols .card[data-open="fixture/SF-1"]'], text: 'Greet the whole world' };
  assert.equal(holds(board, [card]), true);
  assert.equal(holds(board, [{ ...card, drawn: false }]), false);
});

// Why the real capture test skips.
const realSkip = (): string | false => (!bubblewrapStarts() ? BWRAP_CANNOT_START : browserSkip());

test('with the real browser (through a pass-through bwrap): every page of this checkout\'s dashboard is drawn on the fixture and captured in both themes, Goals and Workflow included', { skip: browserSkip(), timeout: 300_000 }, async (t) => {
  const factory = realpathSync(fileURLToPath(PACKAGE_ROOT));
  const tree = join(realpathSync(root), 'wt-pages');
  for (const name of ['web', 'static', 'tsconfig.web.json']) {
    await cp(join(factory, name), join(tree, 'factory', name), { recursive: true });
  }
  // A short scratch parent: Chrome refuses a profile socket path longer than a Unix socket's.
  const tmp = realpathSync(await mkdtemp(join(tmpdir(), 'sfd-')));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const shots = await captureDashboard({ worktree: tree, hashes: ALL, hidden: [], signal: new AbortController().signal, env: { SF_DASHBOARD_CHROME: realChrome! }, tmp, bwrap: await passThroughBwrap() });
  assert.deepEqual(shots.map((shot) => shot.label), dashboardLabels(ALL));
  for (const shot of shots) {
    assert.ok(shot.png.length > 10_000 && shot.png.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE), `${shot.label}: ${shot.png.length} bytes`);
  }
  assert.deepEqual(await scratchLeft(tmp), []);
});

// A test-only page script: api/workflows answered as an older projection, its step nodes without
// action_settings (loaded before the dashboard's own scripts).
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
  // A short scratch parent: Chrome refuses a profile socket path longer than a Unix socket's.
  const tmp = realpathSync(await mkdtemp(join(tmpdir(), 'sfd-')));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const hashes = ['#workflow'];
  const shots = await captureDashboard({ worktree: tree, hashes, hidden: [], signal: new AbortController().signal, env: { SF_DASHBOARD_CHROME: realChrome! }, tmp, bwrap: await passThroughBwrap() });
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
  await writeFile(join(tree, 'probe.mjs'), 'import { readFileSync } from \'node:fs\';\nconst seen = {};\nfor (const path of process.argv.slice(2)) {\n  try {\n    readFileSync(path);\n    seen[path] = \'read\';\n  } catch (error) {\n    seen[path] = error.code;\n  }\n}\nprocess.stdout.write(JSON.stringify(seen));\n');
  const hashes = ['#workflow'];
  const shots = await captureDashboard({ worktree: tree, hashes, hidden: [checkout, home], signal: new AbortController().signal, env: { SF_DASHBOARD_CHROME: join(folder, basename(real)) }, tmp, bwrap });
  assert.deepEqual(shots.map((shot) => shot.label), dashboardLabels(hashes));
  for (const shot of shots) {
    assert.ok(shot.png.length > 10_000 && shot.png.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE), `${shot.label}: ${shot.png.length} bytes`);
  }
  assert.equal(shots[0]!.png.equals(shots[1]!.png), false);
  assert.deepEqual(await scratchLeft(tmp), []);
  // The worker's sandbox as the capture ran it (its scratch folder made again), the worktree's script in it.
  const calls = (await readFile(log, 'utf8')).split('--call-end--\n').filter((call) => call !== '').map((call) => call.split('\n').filter((line) => line !== ''));
  assert.equal(calls.length, 2);
  const sandbox = calls[1]!.slice(0, calls[1]!.indexOf('--'));
  const scratch = sandbox[sandbox.indexOf('--bind') + 1]!;
  const hiddenPaths = [join(folder, 'locales', 'credentials.txt'), join(home, 'notes.txt'), join(checkout, 'AGENTS.md'), join(factory, 'src', 'dashboard-screenshots.ts')];
  const shownPaths = [join(folder, basename(real)), join(folder, 'locales', locale), join(factory, 'package.json'), join(factory, 'workflows', 'classic.yaml')];
  assert.equal([...hiddenPaths, ...shownPaths].every((path) => existsSync(path)), true);
  await mkdir(scratch, { recursive: true });
  try {
    const probe = spawnSync('bwrap', [...sandbox, '--', realpathSync(process.execPath), join(tree, 'probe.mjs'), ...hiddenPaths, ...shownPaths], { encoding: 'utf8', env: { PATH: process.env.PATH }, timeout: 30_000 });
    assert.equal(probe.status, 0, probe.stderr);
    assert.deepEqual(JSON.parse(probe.stdout), Object.fromEntries([...hiddenPaths.map((path) => [path, 'ENOENT']), ...shownPaths.map((path) => [path, 'read'])]));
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

test('the fixture replies: every page\'s reads answered, the ready job\'s detail on its stream; an unknown path or job none', () => {
  const reads = [
    '/api/jobs', '/api/health', '/api/coordinator', '/api/goals', '/api/stats', '/api/workflows', '/api/digests', '/api/skills', '/api/skills/fixture-skill', '/api/worklog',
    '/api/workspaces/fixture/merge-requests', '/api/workspaces/fixture/merge-requests/7/overview', '/api/workspaces/fixture/merge-requests/7/threads',
    '/api/tickets/fixture/SF-4/page', '/api/tickets/fixture/SF-4/planner', '/api/jobs/fixture/SF-1', '/api/jobs/fixture/SF-1/stream', '/api/jobs/fixture/SF-1/changes', '/api/jobs/fixture/SF-1/mr-view',
  ];
  for (const path of reads) {
    assert.notEqual(fixtureReply(path, new URLSearchParams()), undefined, path);
  }
  assert.equal(fixtureReply('/api/nowhere', new URLSearchParams()), undefined);
  // Point is gone (SF-431): the fixture answers no pins read.
  assert.equal(fixtureReply('/api/pins', new URLSearchParams()), undefined);
  assert.equal(fixtureReply('/api/jobs/fixture/SF-77', new URLSearchParams()), undefined);
  assert.deepEqual(fixtureReply('/api/jobs/fixture/SF-1/file', new URLSearchParams('at=base&of=1&path=src%2Fgreeting.ts')), { kind: 'text', text: '// The greeting.\nexport const greeting = "hello";\n' });
  const stream = fixtureReply('/api/jobs/fixture/SF-1/stream', new URLSearchParams('from=0')) as { entries: Array<{ text?: string }> };
  assert.equal(stream.entries.some((entry) => entry.text?.startsWith('Fixture stream message') === true), true);
  type Group = { completed: number; median_start_to_ready_h: number | null; median_start_to_landed_h: number | null };
  const goals = fixtureReply('/api/goals', new URLSearchParams()) as {
    weeks: Array<{ week: string; points: number; tickets: unknown[] }>;
    overview: { first_pointed_week: string | null; weeks: Array<{ week: string; factory: Group; product: Group; actions_per_task: number | null }> };
  };
  assert.deepEqual(goals.weeks.map((week) => [week.week, week.points, week.tickets.length]), [['2026-12-07', 3, 1], ['2026-11-30', 7, 2]]);
  // The overview: 12 Mondays newest first, the two weeks' Tasks split into the factory's (SF-90) and the product workspaces', with their medians.
  assert.equal(goals.overview.first_pointed_week, '2026-11-30');
  assert.equal(goals.overview.weeks.length, 12);
  assert.deepEqual(goals.overview.weeks.map((week) => week.week).slice(0, 3), ['2026-12-07', '2026-11-30', '2026-11-23']);
  assert.equal(goals.overview.weeks.at(-1)!.week, '2026-09-21');
  const none = { completed: 0, median_start_to_ready_h: null, median_start_to_landed_h: null };
  assert.deepEqual(goals.overview.weeks.slice(0, 3).map((week) => [week.factory, week.product, week.actions_per_task]), [
    [none, { completed: 1, median_start_to_ready_h: 3, median_start_to_landed_h: 9 }, 1],
    [{ completed: 1, median_start_to_ready_h: 5, median_start_to_landed_h: 9 }, { completed: 1, median_start_to_ready_h: 2, median_start_to_landed_h: 9 }, 1],
    [none, none, null],
  ]);
  assert.equal(goals.overview.weeks.slice(2).every((week) => week.factory.completed + week.product.completed === 0), true);
  const workflow = fixtureReply('/api/workflows', new URLSearchParams()) as { selection: { nodes: Array<{ id: string }> } };
  assert.equal(workflow.selection.nodes.some((node) => node.id === 'implement'), true);
  assert.deepEqual(streamEvents(null).map((event) => event.event), ['health', 'coordinator', 'jobs', 'workspaces', 'tickets']);
  assert.deepEqual(streamEvents('fixture/SF-1').map((event) => event.event).at(-1), 'job');
});

test('the worker serves exactly the scripts dashboard.html loads: the dashboard\'s own, in its order', async () => {
  const html = await readFile(new URL('../../static/dashboard.html', import.meta.url), 'utf8');
  assert.deepEqual([...pageScripts(html)], DASHBOARD_SCRIPTS.map((name) => `/${name}`));
  assert.deepEqual([...pageScripts('<script src="../x.js"></script><script src="/abs.js"></script><script src="ok-1.js" defer></script>')], ['/ok-1.js']);
});
