// Set up a separate checkout for Claude Code to plan in.
// The copy and prototypes folder must be outside registered checkouts and contain none of them.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFile, lstat, mkdir, readdir, readFile, readlink, realpath, rename, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeFileAtomic, writeFileAtomicWith } from './atomic.js';
import { checkName, UsageError } from './commands.js';
import { planningDir, plannerTrustSetting, stateDir } from './config.js';
import { CLONE_TIMEOUT_MS, FETCH_TIMEOUT_MS, GIT_TIMEOUT_MS, originUrl, reason } from './digest.js';
import { envFilePaths, settingsFolderFiles } from './env-file.js';
import { FactoryError } from './errors.js';
import { withoutHostTokens } from './forge.js';
import { type GitResult, runGit } from './git.js';
import { PACKAGE_ROOT } from './package-root.js';
import { callSocket, PLANNER_CHANGED } from './ipc.js';
import { copyAfresh, installPlannerSkills, plannerSkills } from './planning-skills.js';
import { acceptTrustDialog, copyTrusted, markWaiting, plannerSessionCommand, recordLink } from './planner-session.js';
import { plannerWaiting } from './planner-waiting.js';
import { checkPrototypes, preparePrototypes, PROTOTYPES_DIR, prototypesRoot } from './prototypes.js';
import { loadRegistry, resolveWorkspace } from './registry.js';
import { absoluteRule, claudeConfigDir, claudeUserSettings, HOME_CREDENTIALS, tunnelProfileDirs } from './sandbox-denials.js';
import { DASHBOARD_TOKEN_FILE, MCP_TOKEN_FILE } from './secrets.js';
import { mcpBaseUrl, redactMcpToken, requireMcpToken, SERVER_NAME } from './server.js';
import { COPY_SPARSE_PATTERNS, repositoryConfigIn } from './repository-config.js';
import { requestFile } from './setup.js';
import { SKILL_NAME } from './skill-roles.js';
import { tunnelProfile } from './tunnel.js';
import { visionIndex, visionRoot } from './vision.js';

export interface PlannerDeps {
  env: NodeJS.ProcessEnv;
  stateDir: string;
  configDir: string;
  mcpPort: () => Promise<number>;
  print: (line: string) => void; // Writes to stdout.
}

export const PLANNER_USAGE: readonly string[] = [
  "  sf planner setup <workspace>                          Prepare the workspace's planning copy for Claude Code: <SF_PLANNING_DIR or ~/planning>/<workspace>, cloned or fast-forwarded, the factory's MCP server for that folder, the planning skill and .claude/planning-copy.md",
  "  sf planner waiting <workspace> [permission]           The planning copy's hook (Stop; Notification with permission): tells you that the planner waits for you, through the factory's notifications, and marks the plan waiting on the board",
  "  sf planner answered <workspace>                       The planning copy's hook (UserPromptSubmit): your message clears the plan's waiting mark on the board",
  "  sf planner start <workspace> <ticket>                 Start the ticket's planner: Claude Code with Remote Control in the workspace's planning copy (set up and trusted), its first message /planning-tasks workspace <workspace>, ticket <ticket>; one per ticket; it keeps running when sf serve restarts; again while it runs: since when, and its link once known",
  "  sf planner stop <workspace> <ticket>                  End the ticket's planner session",
  "  sf planner trust <workspace>                          Once per planning copy: open Claude Code there, in this terminal, to accept its trust dialog (with SF_PLANNER_TRUST=auto, sf planner setup and start accept it for you); refused while the copy holds the repository's Claude Code configuration",
];

// Disable interactive Git prompts so setup cannot hang waiting for credentials.
const GIT_ENV = { GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' };
const CLAUDE_TIMEOUT_MS = 60_000;
const OUTPUT_CHARS = 300;
const KEPT_OUTPUT_CHARS = 64 * 1024;
const SKILL = 'planning-tasks';
const FACTORY_DIR = fileURLToPath(PACKAGE_ROOT).replace(/\/+$/, '');
const SKILL_SOURCE = join(FACTORY_DIR, 'skills', SKILL);
const POINTERS = '.claude/planning-copy.md';
const SETTINGS = '.claude/settings.local.json';
const EXCLUDE_LINE = '/.claude/';

const ALLOWED_TOOLS = [`mcp__${SERVER_NAME}`, 'Read', 'Grep', 'Glob', 'Skill', 'Agent', 'Task', 'TodoWrite', 'ToolSearch'];
// Web requests and published artifacts can expose what the planner reads.
// A blanket Edit or Write denial would also block prototypes.
const DENIED_TOOLS = ['NotebookEdit', 'WebFetch', 'WebFetch(domain:*)', 'WebSearch', 'Artifact'];
const HOME_CREDENTIAL_FOLDERS = new Set(['.ssh', '.codex', '.aws', '.config/gh']);
// Extra credentials beyond HOME_CREDENTIALS. The boolean marks directories.
const MORE_HOME_SECRETS: Array<[string, boolean]> = [['.gnupg', true], ['.kube', true], ['.config/glab-cli', true], ['.docker/config.json', false]];

export interface PlannerSettings {
  permissions: { allow: string[]; deny: string[]; additionalDirectories: string[]; blockWritesOutsideWorkingDirectories: true };
  sandbox: { enabled: true; failIfUnavailable: true; autoAllowBashIfSandboxed: true; allowUnsandboxedCommands: false; filesystem: { denyWrite: string[]; denyRead: string[] } };
  enableArtifact: false;
}

// Allow Write and Edit only in prototypes. Claude Code's Edit rule covers both tools.
// Deny shell writes to the copy and prototypes. Hide state from the shell but let Read
// open requests there. Deny the credential files separately.
export function plannerSettings(env: NodeJS.ProcessEnv, stateDir: string, copy: readonly string[], prototypes: string): PlannerSettings {
  const home = env.HOME || homedir();
  const configDir = claudeConfigDir(env, home);
  const files = (paths: string[]): Array<[string, boolean]> => paths.map((path) => [path, false]);
  const secrets: Array<[string, boolean]> = [
    ...files([...settingsFolderFiles(env), ...envFilePaths(env)]),
    ...files([join(stateDir, MCP_TOKEN_FILE), join(stateDir, DASHBOARD_TOKEN_FILE)]),
    ...files(claudeUserSettings(env, home)),
    [join(configDir, '.credentials.json'), false],
    [join(configDir, 'backups'), true],
    ...HOME_CREDENTIALS.map((path): [string, boolean] => [join(home, path), HOME_CREDENTIAL_FOLDERS.has(path)]),
    ...MORE_HOME_SECRETS.map(([path, folder]): [string, boolean] => [join(home, path), folder]),
    ...files(tunnelProfileDirs(env, home).map((dir) => tunnelProfile({ TUNNEL_CLIENT_PROFILE_DIR: dir }))),
  ];
  const seen = new Set<string>();
  const reads = secrets.filter(([path]) => !seen.has(path) && seen.add(path)).map(([path, folder]) => `Read(${absoluteRule(path)}${folder ? '/**' : ''})`);
  const copyEdits = [...new Set(copy)].map((path) => `Edit(${absoluteRule(path)}/**)`);
  return {
    permissions: {
      allow: [...ALLOWED_TOOLS, `Edit(${absoluteRule(prototypes)}/**)`],
      deny: [...copyEdits, ...DENIED_TOOLS, ...reads],
      additionalDirectories: [prototypes],
      blockWritesOutsideWorkingDirectories: true,
    },
    sandbox: {
      enabled: true,
      failIfUnavailable: true,
      autoAllowBashIfSandboxed: true,
      allowUnsandboxedCommands: false,
      // Use literal paths because the sandbox's lists have no glob escaping.
      // Keep denyWrite so the Edit grant does not let the shell write to prototypes.
      filesystem: { denyWrite: ['.', `/${prototypes}`], denyRead: [`/${stateDir}`] },
    },
    enableArtifact: false,
  };
}

// Follow links to SKILL.md so linked skills are disabled too.
export async function skillsOff(personal: string, own: string, keep: readonly string[]): Promise<string[]> {
  const names = new Set<string>();
  for (const folder of [personal, own]) {
    for (const entry of await readdir(folder).catch((): string[] => [])) {
      if (SKILL_NAME.test(entry) && !keep.includes(entry) && (await stat(join(folder, entry, 'SKILL.md')).then((info) => info.isFile(), () => false))) {
        names.add(entry);
      }
    }
  }
  return [...names].sort();
}

export function isPlannerHook(args: readonly string[]): boolean {
  return args[0] === 'waiting' || args[0] === 'answered';
}

// Notify serve only if the visible waiting mark changes. A stopped server can read it on startup.
async function markAndTell(workspace: string, waiting: boolean, at: Date, env: NodeJS.ProcessEnv, state: string, say: (message: string) => void): Promise<void> {
  try {
    const ticket = await markWaiting(workspace, waiting, { env, stateDir: state, now: () => at });
    if (ticket === undefined) return;
    const response = await callSocket(state, { command: PLANNER_CHANGED, args: [workspace, ticket] });
    if (!response.ok) say(response.error.message);
  } catch (error) {
    if (!(error instanceof FactoryError && error.code === 'serve_not_running')) say(error instanceof Error ? error.message : String(error));
  }
}

// Keep stdout silent because Claude Code adds UserPromptSubmit output to the session.
// Use the hook's process start time so lock or I/O delays cannot reorder waits and answers.
export async function plannerHookCommand(args: readonly string[], setup: () => { env: NodeJS.ProcessEnv; configDir: string }, at = new Date(performance.timeOrigin)): Promise<void> {
  const verb = args[0] === 'answered' ? 'answered' : 'waiting';
  const say = (message: string): void => console.error(`sf planner ${verb}: ${message.replace(/\s+/g, ' ')}`);
  const fits = verb === 'answered' ? args.length === 2 : args.length === 2 || (args.length === 3 && args[2] === 'permission');
  if (!fits) {
    say(verb === 'answered' ? 'needs <workspace>.' : 'needs <workspace> [permission].');
    return;
  }
  let deps: { env: NodeJS.ProcessEnv; configDir: string };
  let workspace: string;
  let state: string;
  try {
    deps = setup();
    workspace = checkName(args[1]);
    state = stateDir(deps.env);
  } catch (error) {
    say(error instanceof Error ? error.message : String(error));
    return;
  }
  if (verb === 'answered') {
    await markAndTell(workspace, false, at, deps.env, state, say);
    return;
  }
  await recordLink(workspace, { env: deps.env, stateDir: state });
  await plannerWaiting(workspace, args.length === 3, { ...deps, stdin: process.stdin, markWaiting: () => markAndTell(workspace, true, at, deps.env, state, say) });
}

export async function plannerCommand(args: string[], deps: PlannerDeps): Promise<void> {
  if (isPlannerHook(args)) {
    await plannerHookCommand(args, () => ({ env: deps.env, configDir: deps.configDir }));
    return;
  }
  if ((args.length === 3 && (args[0] === 'start' || args[0] === 'stop')) || (args.length === 2 && args[0] === 'trust')) {
    await plannerSessionCommand(args, deps);
    return;
  }
  if (args.length !== 2 || args[0] !== 'setup') {
    throw new UsageError('planner needs setup <workspace>, waiting <workspace> [permission], answered <workspace>, start <workspace> <ticket>, stop <workspace> <ticket> or trust <workspace>.');
  }
  const name = checkName(args[1]);
  if (name === PROTOTYPES_DIR) {
    throw new FactoryError('planning_copy_unusable', `A workspace named ${PROTOTYPES_DIR} gets no planning copy: the planning folder's ${PROTOTYPES_DIR}/ holds the planners' prototypes.`);
  }
  const trust = plannerTrustSetting(deps.env);
  const ws = await resolveWorkspace(name, deps.configDir);

  const dir = planningDir(deps.env);
  const copy = join(dir, name);
  const target = await nearestReal(copy);
  await refuseCheckouts(`The planning copy of ${name}`, target, deps.configDir);
  // Check both prototypes directories for links before resolving the target or writing anything.
  await checkPrototypes(dir, name);
  await refuseCheckouts(`The prototypes folder of ${name}`, await nearestReal(join(prototypesRoot(dir), name)), deps.configDir);

  const url = await originUrl(ws.readCheckout);
  if (url === undefined) {
    throw new FactoryError('no_origin', `${name}'s checkout has no origin remote to clone.`);
  }

  const temp = `${copy}.${randomUUID()}.tmp`;
  const relative = relativeTo([
    [temp, '<copy>.tmp'], [copy, '<copy>'], [target, '<copy>'], [dir, '<planning folder>'], [ws.readCheckout, '<checkout>'], [FACTORY_DIR, '<factory>'], [deps.stateDir, '<state dir>'],
    ...(url.startsWith('/') ? [[url, '<origin>'] as [string, string]] : []),
    ...(deps.env.HOME ? [[deps.env.HOME, '~'] as [string, string]] : []),
  ]);
  const planning: Planning = { name, checkout: ws.readCheckout, dir, copy, temp, url, relative, trust };
  try {
    await prepare(planning, deps);
  } catch (error) {
    if (error instanceof FactoryError) {
      throw error;
    }
    throw new FactoryError('planning_copy_failed', `Preparing ${name}'s planning copy failed: ${relative(error instanceof Error ? error.message : String(error))}`);
  }
}

interface Planning {
  name: string;
  checkout: string;
  dir: string;
  copy: string;
  temp: string;
  url: string;
  relative: (text: string) => string;
  trust: 'ask' | 'auto';
}

async function prepare(planning: Planning, deps: PlannerDeps): Promise<void> {
  const { name, copy } = planning;
  // Validate skills before setup can change the copy.
  const planner = await plannerSkills(name, SKILL, deps);

  const { base, notes } = await cloneOrRefresh(planning);

  notes.push(...(await leaveConfigOut(planning)));

  await excludeClaude(copy);

  await prepareClaudeFolder(copy, name, planner.names);

  // Delay missing-skill warnings until after the trust dialog, or print them before a setup error.
  const skills = join(copy, '.claude', 'skills');
  await copyAfresh(SKILL_SOURCE, join(skills, SKILL));
  const { installed, lacking } = await installPlannerSkills(planner, skills, deps.env);
  let lines: string[];
  try {
    const prototypes = await preparePrototypes(planning.dir, name);

    const text = await pointersText(name, base, deps, prototypes);
    await writeFileAtomic(join(copy, POINTERS), Buffer.from(text, 'utf8'), 0o644);

    // Keep the copied skill names. Disable other personal and local skills, including names
    // of missing template skills.
    const settings = plannerSettings(deps.env, deps.stateDir, [...new Set([copy, await realpath(copy)])], prototypes);
    const home = deps.env.HOME || homedir();
    const off = await skillsOff(join(claudeConfigDir(deps.env, home), 'skills'), skills, [SKILL, ...installed]);
    await writeSettings(copy, name, settings, { skillOverrides: Object.fromEntries(off.map((skill) => [skill, 'off'])), syncClaudeAiSkills: false });

    const token = await requireMcpToken(deps.stateDir);
    const port = await deps.mcpPort();
    await registerMcp(planning, token, port, deps.env);

    const short = out(await git(copy, ['rev-parse', '--short', 'HEAD']));
    const trusted = await copyTrusted(copy, deps.env);
    let trustLine = trusted ? 'Trust: Claude Code trusts this folder already' : `Next: let Claude Code trust the copy once: sf planner trust ${name}`;
    if (!trusted && planning.trust === 'auto') {
      const why = await acceptTrustDialog(name, deps.env);
      if (why === undefined) {
        trustLine = "Trust: the factory accepted Claude Code's trust dialog for this folder (SF_PLANNER_TRUST=auto)";
      } else {
        notes.push(`warning: the factory could not accept Claude Code's trust dialog for the copy: ${why}.`);
      }
    }
    lines = [
      ...notes,
      `Planning copy of ${name}: ${copy} (${base} at ${short})`,
      `MCP server ${SERVER_NAME}: registered for this folder only (Claude Code local scope)`,
      `${installed.length > 0 ? 'Skills' : 'Skill'} ${[SKILL, ...installed].join(', ')}: installed in .claude/skills${planner.list === undefined || planner.list.file === null ? '' : ` (the list in ${planner.list.file})`}`,
      `Skills switched off for the planner: ${off.length} of yours (skillOverrides), and your claude.ai skills (syncClaudeAiSkills false)`,
      `Pointers: ${POINTERS}`,
      `Prototypes: ${prototypes}/<ticket>/, the one folder the planner writes`,
      "Settings: the copy read-only; Write and Edit in the prototypes folder only; shell commands in Claude Code's sandbox (no writes, no network); secrets denied; no artifacts",
      'Hooks: the phone hears and the board shows when the planner waits for you (sf planner waiting, sf planner answered)',
      trustLine,
      `Then plan a ticket: /${SKILL} workspace ${name}, ticket <ticket>`,
    ];
  } catch (error) {
    for (const line of lacking) {
      deps.print(line);
    }
    throw error;
  }
  for (const line of [...lacking, ...lines]) {
    deps.print(line);
  }
}

// Clone into a temporary sibling so an incomplete clone never takes the copy's path.
// Dissociate so the copy does not depend on the registered checkout's Git objects.
async function cloneOrRefresh({ name, checkout, dir, copy, temp, url, relative }: Planning): Promise<{ base: string; notes: string[] }> {
  const existing = await lstat(copy).catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? undefined : Promise.reject(error)));
  if (existing === undefined) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const cloned = await git(dir, ['clone', '--quiet', '--reference', checkout, '--dissociate', '--', url, temp], CLONE_TIMEOUT_MS);
    const renamed = cloned.code === 0 ? await rename(temp, copy).then(() => undefined, (error: NodeJS.ErrnoException) => error.code ?? 'rename failed') : undefined;
    if (cloned.code !== 0 || renamed !== undefined) {
      await rm(temp, { recursive: true, force: true });
      throw new FactoryError('clone_failed', `Cloning ${name}'s origin failed: ${relative(renamed ?? why(cloned))}`);
    }
    return { base: await baseBranch(copy), notes: [] };
  }
  if (!existing.isDirectory() || !(await isCloneOf(copy, url))) {
    throw new FactoryError('planning_copy_unusable', `${name} in the planning folder is not a clone of ${name}'s origin: move it away and run sf planner setup again.`);
  }
  const fetched = await git(copy, ['fetch', '--quiet', '--prune', 'origin'], FETCH_TIMEOUT_MS);
  const base = await baseBranch(copy);
  if (fetched.code !== 0) {
    return { base, notes: [`warning: fetching ${name}'s origin failed (${relative(why(fetched))}); the copy stays as it was.`] };
  }
  return { base, notes: await fastForward(copy, base, relative) };
}

function git(cwd: string, args: string[], timeoutMs = GIT_TIMEOUT_MS): Promise<GitResult> {
  return runGit(cwd, args, 1024 * 1024, timeoutMs, GIT_ENV);
}

const out = (result: GitResult): string => result.stdout.toString('utf8').trim();

async function baseBranch(copy: string): Promise<string> {
  const result = await git(copy, ['symbolic-ref', '--short', '--quiet', 'refs/remotes/origin/HEAD']);
  const match = /^origin\/(.+)$/.exec(out(result));
  return result.code === 0 && match !== null ? match[1]! : 'main';
}

function why(result: GitResult): string {
  return reason(result.stderr) || (result.code === null ? 'timed out' : `exit code ${result.code}`);
}

// Replace longer paths first so a nested path keeps its own placeholder.
function relativeTo(paths: Array<[string, string]>): (text: string) => string {
  const sorted = paths.filter(([path]) => path !== '').sort(([a], [b]) => b.length - a.length);
  return (text) => sorted.reduce((result, [path, label]) => result.replaceAll(path, label), text);
}

// Resolve missing paths through their nearest existing parent.
// Follow dangling links too so the checkout guard sees where setup would write.
async function nearestReal(path: string, depth = 0): Promise<string> {
  const rest: string[] = [];
  let prefix = path;
  for (;;) {
    const real = await realpath(prefix).catch(() => undefined);
    if (real !== undefined) {
      return join(real, ...rest);
    }
    const link = depth < 40 ? await readlink(prefix).catch(() => undefined) : undefined;
    if (link !== undefined) {
      return nearestReal(join(resolve(dirname(prefix), link), ...rest), depth + 1);
    }
    const parent = dirname(prefix);
    if (parent === prefix) {
      return path;
    }
    rest.unshift(basename(prefix));
    prefix = parent;
  }
}

const holds = (a: string, b: string): boolean => a === b || b.startsWith(a.endsWith(sep) ? a : `${a}${sep}`);

async function refuseCheckouts(subject: string, target: string, configDir: string): Promise<void> {
  const { workspaces } = await loadRegistry(configDir);
  for (const [other, entry] of Object.entries(workspaces)) {
    const checkout = await realpath(entry.read_checkout).catch(() => undefined);
    if (checkout !== undefined && (holds(checkout, target) || holds(target, checkout))) {
      throw new FactoryError('planning_copy_unusable', `${subject} would be the checkout of workspace ${other}: set SF_PLANNING_DIR to another folder.`);
    }
  }
}

// Require a private Git directory so fetching cannot update a shared repository's refs.
async function isCloneOf(copy: string, url: string): Promise<boolean> {
  const real = await realpath(copy).catch(() => undefined);
  const dotGit = await lstat(join(copy, '.git')).catch(() => undefined);
  if (real === undefined || dotGit === undefined || !dotGit.isDirectory()) {
    return false;
  }
  const inside = await git(copy, ['rev-parse', '--is-inside-work-tree']);
  const top = await git(copy, ['rev-parse', '--show-toplevel']);
  const common = await git(copy, ['rev-parse', '--git-common-dir']);
  const origin = await git(copy, ['config', '--get', 'remote.origin.url']);
  return inside.code === 0 && out(inside) === 'true' && top.code === 0 && out(top) === real
    && common.code === 0 && resolve(real, out(common)) === join(real, '.git') && origin.code === 0 && out(origin) === url;
}

async function fastForward(copy: string, base: string, relative: (text: string) => string): Promise<string[]> {
  const branch = out(await git(copy, ['symbolic-ref', '--short', '--quiet', 'HEAD']));
  if (branch === '') {
    return ['note: the copy has a detached HEAD; nothing was fast-forwarded.'];
  }
  if (branch !== base) {
    return [`note: the copy is on ${branch}, not ${base}; nothing was fast-forwarded.`];
  }
  const status = await git(copy, ['status', '--porcelain', '--untracked-files=no']);
  if (status.code !== 0 || out(status) !== '') {
    return [`note: the copy has changes; ${base} was not fast-forwarded.`];
  }
  const merged = await git(copy, ['merge', '--ff-only', '--quiet', `origin/${base}`]);
  return merged.code === 0 ? [] : [`warning: ${base} could not be fast-forwarded (${relative(why(merged))}).`];
}

// Keep CLAUDE.md but leave out repository configuration that Claude Code would load.
// Warn about configuration left in the copy and refuse a path tracked as .claude itself.
async function leaveConfigOut({ name, copy, relative }: Planning): Promise<string[]> {
  const set = await git(copy, ['sparse-checkout', 'set', '--no-cone', ...COPY_SPARSE_PATTERNS]);
  if (set.code !== 0) {
    throw new FactoryError('planning_copy_unsafe', `The planning copy of ${name} could not leave out the repository's Claude Code configuration: ${relative(why(set))}`);
  }
  const left = await repositoryConfigIn(copy);
  const whole = left.find((path) => path === '.claude' || path.endsWith('/.claude'));
  if (whole !== undefined) {
    throw new FactoryError('planning_copy_unsafe', `The repository tracks ${whole} as a link, a file or a submodule, not a folder: the planning copy of ${name} cannot leave its Claude Code configuration out.`);
  }
  return left.map((path) => `warning: ${path} stays in the planning copy of ${name}: it has changes of yours, or Git does not track it. Claude Code would load it there: remove it and run sf planner setup ${name} again.`);
}

// Ignore the generated .claude folder locally so setup never edits the repository's ignore rules.
async function excludeClaude(copy: string): Promise<void> {
  const file = join(copy, '.git', 'info', 'exclude');
  const text = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? undefined : Promise.reject(error)));
  if (text !== undefined && text.split('\n').includes(EXCLUDE_LINE)) {
    return;
  }
  await mkdir(dirname(file), { recursive: true });
  await appendFile(file, `${text === undefined || text === '' || text.endsWith('\n') ? '' : '\n'}${EXCLUDE_LINE}\n`);
}

// Check for symlinks and tracked paths before setup writes under .claude.
async function prepareClaudeFolder(copy: string, name: string, planner: readonly string[]): Promise<void> {
  const subs = ['', '/skills'];
  const missing: string[] = [];
  for (const sub of subs) {
    const path = join(copy, `.claude${sub}`);
    const found = await lstat(path).catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? undefined : Promise.reject(error)));
    if (found === undefined) {
      missing.push(path);
    } else if (!found.isDirectory()) {
      throw new FactoryError('planning_copy_unsafe', `.claude${sub} in ${name}'s planning copy is a link or not a folder: remove it and run sf planner setup again.`);
    }
  }
  const paths = [`.claude/skills/${SKILL}`, POINTERS, SETTINGS, ...planner.map((skill) => `.claude/skills/${skill}`)];
  const tracked = out(await git(copy, ['ls-files', '--', ...paths])).split('\n')[0];
  if (tracked !== undefined && tracked !== '') {
    throw new FactoryError('planning_copy_unsafe', `The repository of ${name} tracks ${tracked}, which the planning copy writes.`);
  }
  for (const path of missing) {
    await mkdir(path, { mode: 0o700 });
  }
}

async function pointersText(name: string, base: string, deps: PlannerDeps, prototypes: string): Promise<string> {
  const candidates = [...new Set([join(deps.configDir, 'rules', `${name}.md`), join(deps.configDir, 'rules', 'global.md')])];
  const rules: string[] = [];
  for (const path of candidates) {
    if (await stat(path).then((info) => info.isFile(), () => false)) {
      rules.push(`\`${path}\``);
    }
  }
  const lines = [
    `# Planning copy of \`${name}\``,
    '',
    `This folder is the Software Factory's planning copy of the workspace \`${name}\`, on its base`,
    `branch \`${base}\`. Read it and plan with it; change nothing in it. Plan a ticket with the`,
    '`planning-tasks` skill.',
    '',
    "- **The user's request** of a ticket created on the dashboard, in their own words:",
    `  \`${requestFile(deps.stateDir, name, '<ticket>')}\``,
  ];
  if (rules.length > 0) {
    lines.push(
      "- **The user's rules for this workspace.** The Task check and the reviewers enforce them. Read",
      `  them before any test plan: ${rules.join(' and ')}`,
    );
  }
  const visions = (await visionIndex(deps.stateDir)).visions;
  if (visions.some((entry) => entry.workspace === name && entry.languages.some((stored) => stored.lang === 'en'))) {
    lines.push(
      '- **The product vision** of this workspace, in English: the folder below. Read its `VISION.md`',
      '  first, with the Read tool (the shell does not see the folder), then what the ticket needs of',
      `  its \`CODEMAP.md\` and \`chapters/\`: \`${join(visionRoot(deps.stateDir), name, 'en')}\``,
    );
  } else {
    lines.push('- **The product vision:** none is stored for this workspace.');
  }
  lines.push(
    "- **The ticket's prototypes:** the one folder you write, with the Write and Edit tools: one",
    '  self-contained HTML file per question (the `planning-tasks` skill, step 3), in',
    `  \`${prototypes}/<ticket>/\``,
  );
  return `${lines.join('\n')}\n`;
}

const SF_BIN = fileURLToPath(new URL('bin/sf', PACKAGE_ROOT));
const HOOK_TIMEOUT_S = 30;

const shellQuoted = (text: string): string => `'${text.replaceAll("'", "'\\''")}'`;

type HookEvent = 'Stop' | 'Notification' | 'UserPromptSubmit';

// Hooks run outside the planner's shell sandbox.
function plannerHooks(name: string): Record<HookEvent, unknown[]> {
  const planner = `${shellQuoted(SF_BIN)} planner`;
  const command = `${planner} waiting ${shellQuoted(name)}`;
  return {
    Stop: [{ hooks: [{ type: 'command', command, timeout: HOOK_TIMEOUT_S }] }],
    Notification: [{ matcher: 'permission_prompt', hooks: [{ type: 'command', command: `${command} permission`, timeout: HOOK_TIMEOUT_S }] }],
    UserPromptSubmit: [{ hooks: [{ type: 'command', command: `${planner} answered ${shellQuoted(name)}`, timeout: HOOK_TIMEOUT_S }] }],
  };
}

// Require an absolute executable path because setup cannot verify a hook's working directory.
function splitCommand(command: string): { file: string; rest: string } | null {
  const quoted = /^'((?:[^']|'\\'')*)'(?: (.*))?$/su.exec(command);
  const bare = quoted === null ? /^([^\s'"\\$`;&|<>()*?[\]{}]+)(?: (.*))?$/su.exec(command) : null;
  const [file, rest] = quoted !== null ? [quoted[1]!.replaceAll("'\\''", "'"), quoted[2]] : bare !== null ? [bare[1]!.replace(/^~\//u, `${homedir()}/`), bare[2]] : [undefined, undefined];
  return file?.startsWith('/') === true ? { file, rest: rest ?? '' } : null;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

// Match the real path of sf and the exact arguments before replacing a hook.
// Leave hooks that do extra work or whose executable cannot be resolved in place.
async function factoryCommands(hooks: Record<string, unknown>, name: string): Promise<Set<string>> {
  const factory = await realpath(SF_BIN).catch(() => undefined);
  const args = [`planner waiting ${shellQuoted(name)}`, `planner waiting ${shellQuoted(name)} permission`, `planner answered ${shellQuoted(name)}`];
  const commands = Object.keys(plannerHooks(name)).flatMap((event) => (Array.isArray(hooks[event]) ? hooks[event] : []))
    .flatMap((entry: unknown) => (isRecord(entry) && Array.isArray(entry.hooks) ? entry.hooks : []))
    .flatMap((hook: unknown) => (isRecord(hook) && typeof hook.command === 'string' ? [hook.command] : []));
  const ours = new Set<string>();
  for (const command of new Set(commands)) {
    const split = splitCommand(command.trim());
    if (factory !== undefined && split !== null && args.includes(split.rest) && (await realpath(split.file).catch(() => undefined)) === factory) ours.add(command);
  }
  return ours;
}

function withoutFactoryHooks(entry: unknown, ours: ReadonlySet<string>): unknown {
  const factoryHook = (hook: unknown): boolean => isRecord(hook) && typeof hook.command === 'string' && ours.has(hook.command);
  const hooks = isRecord(entry) ? entry.hooks : undefined;
  if (!isRecord(entry) || !Array.isArray(hooks) || !hooks.some(factoryHook)) return entry;
  const own = hooks.filter((hook) => !factoryHook(hook));
  return own.length === 0 ? undefined : { ...entry, hooks: own };
}

// Preserve the user's hooks in order, even when mixed with factory hooks in one entry.
async function withPlannerHooks(hooks: Record<string, unknown>, name: string): Promise<Record<string, unknown>> {
  const merged: Record<string, unknown> = { ...hooks };
  const ours = await factoryCommands(hooks, name);
  for (const [event, entries] of Object.entries(plannerHooks(name))) {
    const found = hooks[event];
    merged[event] = [...(Array.isArray(found) ? found.map((entry) => withoutFactoryHooks(entry, ours)).filter((entry) => entry !== undefined) : []), ...entries];
  }
  return merged;
}

// Reject symlinks before reading local settings. Preserve unrelated keys and the file mode.
// Setup checks by path because the planner cannot replace the file between the check and read.
// Write atomically so an interrupted setup cannot leave partial settings.
async function writeSettings(copy: string, name: string, settings: PlannerSettings, skills: { skillOverrides: Record<string, string>; syncClaudeAiSkills: false }): Promise<void> {
  const path = join(copy, SETTINGS);
  const found = await lstat(path).catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? undefined : Promise.reject(error)));
  if (found !== undefined && !found.isFile()) {
    throw new FactoryError('planning_copy_unsafe', `${SETTINGS} in ${name}'s planning copy is a link or not a file: remove it and run sf planner setup again.`);
  }
  let data: unknown = {};
  if (found !== undefined) {
    try {
      data = JSON.parse(await readFile(path, 'utf8'));
    } catch (error) {
      if (!(error instanceof SyntaxError)) {
        throw error;
      }
      data = undefined;
    }
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    throw new FactoryError('planning_copy_unusable', `${SETTINGS} in ${name}'s planning copy is not a JSON object: fix or remove it.`);
  }
  const hooks = 'hooks' in data && isRecord(data.hooks) ? data.hooks : {};
  const written = {
    ...data, permissions: settings.permissions, sandbox: settings.sandbox, enableArtifact: settings.enableArtifact, hooks: await withPlannerHooks(hooks, name), ...skills,
  };
  const mode = found === undefined ? 0o600 : found.mode & 0o777;
  await writeFileAtomicWith(path, async (handle) => {
    await handle.chmod(mode);
    await handle.writeFile(`${JSON.stringify(written, null, 2)}\n`);
  }, mode);
}

// Replace the local MCP registration so setup picks up a rotated token.
async function registerMcp({ name, copy, relative }: Planning, token: string, port: number, env: NodeJS.ProcessEnv): Promise<void> {
  const failed = (output: string): FactoryError =>
    new FactoryError('planner_mcp_failed', `Registering the factory's MCP server for ${name}'s planning copy failed: ${relative(redactMcpToken(output, token))}`);
  const childEnv = withoutHostTokens(env);
  await runClaude(['mcp', 'remove', SERVER_NAME, '--scope', 'local'], copy, childEnv, failed);
  const added = await runClaude(
    ['mcp', 'add', '--scope', 'local', '--transport', 'http', SERVER_NAME, mcpBaseUrl(port), '--header', `Authorization: Bearer ${token}`], copy, childEnv, failed,
  );
  if (added.code !== 0) {
    // Redact the token before taking the error tail so the cut cannot leave a token fragment.
    const tail = (text: string): string => redactMcpToken(text, token).trim().slice(-OUTPUT_CHARS);
    throw failed(tail(added.stderr) || tail(added.stdout));
  }
}

function runClaude(args: string[], cwd: string, env: NodeJS.ProcessEnv, failed: (output: string) => FactoryError): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('claude', args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const keep = (text: string): string => text.slice(-KEPT_OUTPUT_CHARS);
    child.stdout.on('data', (chunk: Buffer) => (stdout = keep(stdout + chunk.toString('utf8'))));
    child.stderr.on('data', (chunk: Buffer) => (stderr = keep(stderr + chunk.toString('utf8'))));
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, CLAUDE_TIMEOUT_MS);
    child.once('error', (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(error.code === 'ENOENT'
        ? new FactoryError('claude_not_found', 'Claude Code (claude) is not on PATH: install it, then run sf planner setup again.')
        : failed(error.code ?? 'claude could not be started'));
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(failed(`claude mcp timed out after ${CLAUDE_TIMEOUT_MS / 1000} s.`));
        return;
      }
      resolve({ code, stdout, stderr });
    });
  });
}
