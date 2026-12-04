// The workspace's rule checks: the mechanical rules the user writes per workspace in
// <config dir>/checks.json (beside workspaces.json and norms.json), read at each use (no cache, no
// restart), written only by the user; the pure evaluation of a change against them (ruleFindings);
// and sf checks, the command of src/commands.ts's table (spread into its COMMANDS) that lists them.
// The publish of each iteration (src/execution/turns.ts) runs the rules through checkIteration:
// the record goes into meta.json (rule_checks), the section into the Report, and the review round
// raises each finding as a factory fix item (ruleItems of src/ledger.ts).
//
// The file: {"version": 1, "workspaces": {"<workspace>": [<rule>, ...]}}. A rule has an id, a
// message (the rule and where it is written), optional path globs and exceptions, and exactly one
// of: added_line (a regular expression over the added lines), added_file (a glob over the added
// files), max_files (a maximum count of changed files) or builtin (markdown_outside_scope,
// changed_files_over_norm). A bad file never stops anything: a missing one is no rules, one that is
// not JSON no rules with one problem, a rule that cannot be parsed one problem naming its place and
// why, and is skipped while the others stay in force. Nothing here throws on the file's content.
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
const RULE_KEYS: readonly string[] = ['id', 'message', 'paths', 'except', ...KINDS];
const FILE_KEYS: readonly string[] = ['version', 'workspaces'];

export const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const MAX_MESSAGE_CHARS = 500;
export const MAX_GLOBS = 50;
export const MAX_GLOB_CHARS = 200;
export const MAX_PATTERN_CHARS = 500;
export const MAX_FILES_LIMIT = 100_000;
// What ruleFindings gives at most: findings in all, line numbers per finding, characters of a line tested.
export const MAX_FINDINGS = 100;
export const MAX_FINDING_LINES = 10;
export const MAX_LINE_CHARS = 2000;
const MAX_SHOWN_CHARS = 40;
// Every glob of paths when a rule has none.
const EVERY_PATH = '**';

// A rule in force. paths: the globs a file must match (['**'] when the file gives none); except:
// the globs it must not match.
interface RuleBase { id: string; message: string; paths: string[]; except: string[] }
type RuleKind =
  | { kind: 'added_line'; pattern: string }
  | { kind: 'added_file'; pattern: string }
  | { kind: 'max_files'; limit: number }
  | { kind: 'builtin'; builtin: BuiltinCheck };
export type CheckRule = RuleBase & RuleKind;
export interface WorkspaceChecks { name: string; rules: CheckRule[] }

// What readChecks gives: the file's path, whether there is one, the asked workspace (null: every
// one), the rules in force by workspace in the file's order (the asked one alone, with no rules
// when the file has no entry for it), and the whole file's problems.
export interface ChecksView { path: string; file: boolean; workspace: string | null; workspaces: WorkspaceChecks[]; problems: string[] }

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const chars = (text: string): number => Array.from(text).length;
// A line break: a message, one line, has none (a tab or any other character it may have). Built
// from strings, so no line or paragraph separator stands raw in a regular expression literal,
// where it would end the literal's line.
const LINE_BREAK = new RegExp('[\\n\\r\\u000b\\u000c\\u0085\\u2028\\u2029]', 'u');
// A control character or line break: a pattern or glob may have one, and the listing shows it
// escaped (visible) so every value stays on its line; a message's tab is shown as it is.
const CONTROLS = new RegExp('[\\u0000-\\u001f\\u007f\\u0085\\u2028\\u2029]', 'gu');
const CONTROLS_BUT_TAB = new RegExp('[\\u0000-\\u0008\\u000a-\\u001f\\u007f\\u0085\\u2028\\u2029]', 'gu');
const escaped = (char: string): string => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`;
const visible = (text: string): string => text.replace(CONTROLS, escaped);
const visibleLine = (text: string): string => text.replace(CONTROLS_BUT_TAB, escaped);

// A value as a problem shows it: its JSON, cut to 40 characters.
function shown(value: unknown): string {
  let text: string;
  try {
    text = JSON.stringify(value) ?? String(value);
  } catch { // a value JSON cannot write (only from a caller, never from a parsed file): its String
    text = String(value);
  }
  const all = Array.from(text);
  return all.length > MAX_SHOWN_CHARS ? `${all.slice(0, MAX_SHOWN_CHARS - 1).join('')}…` : text;
}

// A key of the file as a problem names it: as it is when plain, else its JSON cut to 40 characters.
const keyName = (key: string): string => (/^[\w.-]{1,64}$/.test(key) ? key : shown(key));

// A glob relative to the checkout, matched against the changed paths (matchesRuleGlob): 1 to 200
// characters, no leading '/', no '..' segment (in a brace's alternative neither).
export function isCheckGlob(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && chars(value) <= MAX_GLOB_CHARS
    && !value.startsWith('/') && !value.split(/[/{},]/).includes('..');
}

// A list of at most 50 globs: the error, or undefined when it is one. An empty list is one: as
// paths it matches no file, so the rule never fires.
function globListError(value: unknown): string | undefined {
  if (!Array.isArray(value) || value.length > MAX_GLOBS) {
    return `not a list of at most ${MAX_GLOBS} globs (got ${shown(value)})`;
  }
  const bad = value.findIndex((entry) => !isCheckGlob(entry));
  return bad < 0 ? undefined : `[${bad}] is not a relative glob of at most ${MAX_GLOB_CHARS} characters without '..' (got ${shown(value[bad])})`;
}

// One rule of the file: the rule, or why it cannot be parsed.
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
    // Any JavaScript regular expression of at most 500 characters: '' matches every added line.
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
  return { id, message, paths: [...(paths as string[])], except: [...(except as string[])], ...body };
}

// The rules in force of the parsed file by workspace (the asked one alone, or every one), and the
// whole file's problems. file: undefined when there is no file.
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
      // Every workspace's entry is checked, in the file's order; Object.keys: the entries' own keys only.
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

// The rule checks in force now, from <dir>/checks.json read at this call (dir: the configuration
// directory, configDir(env)): of the workspace, or of every workspace without one. Never throws.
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
    } catch (error) { // no file: no rules; one that cannot be read: no rules, said once
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? view(undefined, false) : view(undefined, true, `${CHECKS_FILE} cannot be read: ${(error as Error).message}; no rules`);
    }
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch (error) { // not JSON: no rules, said once
      return view(undefined, true, `${CHECKS_FILE} is not JSON: ${(error as Error).message}; no rules`);
    }
    return view(data, true);
  } catch (error) { // never into a caller: no rules, said once
    return view(undefined, true, `${CHECKS_FILE} cannot be read: ${String((error as Error)?.message ?? error)}; no rules`);
  }
}

// ------------------------------------------------------------------ the evaluation

// A rule's finding: on one file (path; lines: the first 10 matching line numbers of the file as
// the change leaves it, for added_line, with matches the number of its matching lines), or on the
// whole change (path '.', with count, the files counted, and limit, the most allowed). lines is []
// for every finding but added_line's.
export interface RuleFinding { rule: string; message: string; path: string; lines: number[]; matches?: number; count?: number; limit?: number }
// The findings, the first 100 in the order of the rules, then of the files; more: how many more
// there were; unchecked: the files with added lines that an added_line rule would check and the
// cut Patch left out, or cut inside (fewer added lines in it than the file's additions).
export interface RuleFindings { findings: RuleFinding[]; more: number; unchecked: number }
// files: the change's files, whose additions count the whole change (checkIteration reads them
// again when the Patch was cut: the file list's counts come from the cut Patch).
export interface ChangeUnderCheck { files: FileChange[]; patch: string; truncated: boolean }
// normFiles: the workspace's slice.change_max_files; agreedFiles: the Task's agreed_files, when it has one.
export interface CheckLimits { normFiles: number; agreedFiles: number | undefined }

// A glob as a rule matches it: as scope: does (globToRegExp), and with the s flag, so a '*' or
// '**' also matches a newline in a changed path ('**', the paths of a rule without any, matches
// every path).
const ruleGlobs = new Map<string, RegExp>();
function matchesRuleGlob(path: string, glob: string): boolean {
  let regexp = ruleGlobs.get(glob);
  if (regexp === undefined) {
    regexp = new RegExp(globToRegExp(glob).source, 's');
    ruleGlobs.set(glob, regexp);
  }
  return regexp.test(path);
}

// Whether one of the globs names the path.
const named = (globs: readonly string[], path: string): boolean => globs.some((glob) => glob === path || matchesRuleGlob(path, glob));
const inRule = (rule: CheckRule, path: string): boolean => named(rule.paths, path) && !named(rule.except, path);

// A line as a rule tests it: its first 2,000 characters.
function head(line: string): string {
  return line.length <= MAX_LINE_CHARS ? line : Array.from(line.slice(0, 2 * MAX_LINE_CHARS)).slice(0, MAX_LINE_CHARS).join('');
}

// The added lines of a file's Patch section, each with its line number on the new side (from the
// hunk headers).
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
      continue; // a header line, or "\ No newline at end of file"
    } else if (line.startsWith('+')) {
      added.push({ line: next, text: line.slice(1) });
      next += 1;
    } else if (!line.startsWith('-')) {
      next += 1;
    }
  }
  return added;
}

// The Patch text per file, by the changed path. Git ends a ---/+++ line whose path has a space with
// a tab ("+++ b/my file.ts\t", quoted or not), which fileSections would keep in its key; so a
// file's header lines (up to its first hunk) lose that tab first. Hunk lines stay as they are.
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

// The change's findings for the rules (as readChecks gives them), pure.
export function ruleFindings(rules: CheckRule[], change: ChangeUnderCheck, limits: CheckLimits): RuleFindings {
  const all: RuleFinding[] = [];
  const unchecked = new Set<string>();
  let sections: Map<string, string> | undefined;
  for (const rule of rules) {
    const files = change.files.filter((file) => inRule(rule, file.path));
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
        // Cut off, or cut inside: fewer added lines in the Patch than the file has.
        if (change.truncated && added.length < file.additions) {
          unchecked.add(file.path);
        }
        const lines = added.filter((entry) => regexp.test(head(entry.text))).map((entry) => entry.line);
        if (lines.length > 0) {
          all.push({ rule: rule.id, message: rule.message, path: file.path, lines: lines.slice(0, MAX_FINDING_LINES), matches: lines.length });
        }
      }
    } else if (rule.kind === 'added_file') {
      for (const file of files.filter((entry) => entry.status === 'added' && named([rule.pattern], entry.path))) {
        all.push({ rule: rule.id, message: rule.message, path: file.path, lines: [] });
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
      const unknown: never = rule.builtin; // every built-in has its branch above
      throw new Error(`unknown built-in check ${String(unknown)}`);
    }
  }
  return { findings: all.slice(0, MAX_FINDINGS), more: Math.max(0, all.length - MAX_FINDINGS), unchecked: unchecked.size };
}

// ------------------------------------------------------------------ an iteration's check

// The record of an iteration's check, meta.json's rule_checks: what ruleFindings gave, and all of
// the job's problems of checks.json at the publish (jobProblems), named in the Report or not.
export interface RuleChecks extends RuleFindings { problems: string[] }

// What checkIteration checks: the iteration's file list and Patch against the job's base (as the
// reviewers see them), and the meta.json of the iteration before (undefined for the first); earlier
// reads an older one, so the problems compare with the latest record when the one before has none.
export interface IterationUnderCheck {
  workspace: Workspace;
  ticket: string;
  configDir: string;
  files: FileChange[];
  patch: Buffer;
  truncated: boolean;
  previous: IterationMeta | undefined;
  earlier?: (iteration: number) => Promise<IterationMeta>;
  // The added lines of paths in the whole change (treeChanges of src/patch.ts), read when the
  // Patch was cut: files' counts come from the cut Patch, 0 for a file after the cut.
  counts?: (paths: string[]) => Promise<Array<{ path: string; added: number }>>;
}

// The change's files with the whole change's added lines when the Patch was cut and counts can read
// them; when they cannot (said in the log), a file not deleted without added lines in the cut Patch
// counts as having one, and the file the Patch ends in (maybe cut inside) as having more than it
// shows, so a file the cut left out or cut short is counted unchecked rather than missed.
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

// The problems of checks.json that are a job's of the workspace: its entry's and its rules' (the
// place workspaces.<name>: or workspaces.<name>[), and the whole file's (not JSON, unreadable,
// version, an unknown top-level key, workspaces: not an object). Other workspaces' are not its.
export function jobProblems(problems: string[], workspace: string): string[] {
  return problems.filter((problem) => !problem.startsWith('workspaces.') || problem.endsWith(': unknown key, ignored')
    || problem.startsWith(`workspaces.${workspace}:`) || problem.startsWith(`workspaces.${workspace}[`));
}

// The problems the latest record of the job holds: the previous iteration's, or, when it has no
// record, the one before it, and so on. One that cannot be read ends the search (said in the log):
// its problems are named again rather than lost.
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

// A finding's line numbers: the first 10, and how many more lines matched.
function findingLines(finding: RuleFinding): string {
  const more = (finding.matches ?? finding.lines.length) - finding.lines.length;
  return `${finding.lines.join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
}

// One line of the Report's section: path, lines or the count and limit, rule id, message.
function findingLine(finding: RuleFinding): string {
  const where = finding.path === '.' ? ` ${finding.count} changed files, more than ${finding.limit}` : finding.lines.length > 0 ? ` lines ${findingLines(finding)}` : '';
  return `- \`${visible(finding.path)}\`${where}: ${finding.rule}: ${visibleLine(finding.message)}`;
}

// The workspace's rule checks on an iteration at its publish: checks.json, the norm
// (slice.change_max_files) and the Task's agreed_files read at this call. The record (rule_checks)
// when the workspace has rules in force or problems of its own; none otherwise, nor when the Task
// file cannot be read (said in the log: the publish never fails on it). The Report's section lists
// the findings ("No finding." when rules ran and found nothing), the files the cut Patch left
// unchecked, and each problem the latest record did not hold: each is named once per job. The
// configuration directory's path shows as <config dir>.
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

// ------------------------------------------------------------------ sf checks

// The command of the table in src/commands.ts (spread into its COMMANDS): a read, so it answers
// while sf update drains or builds. [workspace] is checked by checkArgs as a name; the registry is
// not read.
export const CHECKS_COMMANDS = {
  checks: {
    name: 'checks', args: ['[workspace]'], openWhileUpdating: true,
    description: 'The rule checks of each workspace (checks.json in the configuration directory, read at each use; you edit it): each rule with its kind, pattern or limit, paths and message, then the file\'s problems',
    run: (_s, [workspace]) => readChecks(workspace, configDir()),
  },
} satisfies Record<string, Command>;

// A rule's kind with its pattern or limit, as sf checks shows it.
function ruleWhat(rule: CheckRule): string {
  switch (rule.kind) {
    case 'added_line': return `added_line /${visible(rule.pattern)}/`;
    case 'added_file': return `added_file ${visible(rule.pattern)}`;
    case 'max_files': return `max_files ${rule.limit}`;
    case 'builtin': return `builtin ${rule.builtin}`;
  }
}

// sf checks's lines: the file's path, per workspace its name and a line per rule (id, kind, pattern
// or limit, paths, except) with its message under it, then the problems.
export function checksLines(view: ChecksView): string[] {
  const where = !view.file ? ' (no file)' : view.workspace !== null ? ` (workspace ${view.workspace})` : '';
  return [
    `checks: ${visible(view.path)}${where}`,
    ...view.workspaces.flatMap((entry) => [
      `${entry.name}:`,
      ...(entry.rules.length === 0 ? ['  (no rules)'] : entry.rules.flatMap((rule) => [
        `  ${rule.id}  ${ruleWhat(rule)}  paths ${rule.paths.length === 0 ? '(none)' : visible(rule.paths.join(', '))}${rule.except.length === 0 ? '' : `  except ${visible(rule.except.join(', '))}`}`,
        `    ${visibleLine(rule.message)}`,
      ])),
    ]),
    // A problem may quote an error's message (JSON.parse's quotes the file): escaped, it stays on its line.
    ...(view.problems.length === 0 ? [] : ['problems:', ...view.problems.map((problem) => `  ${visible(problem)}`)]),
  ];
}

// How the CLI shows the answer (src/commands.ts ANSWERS); problems do not make sf exit 1.
export const CHECKS_ANSWERS: ReadonlyArray<[Command, (result: Result) => Answer]> = [
  [CHECKS_COMMANDS.checks, (result) => ({ lines: checksLines(result as unknown as ChecksView), failed: false })],
];
