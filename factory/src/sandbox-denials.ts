// Filesystem denials for agent sessions. Shell sandboxes use mount paths, while the tool hook
// checks real targets. Deny whole state and worktree roots to cover jobs created after launch.
// The job's own worktree is allowed back when one of those roots contains it.
import type { HookCallback, Options, SandboxSettings } from '@anthropic-ai/claude-agent-sdk';
import { lstatSync, realpathSync, statSync } from 'node:fs';
import { chmod, lstat, mkdir, readdir, readFile, readlink, realpath, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sandboxAllowRead } from './config.js';
import { envFilePaths } from './env-file.js';
import { FactoryError } from './errors.js';
import { gitToplevel, runGit } from './git.js';
import { type ClaudeTmp, claudeTmpOf, socketLocations, TMP_REFUSAL } from './host-tmp.js';
import { configDir, loadRegistry } from './registry.js';
import { waitRefusal } from './shell-wait.js';
import { AGENT_CONFIG, watchedPaths, within } from './test-command.js';

// Allow reads and writes to the job's worktree inside a denied parent. A more specific
// read denial, such as one for a worktree .env file, takes precedence.
export type SandboxDenials = Required<Pick<NonNullable<SandboxSettings['filesystem']>, 'denyRead' | 'denyWrite'>>
  & Pick<NonNullable<SandboxSettings['filesystem']>, 'allowRead' | 'allowWrite'>;

// Keep wrapper-only files in allowRead even when their paths are absent on the host.
export type MountedTmp = ClaudeTmp & { mounted?: readonly string[] };
export interface PathDenials {
  tools: string[];
  sandbox: SandboxDenials;
  claudeTmp: MountedTmp;
  kept: string[];
  hooks: Options['hooks'];
}

export interface DenialScope {
  session: 'job' | 'task_check';
  workspace: string;
  checkout: string;
  worktree?: string | undefined;
  sessionTmp?: string | undefined;
  // The wrapper mounts a read-only skills snapshot.
  wrappedSkills?: boolean | undefined;
  // Exact paths mounted read-only inside the wrapper.
  mounted?: readonly string[] | undefined;
  // The folders of an own step: checked copies that it may read, and the only place it may write to.
  staged?: { files: string; out?: string | undefined } | undefined;
  checkFolder?: string | undefined;
  stateDir: string;
  worktreeRoot: string;
  // Defaults to configDir(env).
  configDir?: string | undefined;
  env?: NodeJS.ProcessEnv;
  // Defaults to this module's directory.
  moduleDir?: string;
  // Defaults to os.tmpdir().
  tmp?: string;
  // Look up system socket paths here. Defaults to /.
  systemRoot?: string;
}

// Deny Git credentials separately because .config/git is kept readable.
export const HOME_CREDENTIALS = ['.ssh', '.codex', '.aws', '.config/gh', '.git-credentials', '.config/git/credentials', '.netrc', '.npmrc', '.claude/.credentials.json'];

export const claudeConfigDir = (env: NodeJS.ProcessEnv, home: string): string => env.CLAUDE_CONFIG_DIR || join(home, '.claude');

// Tunnel profiles hold MCP tokens. Deny the user's actual profile even when smoke runs
// point to a dummy profile.
export function tunnelProfileDirs(env: NodeJS.ProcessEnv, home: string): string[] {
  const standard = join(env.XDG_CONFIG_HOME || join(home, '.config'), 'tunnel-client');
  return [...new Set([env.TUNNEL_CLIENT_PROFILE_DIR || standard, standard, ...(env.SF_SMOKE_TUNNEL_DIR ? [env.SF_SMOKE_TUNNEL_DIR] : [])])];
}

// Deny the planning tools under the name used in the setup instructions.
export const FACTORY_MCP_SERVER = 'software-factory';

// Claude Code uses "//" for paths relative to the filesystem root.
export const absoluteRule = (path: string): string => `/${path.replace(/[\\*?[\]{}()!]/g, '\\$&')}`;

export function taskChecksDir(tmp = tmpdir()): string {
  return join(tmp, `sf-task-checks-${process.getuid?.() ?? 'user'}`);
}

export const TASK_CHECK_DIR_UNSAFE = 'task_check_dir_unsafe';

// Reject symlinks and foreign owners before trusting the shared Task check directory.
export async function prepareTaskChecksDir(dir = taskChecksDir()): Promise<string> {
  try {
    await mkdir(dir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw error;
    }
  }
  const info = await lstat(dir);
  const uid = process.getuid?.();
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new FactoryError(TASK_CHECK_DIR_UNSAFE, `The Task checks' directory ${dir} is not a real directory (${TASK_CHECK_DIR_UNSAFE}).`);
  }
  if (uid !== undefined && info.uid !== uid) {
    throw new FactoryError(TASK_CHECK_DIR_UNSAFE, `The Task checks' directory ${dir} belongs to another user (${TASK_CHECK_DIR_UNSAFE}).`);
  }
  if ((info.mode & 0o777) !== 0o700) {
    await chmod(dir, 0o700);
  }
  return realpath(dir);
}

const realOrUndefined = (path: string): Promise<string | undefined> => realpath(path).catch(() => undefined);

interface Denied {
  spellings: string[];
  directory: boolean;
}

// A dangling link has no mountable target. Omit it here.
async function denied(path: string): Promise<Denied | undefined> {
  const absolute = resolve(path);
  const real = await realOrUndefined(absolute);
  const info = real === undefined ? undefined : await stat(real).catch(() => undefined);
  return real === undefined || info === undefined ? undefined : { spellings: [...new Set([absolute, real])], directory: info.isDirectory() };
}

// The SDK joins --disallowedTools rules with commas. Claude Code splits on commas and
// spaces outside parentheses. Even an escaped closing parenthesis ends that section.
export function cliRuleList(values: readonly string[]): string[] {
  const parsed: string[] = [];
  for (const value of values) {
    let rule = '';
    let inside = false;
    for (const char of value) {
      if (char === '(' || char === ')') {
        inside = char === '(';
        rule += char;
      } else if ((char === ',' || char === ' ') && !inside) {
        if (rule.trim() !== '') {
          parsed.push(rule.trim());
        }
        rule = '';
      } else if (rule !== '' || char.trim() !== '') {
        rule += char;
      }
    }
    if (rule.trim() !== '') {
      parsed.push(rule.trim());
    }
  }
  return parsed;
}

export const PATH_DENIAL_UNREPRESENTABLE = 'path_denial_unrepresentable';

// Refuse the session if Claude Code splits a deny rule or trims part of it.
function rules(entry: Denied, tools: readonly string[]): string[] {
  const made = entry.spellings.flatMap((path) => tools.flatMap((tool) => entry.directory ? [`${tool}(${absoluteRule(path)})`, `${tool}(${absoluteRule(path)}/**)`] : [`${tool}(${absoluteRule(path)})`]));
  for (const rule of made) {
    const read = cliRuleList([rule]);
    if (read.length !== 1 || read[0] !== rule) {
      throw new FactoryError(PATH_DENIAL_UNREPRESENTABLE, `A path to deny cannot be written as a permission rule Claude Code reads whole, so no session starts: ${JSON.stringify(rule)}.`);
    }
  }
  return made;
}

async function entries(dir: string): Promise<string[]> {
  return (await readdir(dir).catch(() => [] as string[])).map((name) => join(dir, name));
}

export async function installDir(moduleDir: string): Promise<string | undefined> {
  const top = await gitToplevel(moduleDir);
  if (top !== undefined) {
    return top;
  }
  for (let dir = resolve(moduleDir); ; dir = dirname(dir)) {
    const name = await readFile(join(dir, 'package.json'), 'utf8').then((text) => (JSON.parse(text) as { name?: unknown }).name, () => undefined);
    if (name === 'software-factory') {
      return dir;
    }
    if (dirname(dir) === dir) {
      return undefined;
    }
  }
}

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));

async function candidates(scope: DenialScope): Promise<{ readWrite: string[]; writeOnly: string[]; readOnly: string[]; holding: string[]; settings: string[] }> {
  const env = scope.env ?? process.env;
  const home = env.HOME || homedir();
  const config = scope.configDir ?? configDir(env);
  const readWrite: string[] = [config, ...envFilePaths(env), join(home, '.config', 'software-factory')];
  // Deny only reads at a root that holds this job's worktree. A write denial on the root
  // would also block writes inside the worktree.
  const holding: string[] = [];
  const own = scope.worktree === undefined ? [] : await spellingsOf(scope.worktree);
  for (const folder of await wholeFolders(scope)) {
    const spellings = await spellingsOf(folder);
    (own.some((path) => spellings.some((dir) => within(path, dir))) ? holding : readWrite).push(folder);
  }
  readWrite.push(...tunnelProfileDirs(env, home));
  readWrite.push(...HOME_CREDENTIALS.map((path) => join(home, path)));
  // Provider login paths can be relocated outside the home directory.
  readWrite.push(join(claudeConfigDir(env, home), '.credentials.json'), env.CODEX_HOME || join(home, '.codex'));
  readWrite.push(...(await socketLocations(env, scope.systemRoot ?? '/')));
  // Backups can contain the same MCP token as the global config.
  readWrite.push(join(claudeConfigDir(env, home), 'backups'));
  if (scope.session !== 'task_check') {
    readWrite.push(taskChecksDir(scope.tmp));
  }
  const ownCheckout = (await realOrUndefined(scope.checkout)) ?? resolve(scope.checkout);
  const { workspaces } = await loadRegistry(config);
  for (const [name, entry] of Object.entries(workspaces)) {
    const real = await realOrUndefined(entry.read_checkout);
    if (name !== scope.workspace && real !== undefined && !within(ownCheckout, real)) {
      readWrite.push(real);
    }
  }
  // If the installation contains the job's checkout, denying writes there would block
  // work on the factory itself.
  const writeOnly: string[] = [];
  const install = await installDir(scope.moduleDir ?? MODULE_DIR);
  const realInstall = install === undefined ? undefined : await realOrUndefined(install);
  if (realInstall !== undefined && !within(ownCheckout, realInstall)) {
    writeOnly.push(realInstall);
  }
  const readOnly = [...(scope.worktree !== undefined ? await envFiles(scope.worktree) : []), ...(await envFiles(scope.checkout))];
  return { readWrite, writeOnly, readOnly, holding, settings: claudeUserSettings(env, home) };
}

async function spellingsOf(path: string): Promise<string[]> {
  return [...new Set([resolve(path), (await realOrUndefined(path)) ?? resolve(path)])];
}

// Compare real paths so a symlinked worktree root outside state gets its own denial.
async function wholeFolders(scope: Pick<DenialScope, 'stateDir' | 'worktreeRoot'>): Promise<string[]> {
  const real = async (path: string): Promise<string> => (await realOrUndefined(path)) ?? resolve(path);
  const inside = within(await real(scope.worktreeRoot), await real(scope.stateDir));
  return inside ? [resolve(scope.stateDir)] : [resolve(scope.stateDir), resolve(scope.worktreeRoot)];
}

export const DENIED_FOLDER_MISSING = 'denied_folder_missing';

// Create missing roots before building denials so the sandbox can hide worktrees made later.
// Refuse to start if a root cannot be resolved.
async function makeWholeFolders(scope: Pick<DenialScope, 'stateDir' | 'worktreeRoot'>): Promise<void> {
  for (const folder of [resolve(scope.stateDir), resolve(scope.worktreeRoot)]) {
    if ((await realOrUndefined(folder)) !== undefined) {
      continue;
    }
    const reason = await mkdir(folder, { recursive: true, mode: 0o700 }).then(() => undefined, (error: unknown) => (error instanceof Error ? error.message : String(error)));
    if ((await realOrUndefined(folder)) === undefined) {
      throw new FactoryError(DENIED_FOLDER_MISSING, `The factory folder ${folder} (the state directory or SF_WORKTREE_ROOT) does not exist and could not be made${reason === undefined ? '' : `: ${reason}`}; the session does not start, as it could not be denied.`);
    }
  }
}

const ENV_EXAMPLES = new Set(['.env.example', '.env.sample', '.env.template']);

const isEnvFile = (name: string): boolean => (name === '.env' || name.startsWith('.env.')) && !ENV_EXAMPLES.has(name);

// Omit Git's exclude options so ignored .env files are included. Fall back to a directory
// walk if Git fails or its output is truncated.
async function envFiles(dir: string): Promise<string[]> {
  const listed = await runGit(dir, ['ls-files', '-z', '--cached', '--others', '--', ':(glob)**/.env', ':(glob)**/.env.*'], 4 * 1024 * 1024, 60_000).catch(() => undefined);
  if (listed === undefined || listed.code !== 0 || listed.truncated) {
    const found = await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => []);
    return found.filter((entry) => entry.isFile() && isEnvFile(entry.name) && !relative(dir, entry.parentPath).split(sep).includes('.git')).map((entry) => join(entry.parentPath, entry.name));
  }
  const names = listed.stdout.toString('utf8').split('\0').filter((name) => name !== '');
  return [...new Set(names)].filter((name) => isEnvFile(basename(name))).map((name) => join(dir, name));
}

// User settings can widen the sandbox, and global config can launch MCP servers outside it.
// The global config may also hold the factory's MCP token.
export function claudeUserSettings(env: NodeJS.ProcessEnv, home: string): string[] {
  const dir = claudeConfigDir(env, home);
  return [join(dir, 'settings.json'), env.CLAUDE_CONFIG_DIR ? join(env.CLAUDE_CONFIG_DIR, '.claude.json') : join(home, '.claude.json')];
}

export const HOME_KEPT = [
  '.gitconfig', '.config/git', '.npm', '.nvm', '.volta', '.local/share/fnm', '.local/share/pnpm', '.yarn', '.bun', '.node-gyp',
  '.cache/node', '.cache/node-gyp', '.cache/pnpm', '.cache/yarn', '.cache/ms-playwright', '.local/bin',
];

// Match Claude Code's project folder naming so the hook can allow the session's own folder.
export function claudeProjectName(path: string): string {
  const name = path.replace(/[^a-zA-Z0-9]/g, '-');
  if (name.length <= 200) {
    return name;
  }
  let hash = 0;
  for (let index = 0; index < path.length; index += 1) {
    hash = ((hash << 5) - hash + path.charCodeAt(index)) | 0;
  }
  return `${name.slice(0, 200)}-${Math.abs(hash).toString(36)}`;
}

const MAX_LINKS = 40;

// Follow dangling links too. A write through one can create its target, so checking the link's
// parent alone would check the wrong directory.
async function realTarget(path: string, followed = 0): Promise<string> {
  const rest: string[] = [];
  let existing = path;
  for (;;) {
    const real = await realOrUndefined(existing);
    if (real !== undefined) {
      return join(real, ...rest);
    }
    const link = await readlink(existing).catch(() => undefined);
    if (link !== undefined) {
      if (followed >= MAX_LINKS) {
        throw new Error(`too many links at ${existing}`);
      }
      return realTarget(join(resolve(dirname(existing), link), ...rest), followed + 1);
    }
    const parent = dirname(existing);
    if (parent === existing) {
      return path;
    }
    rest.unshift(basename(existing));
    existing = parent;
  }
}

// Claude Code sources a shell snapshot before running Bash. Keep snapshots readable.
// Reject SF_SANDBOX_ALLOW_READ paths that open a whole guarded root or overlap a specific denial.
async function keptPaths(scope: DenialScope, home: string, denyRead: readonly string[]): Promise<string[]> {
  const env = scope.env ?? process.env;
  const extra: string[] = [];
  const roots = [...new Set([resolve(home), ...(await guardedRoots(env, home))])];
  for (const entry of sandboxAllowRead(env)) {
    const path = join(home, entry);
    const spellings = [...new Set([path, (await realOrUndefined(path)) ?? path])];
    const root = roots.find((guarded) => spellings.some((spelling) => within(guarded, spelling)));
    if (root !== undefined) {
      throw new FactoryError('invalid_config', `SF_SANDBOX_ALLOW_READ has the entry "${entry}", which is or holds ${root}, whose paths a job reads only through the kept ones; the session does not start.`);
    }
    const hit = denyRead.find((denied) => spellings.some((spelling) => within(denied, spelling) || within(spelling, denied)));
    if (hit !== undefined) {
      throw new FactoryError('invalid_config', `SF_SANDBOX_ALLOW_READ has the entry "${entry}", which covers the denied ${hit}; the session does not start.`);
    }
    extra.push(path);
  }
  const paths = [
    ...[scope.worktree, scope.sessionTmp, scope.checkFolder].filter((path) => path !== undefined), scope.checkout,
    ...HOME_KEPT.map((path) => join(home, path)), join(claudeConfigDir(env, home), 'shell-snapshots'), ...extra,
  ];
  const kept = new Set<string>();
  for (const path of paths) {
    const real = await realOrUndefined(resolve(path));
    if (real !== undefined) {
      kept.add(real);
    }
  }
  return [...kept];
}

async function guardedRoots(env: NodeJS.ProcessEnv, home: string): Promise<string[]> {
  const realHome = (await realOrUndefined(home)) ?? resolve(home);
  const config = await realOrUndefined(claudeConfigDir(env, home));
  return config === undefined || within(config, realHome) ? [realHome] : [realHome, config];
}

// Deny siblings along the paths to kept entries so those paths stay reachable. Keeping a
// guarded root or one of its ancestors leaves that root open here.
async function homeEntries(realHome: string, kept: readonly string[]): Promise<string[]> {
  if (kept.some((path) => within(realHome, path))) {
    return [];
  }
  const onTheWay = new Set<string>([realHome]);
  for (const path of kept.filter((path) => within(path, realHome))) {
    for (let dir = dirname(path); within(dir, realHome); dir = dirname(dir)) {
      onTheWay.add(dir);
      if (dir === realHome) {
        break;
      }
    }
  }
  const denied: string[] = [];
  for (const dir of onTheWay) {
    for (const entry of await entries(dir)) {
      if (onTheWay.has(entry) || kept.includes(entry)) {
        continue;
      }
      const real = (await realOrUndefined(entry)) ?? entry;
      if (!kept.some((path) => within(real, path) || within(path, real))) {
        denied.push(entry);
      }
    }
  }
  return denied;
}

// Filesystem denials include both absolute and real paths. Tool rules also cover missing settings.
export async function pathDenials(scope: DenialScope): Promise<PathDenials> {
  const env = scope.env ?? process.env;
  const home = env.HOME || homedir();
  await makeWholeFolders(scope);
  const { readWrite, writeOnly, readOnly, holding, settings } = await candidates(scope);
  const tools = new Set<string>();
  const denyRead = new Set<string>();
  const denyWrite = new Set<string>();
  // Leave the job's parent folders to the hook. A tool rule there would also deny the worktree.
  const groups = [
    { paths: readWrite, ruleTools: ['Read', 'Edit', 'Write'], read: true, write: true },
    { paths: writeOnly, ruleTools: ['Edit', 'Write'], read: false, write: true },
    { paths: readOnly, ruleTools: ['Read'], read: true, write: false },
    { paths: holding, ruleTools: [], read: true, write: false },
    { paths: scope.worktree === undefined ? [] : await watchedPaths(scope.worktree), ruleTools: [], read: false, write: true },
  ] as const;
  let held = false;
  for (const { paths, ruleTools, read, write } of groups) {
    for (const path of paths) {
      const entry = await denied(path);
      if (entry !== undefined) {
        held ||= paths === holding;
        rules(entry, ruleTools).forEach((rule) => tools.add(rule));
        entry.spellings.forEach((spelling) => (read && denyRead.add(spelling), write && denyWrite.add(spelling)));
      }
    }
  }
  const carved = held && scope.worktree !== undefined ? (await denied(scope.worktree))?.spellings ?? [] : [];
  // Deny tool writes to missing Claude settings too, so tools cannot create them.
  // Mount denials need an existing target to avoid placeholders.
  const [userSettings, globalConfig] = settings;
  for (const [path, readable] of [[userSettings!, true], [globalConfig!, false]] as const) {
    const entry = (await denied(path)) ?? {
      spellings: [...new Set([resolve(path), join((await realOrUndefined(dirname(resolve(path)))) ?? dirname(resolve(path)), basename(path))])], directory: false,
    };
    rules(entry, readable ? ['Edit', 'Write'] : ['Read', 'Edit', 'Write']).forEach((rule) => tools.add(rule));
    if (present(path)) {
      entry.spellings.forEach((spelling) => (readable ? denyWrite.add(spelling) : (denyRead.add(spelling), denyWrite.add(spelling))));
    }
  }
  tools.add(`mcp__${FACTORY_MCP_SERVER}`);
  const specific = { denyRead: [...denyRead], denyWrite: [...denyWrite] };
  const kept = await keptPaths(scope, home, specific.denyRead);
  const tmpRead = await claudeTmpOf({ ...scope, tmp: scope.tmp ?? tmpdir(), systemRoot: scope.systemRoot ?? '/' });
  const mounted = [...new Set((scope.mounted ?? []).filter((path) => isAbsolute(path)).map((path) => resolve(path)))];
  const claudeTmp: MountedTmp = { ...tmpRead, ...(mounted.length > 0 ? { mounted } : {}) };
  const roots = await guardedRoots(env, home);
  // Skip home denials under the state and worktree roots. The roots are already denied,
  // and a more specific denial there could hide the session's own worktree.
  const stateRoots = [...new Set((await Promise.all((await wholeFolders(scope)).map(spellingsOf))).flat())];
  if (scope.session === 'job') {
    await checkUserSettings(claudeUserSettings(env, home)[0]!, { ...specific, denyRead: [...specific.denyRead, ...claudeTmp.denyRead] }, home);
    for (const root of roots) {
      for (const path of await homeEntries(root, kept)) {
        const entry = await denied(path);
        if (entry !== undefined && !entry.spellings.some((spelling) => stateRoots.some((dir) => within(spelling, dir)))) {
          entry.spellings.forEach((spelling) => denyRead.add(spelling));
        }
      }
    }
  }
  const sandbox: SandboxDenials = { denyRead: [...denyRead], denyWrite: [...denyWrite], ...(carved.length > 0 ? { allowRead: carved, allowWrite: carved } : {}) };
  const projects = join(claudeConfigDir(env, home), 'projects');
  const ownProjects = scope.worktree === undefined ? [] : (await spellingsOf(scope.worktree)).map((path) => join(projects, claudeProjectName(path)));
  const skills = scope.wrappedSkills === true ? [resolve(claudeConfigDir(env, home), 'skills')] : [];
  const out = scope.staged?.out === undefined ? undefined : await realTarget(resolve(scope.staged.out));
  const staged = scope.staged === undefined ? [] : [await realTarget(resolve(scope.staged.files)), ...(out === undefined ? [] : [out])];
  const guard = await fileGuard({
    worktree: scope.worktree, roots, stateRoots: [...new Set(await Promise.all(stateRoots.map(async (path) => (await realOrUndefined(path)) ?? path)))],
    own: [...(await Promise.all([scope.worktree, scope.sessionTmp, scope.checkFolder].filter((path) => path !== undefined).map((path) => realTarget(resolve(path))))), ...staged], tmpRoots: claudeTmp.denyRead,
    kept: [...new Set([...kept, ...tmpRead.allowRead, ...staged])], projects: ownProjects, skills, mounted, out,
  });
  return { tools: [...tools], sandbox, claudeTmp, kept, hooks: guardHooksOf(guard) };
}

export const FILE_GUARD = "The factory's file-tool guard";
export const BACKGROUND_REFUSAL = 'Run commands in the foreground: a factory turn waits for its commands. Give a long command a `timeout` (up to 60 minutes).';

const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const READ_TOOLS = new Set(['Read', 'Grep', 'Glob', 'LS']);
const PATH_KEYS = ['file_path', 'path', 'notebook_path'];
const MAX_ALTERNATIVES = 64;
const GLOB_CHARS = /[*?[\]{}]/;

interface FileGuard {
  worktree: string | undefined;
  roots: string[];
  stateRoots: string[];
  own: string[];
  tmpRoots: string[];
  kept: string[];
  projects: string[];
  skills: string[];
  mounted?: string[] | undefined;
  // With it a session writes only below this real folder, and nowhere in the worktree.
  out?: string | undefined;
}

async function fileGuard(given: FileGuard): Promise<FileGuard> {
  return {
    ...given,
    worktree: given.worktree === undefined ? undefined : await realTarget(resolve(given.worktree)),
    projects: [...new Set(await Promise.all(given.projects.map((path) => realTarget(path))))],
  };
}

// Return undefined for patterns the guard cannot safely expand.
function braceAlternatives(pattern: string): string[] | undefined {
  if (pattern.includes('\\') || pattern.includes('|') || /[@!+*?]\(/.test(pattern)) {
    return undefined;
  }
  let alternatives = [pattern];
  for (;;) {
    const next: string[] = [];
    let expanded = false;
    for (const alternative of alternatives) {
      const group = /\{([^{}]*)\}/.exec(alternative);
      if (group === null) {
        next.push(alternative);
        continue;
      }
      expanded = true;
      next.push(...group[1]!.split(',').map((part) => alternative.slice(0, group.index) + part + alternative.slice(group.index + group[0].length)));
    }
    if (next.length > MAX_ALTERNATIVES) {
      return undefined;
    }
    alternatives = next;
    if (!expanded) {
      return alternatives.some((alternative) => alternative.includes('{') || alternative.includes('}')) ? undefined : alternatives;
    }
  }
}

// Check both a Glob's base and its fixed prefixes because Claude Code can move part of
// the pattern into the directory it searches.
function targets(tool: string, input: Record<string, unknown>, cwd: string): { paths: string[]; searches: string[] } | { unreadable: string } {
  const plain = (value: unknown): value is string => typeof value === 'string' && value !== '' && value === value.trim() && !value.startsWith('~');
  const given = PATH_KEYS.filter((key) => input[key] !== undefined && input[key] !== '').map((key) => input[key]);
  const bad = given.find((value) => !plain(value));
  if (bad !== undefined) {
    return { unreadable: typeof bad === 'string' ? bad : JSON.stringify(bad) ?? String(bad) };
  }
  const paths = (given as string[]).map((path) => resolve(cwd, path));
  if (paths.length === 0) {
    if (WRITE_TOOLS.has(tool) || tool === 'Read') {
      return { unreadable: '(no path)' };
    }
    paths.push(cwd);
  }
  if (tool === 'Glob' && input.pattern !== undefined) {
    const pattern = input.pattern;
    const alternatives = typeof pattern === 'string' ? braceAlternatives(pattern) : undefined;
    if (alternatives === undefined) {
      return { unreadable: typeof pattern === 'string' ? pattern : String(JSON.stringify(pattern)) };
    }
    const bases = [...paths];
    for (const alternative of alternatives) {
      const segments = alternative.split('/');
      const first = segments.findIndex((segment) => GLOB_CHARS.test(segment));
      if (alternative.startsWith('~') || (first >= 0 && segments.slice(first).includes('..'))) {
        return { unreadable: alternative };
      }
      const fixed = (first < 0 ? segments : segments.slice(0, first)).join('/');
      paths.push(...(isAbsolute(alternative) ? [resolve('/', fixed)] : bases.map((base) => resolve(base, fixed))));
    }
  }
  return { paths, searches: SEARCH_TOOLS.has(tool) ? paths : [] };
}

// State and worktree roots take precedence over other read exceptions. An allowed session
// folder must cover the target and lie inside every state root that contains it.
function readDenied(guard: FileGuard, real: string): 'state' | 'tmp' | 'home' | undefined {
  const lies = (roots: readonly string[]): boolean => roots.some((root) => within(real, root));
  const holding = guard.stateRoots.filter((root) => within(real, root));
  if (holding.length > 0) {
    return guard.own.some((dir) => within(real, dir) && holding.every((root) => within(dir, root))) ? undefined : 'state';
  }
  const outside = !lies(guard.kept) && !lies(guard.projects);
  return !outside ? undefined : lies(guard.tmpRoots) ? 'tmp' : lies(guard.roots) ? 'home' : undefined;
}

export const STATE_REFUSAL = "the factory's state or another job's worktree";
const READ_REFUSALS = {
  state: STATE_REFUSAL, tmp: `in a temporary root; ${TMP_REFUSAL}`, home: 'in the home directory, outside the worktree, the checkout and the toolchains',
} as const;

const MAX_SEARCH_DIRS = 50_000;
const SEARCH_BATCH = 64;
const SEARCH_TOOLS = new Set(['Glob', 'Grep']);
// Treat missing, looping or inaccessible entries as unreachable. Other errors refuse the search.
const NOWHERE = new Set(['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'EPERM']);
const nowhere = <T>(fallback: T) => (error: NodeJS.ErrnoException): T => {
  if (NOWHERE.has(error.code ?? '')) {
    return fallback;
  }
  throw error;
};

// Refuse searches of parent directories because they can walk into guarded roots.
function searchDenied(guard: FileGuard, real: string): string | undefined {
  const denied = readDenied(guard, real);
  if (denied !== undefined) {
    return denied === 'state' ? STATE_REFUSAL : denied === 'tmp' ? TMP_REFUSAL : 'in the home directory outside the worktree, the checkout and the toolchains';
  }
  const held = [...guard.roots, ...guard.stateRoots, ...guard.tmpRoots].find((root) => within(root, real));
  return held === undefined ? undefined : `holding ${held}`;
}

// Check linked targets and descend into linked directories too, even if the search tool would
// skip them. Visit each directory once to avoid cycles and refuse walks over the directory limit.
async function searchEscape(guard: FileGuard, dir: string): Promise<string | undefined> {
  const own = searchDenied(guard, dir);
  if (own !== undefined) {
    return `${dir} is ${own}`;
  }
  const visited = new Set<string>([dir]);
  let level = [dir];
  while (level.length > 0) {
    const next: string[] = [];
    for (let start = 0; start < level.length; start += SEARCH_BATCH) {
      const found = await Promise.all(level.slice(start, start + SEARCH_BATCH).map(async (current) => {
        const listed = await readdir(current, { withFileTypes: true }).catch(nowhere([]));
        return Promise.all(listed.map(async (entry): Promise<{ folder?: string; escape?: string }> => {
          const path = join(current, entry.name);
          if (entry.isDirectory()) {
            return { folder: path };
          }
          if (!entry.isSymbolicLink()) {
            return {};
          }
          const real = await realpath(path).catch(nowhere(undefined));
          if (real === undefined) {
            return {};
          }
          const denied = searchDenied(guard, real);
          if (denied !== undefined) {
            return { escape: `${path} below it links to ${real}, ${denied}` };
          }
          return (await stat(real).catch(nowhere(undefined)))?.isDirectory() === true ? { folder: real } : {};
        }));
      }));
      for (const result of found.flat()) {
        if (result.escape !== undefined) {
          return result.escape;
        }
        if (result.folder !== undefined && !visited.has(result.folder)) {
          visited.add(result.folder);
          if (visited.size > MAX_SEARCH_DIRS) {
            return `the folders below ${dir} are too many to check for links (over ${MAX_SEARCH_DIRS})`;
          }
          next.push(result.folder);
        }
      }
    }
    level = next;
  }
  return undefined;
}

// Return undefined when there is no reason to refuse the call.
// Turn path-check errors into refusals. Claude Code treats a thrown hook as no decision.
export async function fileGuardReason(guard: FileGuard, tool: string, input: unknown, cwd: string | undefined): Promise<string | undefined> {
  if (!WRITE_TOOLS.has(tool) && !READ_TOOLS.has(tool)) {
    const call = tool === 'Bash' ? (input as { command?: unknown; run_in_background?: unknown } | null) : null;
    return call?.run_in_background === true ? BACKGROUND_REFUSAL : waitRefusal(call?.command);
  }
  try {
    const base = cwd ?? guard.worktree;
    if (typeof input !== 'object' || input === null || base === undefined) {
      return `${FILE_GUARD} refuses this ${tool}: its input cannot be checked.`;
    }
    const found = targets(tool, input as Record<string, unknown>, base);
    if ('unreadable' in found) {
      return `${FILE_GUARD} refuses this ${tool}: the path ${found.unreadable} cannot be checked (give a plain absolute path, no ~).`;
    }
    // Match reads of the skills snapshot and mounted files by path. Resolving links on
    // the host would check a different filesystem from the one inside the wrapper.
    const checked = (path: string): boolean => WRITE_TOOLS.has(tool) || !(guard.skills.some((dir) => within(path, dir)) || (guard.mounted ?? []).includes(path));
    for (const path of found.paths.filter(checked)) {
      const real = await realTarget(path);
      if (WRITE_TOOLS.has(tool) && guard.out !== undefined) {
        if (real === guard.out || !within(real, guard.out)) {
          return `${FILE_GUARD} refuses this ${tool}: ${path} is outside the folder for this step's files, ${guard.out}.`;
        }
      } else if (WRITE_TOOLS.has(tool)) {
        if (guard.worktree === undefined || !within(real, guard.worktree) || within(real, join(guard.worktree, '.git'))) {
          return `${FILE_GUARD} refuses this ${tool}: ${path} ${readDenied(guard, real) === 'tmp' ? `is in a temporary root; ${TMP_REFUSAL}` : `is outside the job's worktree${guard.worktree === undefined ? '' : ` ${guard.worktree}`}, or in its .git`}.`;
        }
        if (readDenied(guard, real) === 'state') {
          return `${FILE_GUARD} refuses this ${tool}: ${path} is ${STATE_REFUSAL}.`;
        }
        const config = AGENT_CONFIG.map((name) => join(guard.worktree!, name));
        if ([...config, ...(await Promise.all(config.map((root) => realTarget(root))))].some((root) => within(real, root))) {
          return `${FILE_GUARD} refuses this ${tool}: ${path} is agent configuration; the factory does not let a job change it.`;
        }
      } else {
        const denied = readDenied(guard, real);
        if (denied !== undefined) {
          return `${FILE_GUARD} refuses this ${tool}: ${path} is ${READ_REFUSALS[denied]}.`;
        }
      }
    }
    for (const path of found.searches.filter(checked)) {
      const real = await realTarget(path);
      if ((await stat(real).catch(nowhere(undefined)))?.isDirectory() === true) {
        const escape = await searchEscape(guard, real);
        if (escape !== undefined) {
          return `${FILE_GUARD} refuses this ${tool} of ${path}: ${escape}.`;
        }
      }
    }
    return undefined;
  } catch { // Path check failed. Refuse the call.
    return `${FILE_GUARD} could not check this ${tool} call; it is refused.`;
  }
}

// The real folder that each writer's guard holds its session to. Only a guard built here is in it, so
// neither other hooks nor a guard for the worktree can pass for one.
const writerGuards = new WeakMap<object, string>();
export const guardsWritesTo = (hooks: Options['hooks'], folder: string): boolean => hooks !== undefined && writerGuards.get(hooks) === folder;

// PreToolUse runs in all permission modes, including auto and dontAsk.
function guardHooksOf(guard: FileGuard): { PreToolUse: Array<{ hooks: HookCallback[] }> } {
  const hook: HookCallback = async (input) => {
    if (input.hook_event_name !== 'PreToolUse') {
      return {};
    }
    const reason = await fileGuardReason(guard, input.tool_name, input.tool_input, typeof input.cwd === 'string' && isAbsolute(input.cwd) ? input.cwd : undefined);
    return reason === undefined ? {} : { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
  };
  const hooks = { PreToolUse: [{ hooks: [hook] }] };
  if (guard.out !== undefined) {
    writerGuards.set(hooks, guard.out);
  }
  return hooks;
}

export const USER_SETTINGS_WEAKEN_SANDBOX = 'user_settings_weaken_sandbox';

// Claude Code resolves relative entries from the settings file's directory. Check the
// fixed prefix of a glob because the glob can cover a denied path.
function settingsPath(entry: string, file: string, home: string): string {
  const expanded = entry === '~' ? home : entry.startsWith('~/') ? join(home, entry.slice(2)) : entry;
  const absolute = resolve(dirname(file), expanded);
  const fixed: string[] = [];
  for (const segment of absolute.split(sep)) {
    if (/[*?[\]{}]/.test(segment)) {
      break;
    }
    fixed.push(segment);
  }
  return fixed.join(sep) || sep;
}

// Missing settings are fine. Unreadable or malformed settings stop the launch.
export async function userSettingsWeakening(file: string, denials: SandboxDenials, home: string): Promise<string | undefined> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    return `${file} cannot be read (${(error as NodeJS.ErrnoException).code ?? 'error'}), so whether it weakens the sandbox is unknown`;
  }
  let settings: unknown;
  try {
    settings = JSON.parse(text);
  } catch { // Invalid JSON. Return a refusal reason.
    return `${file} is not valid JSON, so whether it weakens the sandbox is unknown`;
  }
  const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
  if (!isObject(settings)) {
    return `${file} is not a JSON object, so whether it weakens the sandbox is unknown`;
  }
  const sandbox = settings.sandbox;
  if (sandbox === undefined) {
    return undefined;
  }
  if (!isObject(sandbox)) {
    return `${file} sets sandbox to something other than an object`;
  }
  if (sandbox.enabled === false) {
    return `${file} sets sandbox.enabled false`;
  }
  const filesystem = sandbox.filesystem;
  if (filesystem === undefined) {
    return undefined;
  }
  if (!isObject(filesystem)) {
    return `${file} sets sandbox.filesystem to something other than an object`;
  }
  if (filesystem.disabled === true) {
    return `${file} sets sandbox.filesystem.disabled true`;
  }
  for (const [key, deniedPaths] of [['allowRead', denials.denyRead], ['allowWrite', denials.denyWrite]] as const) {
    const entries = filesystem[key];
    if (entries === undefined) {
      continue;
    }
    if (!Array.isArray(entries) || !entries.every((entry) => typeof entry === 'string')) {
      return `${file} sets sandbox.filesystem.${key} to something other than a list of paths`;
    }
    for (const entry of entries as string[]) {
      const path = settingsPath(entry, file, home);
      const spellings = [...new Set([path, (await realOrUndefined(path)) ?? path])];
      const hit = deniedPaths.find((denied) => spellings.some((spelling) => within(denied, spelling) || within(spelling, denied)));
      if (hit !== undefined) {
        return `${file} sets sandbox.filesystem.${key} "${entry}", which covers the denied ${hit}`;
      }
    }
  }
  return undefined;
}

export async function checkUserSettings(file: string, denials: SandboxDenials, home: string): Promise<void> {
  const weakening = await userSettingsWeakening(file, denials, home);
  if (weakening !== undefined) {
    throw new FactoryError(USER_SETTINGS_WEAKEN_SANDBOX, `${weakening}; the session does not start (${USER_SETTINGS_WEAKEN_SANDBOX}). Fix the file, then tell the job to go on.`);
  }
}

export interface GateWrapperOptions {
  worktree: string;
  codexPath: string;
  codexHome: string;
  iterationDir: string;
  images: readonly string[];
  tmp: string;
}

// Bind the whole node_modules directory so the Codex launcher can find its platform package.
export function codexPackage(codexPath: string): string {
  let real: string;
  try {
    real = realpathSync(codexPath);
  } catch { // The path did not resolve. Use its absolute spelling.
    real = resolve(codexPath);
  }
  for (let dir = dirname(real); ; dir = dirname(dir)) {
    if (basename(dir) === 'node_modules') {
      return dir;
    }
    if (dirname(dir) === dir) {
      return dirname(real);
    }
  }
}

// Skip paths stat cannot inspect. bwrap cannot create missing mount points on the read-only root.
export function hiding(path: string): string[] {
  let directory: boolean;
  try {
    directory = statSync(path).isDirectory();
  } catch { // stat failed. Skip this mount.
    return [];
  }
  return directory ? ['--tmpfs', path] : ['--ro-bind', '/dev/null', path];
}

const depth = (path: string): number => path.split(sep).filter((part) => part !== '').length;

// Use real paths because bwrap cannot create a mount point through a symlink.
export function mountPoint(path: string): string {
  try {
    return realpathSync(path);
  } catch { // The path did not resolve. Use its absolute spelling.
    return resolve(path);
  }
}

// Give unprivileged bwrap a PID namespace so it can mount /proc. Keep host networking for Codex
// and use the seccomp filter to block socket(AF_UNIX). Later mounts can cover earlier ones.
export function gateWrapper(denials: PathDenials, options: GateWrapperOptions): string[] {
  const tmp = resolve(options.tmp);
  const temporary = within(tmp, '/tmp') ? ['/tmp'] : ['/tmp', tmp];
  const args = ['--die-with-parent', '--unshare-pid', '--seccomp', '3', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', ...temporary.flatMap((dir) => ['--tmpfs', dir])];
  const denied = [...new Set(denials.sandbox.denyRead.map(mountPoint))];
  for (const path of denied.filter((entry) => !temporary.some((dir) => within(entry, dir)))) {
    args.push(...hiding(path));
  }
  const readOnly = [...new Set([
    resolve(options.worktree), ...options.images.map((path) => resolve(path)), codexPackage(options.codexPath),
    dirname(dirname(realpathSync(process.execPath))),
  ])];
  const binds = new Map(readOnly.map((path) => [path, ['--ro-bind', path, path]]));
  args.push(...[...binds.values()].flat(), ...fixUp(denied, binds));
  for (const path of [...new Set([resolve(options.codexHome), resolve(options.iterationDir)])]) {
    args.push('--bind', path, path);
  }
  return args;
}

// Reapply nested denials after the binds so a worktree bind cannot reopen its .env.
// Mount shallow paths first so a deeper bind, such as a Task image, can reopen its own path.
export function fixUp(denied: readonly string[], binds: ReadonlyMap<string, readonly string[]>): string[] {
  const inside = (path: string, dirs: readonly string[]): boolean => dirs.some((dir) => dir !== path && within(path, dir));
  const again = denied.filter((path) => inside(path, [...binds.keys()]));
  const rebound = [...binds.keys()].filter((path) => inside(path, again));
  const mounts = [...again.map((path) => ({ path, mount: hiding(path) })), ...rebound.map((path) => ({ path, mount: [...binds.get(path)!] }))];
  return mounts.sort((a, b) => depth(a.path) - depth(b.path)).flatMap((entry) => entry.mount);
}

export async function gateWrapperFor(scope: DenialScope, options: GateWrapperOptions): Promise<string[]> {
  return gateWrapper(await pathDenials(scope), options);
}

// A dangling symlink counts as present.
function present(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch { // lstat failed. Skip the path.
    return false;
  }
}

// Filter missing denial paths at merge time so the sandbox leaves no placeholders.
export function withSandboxDenials(sandbox: SandboxSettings | undefined, denials: SandboxDenials | undefined, claudeTmp?: MountedTmp): SandboxSettings | undefined {
  if (sandbox === undefined || denials === undefined) {
    return sandbox;
  }
  const filesystem = sandbox.filesystem ?? {};
  const merged = (key: 'denyRead' | 'denyWrite' | 'allowRead' | 'allowWrite', paths: readonly string[]): string[] => [...new Set([...(filesystem[key] ?? []), ...paths.filter(present)])];
  const allowRead = [...(denials.allowRead ?? []), ...(claudeTmp?.allowRead ?? [])];
  const mounted = claudeTmp?.mounted ?? [];
  const allowWrite = [...(denials.allowWrite ?? []), ...(claudeTmp?.allowWrite ?? [])];
  const allows = claudeTmp !== undefined || denials.allowRead !== undefined || denials.allowWrite !== undefined;
  return {
    ...sandbox,
    filesystem: {
      ...filesystem,
      denyRead: merged('denyRead', [...denials.denyRead, ...(claudeTmp?.denyRead ?? [])]),
      denyWrite: merged('denyWrite', denials.denyWrite),
      ...(allows ? { allowRead: [...new Set([...merged('allowRead', allowRead), ...mounted])], allowWrite: merged('allowWrite', allowWrite) } : {}),
    },
  };
}
