// Execution configuration, read once when `sf serve` starts.
import type { SandboxSettings } from '@anthropic-ai/claude-agent-sdk';
import { createHash } from 'node:crypto';
import { accessSync, constants, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { FactoryError } from './errors.js';
import { type ForgeSettings, forgeSettings } from './forge.js';
import type { Job } from './jobs.js';
import { DEFAULT_QUEUE_MIN_DISK_GB, DEFAULT_QUEUE_MIN_MEMORY_GB, defaultQueueMaxLoad } from './machine-resources.js';
import { configDir, HANDOFF_OFF_CODE, type HandoffMode } from './registry.js';
import { DEFAULT_RULES_MAX_BYTES } from './rules-docs.js';
import { snapshotSkillFile } from './skills.js';
import type { TaskFixSession, TaskReview } from './task-file.js';

// SF_TOOL_STALL_MIN's default, in minutes (src/tool-stall.ts).
export const DEFAULT_TOOL_STALL_MIN = 10;
// The defaults of SF_QUICK_FIX_MAX_LINES and SF_QUICK_FIX_MAX_FILES (src/quick-fix.ts).
export const DEFAULT_QUICK_FIX_MAX_LINES = 30;
export const DEFAULT_QUICK_FIX_MAX_FILES = 2;

export interface Config {
  stateDir: string;
  checkAfterStartMin: number;
  checkAfterFixMin: number;
  maxTurns: number;
  // Continuations the factory sends by itself after an Implementer turn ended at maxTurns while
  // making progress, per chain of turns (SF_TURN_LIMIT_CONTINUES); 0 turns them off.
  turnLimitContinues: number;
  // Minutes a Bash call of the Implementer may stay open with no command process before the runner
  // ends the turn and sends its instruction again (SF_TOOL_STALL_MIN); 0 turns the watch off. A
  // Config without it (the tests' literals) counts as DEFAULT_TOOL_STALL_MIN. This and the quick
  // fix's bound below hold where the job's workflow froze none (src/execution/workflow-step-model.ts).
  toolStallMin?: number;
  maxIterations: number;
  // The bound of a quick fix's change since the hand-over (sf quickfix, src/quick-fix.ts): added plus
  // deleted lines (SF_QUICK_FIX_MAX_LINES) and files (SF_QUICK_FIX_MAX_FILES).
  quickFixMaxLines: number;
  quickFixMaxFiles: number;
  // Claude Code executable for the Implementer; undefined uses the SDK's bundled binary.
  claudePath: string | undefined;
  // Claude Code's sandbox for every Implementer turn; undefined with SF_SANDBOX=off.
  sandbox: SandboxSettings | undefined;
  // The model of every Implementer turn (SF_MODEL, passed as is); undefined uses the user's Claude
  // Code default.
  model: string | undefined;
  // Where the worktree of every job is created: <root>/<workspace>/<ticket> (SF_WORKTREE_ROOT).
  worktreeRoot: string;
  // Live jobs per workspace (SF_MAX_JOBS).
  maxJobs: number;
  // Extra sensitive path globs (SF_SENSITIVE_PATHS), on top of rules.ts.
  sensitivePaths: string[];
  // The Claude review of every published iteration; false with SF_REVIEW=off.
  review: boolean;
  // Which tickets the Claude review runs on (SF_CLAUDE_REVIEW): ticket, the default, only
  // those whose Task file says review: claude; always every ticket but those that say review: codex.
  // On the workflow engine a settings file's reviews.claude_review comes before it (claudeReviewDecision).
  // A Config without it (the tests' literals) counts as always.
  claudeReview?: 'ticket' | 'always';
  // The session of the Implementer's fix rounds (SF_FIX_SESSION): resume, the default, the job's one
  // session; fresh a new session per fix round; alternate one of the two per ticket. A Config without
  // it (the tests' literals) counts as resume.
  fixSession?: FixSessionSetting;
  // The model of the review (SF_REVIEW_MODEL, passed as is); undefined uses the user's default.
  reviewModel: string | undefined;
  // The reasoning effort of the Claude sessions that judge a job's code (SF_REVIEW_EFFORT, high by
  // default): the review, the simplification pass, the last review and the Task check. A Config
  // without it (the tests' literals) passes no effort.
  reviewEffort?: ReviewEffort;
  // maxTurns of the review (SF_REVIEW_MAX_TURNS).
  reviewMaxTurns: number;
  // The code-review skill file whose method both reviewers follow (SF_REVIEW_SKILL, reviewSkillPath);
  // undefined: none (SF_REVIEW_SKILL empty, or a Config made by hand).
  reviewSkill?: string | undefined;
  // SF_REVIEW_SKILL was set (empty too): reviewSkill is then the user's override, which wins over the
  // reviewers' roles whatever its value, the snapshot's own path included (src/review.ts, reviewerSkills).
  reviewSkillSet?: boolean;
  // The simplification pass after the deciding clean verdict of a job with review fixes;
  // opt-in: true only with SF_SIMPLIFY=on exactly. Its model and maxTurns are the review's.
  simplify: boolean;
  // maxTurns of the Task check (SF_TASK_CHECK_MAX_TURNS); its model is reviewModel.
  taskCheckMaxTurns: number;
  // The automatic Task checks of sf serve (SF_TASK_CHECK_AUTO): on by default; false keeps
  // the check manual (Check on the board, sf check-task).
  taskCheckAuto: boolean;
  // The automatic checks that run at once over every workspace, 1-4 (SF_TASK_CHECK_PARALLEL).
  taskCheckParallel: number;
  // The Codex check of a Task not written by ChatGPT's write_task (SF_TASK_CHECK_CODEX): auto runs
  // it, off never; a Config without it (the tests' literals) counts as off.
  taskCheckCodex?: 'auto' | 'off';
  // The follow-up re-checks of the automatic Task checks (SF_TASK_CHECK_FOLLOW_UP, src/task-check.ts):
  // on by default; a Config without it (the tests' literals) counts as off.
  taskCheckFollowUp?: boolean;
  // The bytes of rule file content given to the agents at most (SF_RULES_MAX_BYTES).
  rulesMaxBytes: number;
  // sf serve's daily refresh of each workspace's findings checklist (SF_FINDINGS_CHECKLIST,
  // src/findings-checklist.ts): on by default; a Config without it (the tests' literals) counts as on.
  findingsChecklist?: boolean;
  // The Codex gate, beside the Claude review in the same round: the executable, or why the gate is off.
  gate: Gate;
  // The model of the gate (SF_CODEX_MODEL, passed as --model); undefined uses Codex's default.
  codexModel: string | undefined;
  // The reasoning effort of the Codex gate and the Codex Task check (SF_CODEX_EFFORT, passed as
  // -c model_reasoning_effort); undefined leaves it to Codex's own config. A Config without it (the
  // tests' literals) passes none.
  codexEffort?: CodexEffort;
  // The gate's fix rounds without progress per job, its first fix not counted; the one that reaches
  // it is not applied (SF_GATE_MAX_ROUNDS).
  gateMaxRounds: number;
  // The gate's token budget for every started 2000 changed lines of a job's change (SF_GATE_MAX_TOKENS).
  gateMaxTokens: number;
  // How long one gate run may take (SF_GATE_TIMEOUT_MS).
  gateTimeoutMs: number;
  // How long one run of a workspace's test command may take from the test lane's grant on, and one on
  // GitHub's machines from the moment it is seen there (the wait for either lane does not count)
  // (SF_TEST_TIMEOUT_MS); loadConfig always sets it, a Config made by hand may leave it to
  // DEFAULT_TEST_TIMEOUT_MS.
  testTimeoutMs?: number;
  // The test lanes (SF_TEST_LANE, src/test-lane.ts): on this machine MR preparation's test runs and the
  // merge checks take turns, a waiting merge check first, and the test runs that go to GitHub's machines
  // take turns there. loadConfig always sets it; a Config without it (the tests' literals) runs without
  // either lane.
  testLane?: boolean;
  // How long one run of a workspace's e2e command may take from the e2e lock's grant on
  // (SF_E2E_TIMEOUT_MS); loadConfig always sets it, a Config made by hand may leave it to
  // DEFAULT_E2E_TIMEOUT_MS.
  e2eTimeoutMs?: number;
  // The gate level (SF_GATE_LEVEL): auto by the risk of each iteration's change
  // (src/gate-level.ts), or full for every iteration.
  gateLevel: 'auto' | 'full';
  // Extra path globs that make an iteration full (SF_GATE_FULL_PATHS).
  gateFullPaths: string[];
  // The Git hosts' tokens and API bases for the merge requests.
  forge: ForgeSettings;
  // SF_HANDOFF: checkout, the default, hands a job ready for review over to the
  // workspace's checkout on its branch; off leaves it in ready_for_human_review.
  handoff: HandoffMode;
  // The smoke's sandbox probe command (SF_SMOKE_PROBE_ALLOW), allowed past the permission
  // check of the Implementer, whose session it puts in dontAsk; undefined everywhere but
  // in sf smoke's own state (smokeProbeAllow).
  smokeProbeAllow: string | undefined;
  // The run queue's resource gate (src/machine-resources.ts): the most 5-minute load, the least
  // available memory and the least free space of the state directory, in GB, under which a queued
  // ticket starts (SF_QUEUE_MAX_LOAD, SF_QUEUE_MIN_MEMORY_GB, SF_QUEUE_MIN_DISK_GB; 0 turns one off).
  // loadConfig always sets them; a Config made by hand takes the defaults.
  queueMaxLoad?: number;
  queueMinMemoryGb?: number;
  queueMinDiskGb?: number;
  // Where each setting of SOURCED_SETTINGS comes from, by its environment name (the Workflow page's
  // settings, src/dashboard-workflow.ts): environment when the environment loadConfig read (the
  // environment file's values merged in by loadEnvFile included) sets it to a nonempty value, default
  // when it is missing or empty. loadConfig always sets it; a Config made by hand may leave it out
  // (each source then not known).
  sources?: Readonly<Partial<Record<SourcedSetting, 'environment' | 'default'>>>;
}

// The settings whose source Config.sources records: those the Workflow page resolves for a
// workflow's planning stages, action bindings and caps, and for the switch of a Simplify step
// (src/dashboard-workflow.ts), those of the limits a workflow claim resolves (src/workflow-schema.ts's
// LIMIT_POLICIES), and those of a job's reviews (src/dashboard-workflow-reviews.ts).
export const SOURCED_SETTINGS = [
  'SF_MODEL', 'SF_MAX_TURNS', 'SF_TURN_LIMIT_CONTINUES', 'SF_FIX_SESSION', 'SF_MAX_ITERATIONS', 'SF_REVIEW_MODEL', 'SF_REVIEW_EFFORT', 'SF_REVIEW_MAX_TURNS',
  'SF_CODEX_MODEL', 'SF_CODEX_EFFORT', 'SF_GATE_TIMEOUT_MS', 'SF_GATE_MAX_TOKENS', 'SF_GATE_MAX_ROUNDS', 'SF_TEST_TIMEOUT_MS', 'SF_TEST_LANE', 'SF_E2E_TIMEOUT_MS',
  'SF_HANDOFF', 'SF_TASK_CHECK_AUTO', 'SF_TASK_CHECK_MAX_TURNS', 'SF_TASK_CHECK_CODEX', 'SF_RULES_MAX_BYTES', 'SF_PLANNING_DIR', 'SF_MAX_JOBS', 'SF_QUEUE_MAX_LOAD', 'SF_QUEUE_MIN_MEMORY_GB',
  'SF_QUEUE_MIN_DISK_GB', 'SF_DASHBOARD_CHROME', 'SF_SIMPLIFY', 'SF_QUICK_FIX_MAX_LINES', 'SF_QUICK_FIX_MAX_FILES', 'SF_TOOL_STALL_MIN',
  'SF_CLAUDE_REVIEW', 'SF_GATE_LEVEL', 'SF_GATE_FULL_PATHS', 'SF_SENSITIVE_PATHS',
] as const;
export type SourcedSetting = (typeof SOURCED_SETTINGS)[number];

// Each setting of SOURCED_SETTINGS: environment when env sets it to a nonempty value, else default.
export function settingSources(env: NodeJS.ProcessEnv = process.env): Record<SourcedSetting, 'environment' | 'default'> {
  return Object.fromEntries(SOURCED_SETTINGS.map((name) => [name, (env[name] ?? '') !== '' ? 'environment' : 'default'])) as Record<SourcedSetting, 'environment' | 'default'>;
}

// The gate: on with its Codex executable, or off with why (missing: no executable was found).
export type Gate = { on: true; codexPath: string } | { on: false; reason: string; missing?: true };

// SF_SANDBOX_ALLOW_READ: comma-separated paths relative to the home directory that a job's
// sandboxed commands may still read there (toolchains beyond the default ones, such as
// .m2/repository,.gradle/caches). Entries are trimmed and empty ones dropped; an absolute entry, or
// one with a ".." segment or a "~", or one that names the home directory itself (".") is refused
// with invalid_config. Whether an entry touches a
// denied path is checked where the denials are built (src/sandbox-denials.ts).
export function sandboxAllowRead(env: NodeJS.ProcessEnv = process.env): string[] {
  const entries = globList(env.SF_SANDBOX_ALLOW_READ);
  for (const entry of entries) {
    if (isAbsolute(entry) || entry.includes('~') || entry.split(/[\\/]/).includes('..')) {
      throw new FactoryError('invalid_config', `SF_SANDBOX_ALLOW_READ has an invalid entry "${entry}": it must be a path relative to the home directory, without ".." or "~".`);
    }
    // The home directory itself (".", "./"): it would keep the whole home readable.
    if (entry.split(/[\\/]/).every((segment) => segment === '' || segment === '.')) {
      throw new FactoryError('invalid_config', `SF_SANDBOX_ALLOW_READ has an invalid entry "${entry}": it names the home directory itself, not a folder in it.`);
    }
  }
  return entries;
}

// Domains sandboxed commands may reach: the npm registry and SF_SANDBOX_DOMAINS (comma-separated).
// The factory's own fetch and push run outside the sandbox, so the Git host is not needed. Binding
// local ports and every Unix socket is allowed, so the repository's own tests can start servers on
// loopback and on Unix sockets: Linux cannot allow sockets by path (allowUnixSockets is macOS
// only), so the user's sockets (D-Bus, docker, tailscaled, agents, tmux) are kept out by denying
// their locations for reading instead (src/sandbox-denials.ts). No command runs outside the sandbox: with
// allowUnsandboxedCommands false the CLI ignores dangerouslyDisableSandbox, and a project's
// .claude/settings.json (which the Implementer can write in its worktree) can neither switch the
// sandbox off nor widen it, so the path denials hold for Bash.
export function sandboxSettings(env: NodeJS.ProcessEnv = process.env): SandboxSettings | undefined {
  if (env.SF_SANDBOX === 'off') {
    return undefined;
  }
  const extra = (env.SF_SANDBOX_DOMAINS ?? '').split(',').map((domain) => domain.trim()).filter((domain) => domain !== '');
  for (const domain of extra) {
    if (!/^(\*\.)?[A-Za-z0-9.-]+$/.test(domain)) {
      throw new FactoryError('invalid_config', `SF_SANDBOX_DOMAINS has an invalid domain "${domain}".`);
    }
  }
  return {
    enabled: true,
    failIfUnavailable: true,
    autoAllowBashIfSandboxed: true,
    allowUnsandboxedCommands: false,
    // The flag settings outrank the user's: filesystem isolation, which carries the path denials,
    // stays on whatever ~/.claude/settings.json says.
    filesystem: { disabled: false },
    network: { allowedDomains: [...new Set(['registry.npmjs.org', ...extra])], allowLocalBinding: true, allowAllUnixSockets: true },
  };
}

export function stateDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.SF_STATE_DIR) {
    return env.SF_STATE_DIR;
  }
  return join(env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'software-factory');
}

// The state directory sf smoke makes for its run: <tmpdir>/sf-smoke-<suffix>/state.
const SMOKE_DIR = /^sf-smoke-[^/]+$/;

// SF_SMOKE_PROBE_ALLOW: the smoke's probe command, which the Implementer may run without the
// permission check (the sandbox still holds it); the only switch to the smoke's dontAsk session.
// Honoured only when the state directory is the one sf smoke made for its run, both sides resolved
// (a symlinked tmpdir still matches); a real install's state directory never is, and any realpath
// error ignores it. Empty is unset.
export function smokeProbeAllow(env: NodeJS.ProcessEnv, dir: string): string | undefined {
  const command = env.SF_SMOKE_PROBE_ALLOW;
  if (command === undefined || command === '') {
    return undefined;
  }
  let real: string;
  let tmp: string;
  try {
    real = realpathSync(dir);
    tmp = realpathSync(tmpdir());
  } catch { // any realpath error: no allowance
    return undefined;
  }
  const name = basename(dirname(real));
  return SMOKE_DIR.test(name) && real === join(tmp, name, 'state') ? command : undefined;
}

export function worktreeRoot(env: NodeJS.ProcessEnv = process.env): string {
  if (env.SF_WORKTREE_ROOT) {
    if (!isAbsolute(env.SF_WORKTREE_ROOT)) {
      throw new FactoryError('invalid_config', 'SF_WORKTREE_ROOT must be an absolute path.');
    }
    return env.SF_WORKTREE_ROOT;
  }
  return join(stateDir(env), 'worktrees');
}

// Where the planning copies live: SF_PLANNING_DIR (absolute), else ~/planning.
export function planningDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.SF_PLANNING_DIR) {
    if (!isAbsolute(env.SF_PLANNING_DIR)) {
      throw new FactoryError('invalid_config', 'SF_PLANNING_DIR must be an absolute path.');
    }
    return env.SF_PLANNING_DIR;
  }
  return join(env.HOME || homedir(), 'planning');
}

// Comma-separated globs; empty entries are dropped.
function globList(raw: string | undefined): string[] {
  return (raw ?? '').split(',').map((pattern) => pattern.trim()).filter((pattern) => pattern !== '');
}

// SF_SENSITIVE_PATHS: globs added to the sensitive paths of src/rules.ts.
export function sensitivePaths(env: NodeJS.ProcessEnv = process.env): string[] {
  return globList(env.SF_SENSITIVE_PATHS);
}

// SF_GATE_FULL_PATHS: globs that make an iteration's gate level full, as SF_SENSITIVE_PATHS.
export function gateFullPaths(env: NodeJS.ProcessEnv = process.env): string[] {
  return globList(env.SF_GATE_FULL_PATHS);
}

// SF_GATE_LEVEL: auto (the default) or full.
export function gateLevelSetting(env: NodeJS.ProcessEnv = process.env): Config['gateLevel'] {
  const mode = env.SF_GATE_LEVEL || 'auto';
  if (mode !== 'auto' && mode !== 'full') {
    throw new FactoryError('invalid_config', `SF_GATE_LEVEL must be auto or full, got "${mode}".`);
  }
  return mode;
}

// The environment file every sf command reads before anything else: SF_ENV_FILE, or
// <config dir>/auth.env (its historical name; it holds any SF_* setting). KEY=VALUE lines, "#" comments, an
// optional "export " prefix, single or double quotes around the value. A variable already set
// in the environment wins. Returns the names it set; a missing file sets nothing. Any other line is
// refused by its number, never by what it holds: it may be a secret pasted without its name.
export function parseEnvFile(text: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const [index, raw] of text.split('\n').entries()) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) {
      continue;
    }
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (match === null) {
      throw new FactoryError('invalid_env_file', `Not a KEY=VALUE line: line ${index + 1}.`);
    }
    let value = match[2]!.trim();
    if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
      value = value.slice(1, -1);
    }
    values[match[1]!] = value;
  }
  return values;
}

export function envFilePath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.SF_ENV_FILE !== undefined) {
    return env.SF_ENV_FILE === '' ? undefined : env.SF_ENV_FILE;
  }
  return join(configDir(env), 'auth.env');
}

export function loadEnvFile(env: NodeJS.ProcessEnv = process.env, path = envFilePath(env)): string[] {
  if (path === undefined) {
    return [];
  }
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw error;
  }
  const set: string[] = [];
  for (const [name, value] of Object.entries(parseEnvFile(text))) {
    if (env[name] === undefined) {
      env[name] = value;
      set.push(name);
    }
  }
  return set;
}

function positiveInteger(env: NodeJS.ProcessEnv, name: string, fallback: number, max = 100000): number {
  const raw = env[name];
  if (raw === undefined || raw === '') {
    return fallback;
  }
  if (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > max) {
    throw new FactoryError('invalid_config', `${name} must be a positive integer, got "${raw}".`);
  }
  return Number(raw);
}

// A number of zero or more, digits with an optional decimal part (the resource gate's thresholds).
function resourceSetting(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') {
    return fallback;
  }
  const value = Number(raw);
  if (!/^\d+(?:\.\d+)?$/.test(raw) || !Number.isFinite(value)) {
    throw new FactoryError('invalid_config', `${name} must be a non-negative number, got "${raw}".`);
  }
  return value;
}

// A whole number from 0 to max.
function countSetting(env: NodeJS.ProcessEnv, name: string, fallback: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') {
    return fallback;
  }
  if (!/^\d+$/.test(raw) || Number(raw) > max) {
    throw new FactoryError('invalid_config', `${name} must be a whole number from 0 to ${max}, got "${raw}".`);
  }
  return Number(raw);
}

// An executable regular file.
function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch { // missing or not executable: false
    return false;
  }
}

// The gate (SF_GATE: codex, the default, or off): the executable is SF_CODEX (an absolute path) or
// codex on PATH; when there is none the gate is off, with missing set.
export function gateConfig(env: NodeJS.ProcessEnv = process.env): Gate {
  const mode = env.SF_GATE || 'codex';
  if (mode === 'off') {
    return { on: false, reason: 'SF_GATE=off' };
  }
  if (mode !== 'codex') {
    throw new FactoryError('invalid_config', `SF_GATE must be codex or off, got "${mode}".`);
  }
  const configured = env.SF_CODEX || undefined;
  if (configured !== undefined) {
    if (!isAbsolute(configured)) {
      throw new FactoryError('invalid_config', 'SF_CODEX must be an absolute path.');
    }
    return executable(configured) ? { on: true, codexPath: configured } : { on: false, reason: `SF_CODEX ${configured} is not an executable file`, missing: true };
  }
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (dir !== '' && isAbsolute(dir) && executable(join(dir, 'codex'))) {
      return { on: true, codexPath: join(dir, 'codex') };
    }
  }
  return { on: false, reason: 'no codex on PATH; set SF_CODEX', missing: true };
}

// SF_CLAUDE_REVIEW: ticket (the default) or always.
export function claudeReviewSetting(env: NodeJS.ProcessEnv = process.env): NonNullable<Config['claudeReview']> {
  const mode = env.SF_CLAUDE_REVIEW || 'ticket';
  if (mode !== 'ticket' && mode !== 'always') {
    throw new FactoryError('invalid_config', `SF_CLAUDE_REVIEW must be ticket or always, got "${mode}".`);
  }
  return mode;
}

// Why a step does not run that the job's frozen workflow has off (enabled: false), whoever turned it
// off: a settings file or the Task's own override.
export const OFF_BY_WORKFLOW = 'the job\'s workflow turns it off';

// Which of the two reviews a job's workflow turns off.
export interface ReviewsOff { claude: boolean; codex: boolean }

// Whether the Claude review runs on a job, decided at Start from the setting, the Task
// file's review (taskReview), the gate and, on the workflow engine, what the job's workflow turns off
// (off) and what the settings files say (declared: its merged reviews.claude_review), with the reason
// for the job's review_setup event. With the gate off, by its setting or by the workflow, Claude
// reviews every job; otherwise review: claude and review: codex win, then declared, then
// SF_CLAUDE_REVIEW (absent: always). Never yes for a Claude review that off turns off.
export function claudeReviewDecision(config: Pick<Config, 'claudeReview' | 'gate'>, review: TaskReview | undefined, off?: ReviewsOff, declared?: Config['claudeReview']): { claude_review: boolean; reason: string } {
  const chosen = claudeReviewChoice(config, review, off?.codex === true, declared);
  return chosen.claude_review && off?.claude === true ? { claude_review: false, reason: 'the job\'s workflow turns the Claude review off' } : chosen;
}

// The choice of claudeReviewDecision before the workflow's word on the Claude review itself.
function claudeReviewChoice(config: Pick<Config, 'claudeReview' | 'gate'>, review: TaskReview | undefined, gateOff: boolean, declared: Config['claudeReview']): { claude_review: boolean; reason: string } {
  if (gateOff || !config.gate.on) {
    return { claude_review: true, reason: `the gate is off (${gateOff || config.gate.on ? OFF_BY_WORKFLOW : config.gate.reason})` };
  }
  if (review !== undefined) {
    return { claude_review: review === 'claude', reason: `the Task file says review: ${review}` };
  }
  if (declared !== undefined) {
    return { claude_review: declared === 'always', reason: `the job's workflow says claude_review: ${declared}` };
  }
  const setting = config.claudeReview ?? 'always';
  return { claude_review: setting === 'always', reason: `SF_CLAUDE_REVIEW=${setting}` };
}

export type FixSessionSetting = 'resume' | 'fresh' | 'alternate';

// SF_FIX_SESSION: resume (the default), fresh or alternate.
export function fixSessionSetting(env: NodeJS.ProcessEnv = process.env): FixSessionSetting {
  const mode = env.SF_FIX_SESSION || 'resume';
  if (mode !== 'resume' && mode !== 'fresh' && mode !== 'alternate') {
    throw new FactoryError('invalid_config', `SF_FIX_SESSION must be resume, fresh or alternate, got "${mode}".`);
  }
  return mode;
}

export type ReviewEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

// SF_REVIEW_EFFORT: low, medium, high (the default, also when empty), xhigh or max.
export function reviewEffortSetting(env: NodeJS.ProcessEnv = process.env): ReviewEffort {
  const effort = env.SF_REVIEW_EFFORT || 'high';
  if (effort !== 'low' && effort !== 'medium' && effort !== 'high' && effort !== 'xhigh' && effort !== 'max') {
    throw new FactoryError('invalid_config', `SF_REVIEW_EFFORT must be low, medium, high, xhigh or max, got "${effort}".`);
  }
  return effort;
}

export type CodexEffort = 'low' | 'medium' | 'high' | 'xhigh';

// SF_CODEX_EFFORT: low, medium, high or xhigh; unset or empty gives none (Codex's own config decides).
export function codexEffortSetting(env: NodeJS.ProcessEnv = process.env): CodexEffort | undefined {
  const effort = env.SF_CODEX_EFFORT;
  if (!effort) return undefined;
  if (effort !== 'low' && effort !== 'medium' && effort !== 'high' && effort !== 'xhigh') {
    throw new FactoryError('invalid_config', `SF_CODEX_EFFORT must be low, medium, high or xhigh, got "${effort}".`);
  }
  return effort;
}

// The session of a job's fix rounds, decided at Start from the Task file's fix_session
// (taskFixSession), which wins, and SF_FIX_SESSION (absent: resume), with the reason for the job's
// fix_session_setup event. alternate is fresh when the first byte of sha256("<workspace>/<ticket>")
// is even, else resume: the same ticket always gets the same arm.
export function fixSessionDecision(config: Pick<Config, 'fixSession'>, task: TaskFixSession | undefined, workspace: string, ticket: string): { fix_session: TaskFixSession; reason: 'setting' | 'task' | 'alternate' } {
  if (task !== undefined) {
    return { fix_session: task, reason: 'task' };
  }
  const setting = config.fixSession ?? 'resume';
  if (setting !== 'alternate') {
    return { fix_session: setting, reason: 'setting' };
  }
  const first = createHash('sha256').update(`${workspace}/${ticket}`).digest()[0]!;
  return { fix_session: first % 2 === 0 ? 'fresh' : 'resume', reason: 'alternate' };
}

// SF_REVIEW_SKILL: the code-review skill file of the reviewers, read at each review; unset, the
// skills snapshot's (src/skills.ts), which a reviewer reads in the folder its job pinned and only when
// its role chose code-review (src/review.ts, reviewerSkills); set, it wins for both reviewers; empty, none.
export function reviewSkillPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const path = env.SF_REVIEW_SKILL ?? snapshotSkillFile(stateDir(env), 'code-review');
  return path === '' ? undefined : path;
}

// SF_RULES_MAX_BYTES: the bytes of rule file content the agents are given at most.
export function rulesMaxBytes(env: NodeJS.ProcessEnv = process.env): number {
  return positiveInteger(env, 'SF_RULES_MAX_BYTES', DEFAULT_RULES_MAX_BYTES, 16 * 1024 * 1024);
}

// SF_HEALTH: sf serve's health checks, on (the default) or off (the tests' own sf serves:
// no check spawns the fake CLIs). sf health runs its checks whatever it says.
export function healthSetting(env: NodeJS.ProcessEnv = process.env): boolean {
  const mode = env.SF_HEALTH || 'on';
  if (mode !== 'on' && mode !== 'off') {
    throw new FactoryError('invalid_config', `SF_HEALTH must be on or off, got "${mode}".`);
  }
  return mode === 'on';
}

// SF_KEEP_AWAKE: on (the default: sf serve keeps the laptop from sleeping while a job runs,
// src/keep-awake.ts) or off (the tests' own sf serves).
export function keepAwakeSetting(env: NodeJS.ProcessEnv = process.env): boolean {
  const mode = env.SF_KEEP_AWAKE || 'on';
  if (mode !== 'on' && mode !== 'off') {
    throw new FactoryError('invalid_config', `SF_KEEP_AWAKE must be on or off, got "${mode}".`);
  }
  return mode === 'on';
}

// SF_TUNNEL: auto (the default: sf serve runs the ChatGPT tunnel when it has a tunnel profile) or
// off (no tunnel in sf serve).
export function tunnelSetting(env: NodeJS.ProcessEnv = process.env): 'auto' | 'off' {
  const mode = env.SF_TUNNEL || 'auto';
  if (mode !== 'auto' && mode !== 'off') {
    throw new FactoryError('invalid_config', `SF_TUNNEL must be auto or off, got "${mode}".`);
  }
  return mode;
}

// SF_PLANNER_TRUST: ask (the default: the user accepts Claude Code's trust dialog of a planning
// copy, sf planner trust) or auto (sf planner setup and start accept it for the factory's own copies).
export function plannerTrustSetting(env: NodeJS.ProcessEnv = process.env): 'ask' | 'auto' {
  const mode = env.SF_PLANNER_TRUST || 'ask';
  if (mode !== 'ask' && mode !== 'auto') {
    throw new FactoryError('invalid_config', `SF_PLANNER_TRUST must be ask or auto, got "${mode}".`);
  }
  return mode;
}

// SF_TASK_CHECK_AUTO: on (the default) or off.
export function taskCheckAutoSetting(env: NodeJS.ProcessEnv = process.env): boolean {
  const mode = env.SF_TASK_CHECK_AUTO || 'on';
  if (mode !== 'on' && mode !== 'off') {
    throw new FactoryError('invalid_config', `SF_TASK_CHECK_AUTO must be on or off, got "${mode}".`);
  }
  return mode === 'on';
}

// SF_FINDINGS_CHECKLIST: on (the default) or off.
export function findingsChecklistSetting(env: NodeJS.ProcessEnv = process.env): boolean {
  const mode = env.SF_FINDINGS_CHECKLIST || 'on';
  if (mode !== 'on' && mode !== 'off') {
    throw new FactoryError('invalid_config', `SF_FINDINGS_CHECKLIST must be on or off, got "${mode}".`);
  }
  return mode === 'on';
}

// SF_TASK_CHECK_CODEX: auto or off (the default).
export function taskCheckCodexSetting(env: NodeJS.ProcessEnv = process.env): 'auto' | 'off' {
  const mode = env.SF_TASK_CHECK_CODEX || 'off';
  if (mode !== 'auto' && mode !== 'off') {
    throw new FactoryError('invalid_config', `SF_TASK_CHECK_CODEX must be auto or off, got "${mode}".`);
  }
  return mode;
}

// SF_TASK_CHECK_FOLLOW_UP: on (the default, also empty) or off.
export function taskCheckFollowUpSetting(env: NodeJS.ProcessEnv = process.env): boolean {
  const mode = env.SF_TASK_CHECK_FOLLOW_UP || 'on';
  if (mode !== 'on' && mode !== 'off') {
    throw new FactoryError('invalid_config', `SF_TASK_CHECK_FOLLOW_UP must be on or off, got "${mode}".`);
  }
  return mode === 'on';
}

// SF_TEST_LANE: on (the default, also empty) or off.
export function testLaneSetting(env: NodeJS.ProcessEnv = process.env): boolean {
  const mode = env.SF_TEST_LANE || 'on';
  if (mode !== 'on' && mode !== 'off') {
    throw new FactoryError('invalid_config', `SF_TEST_LANE must be on or off, got "${mode}".`);
  }
  return mode === 'on';
}

// SF_TEST_HEAP_MB: the old-space heap of Node in a test run, in MB (--max-old-space-size in the
// run's NODE_OPTIONS, src/test-command.ts): 1 to 100000, 4096 when unset or empty, or off (no flag).
export const DEFAULT_TEST_HEAP_MB = 4096;
export function testHeapMb(env: NodeJS.ProcessEnv = process.env): number | 'off' {
  return env.SF_TEST_HEAP_MB === 'off' ? 'off' : positiveInteger(env, 'SF_TEST_HEAP_MB', DEFAULT_TEST_HEAP_MB, 100000);
}

const MEMORY_SUFFIXES: Record<string, bigint> = { '': 1n, K: 1n << 10n, M: 1n << 20n, G: 1n << 30n, T: 1n << 40n };
// The bytes of a size: digits with an optional binary suffix K, M, G or T; undefined for other text
// and for a size past Number.MAX_SAFE_INTEGER bytes.
function sizeInBytes(raw: string): number | undefined {
  const size = /^(\d+)([KMGT]?)$/.exec(raw);
  const bytes = size === null ? undefined : BigInt(size[1]!) * MEMORY_SUFFIXES[size[2]!]!;
  return bytes === undefined || bytes > BigInt(Number.MAX_SAFE_INTEGER) ? undefined : Number(bytes);
}

// SF_SERVICE_MEMORY_MAX: MemoryMax= of the systemd service (its memory.conf drop-in, src/service.ts):
// 75% when unset or empty; off (no MemoryMax line); a whole percentage from 1% to 100%; or a
// positive number of bytes with an optional binary suffix K, M, G or T, at most
// Number.MAX_SAFE_INTEGER bytes. The valid text itself is returned, as systemd reads it.
export const DEFAULT_SERVICE_MEMORY_MAX = '75%';
export function serviceMemoryMax(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.SF_SERVICE_MEMORY_MAX;
  if (raw === undefined || raw === '') {
    return DEFAULT_SERVICE_MEMORY_MAX;
  }
  if (raw === 'off') {
    return raw;
  }
  const percent = /^(\d+)%$/.exec(raw);
  if (percent !== null && Number(percent[1]) >= 1 && Number(percent[1]) <= 100) {
    return raw;
  }
  if ((sizeInBytes(raw) ?? 0) >= 1) {
    return raw;
  }
  throw new FactoryError('invalid_config', `SF_SERVICE_MEMORY_MAX must be off, a whole percentage from 1% to 100%, or a positive number of bytes with an optional suffix K, M, G or T (at most ${Number.MAX_SAFE_INTEGER} bytes), got "${raw}".`);
}

// SF_PROCESS_MEMORY_MAX: the memory each single process that sf serve starts, and sf serve itself, may
// ask for (src/process-limit.ts), in bytes, or off: 15G when unset or empty. At least 1G: Node alone
// asks for about 0.6 GB when it starts, so a forgotten suffix would end every sf serve at once.
export const DEFAULT_PROCESS_MEMORY_MAX = '15G';
const MIN_PROCESS_MEMORY_BYTES = 2 ** 30;
export function processMemoryMax(env: NodeJS.ProcessEnv = process.env): number | 'off' {
  const raw = env.SF_PROCESS_MEMORY_MAX || DEFAULT_PROCESS_MEMORY_MAX;
  if (raw === 'off') {
    return raw;
  }
  const bytes = sizeInBytes(raw);
  if (bytes === undefined || bytes < MIN_PROCESS_MEMORY_BYTES) {
    throw new FactoryError('invalid_config', `SF_PROCESS_MEMORY_MAX must be off, or a number of bytes from 1G up, with an optional suffix K, M, G or T (at most ${Number.MAX_SAFE_INTEGER} bytes), got "${raw}".`);
  }
  return bytes;
}

// SF_TEST_TIMEOUT_MS: 30 minutes by default, at most 4 hours.
export const DEFAULT_TEST_TIMEOUT_MS = 30 * 60_000;
export const MAX_TEST_TIMEOUT_MS = 4 * 60 * 60_000;
// SF_E2E_TIMEOUT_MS: 1 to 14400000 (4 hours), 1800000 (30 minutes) by default; for example
// SF_E2E_TIMEOUT_MS=3600000 gives each e2e run an hour.
export const DEFAULT_E2E_TIMEOUT_MS = 30 * 60_000;
export const MAX_E2E_TIMEOUT_MS = 4 * 60 * 60_000;

// The most automatic Task checks at once (SF_TASK_CHECK_PARALLEL).
export const MAX_TASK_CHECK_PARALLEL = 4;

// SF_HANDOFF: checkout (the default) or off.
export function handoffSetting(env: NodeJS.ProcessEnv = process.env): Config['handoff'] {
  const mode = env.SF_HANDOFF || 'checkout';
  if (mode !== 'checkout' && mode !== 'off') {
    throw new FactoryError('invalid_config', `SF_HANDOFF must be checkout or off, got "${mode}".`);
  }
  return mode;
}

// Whether the settings hand a job of a workspace over at ready: the workspace's handoff in
// workspaces.json wins over SF_HANDOFF. undefined: they do; else the notice that names the
// setting which turned it off (the job's handoff_skipped, shown by sf status and the dashboard).
export function handoffOffNotice(own: HandoffMode | undefined, global: HandoffMode, ticket: string): NonNullable<Job['handoff_skipped']> | undefined {
  if ((own ?? global) === 'checkout') {
    return undefined;
  }
  return {
    code: HANDOFF_OFF_CODE,
    message: own === 'off' ? `${ticket}: ready; hand-over off for this workspace (handoff "off" in workspaces.json)` : `${ticket}: ready; hand-over off (SF_HANDOFF=off)`,
  };
}

// The notice of a job whose workflow turns the hand-over off, where handoffOffNotice has none.
export const handoffOffByWorkflow = (ticket: string): NonNullable<Job['handoff_skipped']> => ({ code: HANDOFF_OFF_CODE, message: `${ticket}: ready; hand-over off (${OFF_BY_WORKFLOW})` });

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const claudePath = env.SF_CLAUDE || undefined;
  if (claudePath !== undefined && !isAbsolute(claudePath)) {
    throw new FactoryError('invalid_config', 'SF_CLAUDE must be an absolute path.');
  }
  return {
    stateDir: stateDir(env),
    checkAfterStartMin: positiveInteger(env, 'SF_CHECK_AFTER_START_MIN', 15),
    checkAfterFixMin: positiveInteger(env, 'SF_CHECK_AFTER_FIX_MIN', 5),
    maxTurns: positiveInteger(env, 'SF_MAX_TURNS', 150),
    turnLimitContinues: countSetting(env, 'SF_TURN_LIMIT_CONTINUES', 1, 10),
    toolStallMin: countSetting(env, 'SF_TOOL_STALL_MIN', DEFAULT_TOOL_STALL_MIN, 60),
    maxIterations: positiveInteger(env, 'SF_MAX_ITERATIONS', 3),
    quickFixMaxLines: positiveInteger(env, 'SF_QUICK_FIX_MAX_LINES', DEFAULT_QUICK_FIX_MAX_LINES),
    quickFixMaxFiles: positiveInteger(env, 'SF_QUICK_FIX_MAX_FILES', DEFAULT_QUICK_FIX_MAX_FILES),
    claudePath,
    sandbox: sandboxSettings(env),
    model: env.SF_MODEL || undefined,
    worktreeRoot: resolve(worktreeRoot(env)),
    maxJobs: positiveInteger(env, 'SF_MAX_JOBS', 3),
    sensitivePaths: sensitivePaths(env),
    review: env.SF_REVIEW !== 'off',
    claudeReview: claudeReviewSetting(env),
    fixSession: fixSessionSetting(env),
    reviewModel: env.SF_REVIEW_MODEL || undefined,
    reviewEffort: reviewEffortSetting(env),
    reviewMaxTurns: positiveInteger(env, 'SF_REVIEW_MAX_TURNS', 60),
    reviewSkill: reviewSkillPath(env),
    reviewSkillSet: env.SF_REVIEW_SKILL !== undefined,
    simplify: env.SF_SIMPLIFY === 'on',
    taskCheckMaxTurns: positiveInteger(env, 'SF_TASK_CHECK_MAX_TURNS', 30),
    taskCheckAuto: taskCheckAutoSetting(env),
    taskCheckParallel: positiveInteger(env, 'SF_TASK_CHECK_PARALLEL', 1, MAX_TASK_CHECK_PARALLEL),
    taskCheckCodex: taskCheckCodexSetting(env),
    taskCheckFollowUp: taskCheckFollowUpSetting(env),
    rulesMaxBytes: rulesMaxBytes(env),
    findingsChecklist: findingsChecklistSetting(env),
    gate: gateConfig(env),
    codexModel: env.SF_CODEX_MODEL || undefined,
    codexEffort: codexEffortSetting(env),
    gateMaxRounds: positiveInteger(env, 'SF_GATE_MAX_ROUNDS', 5),
    gateMaxTokens: positiveInteger(env, 'SF_GATE_MAX_TOKENS', 5_000_000, 1_000_000_000),
    gateTimeoutMs: positiveInteger(env, 'SF_GATE_TIMEOUT_MS', 900_000, 86_400_000),
    testTimeoutMs: positiveInteger(env, 'SF_TEST_TIMEOUT_MS', DEFAULT_TEST_TIMEOUT_MS, MAX_TEST_TIMEOUT_MS),
    testLane: testLaneSetting(env),
    e2eTimeoutMs: positiveInteger(env, 'SF_E2E_TIMEOUT_MS', DEFAULT_E2E_TIMEOUT_MS, MAX_E2E_TIMEOUT_MS),
    gateLevel: gateLevelSetting(env),
    gateFullPaths: gateFullPaths(env),
    forge: forgeSettings(env),
    handoff: handoffSetting(env),
    smokeProbeAllow: smokeProbeAllow(env, stateDir(env)),
    queueMaxLoad: resourceSetting(env, 'SF_QUEUE_MAX_LOAD', defaultQueueMaxLoad()),
    queueMinMemoryGb: resourceSetting(env, 'SF_QUEUE_MIN_MEMORY_GB', DEFAULT_QUEUE_MIN_MEMORY_GB),
    queueMinDiskGb: resourceSetting(env, 'SF_QUEUE_MIN_DISK_GB', DEFAULT_QUEUE_MIN_DISK_GB),
    sources: settingSources(env),
  };
}
