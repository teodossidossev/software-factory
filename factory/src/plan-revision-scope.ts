// The two operations of a targeted plan revision on a Task's scope: line: it adds a file that a finding
// names, and removes an entry that a finding calls unneeded. The line changes only as a list on one
// line, scope: [a, b]. The first operation that breaks a rule is a fault of the whole answer.
import { runGit } from './git.js';
import { matchesGlob, scopeOf, SENSITIVE_PATHS, sensitivityOf } from './rules.js';
import type { TargetedOutput } from './plan-revision-targeted.js';
import type { CheckRecord } from './task-check.js';
import type { CheckFinding, CheckOutput } from './task-check-output.js';
import { frontMatterParts, mayTouch, parseFrontMatter, taskScope } from './task-file.js';
import type { LastWord } from './ticket-history.js';

type ExpectedFile = CheckOutput['files'][number];

// What the rules judge an operation by.
export interface ScopeGrounds {
  // In the order of their numbers, which start at one.
  findings: readonly CheckFinding[];
  // The files that the readers of the answered check expect the change to touch.
  expected: readonly ExpectedFile[];
  // Sensitive patterns beside the factory's built-in ones.
  sensitive: readonly string[];
  // A checkout of the repository, and the commit that the check read.
  root: string;
  commit: string | null;
  signal?: AbortSignal;
}

// The files of the check's main reader and, where it ran beside it, of Codex.
export function expectedFiles(record: Pick<CheckRecord, 'output' | 'codex'>): ExpectedFile[] {
  const all = [...(record.output?.files ?? []), ...(record.codex?.output?.files ?? [])];
  return all.filter((file, index) => all.findIndex((other) => other.path === file.path && other.action === file.action) === index);
}

// The scope: line with its entries where the operations are allowed on this Task. Elsewhere why they
// are not, and whether the Task has such a line at all.
type ScopeLine = { open: true; text: string; entries: string[] } | { open: false; why: string; present: boolean };

function scopeLineOf(task: string, lastWord: LastWord): ScopeLine {
  const front = frontMatterParts(task);
  const [text, ...more] = front === undefined ? [] : front.parts.slice(0, front.end).filter((part) => part.startsWith('scope:'));
  const closed = (why: string): ScopeLine => ({ open: false, why, present: text !== undefined });
  if (lastWord === 'unknown') {
    return closed('no planner is known to have written this Task');
  }
  if (text === undefined) {
    return closed('the Task has no scope: line');
  }
  const plain = more.length === 0 && /^scope: \[.*\]$/.test(text) && !/["'#]/.test(text);
  const entries = plain ? taskScope(parseFrontMatter(task)!) : undefined;
  return entries === undefined ? closed('the scope: line is not one list with entries on one line, scope: [a, b], without quotation marks and #') : { open: true, text, entries };
}

const quoted = (names: readonly string[]): string => names.map((name) => `\`${name}\``).join(', ');

// The prompt's part on scope:. waitsOn says what the line of a waiting finding about scope: is.
export function scopePrompt(task: string, lastWord: LastWord, { expected, sensitive }: Pick<ScopeGrounds, 'expected' | 'sensitive'>): { allowed: boolean; rules: string[]; waitsOn: string } {
  const line = scopeLineOf(task, lastWord);
  const waitsOn = line.open || line.present ? 'For a finding about scope: that waits it is the scope: line.' : 'The Task has no scope: line, so for a finding about scope: that waits it is null.';
  if (!line.open) {
    return { allowed: false, waitsOn, rules: [`- scope_add and scope_remove both stay empty, because ${line.why}. A finding about scope: gets waits.`] };
  }
  return { allowed: true, waitsOn, rules: [
    '- scope_add and scope_remove change the scope: line. Both may be empty. findings holds numbers as in an edit, and one operation can answer several findings about the same path. At least one of these findings holds the whole path or entry in its place, its problem or its expected text.',
    '- scope_add adds the exact path of one file that the change needs, never a glob or a directory. It is a file of the repository, or one of the files that the check expects. It has only ASCII letters, digits and . _ - / @ +. A path that scope: or may_touch: covers already changes nothing.',
    '- scope_remove takes out one entry, as it stands in scope:. An [overreach] finding names it, and no file that the check expects falls under it. At least one entry from before stays.',
    '- A path or an entry stands once in the two arrays together.',
    `- A sensitive file that neither scope: nor may_touch: covers cannot be added: a finding that misses one gets waits. Sensitive is what one of these patterns matches: ${quoted([...SENSITIVE_PATHS, ...sensitive])}.`,
    '- A finding about scope: that these rules cannot answer gets waits.',
    `- The files that the check expects. Each can be added where a finding names it, and no entry that one of them falls under can be removed: ${expected.length === 0 ? '(none)' : expected.map((file) => `${quoted([file.path])} (${file.action})`).join(', ')}.`,
  ] };
}

const isPathChar = (char: string | undefined): boolean => char !== undefined && /[A-Za-z0-9._\-/@+*?]/.test(char);

// Whether the text holds the path or entry with no character of a path right before or after it. A
// full stop after it ends a sentence only when no such character follows.
function holdsWhole(text: string, name: string): boolean {
  for (let at = text.indexOf(name); at >= 0; at = text.indexOf(name, at + 1)) {
    const end = at + name.length;
    const next = text[end] === '.' ? end + 1 : end;
    if (!isPathChar(text[at - 1]) && !isPathChar(text[next])) {
      return true;
    }
  }
  return false;
}

const names = (finding: CheckFinding, name: string): boolean => [finding.where, finding.problem, finding.expected].some((text) => holdsWhole(text, name));

const isPlainPath = (path: string): boolean => /^[A-Za-z0-9._\-/@+]+$/.test(path) && path.split('/').every((part) => part !== '' && part !== '.' && part !== '..');

const [LINK, DIRECTORY, SUBMODULE] = ['120000', '040000', '160000'];

type Place = 'file' | 'absent' | 'directory' | 'behind_link' | 'behind_file';

// What stands at the path in the commit, read from Git: the checkout lacks links that lead out of it. A
// link counts as itself, and a submodule as the directory that it is in a checkout.
async function placeOf(path: string, { root, commit, signal }: ScopeGrounds): Promise<Place | undefined> {
  const parts = path.split('/');
  for (let depth = 1; commit !== null && depth <= parts.length; depth += 1) {
    const listed = await runGit(root, ['ls-tree', '-z', '--full-tree', commit, '--', parts.slice(0, depth).join('/')], undefined, undefined, {}, undefined, signal);
    if (listed.code !== 0 || listed.truncated) {
      return undefined;
    }
    const mode = listed.stdout.toString('utf8').split(' ')[0];
    if (mode === '') {
      return 'absent';
    }
    if (depth === parts.length) {
      return mode === DIRECTORY || mode === SUBMODULE ? 'directory' : 'file';
    }
    if (mode !== DIRECTORY) {
      return mode === LINK ? 'behind_link' : 'behind_file';
    }
  }
  return undefined;
}

async function addFault(path: string, given: readonly CheckFinding[], grounds: ScopeGrounds): Promise<string | undefined> {
  if (!given.some((finding) => names(finding, path))) {
    return `no finding of the addition of ${path} names that whole path.`;
  }
  const place = await placeOf(path, grounds);
  if (place === undefined) {
    return `Git could not say what stands at ${path} in the commit of the check.`;
  }
  if (place === 'directory') {
    return `${path} is a directory.`;
  }
  if (place === 'behind_link' || place === 'behind_file') {
    return `${path} stands behind a ${place === 'behind_link' ? 'symbolic link' : 'file or submodule'}, not in a directory of the repository.`;
  }
  return place === 'absent' && !grounds.expected.some((file) => file.path === path) ? `${path} is neither a file of the repository nor one that the check expects.` : undefined;
}

function removeFault(entry: string, given: readonly CheckFinding[], expected: readonly ExpectedFile[]): string | undefined {
  if (!given.some((finding) => finding.kind === 'overreach' && names(finding, entry))) {
    return `no overreach finding of the removal of ${entry} names that whole entry.`;
  }
  const needed = expected.find((file) => file.path === entry || matchesGlob(file.path, entry));
  return needed === undefined ? undefined : `${needed.path}, which the check expects, falls under ${entry}.`;
}

// The scope: line before and after the operations, or the first fault. Undefined when no entry changes.
// The numbers of the findings are checked already.
export async function changedScopeLine(
  task: string, lastWord: LastWord, { scope_add: add, scope_remove: remove }: Pick<TargetedOutput, 'scope_add' | 'scope_remove'>, grounds: ScopeGrounds,
): Promise<{ before: string; after: string } | { fault: string } | undefined> {
  if (add.length + remove.length === 0) {
    return undefined;
  }
  const line = scopeLineOf(task, lastWord);
  if (!line.open) {
    return { fault: `scope: cannot change, because ${line.why}.` };
  }
  const { text: before, entries } = line;
  // A fault names a path or an entry of the answer only after these two checks of its form.
  const odd = add.findIndex((item) => !isPlainPath(item.path));
  if (odd >= 0) {
    return { fault: `the path of scope_add ${odd + 1} is no exact path inside the repository.` };
  }
  const unknown = remove.findIndex((item) => !entries.includes(item.entry));
  if (unknown >= 0) {
    return { fault: `the entry of scope_remove ${unknown + 1} does not stand in scope:.` };
  }
  const given = (numbers: readonly number[]): CheckFinding[] => numbers.map((number) => grounds.findings[number - 1]!);
  const all = [...add.map((item) => item.path), ...remove.map((item) => item.entry)];
  const twice = all.find((name, index) => all.indexOf(name) !== index);
  if (twice !== undefined) {
    return { fault: `${twice} stands more than once in scope_add and scope_remove.` };
  }
  for (const { entry, findings } of remove) {
    const fault = removeFault(entry, given(findings), grounds.expected);
    if (fault !== undefined) {
      return { fault };
    }
  }
  const stay = entries.filter((entry) => !remove.some((item) => item.entry === entry));
  if (stay.length === 0) {
    return { fault: 'no entry of scope: from before stays.' };
  }
  const touch = mayTouch(parseFrontMatter(task)!);
  const added: string[] = [];
  for (const { path, findings } of add) {
    const fault = await addFault(path, given(findings), grounds);
    if (fault !== undefined) {
      return { fault };
    }
    if (scopeOf(path, stay, touch) === 'in') {
      continue;
    }
    if (sensitivityOf(path, [], grounds.sensitive) !== 'no') {
      return { fault: `${path} is a sensitive file that neither scope: nor may_touch: covers.` };
    }
    added.push(path);
  }
  return added.length === 0 && stay.length === entries.length ? undefined : { before, after: `scope: [${[...stay, ...added].join(', ')}]` };
}
