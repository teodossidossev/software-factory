// Chooses how much Codex review a change needs. Unknown inputs can require a full gate.
// Skip a light gate once Codex has asked for a fix. In a delta round with a matching
// clean baseline, count only the fixes Codex asked for after that baseline.
import type { FileChange } from './jobs.js';
import { matchesGlob, sensitivityOf } from './rules.js';

export const GATE_LEVELS = ['full', 'light', 'none'] as const;
export type GateLevel = (typeof GATE_LEVELS)[number];

export const SECURITY_WORDS: ReadonlySet<string> = new Set([
  'auth', 'oauth', 'token', 'tokens', 'secret', 'secrets', 'credential', 'credentials', 'password', 'passwords', 'crypto', 'cipher',
  'sandbox', 'permission', 'permissions', 'redact', 'session', 'sessions', 'login', 'signing', 'signature', 'jwt', 'cert', 'certs',
]);

// Count both added and deleted lines.
export const MAX_LIGHT_LINES = 400;
export const MAX_LIGHT_FILES = 12;

// Match agent instructions at any depth.
const AGENT_FILES: readonly string[] = ['CLAUDE.md', 'AGENTS.md'];

const MAX_NAMED_PATHS = 5;

export const LIGHT_SKIPPED = 'light: the gate already asked for a fix';

export function isDocumentation(path: string): boolean {
  return path.endsWith('.md') || path.startsWith('docs/');
}

export function pathWords(path: string): string[] {
  return path
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[/.\-_\s]+/)
    .filter((word) => word !== '')
    .map((word) => word.toLowerCase());
}

// Use frozen workflow review settings where supplied and factory defaults for the other fields.
export interface ReviewRules {
  setting: 'auto' | 'full';
  fullPaths: readonly string[];
  // Extra patterns in addition to the factory's sensitive paths.
  sensitivePaths: readonly string[];
  // Fields set by the workflow itself. Name their source in the gate decision.
  stated?: ReadonlyArray<'gate_level' | 'gate_full_paths'>;
}

export interface GateLevelInput extends ReviewRules {
  // Undefined when the iteration has no recorded file list.
  files: FileChange[] | undefined;
  patchTruncated: boolean;
  // Undefined when the Task's may_touch could not be read.
  mayTouch: readonly string[] | undefined;
}

const names = (globs: readonly string[], path: string): boolean => globs.some((glob) => glob === path || matchesGlob(path, glob));

function named(rule: string, paths: string[]): string {
  const shown = paths.slice(0, MAX_NAMED_PATHS).join(', ');
  return `${rule}: ${shown}${paths.length > MAX_NAMED_PATHS ? ` and ${paths.length - MAX_NAMED_PATHS} more` : ''}`;
}

// Pass both paths of a rename. Check sensitivity patterns even for paths absent from the file list.
export function pathRiskReasons(paths: readonly string[], rules: PathRules): string[] {
  const reasons: string[] = [];
  for (const [rule, matches] of riskChecks(rules)) {
    const matched = paths.filter(matches);
    if (matched.length > 0) {
      reasons.push(named(rule, matched));
    }
  }
  return reasons;
}

// A delta round reviews the entire patch section of each path that matches a full rule.
export function fullRulePaths(paths: readonly string[], rules: PathRules): string[] {
  const checks = riskChecks(rules);
  return paths.filter((path) => checks.some(([, matches]) => matches(path)));
}

export interface PathRules extends Omit<ReviewRules, 'setting'> {
  mayTouch: readonly string[];
  files?: readonly FileChange[];
}

function riskChecks(rules: PathRules): Array<[string, (path: string) => boolean]> {
  const files = rules.files ?? [];
  return [
    ['sensitive', (path) => files.some((file) => file.path === path && file.sensitive !== 'no') || sensitivityOf(path, [], rules.sensitivePaths) !== 'no'],
    ['may_touch', (path) => names(rules.mayTouch, path)],
    ['security', (path) => pathWords(path).some((word) => SECURITY_WORDS.has(word))],
    [rules.stated?.includes('gate_full_paths') === true ? 'the workflow\'s gate_full_paths' : 'SF_GATE_FULL_PATHS', (path) => names(rules.fullPaths, path)],
    ['agents', (path) => AGENT_FILES.includes(path.split('/').at(-1)!)],
  ];
}

export function gateLevel(input: GateLevelInput): { level: GateLevel; reasons: string[] } {
  if (input.setting === 'full') {
    return { level: 'full', reasons: [input.stated?.includes('gate_level') === true ? 'the workflow\'s gate_level: full' : 'SF_GATE_LEVEL=full'] };
  }
  const { files } = input;
  if (files === undefined) {
    return { level: 'full', reasons: ['unknown: the iteration has no file list'] };
  }
  const reasons: string[] = [];
  if (input.patchTruncated) {
    reasons.push('unknown: the Patch was truncated');
  }
  if (input.mayTouch === undefined) {
    reasons.push('unknown: the Task file\'s may_touch could not be read');
  }
  // Check the old path so renaming a sensitive file cannot hide it from the gate.
  const paths = [...new Set(files.flatMap((file) => (file.from !== undefined ? [file.path, file.from] : [file.path])))];
  reasons.push(...pathRiskReasons(paths, { mayTouch: input.mayTouch ?? [], fullPaths: input.fullPaths, sensitivePaths: input.sensitivePaths, stated: input.stated, files }));
  const lines = changedLines(files);
  if (lines > MAX_LIGHT_LINES) {
    reasons.push(`size: ${lines} lines`);
  }
  if (files.length > MAX_LIGHT_FILES) {
    reasons.push(`size: ${files.length} files`);
  }
  if (reasons.length > 0) {
    return { level: 'full', reasons };
  }
  // An empty change gets a light gate.
  if (paths.length > 0 && paths.every(isDocumentation)) {
    return { level: 'none', reasons: ['docs only'] };
  }
  return { level: 'light', reasons: [`light: ${files.length} ${files.length === 1 ? 'file' : 'files'}, ${lines} ${lines === 1 ? 'line' : 'lines'}`] };
}

export function changedLines(files: FileChange[]): number {
  return files.reduce((sum, file) => sum + file.additions + file.deletions, 0);
}

export interface GateDecision {
  level: GateLevel;
  reasons: string[];
  ran: boolean;
  files: number | null;
  lines: number | null;
}

export function gateDecision(input: GateLevelInput, gateFixes: number): GateDecision {
  const { level, reasons } = gateLevel(input);
  const skipped = level === 'light' && gateFixes > 0;
  return {
    level,
    reasons: skipped ? [LIGHT_SKIPPED] : reasons,
    ran: level === 'full' || (level === 'light' && !skipped),
    files: input.files === undefined ? null : input.files.length,
    lines: input.files === undefined ? null : changedLines(input.files),
  };
}
