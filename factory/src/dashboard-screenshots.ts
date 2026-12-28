// Select and verify dashboard screenshots for factory/web/DESIGN.md, Process.
// The capture uses the change's fixtures in an offline sandbox. Restore only the required
// installation and browser paths where the sandbox would hide them.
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
import { RESULTS_PAGE } from './dashboard-fixture-archive.js';
import { FIXTURE_WORKSPACE, type PageReadiness, PAGES, SHARED, THEMES, WEB_PAGES } from './dashboard-fixtures.js';
import type { FixtureMapping } from './dashboard-capture.js';
import { screenshotsApply } from './workspace-engine.js';

// Alias of mr_failed in stops.ts.
export const DASHBOARD_SCREENSHOTS_MISSING = 'dashboard_screenshots_missing';

export { PAGE_TIMEOUT_MS, type PageReadiness, PAGES, type Readiness, THEMES, type Theme } from './dashboard-fixtures.js';
export { screenshotsApply } from './workspace-engine.js';

export const INSTALLED_MAPPING: FixtureMapping = { WEB_PAGES, SHARED, PAGES };

// Use this mapping when a fixture exports neither WEB_PAGES nor SHARED or a result has no labels.
// A script left out here shows the shared pages. There Goals is a page of its own, between the pages of
// Workflow and Digest, on which the order of the labels depends. Home was a page right after the Board,
// with cards of its own, the Board had no picture of a search, and there was no list of workflows, no
// page of one of them, no step of a job that Codex reads, none before Implement, also not in the
// comparison, no job at the saved answer of a step after Implement, and no page of an archived run's results.
const LEGACY_SHARED: readonly string[] = SHARED.flatMap((hash) => (hash === '#stats' ? ['#goals', hash] : [hash]));
const LEGACY_HOME: readonly string[] = ['board-cards.ts', 'home.ts', 'stop-words.ts', 'job-own-steps.ts'];
const hasNoOlderPage = (hash: string): boolean => ['#board?q=garden', RESULTS_PAGE, `#${FIXTURE_WORKSPACE}/SF-43`, '#workflow/software-factory:change_wording', '#workflow/software-factory:read_task', '#workflow/software-factory:read_task?view=compare'].includes(hash) || hash.startsWith('#workflows?');
const LEGACY_WEB_PAGES: Readonly<Record<string, readonly string[]>> = {
  ...Object.fromEntries(Object.entries(WEB_PAGES).filter(([name]) => !['settings.ts', 'planning-source.ts', 'stats-page.ts', 'workflows.ts', 'workflow-default.ts', 'workflow-file.ts', 'workflow-file-editor.ts', 'workflow-file-start.ts', 'archived-results.ts'].includes(name))
    .map(([name, hashes]) => [name, [...hashes.filter((hash) => !hasNoOlderPage(hash)), ...(LEGACY_HOME.includes(name) ? ['#home'] : [])]])),
  'setup.ts': ['#new-ticket'], 'skills.ts': ['#skills'], 'worklog.ts': ['#worklog'], 'digest-brief.ts': ['#digest'],
  'goals.ts': ['#goals'], 'routing.ts': LEGACY_SHARED,
};
const LEGACY_READY: Readonly<Record<string, PageReadiness>> = {
  '#home': { selector: `#home .card[data-open="${FIXTURE_WORKSPACE}/SF-1"]` },
  '#skills': { selector: '[data-sk-open="fixture-skill"]' },
  '#goals': [{ selector: '.gl-tiles .st-tile', text: 'last week 2' }, { selector: '[data-gl^="week-"]', min: 2 }],
  '#stats': { selector: '#stats .st-tiles .st-tile-value' },
};
const legacyHashes = (hash: string): string[] => (hash === '#settings' ? ['#skills'] : hash === '#digest' ? ['#goals', hash]
  : hash === '#board' ? [hash, '#home'] : hash === '#workflows' || hasNoOlderPage(hash) ? [] : [hash]);
export const LEGACY_MAPPING: FixtureMapping = {
  WEB_PAGES: LEGACY_WEB_PAGES, SHARED: LEGACY_SHARED,
  PAGES: new Map([...PAGES].flatMap(([page, ready]) => legacyHashes(page).map((hash): [string, PageReadiness] => [hash, LEGACY_READY[hash] ?? ready]))),
};
const WEB_DIR = 'factory/web/';
const STATIC_DIR = 'factory/static/';

// Paths are relative to the repository. Include both sides of a rename.
export function changedPathsOf(meta: Pick<IterationMeta, 'files' | 'changed_files'>): string[] {
  if (meta.files !== undefined) {
    return meta.files.flatMap((change) => (change.from !== undefined ? [change.path, change.from] : [change.path]));
  }
  return meta.changed_files.map((change) => change.path);
}

const isDashboardPath = (path: string): boolean => path.startsWith(WEB_DIR) || path.startsWith(STATIC_DIR);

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

// Labels stored in results use the form "#board [light]".
export function dashboardLabels(hashes: readonly string[]): string[] {
  return hashes.flatMap((hash) => THEMES.map((theme) => `${hash} [${theme}]`));
}

// An unreadable iteration meta.json rejects the read.
export async function dashboardEligiblePaths(jobs: JobStore, job: Pick<Job, 'workspace' | 'ticket' | 'iteration'>, workspace: Pick<Workspace, 'name' | 'product'>): Promise<string[]> {
  if (!screenshotsApply(workspace) || job.iteration < 1) {
    return [];
  }
  return changedPathsOf(await jobs.readMeta(job.workspace, job.ticket, job.iteration)).filter(isDashboardPath);
}

const RESULT_NAME = /^dashboard-screenshots-([1-9][0-9]*)\.result-(\d{8}T\d{9}Z-[0-9a-f]{8})\.json$/u;

export interface VerifiedCapture {
  result: ReviewResult;
  shots: DashboardShot[];
}

// Use evidenceBytes to reject links in screenshot paths. Check each file for the PNG signature.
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

// Recover labels for results without dashboard_expected_labels using LEGACY_MAPPING.
async function legacyLabels(jobs: JobStore, job: Pick<Job, 'workspace' | 'ticket' | 'iteration'>): Promise<string[] | undefined> {
  try {
    return dashboardLabels(dashboardHashes(changedPathsOf(await jobs.readMeta(job.workspace, job.ticket, job.iteration)), LEGACY_MAPPING));
  } catch { // Unreadable metadata or invalid page mapping. No labels to verify.
    return undefined;
  }
}

// Pick the newest attempt ID before reading, or use the requested attempt alone.
// Return undefined for an unreadable or incomplete capture to avoid showing older screenshots.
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

// An unreadable iteration meta.json rejects the readiness check.
export async function screenshotsReady(jobs: JobStore, job: Pick<Job, 'workspace' | 'ticket' | 'iteration'>, workspace: Pick<Workspace, 'name' | 'product'>): Promise<{ eligible: boolean; capture: VerifiedCapture | undefined }> {
  const eligible = (await dashboardEligiblePaths(jobs, job, workspace)).length > 0;
  return { eligible, capture: eligible ? await verifiedScreenshots(jobs, job) : undefined };
}

// Compare attempt start times at millisecond precision.
export function publishedSince(capture: VerifiedCapture | undefined, since: string): boolean {
  return capture !== undefined && capture.result.attempt.slice(0, 19) >= since.replace(/[-:.]/g, '').slice(0, 19);
}

// An unreadable iteration meta.json makes the capture ineligible for reuse.
export async function capturedSince(jobs: JobStore, job: Pick<Job, 'workspace' | 'ticket' | 'iteration'>, workspace: Pick<Workspace, 'name' | 'product'>, since: string): Promise<boolean> {
  const ready = await screenshotsReady(jobs, job, workspace).catch(() => undefined);
  return ready !== undefined && ready.eligible && publishedSince(ready.capture, since);
}

export function missingMessage(iteration: number, reason: string): string {
  return `The dashboard screenshots of iteration ${iteration} are missing: ${reason} Retry captures them again; Chrome or Chromium is found at SF_DASHBOARD_CHROME or in /usr/bin.`.slice(0, 1000);
}

// CAPTURE_TIMEOUT_MS includes compilation and both themes.
export const COMPILE_TIMEOUT_MS = 45_000;
export const CAPTURE_TIMEOUT_MS = 180_000;
export const CHROME_CANDIDATES = ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium'] as const;
const PRIVATE_TMP = '/tmp';

async function executable(path: string): Promise<boolean> {
  if (!isAbsolute(path)) {
    return false;
  }
  try {
    await access(path, constants.X_OK);
    return (await stat(path)).isFile();
  } catch { // Missing or inaccessible. Skip this executable.
    return false;
  }
}

// An invalid SF_DASHBOARD_CHROME refuses the capture even if a fallback is installed.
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

// Mount shallower paths first so a bind can restore needed files and deeper denials can hide
// files inside it. Remount hidden directories read-only after making mount points and links.
// The remount leaves nested binds in place.
export function captureSandboxArgs(options: { worktree: string; scratch: string; hidden: readonly HiddenMount[]; cwd: string; shown?: readonly string[]; links?: readonly ShownLink[] }): string[] {
  const { worktree, scratch, hidden, shown = [], links = [] } = options;
  const depth = (path: string): number => path.split(sep).length;
  const hides = hidden.map((entry) => ({ path: entry.path, args: entry.directory ? ['--tmpfs', entry.path] : ['--ro-bind', '/dev/null', entry.path] }));
  const binds = [['--ro-bind', worktree], ...shown.map((path) => ['--ro-bind', path]), ['--bind', scratch]].map(([flag, path]) => ({ path: path!, args: [flag!, path!, path!] }));
  const made = links.map((link) => ({ path: link.path, args: ['--symlink', link.target, link.path] }));
  // The stable sort keeps hides before binds at the same depth.
  const mounts = [...hides, ...binds, ...made].sort((a, b) => depth(a.path) - depth(b.path)).flatMap((mount) => mount.args);
  const readOnly = hidden.filter((entry) => entry.directory).flatMap((entry) => ['--remount-ro', entry.path]);
  return ['--die-with-parent', '--unshare-pid', '--unshare-net', '--new-session', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', PRIVATE_TMP, ...mounts, ...readOnly, '--chdir', options.cwd];
}

export interface ShownLink {
  path: string;
  target: string;
}

export interface ShownBack {
  // Paths to bind back read-only.
  shown: string[];
  // Denials to restore inside those binds.
  inside: HiddenMount[];
  // Symlinks to recreate at their original paths.
  links?: ShownLink[];
}

function heldBack(path: string, hidden: readonly HiddenMount[], privateTmp: string): boolean {
  return within(path, privateTmp) || hidden.some((entry) => entry.directory && within(path, entry.path));
}

// Reapply denials inside restored paths. The original hiddenMounts pass can omit them
// because an outer mount hides them.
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

async function realPaths(paths: readonly string[]): Promise<string[]> {
  return (await Promise.all(paths.map((path) => realpath(path).catch(() => undefined)))).filter((path) => path !== undefined);
}

// Allowlist for restoring individual files from an otherwise hidden browser installation.
const BROWSER_FILES = new RegExp('^(?:chrome|chromium|chrome-wrapper|chrome_crashpad_handler|chrome-sandbox|chrome_sandbox|chrome-headless-shell|headless_shell'
  + '|google-chrome|nacl_helper|nacl_helper_bootstrap|nacl_irt_x86_64\\.nexe|icudtl\\.dat|v8_context_snapshot\\.bin|snapshot_blob\\.bin|vk_swiftshader_icd\\.json'
  + '|[A-Za-z0-9_-]+\\.pak|lib[A-Za-z0-9_+-]+\\.so(?:\\.[0-9]+)*)$', 'u');
// Restore individual resource files to keep other files in these directories hidden.
const RESOURCE_DIRS = new Set(['locales', 'MEIPreload', 'PrivacySandboxAttestationsPreloaded', 'WidevineCdm', 'swiftshader']);
const RESOURCE_FILES = /\.(?:pak|dat|bin|so)$/u;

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

// Restore only allowed regular files. Binding a symlink could expose its target.
// Honor denials inside the browser folder.
export async function browserMount(chrome: string, paths: readonly string[], hidden: readonly HiddenMount[], privateTmp = PRIVATE_TMP): Promise<ShownBack> {
  const real = await realpath(chrome);
  const folder = dirname(real);
  const reals = await realPaths(paths);
  // Refuse the browser at an explicitly hidden path or directly in the sandbox's private /tmp.
  // Restoring it there could expose files the sandbox must hide.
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
    if ((await lstat(path).catch(() => undefined))?.isDirectory() === true) {
      files.push(...await regularFiles(path, (name) => RESOURCE_FILES.test(name) || (dir === 'WidevineCdm' && name === 'manifest.json')));
    }
  }
  const denied = reals.filter((path) => within(path, folder));
  return shownBack(files.filter((path) => !denied.some((each) => within(path, each))), paths, hidden, privateTmp);
}

// Keep package.json for ESM and workflows for the fixture. Restore installation symlinks
// so Node can resolve packages beside dist. Refuse an installation entry named by a denial.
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

// Pass only PATH and LANG from the host. Keep home and temporary files in scratch.
export function captureEnvironment(scratch: string, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    PATH: env.PATH || '/usr/local/bin:/usr/bin:/bin', LANG: env.LANG || 'C.UTF-8', HOME: join(scratch, 'home'), TMPDIR: join(scratch, 'tmp'),
    XDG_CONFIG_HOME: join(scratch, 'home', '.config'), XDG_CACHE_HOME: join(scratch, 'home', '.cache'),
  };
}

// A killed capture can leave scratch behind. Wait past the capture deadline before cleanup.
export const SCRATCH_PREFIX = 'sf-dashboard-';
const STALE_SCRATCH_MS = 4 * CAPTURE_TIMEOUT_MS;

// Scratch cleanup never rejects on filesystem errors, including failed removals.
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

// Cancellation ends the capture without publishing a stop.
export class CaptureAborted extends Error {
  constructor() {
    super('The dashboard capture was cancelled.');
    this.name = 'AbortError';
  }
}

// The worktree is the repository root. hidden contains the job's read denials.
export interface CaptureOptions {
  worktree: string;
  paths: readonly string[];
  hidden: readonly string[];
  signal: AbortSignal;
  env?: NodeJS.ProcessEnv;
  tmp?: string;
  bwrap?: string;
}

