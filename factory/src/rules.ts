// Rules for commit and MR text, Implementer tools, and sensitive paths.
// See the Handbook's Git rules and MR template.

export const COMMIT_TYPES = ['feat', 'fix', 'chore', 'refactor', 'docs', 'test', 'perf', 'build', 'ci', 'style', 'revert'];
export const MAX_HEADER_CHARS = 72;
// Default headings for workspaces without a custom MR template.
export const MR_REQUIRED_HEADINGS = [
  '## What',
  '## Why',
  '## How',
  '## Why the change',
  '## Special things to note',
  '## Change outline',
  '## Testing',
  '## Checklist',
];

export const NITS_HEADING = '### Nits not applied';
export const SIMPLIFY_HEADING = '### Simplifications not applied';
export const FINDINGS_HEADING = '### Review findings not fixed';
export const ACCEPTED_HEADING = '### Accepted over a stop';
// These headings mark factory notes that must stay out of MR text.
export const FACTORY_NOTE_HEADINGS: readonly string[] = [NITS_HEADING, SIMPLIFY_HEADING, FINDINGS_HEADING, ACCEPTED_HEADING];

export function sectionLines(lines: string[], heading: string): string[] {
  const start = lines.findIndex((line) => line.trimEnd() === heading);
  if (start < 0) {
    return [];
  }
  const section: string[] = [];
  let fenced = false;
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith('```')) {
      fenced = !fenced;
    } else if (!fenced && /^#{1,2} /u.test(line)) {
      break;
    }
    section.push(line);
  }
  return section;
}

export const MR_TESTING_RULE = '`## Testing` lists only what was run in this job, with its result; anything not run (manual steps, live checks, browsers) goes on a line starting with `Not checked:`, saying who can run it';
// The dashboard uses this same pattern for live validation.
export const MANUAL_CLAIM = /^\s*(?:(?:[-*+]|\d+[.)])\s+)?(?:\[[ xX]\]\s+)?[*_]*(?:by hand\b|manual)/iu;

export function testingProblem(lines: string[]): string | undefined {
  const claim = manualClaim(lines);
  if (claim === undefined) {
    return undefined;
  }
  return `its ## Testing line "${claim.trim().slice(0, 100)}" reads as a check that was run; ${MR_TESTING_RULE}`;
}

export function manualClaim(lines: string[]): string | undefined {
  return sectionLines(lines, '## Testing').find((line) => MANUAL_CLAIM.test(line) && !/not/iu.test(line));
}

export const MR_READER_RULE = 'The MR text speaks to the colleagues who review the merge request, and to no one else: it says what changed, why, how, how it was tested and what a reviewer should watch. It does not say how the change was made or who decided what: no ids of decisions or findings (such as D-1, T-13 or R7), no "the user accepted" or "the user asked", no "the Task", "the coordinator", "iteration" or "hand-over", and no count of files or lines against a budget or a norm. The factory keeps its own notes (nits, findings not fixed, an accepted stop, skipped simplifications) on the Merge request screen, never in the text';
// Use matchAll so these global patterns do not carry a match position into the next line.
export const PROCESS_ID = /(?<![\w-])(?:[A-Z]-\d+|R\d+)(?![\w-])/gu;
// In product workspaces, wrap other ticket keys like RB-1 in backticks to mark them as literals.
const PRODUCT_ID = /(?<![\w-])(?:[A-Z]{1,2}-\d+|R\d+)(?![\w-])/gu;
// Match 'the Task' with a capital T so 'the task runner' is allowed.
const PROCESS_WORDS: readonly RegExp[] = [/\b(?:the\s+user\s+(?:decided|chose|asked|wants)|the\s+coordinator|hand-overs?|iterations?)\b/iu, /\b[Tt]he\s+Task\b/u];
const FINDINGS_HEADING_LINE = /^ {0,3}#{1,6}\s.*finding/iu;
const SETEXT_UNDERLINE = /^ {0,3}(?:=+|-+)[ \t]*$/u;
const NOT_SETEXT_TEXT = /^(?:\s*$| {4}|\s{0,3}(?:[-*+]|\d+[.)])(?:\s|$)|\s{0,3}[>#])/u;
// Keep a boundary in place of inline code so prose on either side cannot form a phrase.
const CODE_BOUNDARY = '\u0000';
const NOTE_STOP = /^#{1,3} /u;

// Report every factory note range before checking individual prose lines.
// Product workspaces also check process phrases and headings about findings.
// IDs, phrases and headings are checked in that order on each line.
export function processProblem(ticket: string, body: string[], product = false): string | undefined {
  let fenced = false;
  const prose = body.map((line) => {
    if (line.startsWith('```')) {
      fenced = !fenced;
      return false;
    }
    return !fenced;
  });
  const ranges: string[] = [];
  body.forEach((line, start) => {
    const heading = line.trimEnd();
    if (!prose[start] || !FACTORY_NOTE_HEADINGS.includes(heading)) {
      return;
    }
    const next = body.findIndex((other, index) => index > start && prose[index] && NOTE_STOP.test(other));
    let end = (next < 0 ? body.length : next) - 1;
    while (end > start && body[end]!.trim() === '') {
      end -= 1;
    }
    const under = end - start;
    ranges.push(under === 0 ? `${start + 1} ("${heading}")`
      : `${start + 1}-${end + 1} ("${heading}" and ${under === 1 ? 'the line' : `the ${under} lines`} under it)`);
  });
  if (ranges.length > 0) {
    return `it holds the factory's notes, which never go into the MR text; delete these lines of the description: ${ranges.join(', ')}`;
  }
  for (const [index, line] of body.entries()) {
    if (!prose[index]) {
      continue;
    }
    const text = line.replace(/`[^`\n]*`/gu, '');
    const quoted = `line ${index + 1} of the description, "${line.trim().slice(0, 100)}"`;
    const id = [...text.matchAll(product ? PRODUCT_ID : PROCESS_ID)].find((match) => match[0] !== ticket);
    if (id !== undefined) {
      return `${quoted}, carries "${id[0]}", an id of a decision or a finding: ${MR_READER_RULE}`;
    }
    if (!product) {
      continue;
    }
    const bounded = line.replace(/`[^`\n]*`/gu, CODE_BOUNDARY);
    const words = PROCESS_WORDS.map((pattern) => pattern.exec(bounded)).filter((match) => match !== null).sort((a, b) => a.index - b.index)[0];
    if (words !== undefined) {
      return `${quoted}, carries "${words[0]}", words about how the change was made: ${MR_READER_RULE}`;
    }
    if (FINDINGS_HEADING_LINE.test(bounded) || (/finding/iu.test(bounded) && inSetextHeading(body, prose, index))) {
      return `${quoted}, is a heading about review findings: ${MR_READER_RULE}`;
    }
  }
  return undefined;
}

function inSetextHeading(body: string[], prose: boolean[], index: number): boolean {
  let next = index;
  while (next < body.length && prose[next] && !SETEXT_UNDERLINE.test(body[next]!) && !NOT_SETEXT_TEXT.test(body[next]!)) {
    next += 1;
  }
  return next > index && next < body.length && prose[next] === true && SETEXT_UNDERLINE.test(body[next]!);
}

const ALL_GIT_COMMANDS = [
  'add', 'commit', 'push', 'reset', 'clean', 'stash', 'checkout', 'switch', 'restore', 'rebase', 'merge',
  'cherry-pick', 'revert', 'rm', 'mv', 'tag', 'branch', 'config', 'update-ref', 'update-index', 'worktree', 'am', 'pull', 'fetch',
];
// Keep the .env and .env.* file-tool rules shared by Implementer and reviewer sessions.
export const ENV_FILE_RULES = ['Read', 'Edit', 'Write'].flatMap((tool) => [`${tool}(**/.env)`, `${tool}(**/.env.*)`]);
export const IMPLEMENTER_TOOLS = [
  'Bash', 'Read', 'Edit', 'Write', 'NotebookEdit', 'Glob', 'Grep', 'Skill', 'Task', 'Agent', 'TodoWrite', 'ToolSearch',
];
// Deny these by name in case a sub-agent is offered more tools than its parent.
const OUTSIDE_TOOLS = [
  'RemoteTrigger', 'CronCreate', 'CronDelete', 'CronList', 'ScheduleWakeup', 'PushNotification', 'SendMessage', 'SendToProject',
  'SendToProjectContext', 'ListAgents', 'Workflow', 'DesignSync', 'ExitWorktree', 'ReportFindings', 'Monitor', 'TaskOutput', 'TaskStop',
];
// Reserve Git mutations for the factory and user. This list denies Git commands by name.
export const DENIED_TOOLS = [
  ...ALL_GIT_COMMANDS.map((command) => `Bash(git ${command}:*)`),
  'Bash(sudo:*)',
  'EnterWorktree',
  'WebFetch',
  'WebSearch',
  'mcp__*',
  ...OUTSIDE_TOOLS,
  'Edit(.git/**)',
  'Write(.git/**)',
  ...ENV_FILE_RULES,
];

export const SENSITIVE_PATHS: readonly string[] = [
  'package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lockb',
  '**/pom.xml', '**/build.gradle', '**/build.gradle.kts', '**/settings.gradle*', 'gradle.properties', 'buildSrc/**', 'gradle/**',
  'gradlew*', 'mvnw*', '.mvn/**',
  'requirements*.txt', 'pyproject.toml', 'Pipfile*', 'poetry.lock', 'go.mod', 'go.sum', 'Cargo.toml', 'Cargo.lock',
  'Gemfile*', 'composer.json', 'composer.lock',
  '**/.env*', '**/*.env', '.npmrc', '.nvmrc', '.tool-versions', 'tsconfig*.json', '*.config.{js,ts,mjs,cjs}',
  '.eslintrc*', '.prettierrc*', '.editorconfig', '.gitignore', '.gitattributes', '.gitmodules',
  '.github/**', '.gitlab-ci.yml', 'Jenkinsfile', 'Dockerfile*', 'docker-compose*.yml', 'compose*.yml', '.dockerignore', 'Makefile',
  '.idea/**', '.vscode/**', '.claude/**', '.codex/**', 'CLAUDE.md', 'AGENTS.md', '.husky/**', '.githooks/**',
  '.*',
];

function escapeGlobChar(char: string): string {
  return /[.*+?^${}()|[\]\\]/.test(char) ? `\\${char}` : char;
}

// Match paths from the repository root. A single * or ? stops at a slash.
// Brace alternatives are literal strings.
export function globToRegExp(glob: string): RegExp {
  let source = '';
  let index = 0;
  while (index < glob.length) {
    const char = glob[index]!;
    if (char === '*' && glob[index + 1] === '*') {
      // **/ can match zero directories so **/pom.xml also matches a root pom.xml.
      if (glob[index + 2] === '/') {
        source += '(?:.*/)?';
        index += 3;
      } else {
        source += '.*';
        index += 2;
      }
    } else if (char === '*') {
      source += '[^/]*';
      index += 1;
    } else if (char === '?') {
      source += '[^/]';
      index += 1;
    } else if (char === '{') {
      const end = glob.indexOf('}', index);
      if (end < 0) {
        source += '\\{';
        index += 1;
      } else {
        const options = glob.slice(index + 1, end).split(',').map((option) => [...option].map(escapeGlobChar).join(''));
        source += `(?:${options.join('|')})`;
        index = end + 1;
      }
    } else {
      source += escapeGlobChar(char);
      index += 1;
    }
  }
  return new RegExp(`^${source}$`);
}

const compiled = new Map<string, RegExp>();

export function matchesGlob(path: string, glob: string): boolean {
  let regexp = compiled.get(glob);
  if (regexp === undefined) {
    regexp = globToRegExp(glob);
    compiled.set(glob, regexp);
  }
  return regexp.test(path);
}

export type Sensitivity = 'declared' | 'undeclared' | 'no';

const names = (globs: readonly string[], path: string): boolean => globs.some((glob) => glob === path || matchesGlob(path, glob));

export function sensitivityOf(path: string, mayTouch: readonly string[], extra: readonly string[] = []): Sensitivity {
  if (![...SENSITIVE_PATHS, ...extra].some((glob) => matchesGlob(path, glob))) {
    return 'no';
  }
  return names(mayTouch, path) ? 'declared' : 'undeclared';
}

export type Scope = 'in' | 'out' | 'none';

// Without a scope, may_touch alone does not put a file in scope.
export function scopeOf(path: string, scope: readonly string[] | undefined, mayTouch: readonly string[]): Scope {
  if (scope === undefined) {
    return 'none';
  }
  return names(scope, path) || names(mayTouch, path) ? 'in' : 'out';
}

export interface Marks {
  sensitive: Sensitivity;
  scope: Scope;
}

export function marksOf(mayTouch: readonly string[], scope: readonly string[] | undefined, extra: readonly string[] = []): (path: string) => Marks {
  return (path) => ({ sensitive: sensitivityOf(path, mayTouch, extra), scope: scopeOf(path, scope, mayTouch) });
}
