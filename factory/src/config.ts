// Loads execution settings and defaults from the environment.
import type { SandboxSettings } from '@anthropic-ai/claude-agent-sdk';
import { createHash } from 'node:crypto';
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { FactoryError } from './errors.js';
import { type ForgeSettings, forgeSettings } from './forge.js';
import type { Job } from './jobs.js';
import { DEFAULT_QUEUE_MIN_DISK_GB, DEFAULT_QUEUE_MIN_MEMORY_GB, defaultQueueMaxLoad } from './machine-resources.js';
import { HANDOFF_OFF_CODE, type HandoffMode } from './registry.js';
import { DEFAULT_RULES_MAX_BYTES } from './rules-docs.js';
import { snapshotSkillFile } from './skills.js';
import type { TaskFixSession, TaskReview } from './task-file.js';

export const DEFAULT_TOOL_STALL_MIN = 10;
export const DEFAULT_QUICK_FIX_MAX_LINES = 30;
export const DEFAULT_QUICK_FIX_MAX_FILES = 2;

export interface Config {
  stateDir: string;
  checkAfterStartMin: number;
  checkAfterFixMin: number;
  maxTurns: number;
  // Automatic continuations per chain at maxTurns while making progress. 0 disables them.
  turnLimitContinues: number;
  // Minutes Bash may wait without a command process. 0 disables the watch.
  // Omitted uses DEFAULT_TOOL_STALL_MIN unless the workflow froze a limit.
  toolStallMin?: number;
  maxIterations: number;
  // Added plus deleted lines against the hand-over or prepared commit.
  quickFixMaxLines: number;
  quickFixMaxFiles: number;
  // Undefined uses the SDK's bundled executable.
  claudePath: string | undefined;
  sandbox: SandboxSettings | undefined;
  // Undefined uses the Claude Code default.
  model: string | undefined;
  // Worktrees live at <root>/<workspace>/<ticket>.
  worktreeRoot: string;
  // Counts live jobs within each workspace.
  maxJobs: number;
  // Adds to the built-in globs in rules.ts.
  sensitivePaths: string[];
  review: boolean;
  // Undefined counts as always in claudeReviewDecision.
  claudeReview?: 'ticket' | 'always';
  fixSession?: FixSessionSetting;
  // Undefined uses the Claude Code default.
  reviewModel: string | undefined;
  // Undefined leaves effort unset.
  reviewEffort?: ReviewEffort;
  reviewMaxTurns: number;
  reviewSkill?: string | undefined;
  // An explicit SF_REVIEW_SKILL overrides both roles, even when empty.
  reviewSkillSet?: boolean;
  simplify: boolean;
  taskCheckMaxTurns: number;
  taskCheckAuto: boolean;
  // Applies across workspaces.
  taskCheckParallel: number;
  // Undefined disables the supplemental Codex check.
  taskCheckCodex?: 'auto' | 'off';
  // Undefined disables follow-up checks.
  taskCheckFollowUp?: boolean;
  rulesMaxBytes: number;
  // Undefined enables the findings checklist.
  findingsChecklist?: boolean;
  gate: Gate;
  // Undefined uses the Codex default.
  codexModel: string | undefined;
  // Undefined leaves effort to Codex's config.
  codexEffort?: CodexEffort;
  // The first gate fix is exempt. A stalled fix that reaches the cap is withheld.
  gateMaxRounds: number;
  // Tokens per started block of 2,000 changed lines, with at least one block.
  gateMaxTokens: number;
  gateTimeoutMs: number;
  // Starts at the local lane grant or when the factory sees the run on GitHub.
  // Omitted uses DEFAULT_TEST_TIMEOUT_MS.
  testTimeoutMs?: number;
  // Undefined disables both test lanes. A waiting merge check has local priority.
  testLane?: boolean;
  // Excludes lock wait. Omitted uses DEFAULT_E2E_TIMEOUT_MS.
  e2eTimeoutMs?: number;
  // Auto uses the risk of each iteration's change.
  gateLevel: 'auto' | 'full';
  // Matching paths require a full gate.
  gateFullPaths: string[];
  forge: ForgeSettings;
  handoff: HandoffMode;
  // Smoke-only command allowed through the permission check in dontAsk mode.
  smokeProbeAllow: string | undefined;
  // Load uses a five-minute average. Memory and disk use GiB. 0 disables a threshold.
  queueMaxLoad?: number;
  queueMinMemoryGb?: number;
  queueMinDiskGb?: number;
  // Values merged from settings files count as environment. Omitted sources are unknown.
  sources?: Readonly<Partial<Record<SourcedSetting, 'environment' | 'default'>>>;
}

export const SOURCED_SETTINGS = [
  'SF_MODEL', 'SF_MAX_TURNS', 'SF_TURN_LIMIT_CONTINUES', 'SF_FIX_SESSION', 'SF_MAX_ITERATIONS', 'SF_REVIEW_MODEL', 'SF_REVIEW_EFFORT', 'SF_REVIEW_MAX_TURNS',
  'SF_CODEX_MODEL', 'SF_CODEX_EFFORT', 'SF_GATE_TIMEOUT_MS', 'SF_GATE_MAX_TOKENS', 'SF_GATE_MAX_ROUNDS', 'SF_TEST_TIMEOUT_MS', 'SF_TEST_LANE', 'SF_E2E_TIMEOUT_MS',
  'SF_HANDOFF', 'SF_TASK_CHECK_AUTO', 'SF_TASK_CHECK_MAX_TURNS', 'SF_TASK_CHECK_CODEX', 'SF_RULES_MAX_BYTES', 'SF_PLANNING_DIR', 'SF_MAX_JOBS', 'SF_QUEUE_MAX_LOAD', 'SF_QUEUE_MIN_MEMORY_GB',
  'SF_QUEUE_MIN_DISK_GB', 'SF_DASHBOARD_CHROME', 'SF_SIMPLIFY', 'SF_QUICK_FIX_MAX_LINES', 'SF_QUICK_FIX_MAX_FILES', 'SF_TOOL_STALL_MIN',
  'SF_CLAUDE_REVIEW', 'SF_GATE_LEVEL', 'SF_GATE_FULL_PATHS', 'SF_SENSITIVE_PATHS',
] as const;
export type SourcedSetting = (typeof SOURCED_SETTINGS)[number];

export function settingSources(env: NodeJS.ProcessEnv = process.env): Record<SourcedSetting, 'environment' | 'default'> {
  return Object.fromEntries(SOURCED_SETTINGS.map((name) => [name, (env[name] ?? '') !== '' ? 'environment' : 'default'])) as Record<SourcedSetting, 'environment' | 'default'>;
}

export type Gate = { on: true; codexPath: string } | { on: false; reason: string; missing?: true };

// Allow additional paths relative to home. sandbox-denials.ts checks for overlap with denials.
export function sandboxAllowRead(env: NodeJS.ProcessEnv = process.env): string[] {
  const entries = globList(env.SF_SANDBOX_ALLOW_READ);
  for (const entry of entries) {
    if (isAbsolute(entry) || entry.includes('~') || entry.split(/[\\/]/).includes('..')) {
      throw new FactoryError('invalid_config', `SF_SANDBOX_ALLOW_READ has an invalid entry "${entry}": it must be a path relative to the home directory, without ".." or "~".`);
    }
    // Allowing '.' would make the whole home directory readable in the sandbox.
    if (entry.split(/[\\/]/).every((segment) => segment === '' || segment === '.')) {
      throw new FactoryError('invalid_config', `SF_SANDBOX_ALLOW_READ has an invalid entry "${entry}": it names the home directory itself, not a folder in it.`);
    }
  }
  return entries;
}

// Linux cannot allow Unix sockets by path. Let local tests bind and hide host socket paths in
// sandbox-denials.ts. Disallow unsandboxed Bash so project settings cannot bypass path denials.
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
    // Flag settings keep filesystem isolation on despite user settings.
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

const SMOKE_DIR = /^sf-smoke-[^/]+$/;

// Grant the smoke probe's permission bypass only at tmpdir/sf-smoke-<suffix>/state.
// Compare real paths so a symlinked tmpdir works.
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
  } catch { // Unresolvable paths leave the probe disabled.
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

export function planningDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.SF_PLANNING_DIR) {
    if (!isAbsolute(env.SF_PLANNING_DIR)) {
      throw new FactoryError('invalid_config', 'SF_PLANNING_DIR must be an absolute path.');
    }
    return env.SF_PLANNING_DIR;
  }
  return join(env.HOME || homedir(), 'planning');
}

function globList(raw: string | undefined): string[] {
  return (raw ?? '').split(',').map((pattern) => pattern.trim()).filter((pattern) => pattern !== '');
}

export function sensitivePaths(env: NodeJS.ProcessEnv = process.env): string[] {
  return globList(env.SF_SENSITIVE_PATHS);
}

export function gateFullPaths(env: NodeJS.ProcessEnv = process.env): string[] {
  return globList(env.SF_GATE_FULL_PATHS);
}

export function gateLevelSetting(env: NodeJS.ProcessEnv = process.env): Config['gateLevel'] {
  const mode = env.SF_GATE_LEVEL || 'auto';
  if (mode !== 'auto' && mode !== 'full') {
    throw new FactoryError('invalid_config', `SF_GATE_LEVEL must be auto or full, got "${mode}".`);
  }
  return mode;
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

function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch { // Missing or inaccessible paths are treated as non-executable.
    return false;
  }
}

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

export function claudeReviewSetting(env: NodeJS.ProcessEnv = process.env): NonNullable<Config['claudeReview']> {
  const mode = env.SF_CLAUDE_REVIEW || 'ticket';
  if (mode !== 'ticket' && mode !== 'always') {
    throw new FactoryError('invalid_config', `SF_CLAUDE_REVIEW must be ticket or always, got "${mode}".`);
  }
  return mode;
}

export const OFF_BY_WORKFLOW = 'the job\'s workflow turns it off';

export interface ReviewsOff { claude: boolean; codex: boolean }

// With the gate off, use Claude even on review: codex, unless the workflow disables Claude.
// The merged workflow setting (declared) takes precedence over SF_CLAUDE_REVIEW.
export function claudeReviewDecision(config: Pick<Config, 'claudeReview' | 'gate'>, review: TaskReview | undefined, off?: ReviewsOff, declared?: Config['claudeReview']): { claude_review: boolean; reason: string } {
  const chosen = claudeReviewChoice(config, review, off?.codex === true, declared);
  return chosen.claude_review && off?.claude === true ? { claude_review: false, reason: 'the job\'s workflow turns the Claude review off' } : chosen;
}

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

export function fixSessionSetting(env: NodeJS.ProcessEnv = process.env): FixSessionSetting {
  const mode = env.SF_FIX_SESSION || 'resume';
  if (mode !== 'resume' && mode !== 'fresh' && mode !== 'alternate') {
    throw new FactoryError('invalid_config', `SF_FIX_SESSION must be resume, fresh or alternate, got "${mode}".`);
  }
  return mode;
}

export type ReviewEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export function reviewEffortSetting(env: NodeJS.ProcessEnv = process.env): ReviewEffort {
  const effort = env.SF_REVIEW_EFFORT || 'high';
  if (effort !== 'low' && effort !== 'medium' && effort !== 'high' && effort !== 'xhigh' && effort !== 'max') {
    throw new FactoryError('invalid_config', `SF_REVIEW_EFFORT must be low, medium, high, xhigh or max, got "${effort}".`);
  }
  return effort;
}

export type CodexEffort = 'low' | 'medium' | 'high' | 'xhigh';

export function codexEffortSetting(env: NodeJS.ProcessEnv = process.env): CodexEffort | undefined {
  const effort = env.SF_CODEX_EFFORT;
  if (!effort) return undefined;
  if (effort !== 'low' && effort !== 'medium' && effort !== 'high' && effort !== 'xhigh') {
    throw new FactoryError('invalid_config', `SF_CODEX_EFFORT must be low, medium, high or xhigh, got "${effort}".`);
  }
  return effort;
}

// Alternate uses a stable hash of workspace and ticket so repeated starts choose the same mode.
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

// The default path follows the current skills snapshot link.
export function reviewSkillPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const path = env.SF_REVIEW_SKILL ?? snapshotSkillFile(stateDir(env), 'code-review');
  return path === '' ? undefined : path;
}

export function rulesMaxBytes(env: NodeJS.ProcessEnv = process.env): number {
  return positiveInteger(env, 'SF_RULES_MAX_BYTES', DEFAULT_RULES_MAX_BYTES, 16 * 1024 * 1024);
}

// sf health runs checks regardless of this serve setting.
export function healthSetting(env: NodeJS.ProcessEnv = process.env): boolean {
  const mode = env.SF_HEALTH || 'on';
  if (mode !== 'on' && mode !== 'off') {
    throw new FactoryError('invalid_config', `SF_HEALTH must be on or off, got "${mode}".`);
  }
  return mode === 'on';
}

export function keepAwakeSetting(env: NodeJS.ProcessEnv = process.env): boolean {
  const mode = env.SF_KEEP_AWAKE || 'on';
  if (mode !== 'on' && mode !== 'off') {
    throw new FactoryError('invalid_config', `SF_KEEP_AWAKE must be on or off, got "${mode}".`);
  }
  return mode === 'on';
}

export function tunnelSetting(env: NodeJS.ProcessEnv = process.env): 'auto' | 'off' {
  const mode = env.SF_TUNNEL || 'auto';
  if (mode !== 'auto' && mode !== 'off') {
    throw new FactoryError('invalid_config', `SF_TUNNEL must be auto or off, got "${mode}".`);
  }
  return mode;
}

// Auto accepts Claude Code's trust dialog for the factory's planning copies.
export function plannerTrustSetting(env: NodeJS.ProcessEnv = process.env): 'ask' | 'auto' {
  const mode = env.SF_PLANNER_TRUST || 'ask';
  if (mode !== 'ask' && mode !== 'auto') {
    throw new FactoryError('invalid_config', `SF_PLANNER_TRUST must be ask or auto, got "${mode}".`);
  }
  return mode;
}

export function taskCheckAutoSetting(env: NodeJS.ProcessEnv = process.env): boolean {
  const mode = env.SF_TASK_CHECK_AUTO || 'on';
  if (mode !== 'on' && mode !== 'off') {
    throw new FactoryError('invalid_config', `SF_TASK_CHECK_AUTO must be on or off, got "${mode}".`);
  }
  return mode === 'on';
}

export function findingsChecklistSetting(env: NodeJS.ProcessEnv = process.env): boolean {
  const mode = env.SF_FINDINGS_CHECKLIST || 'on';
  if (mode !== 'on' && mode !== 'off') {
    throw new FactoryError('invalid_config', `SF_FINDINGS_CHECKLIST must be on or off, got "${mode}".`);
  }
  return mode === 'on';
}

export function taskCheckCodexSetting(env: NodeJS.ProcessEnv = process.env): 'auto' | 'off' {
  const mode = env.SF_TASK_CHECK_CODEX || 'off';
  if (mode !== 'auto' && mode !== 'off') {
    throw new FactoryError('invalid_config', `SF_TASK_CHECK_CODEX must be auto or off, got "${mode}".`);
  }
  return mode;
}

export function taskCheckFollowUpSetting(env: NodeJS.ProcessEnv = process.env): boolean {
  const mode = env.SF_TASK_CHECK_FOLLOW_UP || 'on';
  if (mode !== 'on' && mode !== 'off') {
    throw new FactoryError('invalid_config', `SF_TASK_CHECK_FOLLOW_UP must be on or off, got "${mode}".`);
  }
  return mode === 'on';
}

export function testLaneSetting(env: NodeJS.ProcessEnv = process.env): boolean {
  const mode = env.SF_TEST_LANE || 'on';
  if (mode !== 'on' && mode !== 'off') {
    throw new FactoryError('invalid_config', `SF_TEST_LANE must be on or off, got "${mode}".`);
  }
  return mode === 'on';
}

// Controls Node's old-space limit in test commands.
export const DEFAULT_TEST_HEAP_MB = 4096;
export function testHeapMb(env: NodeJS.ProcessEnv = process.env): number | 'off' {
  return env.SF_TEST_HEAP_MB === 'off' ? 'off' : positiveInteger(env, 'SF_TEST_HEAP_MB', DEFAULT_TEST_HEAP_MB, 100000);
}

const MEMORY_SUFFIXES: Record<string, bigint> = { '': 1n, K: 1n << 10n, M: 1n << 20n, G: 1n << 30n, T: 1n << 40n };
function sizeInBytes(raw: string): number | undefined {
  const size = /^(\d+)([KMGT]?)$/.exec(raw);
  const bytes = size === null ? undefined : BigInt(size[1]!) * MEMORY_SUFFIXES[size[2]!]!;
  return bytes === undefined || bytes > BigInt(Number.MAX_SAFE_INTEGER) ? undefined : Number(bytes);
}

// Keep the original value for systemd's MemoryMax directive.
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

// Require at least 1 GiB so a missing suffix cannot make the limit too small for Node to start.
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

export const DEFAULT_TEST_TIMEOUT_MS = 30 * 60_000;
export const MAX_TEST_TIMEOUT_MS = 4 * 60 * 60_000;
export const DEFAULT_E2E_TIMEOUT_MS = 30 * 60_000;
export const MAX_E2E_TIMEOUT_MS = 4 * 60 * 60_000;

export const MAX_TASK_CHECK_PARALLEL = 4;

export function handoffSetting(env: NodeJS.ProcessEnv = process.env): Config['handoff'] {
  const mode = env.SF_HANDOFF || 'checkout';
  if (mode !== 'checkout' && mode !== 'off') {
    throw new FactoryError('invalid_config', `SF_HANDOFF must be checkout or off, got "${mode}".`);
  }
  return mode;
}

export function handoffOffNotice(own: HandoffMode | undefined, global: HandoffMode, ticket: string): NonNullable<Job['handoff_skipped']> | undefined {
  if ((own ?? global) === 'checkout') {
    return undefined;
  }
  return {
    code: HANDOFF_OFF_CODE,
    message: own === 'off' ? `${ticket}: ready; hand-over off for this workspace (handoff "off" in workspaces.json)` : `${ticket}: ready; hand-over off (SF_HANDOFF=off)`,
  };
}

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
