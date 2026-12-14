// The dashboard screenshots a dashboard change carries before it is ready (factory/web/DESIGN.md,
// Process): which files of a change of the factory's own workspace call for them
// (dashboardEligiblePaths, from the reviewed iteration's files) and which pages those show
// (dashboardHashes, by a fixture's mapping), their capture in both themes, offline, on the change's
// own fixture data (captureDashboard of src/dashboard-capture-host.ts, which builds on the sandbox
// helpers here), and the check that the iteration's published capture is complete and readable
// against the labels it recorded (verifiedScreenshots). This module imports neither the host nor
// its children (src/dashboard-capture.ts): they import it.
//
// The capture's children run in bubblewrap (captureSandboxArgs) from the factory's installation:
// where the job's denials hide it, or the browser, only Node, the package's package.json, dist,
// node_modules and workflows (a linked one made again as a link), and the browser's own files (one
// by one) are shown again, read-only (installMount, browserMount). Nothing of the factory's state,
// credentials or providers is reachable inside.
import { constants } from 'node:fs';
import { access, lstat, readdir, realpath, rm, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FactoryError } from './errors.js';
import type { IterationMeta, Job, JobStore } from './jobs.js';
import { PACKAGE_ROOT } from './package-root.js';
import type { Workspace } from './registry.js';
import { evidenceBytes, type DashboardShot } from './result-evidence.js';
import { readCommandAttempt } from './review-result-store.js';
import { DASHBOARD_STEP, type ReviewResult } from './review-results.js';
import { type HiddenMount, hiddenMounts, within } from './test-command.js';
import { PNG_SIGNATURE } from './e2e-artifacts.js';
import { PAGES, SHARED, THEMES, WEB_PAGES } from './dashboard-fixtures.js';
import type { FixtureMapping } from './dashboard-capture.js';
import { FACTORY_WORKSPACE } from './workspace-engine.js';

// The stop of a capture that did not give every screenshot (an alias of mr_failed, src/stops.ts).
export const DASHBOARD_SCREENSHOTS_MISSING = 'dashboard_screenshots_missing';

export { PAGE_TIMEOUT_MS, type PageReadiness, PAGES, type Readiness, THEMES, type Theme } from './dashboard-fixtures.js';

// The installed fixture's mapping.
export const INSTALLED_MAPPING: FixtureMapping = { WEB_PAGES, SHARED, PAGES };

// The mapping from before Settings replaced the Skills page, kept as it was: the one a legacy
// fixture module (without WEB_PAGES and SHARED, src/dashboard-capture.ts) is captured by, and the
// labels of a published capture that recorded none (legacyLabels). Its pages are the installed
// ones in their order, #skills where #settings is now.
const LEGACY_WEB_PAGES: Readonly<Record<string, readonly string[]>> = {
  ...Object.fromEntries(Object.entries(WEB_PAGES).filter(([name]) => !['settings.ts', 'engine.ts'].includes(name))),
  'setup.ts': ['#new-ticket'], 'skills.ts': ['#skills'], 'worklog.ts': ['#worklog'], 'digest-brief.ts': ['#digest'],
};
export const LEGACY_MAPPING: FixtureMapping = {
  WEB_PAGES: LEGACY_WEB_PAGES, SHARED,
  PAGES: new Map([...PAGES].map(([hash, ready]) => (hash === '#settings' ? ['#skills', { selector: '[data-sk-open="fixture-skill"]' }] : [hash, ready]))),
};
const WEB_DIR = 'factory/web/';
const STATIC_DIR = 'factory/static/';

// The paths an iteration changed, relative to the repository (its base): each file of meta.json's
// files with a rename's old path, or its changed_files when it has no files.
export function changedPathsOf(meta: Pick<IterationMeta, 'files' | 'changed_files'>): string[] {
  if (meta.files !== undefined) {
    return meta.files.flatMap((change) => (change.from !== undefined ? [change.path, change.from] : [change.path]));
  }
  return meta.changed_files.map((change) => change.path);
}

// Whether a changed path is a dashboard file: in factory/web/ or factory/static/.
const isDashboardPath = (path: string): boolean => path.startsWith(WEB_DIR) || path.startsWith(STATIC_DIR);

// The pages a set of changed paths shows by a fixture's mapping, each once, in the order of its
// PAGES: a file of factory/web/ its WEB_PAGES entry by name, any other file there and every file of
// factory/static/ the SHARED pages; none when no path is in either. Throws when a page chosen is not
// one of its PAGES.
export function dashboardHashes(paths: readonly string[], mapping: FixtureMapping): string[] {
  const chosen = new Set<string>();
  for (const path of paths) {
    if (path.startsWith(STATIC_DIR)) {
      mapping.SHARED.forEach((hash) => chosen.add(hash));
    } else if (path.startsWith(WEB_DIR)) {
      const name = path.slice(WEB_DIR.length);
      (Object.hasOwn(mapping.WEB_PAGES, name) ? mapping.WEB_PAGES[name]! : mapping.SHARED).forEach((hash) => chosen.add(hash));
    }
  }
  const unknown = [...chosen].find((hash) => !mapping.PAGES.has(hash));
  if (unknown !== undefined) {
    throw new FactoryError(DASHBOARD_SCREENSHOTS_MISSING, `the page ${unknown} a changed file shows is not one the fixture's PAGES knows.`);
  }
  return [...mapping.PAGES.keys()].filter((hash) => chosen.has(hash));
}

// The labels of the screenshots of the pages, each page in each theme: "#board [light]".
export function dashboardLabels(hashes: readonly string[]): string[] {
  return hashes.flatMap((hash) => THEMES.map((theme) => `${hash} [${theme}]`));
}

// Whether a workspace's dashboard changes carry screenshots: the factory's own, unless it is
// registered as a product.
export function screenshotsApply(workspace: Pick<Workspace, 'name' | 'product'>): boolean {
  return workspace.name === FACTORY_WORKSPACE && workspace.product !== true;
}

// The changed paths of the job's iteration that call for screenshots: those of its meta.json
// (changedPathsOf) in factory/web/ or factory/static/, in order; none for a workspace they do not
// apply to or an iteration not published yet. Throws when the meta cannot be read.
export async function dashboardEligiblePaths(jobs: JobStore, job: Pick<Job, 'workspace' | 'ticket' | 'iteration'>, workspace: Pick<Workspace, 'name' | 'product'>): Promise<string[]> {
  if (!screenshotsApply(workspace) || job.iteration < 1) {
    return [];
  }
  return changedPathsOf(await jobs.readMeta(job.workspace, job.ticket, job.iteration)).filter(isDashboardPath);
}

// ---------- The published capture, verified ----------

// The result's name in the job's directory: dashboard-screenshots-<N>.result-<attempt>.json.
const RESULT_NAME = /^dashboard-screenshots-([1-9][0-9]*)\.result-(\d{8}T\d{9}Z-[0-9a-f]{8})\.json$/u;

// A capture as verified: its result and its screenshots, in the order of its labels.
export interface VerifiedCapture {
  result: ReviewResult;
  shots: DashboardShot[];
}

// The capture of one published result when it is complete for labels: a pass of the job's
// iteration whose screenshots are exactly labels in their order, made by the capture, each read
// back (evidenceBytes: a regular file of its own folder, no link on the way) as a PNG.
async function completeCapture(jobs: JobStore, job: Pick<Job, 'workspace' | 'ticket' | 'iteration'>, result: ReviewResult | undefined, labels: readonly string[]): Promise<VerifiedCapture | undefined> {
  if (result === undefined || result.status !== 'pass' || result.step !== DASHBOARD_STEP || result.iteration !== job.iteration
    || result.evidence.length !== labels.length || result.evidence.some((entry, index) => entry.note !== labels[index] || entry.kind !== 'screenshot' || entry.producer !== DASHBOARD_STEP)) {
    return undefined;
  }
  const jobDir = jobs.dir(job.workspace, job.ticket);
  const shots: DashboardShot[] = [];
  for (const entry of result.evidence) {
    const png = await evidenceBytes(jobDir, result, entry.path);
    if (png === undefined || png.length <= PNG_SIGNATURE.length || !png.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
      return undefined;
    }
    shots.push({ label: entry.note, png });
  }
  return { result, shots };
}

// The labels a legacy capture (one that recorded none) is checked against: the pages of its
// iteration's changed paths by the installed mapping, in each theme; undefined when its meta.json
// cannot be read.
async function legacyLabels(jobs: JobStore, job: Pick<Job, 'workspace' | 'ticket' | 'iteration'>): Promise<string[] | undefined> {
  try {
    return dashboardLabels(dashboardHashes(changedPathsOf(await jobs.readMeta(job.workspace, job.ticket, job.iteration)), LEGACY_MAPPING));
  } catch { // an unreadable meta.json: no labels, so no capture
    return undefined;
  }
}

// The newest capture published for the job's iteration (each capture of a preparation is newer
// than every earlier one: the one the preparation selected, and its workflow attempt bound), or the
// one of attempt when given, chosen by its file name before it is read, when it is complete for the
// labels it recorded (dashboard_expected_labels; for a legacy one without them, legacyLabels):
// completeCapture. Undefined otherwise. An older capture never stands in for a newer one that is
// malformed, not complete or no longer readable. Never throws.
export async function verifiedScreenshots(jobs: JobStore, job: Pick<Job, 'workspace' | 'ticket' | 'iteration'>, attempt?: string): Promise<VerifiedCapture | undefined> {
  if (job.iteration < 1) {
    return undefined;
  }
  const names = await readdir(jobs.dir(job.workspace, job.ticket)).catch(() => [] as string[]);
  const newest = names.flatMap((name) => {
    const match = RESULT_NAME.exec(name);
    return match !== null && Number(match[1]) === job.iteration && (attempt === undefined || match[2] === attempt) ? [match[2]!] : [];
  }).sort().at(-1);
  const result = newest === undefined ? undefined : await readCommandAttempt(jobs, job, DASHBOARD_STEP, job.iteration, newest);
  if (result === undefined) {
    return undefined;
  }
  const labels = result.dashboard_expected_labels ?? await legacyLabels(jobs, job);
  return labels === undefined || labels.length === 0 ? undefined : completeCapture(jobs, job, result, labels);
}

// Whether the job's iteration is ready as far as screenshots go: eligible when its changed paths
// call for screenshots (dashboardEligiblePaths), and then its newest complete published capture
// (verifiedScreenshots). Throws when the iteration's meta.json cannot be read.
export async function screenshotsReady(jobs: JobStore, job: Pick<Job, 'workspace' | 'ticket' | 'iteration'>, workspace: Pick<Workspace, 'name' | 'product'>): Promise<{ eligible: boolean; capture: VerifiedCapture | undefined }> {
  const eligible = (await dashboardEligiblePaths(jobs, job, workspace)).length > 0;
  return { eligible, capture: eligible ? await verifiedScreenshots(jobs, job) : undefined };
}

// Whether a capture was published at or after since (an ISO time: a workflow attempt's start), by
// its attempt id's start, to the millisecond, as the workflow binds a result.
export function publishedSince(capture: VerifiedCapture | undefined, since: string): boolean {
  return capture !== undefined && capture.result.attempt.slice(0, 19) >= since.replace(/[-:.]/g, '').slice(0, 19);
}

// Whether the job's iteration, eligible for screenshots in workspace (screenshotsReady), has its
// newest complete capture published at or after since (publishedSince), for a workflow attempt of
// the capture; none when its files cannot be read.
export async function capturedSince(jobs: JobStore, job: Pick<Job, 'workspace' | 'ticket' | 'iteration'>, workspace: Pick<Workspace, 'name' | 'product'>, since: string): Promise<boolean> {
  const ready = await screenshotsReady(jobs, job, workspace).catch(() => undefined);
  return ready !== undefined && ready.eligible && publishedSince(ready.capture, since);
}

// The words of a stop for a capture that is missing: its reason, then what Retry does.
export function missingMessage(iteration: number, reason: string): string {
  return `The dashboard screenshots of iteration ${iteration} are missing: ${reason} Retry captures them again; Chrome or Chromium is found at SF_DASHBOARD_CHROME or in /usr/bin.`.slice(0, 1000);
}

// ---------- The capture's sandboxes ----------

// The limits: staging and compiling the change's scripts and fixtures, all of the rest (each page
// in each theme: PAGE_TIMEOUT_MS).
export const COMPILE_TIMEOUT_MS = 45_000;
export const CAPTURE_TIMEOUT_MS = 180_000;
// The browsers tried, in order, when SF_DASHBOARD_CHROME is not set.
export const CHROME_CANDIDATES = ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium'] as const;
// The child's own /tmp: an empty tmpfs over the host's.
const PRIVATE_TMP = '/tmp';

// Whether path is an absolute path to an executable regular file.
async function executable(path: string): Promise<boolean> {
  if (!isAbsolute(path)) {
    return false;
  }
  try {
    await access(path, constants.X_OK);
    return (await stat(path)).isFile();
  } catch { // missing or not executable: not this one
    return false;
  }
}

// The browser of a capture: SF_DASHBOARD_CHROME when set (it must be an absolute executable), else
// the first executable of CHROME_CANDIDATES. Throws dashboard_screenshots_missing naming what to set.
export async function chromePath(env: NodeJS.ProcessEnv = process.env, candidates: readonly string[] = CHROME_CANDIDATES): Promise<string> {
  const set = env.SF_DASHBOARD_CHROME;
  if (set !== undefined && set !== '') {
    if (await executable(set)) {
      return set;
    }
    throw new FactoryError(DASHBOARD_SCREENSHOTS_MISSING, 'SF_DASHBOARD_CHROME is not the absolute path of an executable Chrome or Chromium.');
  }
  for (const candidate of candidates) {
    if (await executable(candidate)) {
      return candidate;
    }
  }
  throw new FactoryError(DASHBOARD_SCREENSHOTS_MISSING, `No Chrome or Chromium was found (${candidates.join(', ')}); install one or set SF_DASHBOARD_CHROME to its absolute path.`);
}

// The bwrap arguments of a capture's child (the file's header): the root read-only; a fresh /dev,
// /proc and /tmp; then every mount by its path's depth, shallowest first, so a deeper one lies over
// a shallower one: each hidden path (a folder an empty tmpfs, a file /dev/null), the worktree bound
// back read-only, the host paths the child runs bound back read-only (shown: the factory's
// installation, the browser's files; see shownBack) and the scratch folder writable (each over a
// hidden folder that holds it), the installation's links a hidden folder holds made again as links
// to their real paths (links; see installMount), and the hidden paths inside those over them again;
// last, the hidden folders made read-only (left writable until then, so the mounts and links inside
// them get their mount points; --remount-ro leaves those mounts as they are); then the working directory.
export function captureSandboxArgs(options: { worktree: string; scratch: string; hidden: readonly HiddenMount[]; cwd: string; shown?: readonly string[]; links?: readonly ShownLink[] }): string[] {
  const { worktree, scratch, hidden, shown = [], links = [] } = options;
  const depth = (path: string): number => path.split(sep).length;
  const hides = hidden.map((entry) => ({ path: entry.path, args: entry.directory ? ['--tmpfs', entry.path] : ['--ro-bind', '/dev/null', entry.path] }));
  const binds = [['--ro-bind', worktree], ...shown.map((path) => ['--ro-bind', path]), ['--bind', scratch]].map(([flag, path]) => ({ path: path!, args: [flag!, path!, path!] }));
  const made = links.map((link) => ({ path: link.path, args: ['--symlink', link.target, link.path] }));
  // A stable sort: at one depth the hidden paths first, so a path shown again (never one hidden itself) wins.
  const mounts = [...hides, ...binds, ...made].sort((a, b) => depth(a.path) - depth(b.path)).flatMap((mount) => mount.args);
  const readOnly = hidden.filter((entry) => entry.directory).flatMap((entry) => ['--remount-ro', entry.path]);
  return ['--die-with-parent', '--unshare-pid', '--unshare-net', '--new-session', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', PRIVATE_TMP, ...mounts, ...readOnly, '--chdir', options.cwd];
}

// A link made again in a capture's sandbox: at path, pointing at target (a real path).
export interface ShownLink {
  path: string;
  target: string;
}

// Host paths a capture's child runs, as it gets them.
export interface ShownBack {
  // The paths to bind back read-only, each over the hidden folder (or the private /tmp) that holds it.
  shown: string[];
  // The hidden paths inside those, to hide again over them.
  inside: HiddenMount[];
  // The links a hidden folder (or the private /tmp) holds, made again as links to their real paths;
  // those real paths are shown or hidden as any other path is.
  links?: ShownLink[];
}

// Whether a hidden folder or the private /tmp holds path: the child sees it only bound back.
function heldBack(path: string, hidden: readonly HiddenMount[], privateTmp: string): boolean {
  return within(path, privateTmp) || hidden.some((entry) => entry.directory && within(path, entry.path));
}

// Of real paths a capture's child runs, those a hidden folder or the private /tmp holds (heldBack),
// with the hidden paths inside them (paths: the hidden paths as given; hiddenMounts keeps those
// inside a path a hidden folder holds), each once; the read-only root shows the others already, the
// hidden paths in them hidden as everywhere.
async function shownBack(reals: readonly string[], paths: readonly string[], hidden: readonly HiddenMount[], privateTmp: string): Promise<ShownBack> {
  const shown = reals.filter((path) => heldBack(path, hidden, privateTmp));
  const inside: HiddenMount[] = [];
  for (const path of shown) {
    for (const entry of await hiddenMounts(paths, path)) {
      if (entry.path !== path && within(entry.path, path) && !inside.some((each) => each.path === entry.path)) {
        inside.push(entry);
      }
    }
  }
  return { shown, inside };
}

// The real paths of the hidden paths as given (none for a path that is gone).
async function realPaths(paths: readonly string[]): Promise<string[]> {
  return (await Promise.all(paths.map((path) => realpath(path).catch(() => undefined)))).filter((path) => path !== undefined);
}

// The files of a Chrome or Chromium build beside its executable (Chrome for Testing, the Google
// Chrome package, a Chromium build): its programs, libraries and resources. Nothing else of the
// executable's folder is shown when a hidden folder holds it.
const BROWSER_FILES = new RegExp('^(?:chrome|chromium|chrome-wrapper|chrome_crashpad_handler|chrome-sandbox|chrome_sandbox|chrome-headless-shell|headless_shell'
  + '|google-chrome|nacl_helper|nacl_helper_bootstrap|nacl_irt_x86_64\\.nexe|icudtl\\.dat|v8_context_snapshot\\.bin|snapshot_blob\\.bin|vk_swiftshader_icd\\.json'
  + '|[A-Za-z0-9_-]+\\.pak|lib[A-Za-z0-9_+-]+\\.so(?:\\.[0-9]+)*)$', 'u');
// The browser's resource folders beside its executable: never shown whole, only their files of the
// kinds the browser loads from there (RESOURCE_FILES), and WidevineCdm's manifest.
const RESOURCE_DIRS = new Set(['locales', 'MEIPreload', 'PrivacySandboxAttestationsPreloaded', 'WidevineCdm', 'swiftshader']);
const RESOURCE_FILES = /\.(?:pak|dat|bin|so)$/u;

// The regular files of a folder (never a link or a folder) whose names pass keep, by path, sorted;
// none when the folder cannot be read.
async function regularFiles(folder: string, keep: (name: string) => boolean): Promise<string[]> {
  const files: string[] = [];
  for (const name of (await readdir(folder).catch(() => [] as string[])).sort()) {
    const found = keep(name) ? await lstat(join(folder, name)).catch(() => undefined) : undefined;
    if (found !== undefined && found.isFile()) {
      files.push(join(folder, name));
    }
  }
  return files;
}

// The browser (its real path's folder) as a capture's worker gets it: nothing to bind when neither a
// hidden folder nor the private /tmp holds the folder (the read-only root shows it already); else
// only the browser's own files bound back, one by one, over the folder that hides them: of the
// folder, its executable and BROWSER_FILES; of each of its RESOURCE_DIRS (listed now, never bound
// whole), the RESOURCE_FILES and WidevineCdm's manifest.json; each a regular file, never a link (a
// link would show its target) or another folder; none that a denial inside the folder covers. Every
// other entry stays hidden. Throws dashboard_screenshots_missing when the browser or its
// folder is itself a hidden path, or the folder is /tmp itself (privateTmp): running it would show
// what the job may not read.
export async function browserMount(chrome: string, paths: readonly string[], hidden: readonly HiddenMount[], privateTmp = PRIVATE_TMP): Promise<ShownBack> {
  const real = await realpath(chrome);
  const folder = dirname(real);
  const reals = await realPaths(paths);
  if (reals.includes(folder) || reals.includes(real) || folder === privateTmp) {
    throw new FactoryError(DASHBOARD_SCREENSHOTS_MISSING, 'the browser\'s folder is one the job\'s sandbox hides; install Chrome or Chromium elsewhere, or set SF_DASHBOARD_CHROME to one outside the hidden paths.');
  }
  if (!heldBack(folder, hidden, privateTmp)) {
    return { shown: [], inside: [] };
  }
  const own = basename(real);
  const files = await regularFiles(folder, (name) => name === own || BROWSER_FILES.test(name));
  for (const dir of [...RESOURCE_DIRS].sort()) {
    const path = join(folder, dir);
    // A resource folder that is a link or no folder: none of it shown.
    if ((await lstat(path).catch(() => undefined))?.isDirectory() === true) {
      files.push(...await regularFiles(path, (name) => RESOURCE_FILES.test(name) || (dir === 'WidevineCdm' && name === 'manifest.json')));
    }
  }
  // A denial inside the folder (a file, a resource folder) keeps what it names hidden.
  const denied = reals.filter((path) => within(path, folder));
  return shownBack(files.filter((path) => !denied.some((each) => within(path, each))), paths, hidden, privateTmp);
}

// The factory's installation as a capture's children get it (the compiler and the worker run from
// it): Node (execPath), and the package's package.json (its scripts are ES modules by it), dist (the
// worker), node_modules (the TypeScript compiler, the worker's packages) and workflows (the installed
// classic workflow the Workflow page's fixture shows), each by its real path, bound back read-only
// where a hidden folder or the private /tmp holds it, with the hidden paths inside them again over
// them (shownBack). One of those four that is a link in the package's real folder (a worktree's
// node_modules linked to a checkout's) is made again there as a link to its real path where a hidden
// folder or the private /tmp holds it (links): Node looks the worker's packages up beside its real
// dist. Throws dashboard_screenshots_missing when one of them is itself a hidden path: the job's
// denial names it.
export async function installMount(paths: readonly string[], hidden: readonly HiddenMount[], privateTmp = PRIVATE_TMP, execPath = process.execPath, packageRoot = fileURLToPath(PACKAGE_ROOT)): Promise<ShownBack> {
  const root = await realpath(packageRoot).catch(() => packageRoot);
  const entries = ['package.json', 'dist', 'node_modules', 'workflows'].map((name) => join(root, name));
  const installed = await realPaths([execPath, ...entries]);
  const reals = await realPaths(paths);
  if (installed.some((path) => reals.includes(path))) {
    throw new FactoryError(DASHBOARD_SCREENSHOTS_MISSING, 'the factory\'s installation (Node, its dist, node_modules or workflows) is one the job\'s sandbox hides; keep it outside the job\'s path denials.');
  }
  const linked = await Promise.all(entries.map(async (path) => ({ path, target: await realpath(path).catch(() => path) })));
  return { ...(await shownBack(installed, paths, hidden, privateTmp)), links: linked.filter((link) => link.target !== link.path && heldBack(link.path, hidden, privateTmp)) };
}

// The only environment of a capture's child: PATH and LANG as the factory has them (as a test run's,
// src/test-command.ts testEnvironment), and its home and temporary folder in the scratch folder.
// Nothing else of the factory's environment: no SF_* variable, no value of the env file.
export function captureEnvironment(scratch: string, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    PATH: env.PATH || '/usr/local/bin:/usr/bin:/bin', LANG: env.LANG || 'C.UTF-8', HOME: join(scratch, 'home'), TMPDIR: join(scratch, 'tmp'),
    XDG_CONFIG_HOME: join(scratch, 'home', '.config'), XDG_CACHE_HOME: join(scratch, 'home', '.cache'),
  };
}

// The scratch folders of captures, and how old one is when no capture can still use it (a runner
// killed during a capture leaves its folder: the next capture removes it).
export const SCRATCH_PREFIX = 'sf-dashboard-';
const STALE_SCRATCH_MS = 4 * CAPTURE_TIMEOUT_MS;

// Removes the scratch folders in tmp older than STALE_SCRATCH_MS (a folder of its own, by its
// modification time). Never throws.
export async function sweepScratch(tmp: string, nowMs = Date.now()): Promise<void> {
  const names = await readdir(tmp).catch(() => [] as string[]);
  for (const name of names.filter((each) => each.startsWith(SCRATCH_PREFIX))) {
    const path = join(tmp, name);
    const found = await lstat(path).catch(() => undefined);
    if (found !== undefined && found.isDirectory() && nowMs - found.mtimeMs > STALE_SCRATCH_MS) {
      await rm(path, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

// The error of a capture that was aborted (the step was cancelled): no stop follows it.
export class CaptureAborted extends Error {
  constructor() {
    super('The dashboard capture was cancelled.');
    this.name = 'AbortError';
  }
}

// What a capture is given: the job's worktree (the repository, factory/ in it), the iteration's
// eligible changed paths (dashboardEligiblePaths; the change's own fixture selects the pages), the
// paths the job's sandbox hides (pathDenials' denyRead), what cancels it, and where its scratch
// folder goes.
export interface CaptureOptions {
  worktree: string;
  paths: readonly string[];
  hidden: readonly string[];
  signal: AbortSignal;
  env?: NodeJS.ProcessEnv;
  tmp?: string;
  bwrap?: string;
}

