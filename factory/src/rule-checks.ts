// Read the user's <config dir>/checks.json on each use. The factory never writes it.
// The file holds {"version": 1, "workspaces": {"<workspace>": [<rule>, ...]}}.
// Invalid rules are reported and skipped individually.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Answer, Command, Result } from './commands.js';
import type { FileChange, IterationMeta } from './jobs.js';
import { norms } from './norms.js';
import { fileSections } from './patch.js';
import { configDir, type Workspace, WORKSPACE_NAME_PATTERN } from './registry.js';
import { globToRegExp } from './rules.js';
import { parseFrontMatter, readTask, taskAgreedFiles } from './task-file.js';

export const CHECKS_FILE = 'checks.json';
export const checksFile = (dir: string): string => join(dir, CHECKS_FILE);

export const BUILTIN_CHECKS = ['markdown_outside_scope', 'changed_files_over_norm'] as const;
export type BuiltinCheck = (typeof BUILTIN_CHECKS)[number];
export const BUILTIN_MESSAGES: Readonly<Record<BuiltinCheck, string>> = Object.freeze({
  markdown_outside_scope: 'A Markdown file changed that the Task\'s scope does not list: a job changes Markdown only where its Task names the file.',
  changed_files_over_norm: 'The change has more files than the workspace\'s norm (slice.change_max_files of norms.json), and the Task states no agreement of the user (agreed_files).',
});

const KINDS = ['added_line', 'added_file', 'max_files', 'builtin'] as const;
export type CheckKind = (typeof KINDS)[number];
const RULE_KEYS: readonly string[] = ['id', 'message', 'paths', 'except', 'early', ...KINDS];
// Only rules of these kinds can have "early": true.
const EARLY_KINDS: readonly CheckKind[] = ['added_line', 'added_file'];
const FILE_KEYS: readonly string[] = ['version', 'workspaces'];

export const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const MAX_MESSAGE_CHARS = 500;
export const MAX_GLOBS = 50;
export const MAX_GLOB_CHARS = 200;
export const MAX_PATTERN_CHARS = 500;
export const MAX_FILES_LIMIT = 100_000;
export const MAX_FINDINGS = 100;
export const MAX_FINDING_LINES = 10;
export const MAX_LINE_CHARS = 2000;
const MAX_SHOWN_CHARS = 40;
const EVERY_PATH = '**';

// What a rule with early finds goes back to the Implementer before the reviews.
interface RuleBase { id: string; message: string; paths: string[]; except: string[]; early?: true }
type RuleKind =
  | { kind: 'added_line'; pattern: string }
  | { kind: 'added_file'; pattern: string }
  | { kind: 'max_files'; limit: number }
  | { kind: 'builtin'; builtin: BuiltinCheck };
export type CheckRule = RuleBase & RuleKind;
export interface WorkspaceChecks { name: string; rules: CheckRule[] }

// A null workspace selects all entries. A named workspace with no entry gets empty rules.
// Problems cover the entire file even when only one workspace is selected.
export interface ChecksView { path: string; file: boolean; workspace: string | null; workspaces: WorkspaceChecks[]; problems: string[] }

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const chars = (text: string): number => Array.from(text).length;
const LINE_BREAK = new RegExp('[\\n\\r\\u000b\\u000c\\u0085\\u2028\\u2029]', 'u');
// Escape control characters to keep each value on one line. Messages may display tabs.
const CONTROLS = new RegExp('[\\u0000-\\u001f\\u007f\\u0085\\u2028\\u2029]', 'gu');
const CONTROLS_BUT_TAB = new RegExp('[\\u0000-\\u0008\\u000a-\\u001f\\u007f\\u0085\\u2028\\u2029]', 'gu');
const escaped = (char: string): string => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`;
const visible = (text: string): string => text.replace(CONTROLS, escaped);
const visibleLine = (text: string): string => text.replace(CONTROLS_BUT_TAB, escaped);

function shown(value: unknown): string {
  let text: string;
  try {
    text = JSON.stringify(value) ?? String(value);
  } catch { // JSON serialization can fail on deep input. Fall back to String.
    text = String(value);
  }
  const all = Array.from(text);
  return all.length > MAX_SHOWN_CHARS ? `${all.slice(0, MAX_SHOWN_CHARS - 1).join('')}…` : text;
}

const keyName = (key: string): string => (/^[\w.-]{1,64}$/.test(key) ? key : shown(key));

export function isCheckGlob(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && chars(value) <= MAX_GLOB_CHARS
    && !value.startsWith('/') && !value.split(/[/{},]/).includes('..');
}

// An empty paths list disables a rule. Omit paths to match every file.
function globListError(value: unknown): string | undefined {
  if (!Array.isArray(value) || value.length > MAX_GLOBS) {
    return `not a list of at most ${MAX_GLOBS} globs (got ${shown(value)})`;
  }
  const bad = value.findIndex((entry) => !isCheckGlob(entry));
  return bad < 0 ? undefined : `[${bad}] is not a relative glob of at most ${MAX_GLOB_CHARS} characters without '..' (got ${shown(value[bad])})`;
}

function parseRule(raw: unknown): CheckRule | string {
  if (!isRecord(raw)) {
    return `not an object (got ${shown(raw)})`;
  }
  const unknown = Object.keys(raw).filter((key) => !RULE_KEYS.includes(key));
  if (unknown.length > 0) {
    return `unknown key ${unknown.map(keyName).join(', ')}`;
  }
  const { id } = raw;
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) {
    return `id: not 1 to 64 of a-z, 0-9 and '-' starting with a letter or digit (got ${shown(id)})`;
  }
  const kinds = KINDS.filter((kind) => Object.hasOwn(raw, kind));
  if (kinds.length !== 1) {
    return kinds.length === 0 ? `none of ${KINDS.join(', ')}` : `more than one of ${KINDS.join(', ')} (${kinds.join(', ')})`;
  }
  const kind = kinds[0]!;
  const value = raw[kind];
  let body: RuleKind;
  if (kind === 'added_line') {
    // An empty pattern matches every added line.
    if (typeof value !== 'string' || chars(value) > MAX_PATTERN_CHARS) {
      return `added_line: not a regular expression of at most ${MAX_PATTERN_CHARS} characters (got ${shown(value)})`;
    }
    try {
      new RegExp(value, 'u');
    } catch (error) {
      return `added_line: does not compile with the u flag: ${(error as Error).message}`;
    }
    body = { kind, pattern: value };
  } else if (kind === 'added_file') {
    if (!isCheckGlob(value)) {
      return `added_file: not a relative glob of at most ${MAX_GLOB_CHARS} characters without '..' (got ${shown(value)})`;
    }
    body = { kind, pattern: value };
  } else if (kind === 'max_files') {
    if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > MAX_FILES_LIMIT) {
      return `max_files: not an integer from 1 to ${MAX_FILES_LIMIT} (got ${shown(value)})`;
    }
    body = { kind, limit: value as number };
  } else {
    if (!(BUILTIN_CHECKS as readonly unknown[]).includes(value)) {
      return `builtin: not one of ${BUILTIN_CHECKS.join(', ')} (got ${shown(value)})`;
    }
    body = { kind, builtin: value as BuiltinCheck };
  }
  const message = Object.hasOwn(raw, 'message') ? raw.message : body.kind === 'builtin' ? BUILTIN_MESSAGES[body.builtin] : undefined;
  if (typeof message !== 'string' || message === '' || chars(message) > MAX_MESSAGE_CHARS || LINE_BREAK.test(message)) {
    return `message: not one line of 1 to ${MAX_MESSAGE_CHARS} characters (got ${shown(message)})`;
  }
  const paths = Object.hasOwn(raw, 'paths') ? raw.paths : [EVERY_PATH];
  const pathsError = globListError(paths);
  if (pathsError !== undefined) {
    return `paths: ${pathsError}`;
  }
  const except = Object.hasOwn(raw, 'except') ? raw.except : [];
  const exceptError = globListError(except);
  if (exceptError !== undefined) {
    return `except: ${exceptError}`;
  }
  const early = Object.hasOwn(raw, 'early') ? raw.early : false;
  if (typeof early !== 'boolean') {
    return `early: not true or false (got ${shown(early)})`;
  }
  if (early && !EARLY_KINDS.includes(kind)) {
    return `early: only for ${EARLY_KINDS.join(' and ')} (got ${kind})`;
  }
  return { id, message, paths: [...(paths as string[])], except: [...(except as string[])], ...(early ? { early } : {}), ...body };
}

function resolveChecks(file: unknown, workspace: string | undefined): { workspaces: WorkspaceChecks[]; problems: string[] } {
  const problems: string[] = [];
  const workspaces: WorkspaceChecks[] = [];
  if (file !== undefined && !isRecord(file)) {
    problems.push(`${CHECKS_FILE}: not an object (got ${shown(file)}), no rules`);
  } else if (file !== undefined) {
    if (!Object.hasOwn(file, 'version')) {
      problems.push('version: missing; the file is read as version 1');
    } else if (file.version !== 1) {
      problems.push(`version: not 1 (got ${shown(file.version)}); the file is read as version 1`);
    }
    for (const key of Object.keys(file).filter((name) => !FILE_KEYS.includes(name))) {
      problems.push(`${keyName(key)}: unknown key, ignored`);
    }
    const entries = file.workspaces;
    if (Object.hasOwn(file, 'workspaces') && !isRecord(entries)) {
      problems.push(`workspaces: not an object (got ${shown(entries)}), no rules`);
    } else if (isRecord(entries)) {
      for (const name of Object.keys(entries)) {
        const place = `workspaces.${keyName(name)}`;
        const list = entries[name];
        if (!WORKSPACE_NAME_PATTERN.test(name)) {
          problems.push(`${place}: not a workspace name, skipped`);
          continue;
        }
        if (!Array.isArray(list)) {
          problems.push(`${place}: not a list of rules (got ${shown(list)}), skipped`);
          continue;
        }
        const rules: CheckRule[] = [];
        list.forEach((raw: unknown, index) => {
          const rule = parseRule(raw);
          if (typeof rule === 'string') {
            problems.push(`${place}[${index}]: ${rule}; skipped`);
          } else if (rules.some((kept) => kept.id === rule.id)) {
            problems.push(`${place}[${index}]: id ${rule.id} is already used by an earlier rule; skipped`);
          } else {
            rules.push(rule);
          }
        });
        if (workspace === undefined || name === workspace) {
          workspaces.push({ name, rules });
        }
      }
    }
  }
  if (workspace !== undefined && workspaces.length === 0) {
    workspaces.push({ name: workspace, rules: [] });
  }
  return { workspaces, problems };
}

// File read and parse failures never throw. They return no rules and one problem.
// A missing file returns no rules and no problem.
export async function readChecks(workspace: string | undefined, dir: string): Promise<ChecksView> {
  const path = checksFile(dir);
  const view = (file: unknown, exists: boolean, problem?: string): ChecksView => {
    const { workspaces, problems } = resolveChecks(file, workspace);
    return { path, file: exists, workspace: workspace ?? null, workspaces, problems: problem === undefined ? problems : [problem] };
  };
  try {
    let text: string;
    try {
      text = await readFile(path, 'utf8');
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? view(undefined, false) : view(undefined, true, `${CHECKS_FILE} cannot be read: ${(error as Error).message}; no rules`);
    }
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch (error) {
      return view(undefined, true, `${CHECKS_FILE} is not JSON: ${(error as Error).message}; no rules`);
    }
    return view(data, true);
  } catch (error) {
    return view(undefined, true, `${CHECKS_FILE} cannot be read: ${String((error as Error)?.message ?? error)}; no rules`);
  }
}

// For a whole-change finding, path is '.' and count and limit are file counts.
// For added_line, lines lists the first matching line numbers on the new side of the diff.
// early is the mark of the rule when the version was checked. The review reads it from here.
export interface RuleFinding { rule: string; message: string; path: string; lines: number[]; matches?: number; count?: number; limit?: number; early?: true }
// More counts findings beyond MAX_FINDINGS. Unchecked counts files an added_line rule would
// check whose added lines are partly or wholly missing from the truncated Patch.
export interface RuleFindings { findings: RuleFinding[]; more: number; unchecked: number }
// Use full addition counts in files to detect lines missing from a truncated Patch.
export interface ChangeUnderCheck { files: FileChange[]; patch: string; truncated: boolean }
// The Task's agreed_files replaces the workspace's slice.change_max_files when set.
export interface CheckLimits { normFiles: number; agreedFiles: number | undefined }

// The s flag lets ** match newlines, so the default paths glob covers every file.
const ruleGlobs = new Map<string, RegExp>();
function matchesRuleGlob(path: string, glob: string): boolean {
  let regexp = ruleGlobs.get(glob);
  if (regexp === undefined) {
    regexp = new RegExp(globToRegExp(glob).source, 's');
    ruleGlobs.set(glob, regexp);
  }
  return regexp.test(path);
}

const named = (globs: readonly string[], path: string): boolean => globs.some((glob) => glob === path || matchesRuleGlob(path, glob));
const inRule = (rule: CheckRule, path: string): boolean => named(rule.paths, path) && !named(rule.except, path);

// The cap counts code points, which can take two UTF-16 code units each.
function head(line: string): string {
  return line.length <= MAX_LINE_CHARS ? line : Array.from(line.slice(0, 2 * MAX_LINE_CHARS)).slice(0, MAX_LINE_CHARS).join('');
}

export function addedLines(section: string): Array<{ line: number; text: string }> {
  const added: Array<{ line: number; text: string }> = [];
  let next = 0;
  let inHunk = false;
  for (const line of section.split('\n')) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (line.startsWith('diff --git ')) {
      inHunk = false;
    } else if (hunk !== null) {
      inHunk = true;
      next = Number(hunk[1]);
    } else if (!inHunk || line.startsWith('\\')) {
      continue; // Skip Git's missing-newline marker.
    } else if (line.startsWith('+')) {
      added.push({ line: next, text: line.slice(1) });
      next += 1;
    } else if (!line.startsWith('-')) {
      next += 1;
    }
  }
  return added;
}

// Strip Git's trailing tab from --- and +++ headers so paths with spaces match the file list.
function sectionsByPath(patch: string): Map<string, string> {
  const lines: string[] = [];
  let header = false;
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) {
      header = true;
    } else if (line.startsWith('@@')) {
      header = false;
    }
    const tabbed = header && (line.startsWith('--- ') || line.startsWith('+++ ')) && line.endsWith('\t');
    lines.push(tabbed ? line.slice(0, -1) : line);
  }
  return fileSections(lines.join('\n'));
}

export function ruleFindings(rules: CheckRule[], change: ChangeUnderCheck, limits: CheckLimits): RuleFindings {
  const all: RuleFinding[] = [];
  const unchecked = new Set<string>();
  let sections: Map<string, string> | undefined;
  for (const rule of rules) {
    const files = change.files.filter((file) => inRule(rule, file.path));
    const mark = rule.early === true ? { early: rule.early } : {};
    const whole = (count: number, limit: number): void => {
      if (count > limit) {
        all.push({ rule: rule.id, message: rule.message, path: '.', lines: [], count, limit });
      }
    };
    if (rule.kind === 'added_line') {
      const regexp = new RegExp(rule.pattern, 'u');
      sections ??= sectionsByPath(change.patch);
      for (const file of files.filter((entry) => entry.status !== 'deleted')) {
        const section = sections.get(file.path);
        const added = section === undefined ? [] : addedLines(section);
        if (change.truncated && added.length < file.additions) {
          unchecked.add(file.path);
        }
        const lines = added.filter((entry) => regexp.test(head(entry.text))).map((entry) => entry.line);
        if (lines.length > 0) {
          all.push({ rule: rule.id, message: rule.message, path: file.path, lines: lines.slice(0, MAX_FINDING_LINES), matches: lines.length, ...mark });
        }
      }
    } else if (rule.kind === 'added_file') {
      for (const file of files.filter((entry) => entry.status === 'added' && named([rule.pattern], entry.path))) {
        all.push({ rule: rule.id, message: rule.message, path: file.path, lines: [], ...mark });
      }
    } else if (rule.kind === 'max_files') {
      whole(files.length, rule.limit);
    } else if (rule.builtin === 'markdown_outside_scope') {
      for (const file of files.filter((entry) => entry.path.toLowerCase().endsWith('.md') && entry.scope !== 'in')) {
        all.push({ rule: rule.id, message: rule.message, path: file.path, lines: [] });
      }
    } else if (rule.builtin === 'changed_files_over_norm') {
      whole(files.length, limits.agreedFiles ?? limits.normFiles);
    } else {
      const unknown: never = rule.builtin;
      throw new Error(`unknown built-in check ${String(unknown)}`);
    }
  }
  return { findings: all.slice(0, MAX_FINDINGS), more: Math.max(0, all.length - MAX_FINDINGS), unchecked: unchecked.size };
}

// meta.json stores every current problem, including those omitted from the Report.
export interface RuleChecks extends RuleFindings { problems: string[] }

// Supply the file list and Patch against the job's base commit.
export interface IterationUnderCheck {
  workspace: Workspace;
  ticket: string;
  configDir: string;
  files: FileChange[];
  patch: Buffer;
  truncated: boolean;
  previous: IterationMeta | undefined;
  earlier?: (iteration: number) => Promise<IterationMeta>;
  // Get full addition counts because files may show zero additions beyond the Patch cutoff.
  counts?: (paths: string[]) => Promise<Array<{ path: string; added: number }>>;
}

// If counting fails, assume the last Patch section may be incomplete and files with no visible
// additions may have been omitted. This keeps them eligible to be reported as unchecked.
async function wholeCounts(input: IterationUnderCheck, rules: CheckRule[]): Promise<FileChange[]> {
  if (!input.truncated || input.counts === undefined || !rules.some((rule) => rule.kind === 'added_line')) {
    return input.files;
  }
  try {
    const added = new Map((await input.counts(input.files.filter((file) => file.status !== 'deleted').map((file) => file.path))).map((entry) => [entry.path, entry.added]));
    return input.files.map((file) => ({ ...file, additions: added.get(file.path) ?? file.additions }));
  } catch (error) {
    console.error(error);
    const last = [...sectionsByPath(input.patch.toString('utf8')).keys()].at(-1);
    return input.files.map((file) => (file.status === 'deleted' ? file : { ...file, additions: file.path === last ? Number.MAX_SAFE_INTEGER : Math.max(file.additions, 1) }));
  }
}

// Include top-level problems even when an unknown key starts with 'workspaces.'.
export function jobProblems(problems: string[], workspace: string): string[] {
  return problems.filter((problem) => !problem.startsWith('workspaces.') || problem.endsWith(': unknown key, ignored')
    || problem.startsWith(`workspaces.${workspace}:`) || problem.startsWith(`workspaces.${workspace}[`));
}

// If an older record cannot be read, report current problems again so they are visible.
async function namedBefore(input: IterationUnderCheck): Promise<string[]> {
  let meta = input.previous;
  while (meta !== undefined && meta.rule_checks === undefined && meta.iteration > 1 && input.earlier !== undefined) {
    try {
      meta = await input.earlier(meta.iteration - 1);
    } catch (error) {
      console.error(error);
      return [];
    }
  }
  const problems: unknown = meta?.rule_checks?.problems;
  return Array.isArray(problems) ? problems.filter((problem): problem is string => typeof problem === 'string') : [];
}

function findingLines(finding: RuleFinding): string {
  const more = (finding.matches ?? finding.lines.length) - finding.lines.length;
  return `${finding.lines.join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
}

function findingLine(finding: RuleFinding): string {
  const where = finding.path === '.' ? ` ${finding.count} changed files, more than ${finding.limit}` : finding.lines.length > 0 ? ` lines ${findingLines(finding)}` : '';
  return `- \`${visible(finding.path)}\`${where}: ${finding.rule}: ${visibleLine(finding.message)}`;
}

// Omit configuration problems from the Report if the latest checks record contains them.
// If the Task cannot be read, log the failure and let publication proceed without checks.
export async function checkIteration(input: IterationUnderCheck): Promise<{ checks?: RuleChecks; section?: string }> {
  const name = input.workspace.name;
  const view = await readChecks(name, input.configDir);
  const rules = view.workspaces.find((entry) => entry.name === name)?.rules ?? [];
  const problems = jobProblems(view.problems, name).map((problem) => (input.configDir === '' ? problem : problem.split(input.configDir).join('<config dir>')));
  if (rules.length === 0 && problems.length === 0) {
    return {};
  }
  let fields: Map<string, string>;
  try {
    fields = parseFrontMatter(await readTask(input.workspace, input.ticket)) ?? new Map<string, string>();
  } catch (error) {
    console.error(error);
    return {};
  }
  const limits: CheckLimits = { normFiles: (await norms(name, input.configDir)).norms.slice.change_max_files, agreedFiles: taskAgreedFiles(fields) };
  const found = rules.length === 0 ? { findings: [], more: 0, unchecked: 0 } : ruleFindings(rules, { files: await wholeCounts(input, rules), patch: input.patch.toString('utf8'), truncated: input.truncated }, limits);
  const before = await namedBefore(input);
  const fresh = problems.filter((problem) => !before.includes(problem));
  const lines = rules.length === 0 ? [] : found.findings.length === 0 ? ['No finding.'] : found.findings.map(findingLine);
  if (found.more > 0) {
    lines.push(`- … and ${found.more} more`);
  }
  if (found.unchecked > 0) {
    lines.push(`${found.unchecked} files with added lines were not checked: the Patch was cut.`);
  }
  if (fresh.length > 0) {
    lines.push(`Problems of ${CHECKS_FILE} (each is named once per job; a rule that cannot be parsed is skipped, the others apply):`, ...fresh.map((problem) => `- ${visible(problem)}`));
  }
  const checks: RuleChecks = { ...found, problems };
  return lines.length === 0 ? { checks } : { checks, section: ['## Rule checks', '', ...lines].join('\n') };
}

// The workspace argument can name a checks.json entry absent from the registry.
export const CHECKS_COMMANDS = {
  checks: {
    name: 'checks', args: ['[workspace]'], openWhileUpdating: true,
    description: 'The rule checks of each workspace (checks.json in the configuration directory, read at each use; you edit it): each rule with its kind, pattern or limit, paths and message, then the file\'s problems; a line that ends with "early" is a rule that returns its violations to the developer before the reviews',
    run: (_s, [workspace]) => readChecks(workspace, configDir()),
  },
} satisfies Record<string, Command>;

function ruleWhat(rule: CheckRule): string {
  switch (rule.kind) {
    case 'added_line': return `added_line /${visible(rule.pattern)}/`;
    case 'added_file': return `added_file ${visible(rule.pattern)}`;
    case 'max_files': return `max_files ${rule.limit}`;
    case 'builtin': return `builtin ${rule.builtin}`;
  }
}

export function checksLines(view: ChecksView): string[] {
  const where = !view.file ? ' (no file)' : view.workspace !== null ? ` (workspace ${view.workspace})` : '';
  return [
    `checks: ${visible(view.path)}${where}`,
    ...view.workspaces.flatMap((entry) => [
      `${entry.name}:`,
      ...(entry.rules.length === 0 ? ['  (no rules)'] : entry.rules.flatMap((rule) => [
        `  ${rule.id}  ${ruleWhat(rule)}  paths ${rule.paths.length === 0 ? '(none)' : visible(rule.paths.join(', '))}${rule.except.length === 0 ? '' : `  except ${visible(rule.except.join(', '))}`}${rule.early === true ? '  early' : ''}`,
        `    ${visibleLine(rule.message)}`,
      ])),
    ]),
    ...(view.problems.length === 0 ? [] : ['problems:', ...view.problems.map((problem) => `  ${visible(problem)}`)]),
  ];
}

export const CHECKS_ANSWERS: ReadonlyArray<[Command, (result: Result) => Answer]> = [
  [CHECKS_COMMANDS.checks, (result) => ({ lines: checksLines(result as unknown as ChecksView), failed: false })],
];
