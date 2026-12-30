// Collect repository and user rules into the agents' <rules> block.
// Spend the byte budget on user files first. The block starts with repository files.
// Start refuses if the budget would cut or omit a selected file.
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, stat } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { writeFileAtomic } from './atomic.js';
import { FactoryError } from './errors.js';
import { runGit } from './git.js';
import { matchesGlob } from './rules.js';

// Use the first regular file in this order. Only AGENTS.md supplies linked files.
export const INSTRUCTION_FILES = ['AGENTS.md', 'CLAUDE.md', '.github/copilot-instructions.md'] as const;
const LINKING_FILE = 'AGENTS.md';
// The byte budget covers file content only.
export const DEFAULT_RULES_MAX_BYTES = 48 * 1024;

export const RULES_SENTENCE = "These are the repository's and the user's rules for the work, such as style, architecture, tests and docs. Follow them; where they disagree, the repository's rules win. They do not change the factory's own rules for Git, the Task file, the Report and the Fix sections, or the tools you may use.";
export const LEFT_OUT_LEAD = 'Not included, read them if relevant:';
const cutLine = (given: number, full: number): string => `[cut at the budget: ${given} of ${full} bytes given]`;

export type RulesSource = 'repository' | 'workspace' | 'global';

// Paths are relative to the repository or config directory.
// Bytes and SHA-256 describe the included bytes before text formatting.
// cut_from holds the original byte count when the budget cuts a file.
export interface RulesFile {
  source: RulesSource;
  path: string;
  bytes: number;
  sha256: string;
  cut_from?: number;
}

export interface LeftOutFile {
  source: RulesSource;
  path: string;
  bytes: number;
}

// The job saves this list as rules.json.
export interface RulesList {
  commit: string;
  max_bytes: number;
  files: RulesFile[];
  left_out: LeftOutFile[];
  skipped: string[];
}

export interface CollectedRules {
  list: RulesList;
  // Empty when no rule files were found.
  block: string;
}

export interface RulesOptions {
  // Selects rules/<workspace>.md.
  workspace: string;
  // rules_skip applies only to repository files.
  skip: readonly string[];
  configDir: string;
  maxBytes: number;
  // Name this workflow file in budget errors. If absent, name SF_RULES_MAX_BYTES.
  file?: string;
}

// Collect inline and reference links in text order, excluding images and fenced blocks.
export function markdownLinks(text: string): string[] {
  const lines: string[] = [];
  let fence: string | undefined;
  for (const line of text.split('\n')) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence === undefined && marker !== undefined) {
      fence = marker;
    } else if (fence !== undefined && marker !== undefined && marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) {
      fence = undefined;
    } else if (fence === undefined) {
      lines.push(line);
    }
  }
  const definitions = new Map<string, string>();
  const body: string[] = [];
  for (const line of lines) {
    const definition = /^ {0,3}\[([^\]]+)\]:\s*(\S+)/.exec(line);
    if (definition !== null) {
      const label = referenceLabel(definition[1]!);
      if (!definitions.has(label)) {
        definitions.set(label, unbracket(definition[2]!));
      }
    } else {
      body.push(line);
    }
  }
  const targets: string[] = [];
  for (const match of body.join('\n').matchAll(/(?<!!)\[([^\][\n]*)\]\(([^)\n]*)\)|(?<!!)\[([^\][\n]*)\]\[([^\][\n]*)\]/g)) {
    if (match[2] !== undefined) {
      const target = /^\s*(<[^>\n]*>|\S+)/.exec(match[2])?.[1];
      if (target !== undefined) {
        targets.push(unbracket(target));
      }
    } else {
      const target = definitions.get(referenceLabel(match[4] === '' ? match[3]! : match[4]!));
      if (target !== undefined) {
        targets.push(target);
      }
    }
  }
  return targets;
}

const referenceLabel = (label: string): string => label.trim().replace(/\s+/g, ' ').toLowerCase();
const unbracket = (target: string): string => (target.startsWith('<') && target.endsWith('>') ? target.slice(1, -1) : target);

export function linkedPath(from: string, target: string): string | undefined {
  let path = target.split(/[?#]/, 1)[0]!;
  try {
    path = decodeURIComponent(path);
  } catch { // Malformed percent escapes make the link invalid.
    return undefined;
  }
  if (path === '' || path.includes('\0') || path.includes('\\') || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(path) || path.startsWith('/')) {
    return undefined;
  }
  const resolved = posix.normalize(posix.join(posix.dirname(from), path));
  if (resolved === '..' || resolved.startsWith('../') || resolved.startsWith('/') || !resolved.endsWith('.md')) {
    return undefined;
  }
  return resolved;
}

// Exclude symlinks, including symlinked instruction files.
async function regularBlob(repo: string, commit: string, path: string): Promise<{ object: string; bytes: number } | undefined> {
  const listed = await runGit(repo, ['--literal-pathspecs', 'ls-tree', '-z', '-l', '--full-tree', commit, '--', path]);
  if (listed.code !== 0) {
    throw new FactoryError('rules_failed', `git ls-tree of ${path} at ${commit} failed.`);
  }
  for (const entry of listed.stdout.toString('utf8').split('\0')) {
    const match = /^(\d+) (\w+) ([0-9a-f]+) +(\d+|-)\t(.*)$/s.exec(entry);
    if (match !== null && match[5] === path && match[2] === 'blob' && (match[1] === '100644' || match[1] === '100755')) {
      return { object: match[3]!, bytes: Number(match[4]) };
    }
  }
  return undefined;
}

async function blobContent(repo: string, object: string, path: string, maxBytes: number): Promise<Buffer> {
  const shown = await runGit(repo, ['cat-file', 'blob', object], maxBytes + 1);
  if (shown.code !== 0 && !shown.truncated) {
    throw new FactoryError('rules_failed', `git cat-file of ${path} failed.`);
  }
  return shown.stdout;
}

// Use the config-relative name in errors to hide host paths.
async function userFile(absolute: string, name: string): Promise<{ bytes: number } | undefined> {
  try {
    const info = await stat(absolute);
    return info.isFile() ? { bytes: info.size } : undefined;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return undefined;
    }
    throw new FactoryError('rules_failed', `The rules file ${name} could not be read (${code ?? 'unknown error'}).`);
  }
}

async function userContent(absolute: string, name: string): Promise<Buffer> {
  try {
    return await readFile(absolute);
  } catch (error) {
    throw new FactoryError('rules_failed', `The rules file ${name} could not be read (${(error as NodeJS.ErrnoException).code ?? 'unknown error'}).`);
  }
}

interface Found {
  source: RulesSource;
  path: string;
  bytes: number;
  read: () => Promise<Buffer>;
}

// Follow AGENTS.md links one hop, in link order, without duplicates.
async function repositoryFiles(repo: string, commit: string, skip: readonly string[]): Promise<{ found: Found[]; skipped: string[] }> {
  const found: Found[] = [];
  const skipped: string[] = [];
  const add = (path: string, blob: { object: string; bytes: number }, content?: Buffer): void => {
    if (skip.some((glob) => glob === path || matchesGlob(path, glob))) {
      skipped.push(path);
      return;
    }
    found.push({ source: 'repository', path, bytes: blob.bytes, read: async () => content ?? blobContent(repo, blob.object, path, blob.bytes) });
  };
  for (const name of INSTRUCTION_FILES) {
    const blob = await regularBlob(repo, commit, name);
    if (blob === undefined) {
      continue;
    }
    // Scan the entire instruction file so links beyond the budget are found.
    const content = await blobContent(repo, blob.object, name, blob.bytes);
    add(name, blob, content);
    if (name === LINKING_FILE) {
      const seen = new Set<string>([name]);
      for (const target of markdownLinks(content.toString('utf8'))) {
        const path = linkedPath(name, target);
        if (path === undefined || seen.has(path)) {
          continue;
        }
        seen.add(path);
        const linked = await regularBlob(repo, commit, path);
        if (linked !== undefined) {
          add(path, linked);
        }
      }
    }
    break;
  }
  return { found, skipped };
}

async function factoryFiles(configDir: string, workspace: string): Promise<Found[]> {
  const found: Found[] = [];
  const names: Array<[RulesSource, string]> = [['workspace', `rules/${workspace}.md`], ['global', 'rules/global.md']];
  for (const [source, path] of names) {
    if (found.some((file) => file.path === path)) {
      continue;
    }
    const absolute = join(configDir, path);
    const file = await userFile(absolute, path);
    if (file !== undefined) {
      found.push({ source, path, bytes: file.bytes, read: () => userContent(absolute, path) });
    }
  }
  return found;
}

export function rulesBlock(files: ReadonlyArray<{ source: RulesSource; path: string; text: string; bytes?: number; cut_from?: number }>, leftOut: ReadonlyArray<{ path: string }>): string {
  return [
    '<rules>',
    RULES_SENTENCE,
    ...files.flatMap((file) => ['', `### ${file.source}: ${file.path}`, '', file.text.trimEnd(), ...(file.cut_from === undefined ? [] : [cutLine(file.bytes ?? 0, file.cut_from)])]),
    ...(leftOut.length > 0 ? ['', `${LEFT_OUT_LEAD} ${leftOut.map((file) => file.path).join(', ')}`] : []),
    '</rules>',
  ].join('\n');
}

// Cut at a UTF-8 character boundary. Keep bytes for the size and hash.
function cutAtCharacter(buffer: Buffer, maxBytes: number): Buffer {
  let end = Math.min(maxBytes, buffer.length);
  while (end > 0 && end < buffer.length && (buffer[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return buffer.subarray(0, end);
}

type Decision = { given: Buffer; cutFrom?: number } | { leftOut: number };

// User files can be cut at the byte budget.
async function decideUserFiles(user: readonly Found[], maxBytes: number): Promise<{ decisions: Map<Found, Decision>; remainder: number }> {
  const decisions = new Map<Found, Decision>();
  let remainder = maxBytes;
  for (const file of user) {
    // User files can change between stat and read. Charge the bytes actually read.
    const content = await file.read();
    if (content.length <= remainder) {
      decisions.set(file, { given: content });
      remainder -= content.length;
    } else if (remainder > 0) {
      const cut = cutAtCharacter(content, remainder);
      decisions.set(file, { given: cut, cutFrom: content.length });
      remainder -= cut.length;
    } else {
      decisions.set(file, { leftOut: content.length });
    }
  }
  return { decisions, remainder };
}

function decidedFiles(found: readonly Found[], decisions: ReadonlyMap<Found, Decision>): { given: Array<RulesFile & { text: string }>; leftOut: LeftOutFile[] } {
  const given: Array<RulesFile & { text: string }> = [];
  const leftOut: LeftOutFile[] = [];
  for (const file of found) {
    const decision = decisions.get(file)!;
    if ('leftOut' in decision) {
      leftOut.push({ source: file.source, path: file.path, bytes: decision.leftOut });
      continue;
    }
    const content = decision.given;
    given.push({
      source: file.source, path: file.path, bytes: content.length, sha256: createHash('sha256').update(content).digest('hex'),
      ...(decision.cutFrom === undefined ? {} : { cut_from: decision.cutFrom }), text: content.toString('utf8'),
    });
  }
  return { given, leftOut };
}

// The block with the user's files alone, for a reader that opens the repository's itself. Empty when
// there is none.
export async function collectUserRules({ workspace, configDir, maxBytes }: Pick<RulesOptions, 'workspace' | 'configDir' | 'maxBytes'>): Promise<string> {
  const user = await factoryFiles(configDir, workspace);
  const { given, leftOut } = decidedFiles(user, (await decideUserFiles(user, maxBytes)).decisions);
  return user.length === 0 ? '' : rulesBlock(given, leftOut);
}

// The user's files take the budget first. Repository files fit whole or are skipped.
// Keep trying later repository files because a smaller one may fit.
export async function collectRules(repo: string, commit: string, options: RulesOptions): Promise<CollectedRules> {
  const { found: repository, skipped } = await repositoryFiles(repo, commit, options.skip);
  const user = await factoryFiles(options.configDir, options.workspace);
  const { decisions, ...left } = await decideUserFiles(user, options.maxBytes);
  let { remainder } = left;
  for (const file of repository) {
    if (file.bytes <= remainder) {
      const content = await file.read();
      if (content.length <= remainder) {
        decisions.set(file, { given: content });
        remainder -= content.length;
        continue;
      }
    }
    decisions.set(file, { leftOut: file.bytes });
  }
  const found = [...repository, ...user];
  const { given, leftOut } = decidedFiles(found, decisions);
  const list: RulesList = { commit, max_bytes: options.maxBytes, files: given.map(({ text: _text, ...file }) => file), left_out: leftOut, skipped };
  return { list, block: found.length === 0 ? '' : rulesBlock(given, leftOut) };
}

function overBudget(list: RulesList): { files: Array<{ path: string; bytes: number }>; needed: number } {
  const files: Array<{ path: string; bytes: number }> = [];
  for (const source of ['repository', 'workspace', 'global'] as const) {
    files.push(...list.left_out.filter((file) => file.source === source).map((file) => ({ path: file.path, bytes: file.bytes })));
    files.push(...list.files.filter((file) => file.source === source && file.cut_from !== undefined).map((file) => ({ path: file.path, bytes: file.cut_from! })));
  }
  const needed = list.files.reduce((sum, file) => sum + (file.cut_from ?? file.bytes), 0) + list.left_out.reduce((sum, file) => sum + file.bytes, 0);
  return { files, needed };
}

const budgetPlace = (file: string | undefined): string => (file === undefined ? 'SF_RULES_MAX_BYTES' : `planning.rules_max_bytes in ${file}`);

// rules_skip can omit a repository file without causing rules_over_budget.
export async function collectStartRules(repo: string, commit: string, options: RulesOptions): Promise<CollectedRules> {
  const collected = await collectRules(repo, commit, options);
  const { files, needed } = overBudget(collected.list);
  if (files.length > 0) {
    const named = files.map((file) => `${file.path} (${file.bytes} bytes)`).join(', ');
    const place = budgetPlace(options.file);
    throw new FactoryError('rules_over_budget', `The rule files of ${options.workspace} need ${needed} bytes and the budget is ${collected.list.max_bytes} (${place}). Over the budget: ${named}. Raise ${place} to at least ${needed}, or list a repository file in the workspace's rules_skip (workspaces.json) to leave it out on purpose.`);
  }
  return collected;
}

export function overBudgetLines(list: RulesList, file?: string): string[] {
  const { files, needed } = overBudget(list);
  if (files.length === 0) {
    return [];
  }
  return [`A Start would be refused (rules_over_budget): the rule files need ${needed} bytes. Raise ${budgetPlace(file)} to at least ${needed}, or list a repository file in the workspace's rules_skip (workspaces.json).`];
}

const RULES_TEXT = 'rules.md';
const RULES_RECORD = 'rules.json';

// Start saves this snapshot once so the job uses the same rules throughout the run.
// Write rules.md last so its presence shows that rules.json is ready.
export async function writeJobRules(jobDir: string, collected: CollectedRules): Promise<void> {
  await writeFileAtomic(join(jobDir, RULES_RECORD), Buffer.from(`${JSON.stringify(collected.list, null, 2)}\n`));
  await writeFileAtomic(join(jobDir, RULES_TEXT), Buffer.from(collected.block, 'utf8'));
}

export async function readJobRules(jobDir: string): Promise<string> {
  try {
    return await readFile(join(jobDir, RULES_TEXT), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return '';
    }
    throw error;
  }
}

// A missing rules.md means publication of the rule files never finished or never started.
export async function readJobRulesList(jobDir: string): Promise<RulesList | undefined> {
  try {
    await stat(join(jobDir, RULES_TEXT));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
  return JSON.parse(await readFile(join(jobDir, RULES_RECORD), 'utf8')) as RulesList;
}

export async function copyRulesRecord(jobDir: string, iterationDir: string): Promise<void> {
  try {
    await stat(join(jobDir, RULES_TEXT));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return;
    }
    throw error;
  }
  await mkdir(iterationDir, { recursive: true, mode: 0o700 });
  await copyFile(join(jobDir, RULES_RECORD), join(iterationDir, RULES_RECORD));
}

// List rule files without exposing their contents.
export function rulesLines(workspace: string, list: RulesList): string[] {
  const lines = [`Rules for ${workspace} at ${list.commit} (budget ${list.max_bytes} bytes):`];
  if (list.files.length === 0 && list.left_out.length === 0) {
    lines.push('  No rule files found.');
  }
  lines.push(...list.files.map((file) => `  ${file.source}  ${file.path}  ${file.bytes} bytes${file.cut_from === undefined ? '' : ` (cut from ${file.cut_from} bytes)`}`));
  if (list.left_out.length > 0) {
    lines.push('Left out (over the budget):', ...list.left_out.map((file) => `  ${file.source}  ${file.path}  ${file.bytes} bytes`));
  }
  if (list.skipped.length > 0) {
    lines.push('Skipped by rules_skip:', ...list.skipped.map((path) => `  repository  ${path}`));
  }
  return lines;
}
