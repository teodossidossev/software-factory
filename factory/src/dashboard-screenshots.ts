// The dashboard screenshots a dashboard change carries before it is ready (factory/web/DESIGN.md,
// Process): which pages a change of the factory's own workspace shows (dashboardHashes, from the
// reviewed iteration's files), their capture in both themes, offline, on fixture data (the fixture
// replies of src/dashboard-fixtures.ts, served and drawn by src/dashboard-capture.ts), and the check
// that the iteration's published capture is complete and readable (verifiedScreenshots).
//
// The capture runs on the host in two sandboxed steps, each in bubblewrap with the job's path
// denials hidden, the whole file system read-only (the worktree too), /run hidden, a private /tmp,
// a network namespace of its own (loopback only), a clean environment and one private scratch
// folder writable: the worktree's tsconfig.web.json compiled with the installed TypeScript into the
// scratch folder (as scripts/build.mjs compiles it), then this module run again as the worker
// (--fixture-server), which serves the compiled scripts, the worktree's static files and the fixture
// replies on 127.0.0.1 and drives Chrome in the same namespace. Both run from the factory's
// installation; where the denials hide it, or the browser, only Node, the package's package.json,
// dist, node_modules and workflows (a linked one made again as a link), and the browser's own files
// (one by one) are shown again, read-only. The worker gets the pages on its
// stdin and answers one JSON line on its stdout: the screenshots, or why there are none. Nothing of
// the factory's state, credentials or providers is reachable inside. Every child is killed and the
// scratch folder removed however the capture ends.
import { type ChildProcess, spawn } from 'node:child_process';
import { constants, realpathSync } from 'node:fs';
import { access, lstat, mkdir, mkdtemp, readdir, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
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
import { FIXTURE_WORKSPACE, PAGES, THEMES } from './dashboard-fixtures.js';
import { FACTORY_WORKSPACE } from './workspace-engine.js';

// The stop of a capture that did not give every screenshot (an alias of mr_failed, src/stops.ts).
export const DASHBOARD_SCREENSHOTS_MISSING = 'dashboard_screenshots_missing';
// The fixture's ready job's Stream (J).
const J = `#${FIXTURE_WORKSPACE}/SF-1`;

export { PAGE_TIMEOUT_MS, type PageReadiness, PAGES, type Readiness, THEMES, type Theme } from './dashboard-fixtures.js';

// The pages a file of factory/web/ shows, by its name; any other file there, and every file of
// factory/static/, is shared: SHARED.
const SHARED = ['#board', '#workflow', '#goals', '#stats', J, `${J}/changes`, `${J}/mr`];
const WEB_PAGES: Readonly<Record<string, readonly string[]>> = {
  'board.ts': ['#board'], 'coordinator.ts': ['#board'], 'home.ts': ['#board', '#home'],
  'workflow-view.ts': ['#workflow'], 'workflow-graph.ts': ['#workflow'], 'workflow-planning.ts': ['#workflow'], 'workflow-editor.ts': ['#workflow'],
  'goals.ts': ['#goals'],
  'reports.ts': ['#digest', '#stats'], 'digest-brief.ts': ['#digest'],
  'review-page.ts': ['#merge-requests'],
  'skills.ts': ['#skills'],
  'worklog.ts': ['#worklog'], 'worklog-day.ts': ['#worklog'],
  'ticket-page.ts': [`#${FIXTURE_WORKSPACE}/SF-4/ticket`], 'planner.ts': [`#${FIXTURE_WORKSPACE}/SF-4/ticket`],
  'composer.ts': [J], 'last-review.ts': [J], 'stop-words.ts': [J],
  'review-results.ts': [J, `${J}/mr`], 'job-page.ts': [J, `${J}/mr`, `${J}/changes`], 'job-screens.ts': [J, `${J}/mr`, `${J}/changes`],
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

// The pages a set of changed paths shows, each once, in the order of PAGES; none when no path is in
// factory/web/ or factory/static/.
export function dashboardHashes(paths: readonly string[]): string[] {
  const chosen = new Set<string>();
  for (const path of paths) {
    if (path.startsWith(STATIC_DIR)) {
      SHARED.forEach((hash) => chosen.add(hash));
    } else if (path.startsWith(WEB_DIR)) {
      const name = path.slice(WEB_DIR.length);
      (Object.hasOwn(WEB_PAGES, name) ? WEB_PAGES[name]! : SHARED).forEach((hash) => chosen.add(hash));
    }
  }
  return [...PAGES.keys()].filter((hash) => chosen.has(hash));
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

// The pages the job's iteration must carry screenshots of (dashboardHashes of its meta.json's
// paths); none for a workspace they do not apply to. Throws when the meta cannot be read.
export async function dashboardSelection(jobs: JobStore, job: Pick<Job, 'workspace' | 'ticket' | 'iteration'>, workspace: Pick<Workspace, 'name' | 'product'>): Promise<string[]> {
  if (!screenshotsApply(workspace) || job.iteration < 1) {
    return [];
  }
  return dashboardHashes(changedPathsOf(await jobs.readMeta(job.workspace, job.ticket, job.iteration)));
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

// The newest capture published for the job's iteration (each capture of a preparation is newer
// than every earlier one: the one the preparation selected, and its workflow attempt bound), or the
// one of attempt when given, when it is complete for labels (completeCapture); undefined otherwise.
// An older capture never stands in for a newer one that is not complete or no longer readable.
// Never throws.
export async function verifiedScreenshots(jobs: JobStore, job: Pick<Job, 'workspace' | 'ticket' | 'iteration'>, labels: readonly string[], attempt?: string): Promise<VerifiedCapture | undefined> {
  if (labels.length === 0 || job.iteration < 1) {
    return undefined;
  }
  const names = await readdir(jobs.dir(job.workspace, job.ticket)).catch(() => [] as string[]);
  const newest = names.flatMap((name) => {
    const match = RESULT_NAME.exec(name);
    return match !== null && Number(match[1]) === job.iteration && (attempt === undefined || match[2] === attempt) ? [match[2]!] : [];
  }).sort().at(-1);
  return newest === undefined ? undefined : completeCapture(jobs, job, await readCommandAttempt(jobs, job, DASHBOARD_STEP, job.iteration, newest), labels);
}

// Whether the job's iteration is ready as far as screenshots go: nothing to capture, or a complete
// published capture (verifiedScreenshots). The pages, read from the iteration (dashboardSelection).
export async function screenshotsReady(jobs: JobStore, job: Pick<Job, 'workspace' | 'ticket' | 'iteration'>, workspace: Pick<Workspace, 'name' | 'product'>): Promise<{ hashes: string[]; capture: VerifiedCapture | undefined }> {
  const hashes = await dashboardSelection(jobs, job, workspace);
  return { hashes, capture: hashes.length === 0 ? undefined : await verifiedScreenshots(jobs, job, dashboardLabels(hashes)) };
}

// Whether a capture was published at or after since (an ISO time: a workflow attempt's start), by
// its attempt id's start, to the millisecond, as the workflow binds a result.
export function publishedSince(capture: VerifiedCapture | undefined, since: string): boolean {
  return capture !== undefined && capture.result.attempt.slice(0, 19) >= since.replace(/[-:.]/g, '').slice(0, 19);
}

// Whether the job's iteration has a complete capture published at or after since (publishedSince),
// for a workflow attempt of the capture, begun only for a selection of pages; none when its files
// cannot be read.
export async function capturedSince(jobs: JobStore, job: Pick<Job, 'workspace' | 'ticket' | 'iteration'>, since: string): Promise<boolean> {
  const hashes = await dashboardSelection(jobs, job, { name: job.workspace }).catch(() => [] as string[]);
  return hashes.length > 0 && publishedSince(await verifiedScreenshots(jobs, job, dashboardLabels(hashes)), since);
}

// The words of a stop for a capture that is missing: its reason, then what Retry does.
export function missingMessage(iteration: number, reason: string): string {
  return `The dashboard screenshots of iteration ${iteration} are missing: ${reason} Retry captures them again; Chrome or Chromium is found at SF_DASHBOARD_CHROME or in /usr/bin.`.slice(0, 1000);
}

// ---------- The capture on the host ----------

// The limits: compiling the dashboard's scripts, all of it (each page in each theme: PAGE_TIMEOUT_MS).
export const COMPILE_TIMEOUT_MS = 45_000;
export const CAPTURE_TIMEOUT_MS = 180_000;
// The browsers tried, in order, when SF_DASHBOARD_CHROME is not set.
export const CHROME_CANDIDATES = ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium'] as const;
// The most of the worker's answer read: every screenshot in base64, with room for the rest.
const MAX_ANSWER_BYTES = 12 * 1024 * 1024;
// The most of a child's error output kept, for its last line.
const MAX_STDERR_BYTES = 16 * 1024;
// The runtime directories hidden whatever the path denials say (their sockets reach past any mount).
const RUNTIME_DIRS = ['/run'];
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

// How a child ended: its exit, its stdout (bounded), the last of its stderr, and whether its time ran
// out, it was aborted or its answer was too long.
interface Ended {
  code: number | null;
  stdout: Buffer;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  overflow: boolean;
}

// Runs one child in bwrap (detached: its process group is killed whole) until it ends, its time
// runs out (timeoutMs), the signal aborts it or its stdout passes MAX_ANSWER_BYTES; input goes to its
// stdin. Never throws for the child's own failure: a spawn error ends it with code null.
function runChild(bwrap: string, args: readonly string[], env: NodeJS.ProcessEnv, input: string, timeoutMs: number, signal: AbortSignal): Promise<Ended> {
  return new Promise((resolve) => {
    const ended: Ended = { code: null, stdout: Buffer.alloc(0), stderr: '', timedOut: false, aborted: false, overflow: false };
    const out: Buffer[] = [];
    let size = 0;
    let child: ChildProcess;
    try {
      child = spawn(bwrap, args, { env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    } catch (error) {
      resolve({ ...ended, stderr: (error as Error).message });
      return;
    }
    const kill = (): void => {
      if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch { // the group is gone already
        }
      }
    };
    const timer = setTimeout(() => {
      ended.timedOut = true;
      kill();
    }, Math.max(0, timeoutMs));
    const onAbort = (): void => {
      ended.aborted = true;
      kill();
    };
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
    }
    process.once('exit', kill);
    child.stdout!.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_ANSWER_BYTES) {
        ended.overflow = true;
        kill();
        return;
      }
      out.push(chunk);
    });
    child.stderr!.on('data', (chunk: Buffer) => {
      ended.stderr = (ended.stderr + chunk.toString('utf8')).slice(-MAX_STDERR_BYTES);
    });
    child.stdin!.on('error', () => undefined);
    child.stdin!.end(input);
    const done = (code: number | null): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      process.off('exit', kill);
      kill();
      resolve({ ...ended, code, stdout: Buffer.concat(out) });
    };
    child.once('error', (error) => {
      ended.stderr = error.message;
      done(null);
    });
    child.once('close', (code) => done(code));
  });
}

// The last non-empty line of a child's error output, on one line, at most 300 characters.
function lastLine(text: string): string {
  return (text.split('\n').map((line) => line.trim()).filter((line) => line !== '').at(-1) ?? '').slice(0, 300);
}

// The scratch folders of captures, and how old one is when no capture can still use it (a runner
// killed during a capture leaves its folder: the next capture removes it).
const SCRATCH_PREFIX = 'sf-dashboard-';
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

// What a capture is given: the job's worktree (the repository, factory/ in it), the pages, the paths
// the job's sandbox hides (pathDenials' denyRead), what cancels it, and where its scratch folder goes.
export interface CaptureOptions {
  worktree: string;
  hashes: readonly string[];
  hidden: readonly string[];
  signal: AbortSignal;
  env?: NodeJS.ProcessEnv;
  tmp?: string;
  bwrap?: string;
}

// The capture (the file's header): the browser found, the scratch folder made, the worktree's
// dashboard scripts compiled, then the worker run; its screenshots, in the order of their labels.
// Throws CaptureAborted on the signal, and dashboard_screenshots_missing with the reason otherwise.
export async function captureDashboard(options: CaptureOptions): Promise<DashboardShot[]> {
  const started = Date.now();
  const left = (): number => CAPTURE_TIMEOUT_MS - (Date.now() - started);
  const fail = (reason: string): FactoryError => new FactoryError(DASHBOARD_SCREENSHOTS_MISSING, reason);
  const unknown = options.hashes.find((hash) => !PAGES.has(hash));
  if (options.hashes.length === 0 || unknown !== undefined) {
    throw fail(unknown === undefined ? 'no page to capture.' : `the page ${unknown} is not one the capture knows.`);
  }
  const chrome = await chromePath(options.env);
  const worktree = realpathSync(options.worktree);
  const tmp = options.tmp ?? tmpdir();
  await sweepScratch(tmp);
  const scratch = realpathSync(await mkdtemp(join(tmp, SCRATCH_PREFIX)));
  try {
    await Promise.all(['home', 'tmp', 'web'].map((name) => mkdir(join(scratch, name), { recursive: true, mode: 0o700 })));
    const paths = [...RUNTIME_DIRS, ...options.hidden];
    const hidden = await hiddenMounts(paths, worktree);
    const env = captureEnvironment(scratch);
    const bwrap = options.bwrap ?? 'bwrap';
    const factory = join(worktree, 'factory');
    // The compiler and the worker by their real paths: the installation is bound back by those (installMount).
    const tsc = realpathSync(fileURLToPath(new URL('node_modules/typescript/bin/tsc', PACKAGE_ROOT)));
    const node = realpathSync(process.execPath);
    const install = await installMount(paths, hidden);
    const withInstall = [...hidden, ...install.inside.filter((entry) => !hidden.some((each) => each.path === entry.path))];
    const compiled = await runChild(bwrap, [...captureSandboxArgs({ worktree, scratch, hidden: withInstall, cwd: factory, shown: install.shown, links: install.links }), '--', node, tsc, '-p', join(factory, 'tsconfig.web.json'), '--outDir', join(scratch, 'web')],
      env, '', Math.min(COMPILE_TIMEOUT_MS, left()), options.signal);
    if (compiled.aborted) {
      throw new CaptureAborted();
    }
    if (compiled.code !== 0) {
      const why = compiled.timedOut ? `took longer than ${COMPILE_TIMEOUT_MS / 1000} s` : `failed (${lastLine(compiled.stdout.toString('utf8')) || lastLine(compiled.stderr) || `exit ${compiled.code}`})`;
      throw fail(`compiling the dashboard's scripts ${why}.`);
    }
    const worker = realpathSync(fileURLToPath(import.meta.url));
    const browser = await browserMount(chrome, paths, hidden);
    const withBrowser = [...withInstall, ...browser.inside.filter((entry) => !withInstall.some((each) => each.path === entry.path))];
    const shown = [...install.shown, ...browser.shown.filter((path) => !install.shown.includes(path))];
    const ran = await runChild(bwrap, [...captureSandboxArgs({ worktree, scratch, hidden: withBrowser, cwd: scratch, shown, links: install.links }), '--', node, worker, '--fixture-server', '--root', join(scratch, 'web'), '--static', join(factory, 'static'), '--chrome', realpathSync(chrome)],
      env, JSON.stringify({ hashes: options.hashes }), left(), options.signal);
    if (ran.aborted) {
      throw new CaptureAborted();
    }
    if (ran.timedOut || ran.overflow) {
      throw fail(ran.timedOut ? `the capture took longer than ${CAPTURE_TIMEOUT_MS / 1000} s.` : 'the capture answered more than the screenshots can hold.');
    }
    return workerShots(ran, options.hashes);
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch((error: unknown) => console.error(error));
  }
}

// The worker's answer read: its screenshots, one per expected label in order, each a PNG; or the
// worker's own reason, or why its answer cannot be used.
function workerShots(ran: Ended, hashes: readonly string[]): DashboardShot[] {
  const fail = (reason: string): FactoryError => new FactoryError(DASHBOARD_SCREENSHOTS_MISSING, reason);
  let answer: unknown;
  try {
    answer = JSON.parse(ran.stdout.toString('utf8'));
  } catch { // no JSON: the worker died before it answered; its error output says why
    throw fail(`the capture ended without an answer (${lastLine(ran.stderr) || `exit ${ran.code}`}).`);
  }
  const record = answer as { error?: unknown; shots?: unknown } | null;
  if (record !== null && typeof record === 'object' && typeof record.error === 'string') {
    throw fail(record.error.slice(0, 500));
  }
  const labels = dashboardLabels(hashes);
  const shots = record !== null && typeof record === 'object' && Array.isArray(record.shots) ? record.shots as unknown[] : undefined;
  if (ran.code !== 0 || shots === undefined || shots.length !== labels.length) {
    throw fail(`the capture gave ${shots?.length ?? 0} of ${labels.length} screenshots (exit ${ran.code}).`);
  }
  return shots.map((shot, index) => {
    const entry = shot as { label?: unknown; png?: unknown } | null;
    if (entry === null || typeof entry !== 'object' || entry.label !== labels[index] || typeof entry.png !== 'string') {
      throw fail(`the capture's screenshot ${index + 1} is not ${labels[index]}.`);
    }
    return { label: labels[index]!, png: Buffer.from(entry.png, 'base64') };
  });
}

// ---------- The worker ----------

// Run as `node dashboard-screenshots.js --fixture-server --root <compiled scripts> --static <static
// files> --chrome <browser>` (captureDashboard, inside its sandbox): the capture of the pages its
// stdin names, answered on its stdout (src/dashboard-capture.ts).
async function workerMain(argv: readonly string[]): Promise<void> {
  const { runWorker } = await import('./dashboard-capture.js');
  process.exitCode = await runWorker(argv);
}

const entry = process.argv[1];
if (process.argv[2] === '--fixture-server' && entry !== undefined && realpathSync(entry) === fileURLToPath(import.meta.url)) {
  void workerMain(process.argv.slice(3));
}
