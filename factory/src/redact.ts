// Redact review events and saved output. Use one Redactor per run so it can match tool results
// to requests and withhold later prose that may repeat what a tool read.
import { homedir } from 'node:os';
import { join } from 'node:path';

export const WITHHELD = '[withheld: it may hold the environment or a file outside the worktree]';
export const WITHHELD_LINE = '[line withheld: it names a file of the home]';
const REDACTED = '[redacted]';
// Allowlist names with public values. Otherwise common short values could mask ordinary prose.
const PUBLIC_NAMES = new Set([
  // Shell, terminal and session settings.
  'HOME', 'PATH', 'PWD', 'OLDPWD', 'USER', 'LOGNAME', 'SHELL', 'TERM', 'LANG', 'LANGUAGE', 'TMPDIR', 'TMP', 'TEMP',
  'HOSTNAME', 'SHLVL', '_', 'EDITOR', 'VISUAL', 'PAGER', 'LESS', 'MAIL', 'COLORTERM', 'TERM_PROGRAM', 'TERM_PROGRAM_VERSION',
  'DISPLAY', 'WAYLAND_DISPLAY', 'TZ', 'MANPATH', 'INFOPATH', 'COLUMNS', 'LINES', 'NO_COLOR', 'FORCE_COLOR', 'CI',
  'SSH_AUTH_SOCK', 'DESKTOP_SESSION', 'GDMSESSION', 'SESSION_MANAGER', 'DBUS_SESSION_BUS_ADDRESS', 'VTE_VERSION',
  'GNOME_SHELL_SESSION_MODE', 'GTK_MODULES', 'QT_IM_MODULE', 'GTK_IM_MODULE', 'XMODIFIERS', 'NO_AT_BRIDGE', 'SYSTEMD_EXEC_PID',
  'INVOCATION_ID', 'JOURNAL_STREAM', 'MANAGERPID', 'NODE_ENV',
  // Claude Code session markers.
  'CLAUDE_EFFORT', 'CLAUDE_PID', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_EXECPATH', 'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_BRIDGE_SESSION_ID',
  // Factory settings. Notification credentials are excluded.
  'SF_ACTOR', 'SF_CHECK_AFTER_FIX_MIN', 'SF_CHECK_AFTER_START_MIN', 'SF_CLAUDE', 'SF_CLI', 'SF_CODEX', 'SF_CODEX_EFFORT', 'SF_CODEX_MODEL', 'SF_CONFIG_DIR',
  'SF_DASHBOARD', 'SF_DASHBOARD_PORT', 'SF_DESKTOP_NOTIFY', 'SF_ENV_FILE', 'SF_GATE', 'SF_GATE_FULL_PATHS', 'SF_GATE_LEVEL',
  'SF_GATE_MAX_ROUNDS', 'SF_GATE_MAX_TOKENS', 'SF_GATE_TIMEOUT_MS', 'SF_HANDBOOK', 'SF_MAX_ITERATIONS', 'SF_MAX_JOBS',
  'SF_MAX_TURNS', 'SF_MODEL', 'SF_NOTIFY_ITERATIONS', 'SF_PORT', 'SF_QUICK_FIX_MAX_FILES', 'SF_QUICK_FIX_MAX_LINES', 'SF_REVIEW', 'SF_REVIEW_EFFORT', 'SF_REVIEW_MAX_TURNS', 'SF_REVIEW_MODEL',
  'SF_RULES_MAX_BYTES', 'SF_SANDBOX', 'SF_SANDBOX_DOMAINS', 'SF_SENSITIVE_PATHS', 'SF_SMOKE_CODEX_MODEL', 'SF_SMOKE_MODEL', 'SF_STATE_DIR', 'SF_TASK_CHECK_AUTO', 'SF_TASK_CHECK_CODEX', 'SF_TASK_CHECK_PARALLEL',
  'SF_TUNNEL_HEALTH', 'SF_TUNNEL_SCRIPT',
  'SF_TURN_LIMIT_CONTINUES', 'SF_TOOL_STALL_MIN', 'SF_WORKTREE_ROOT',
  // GitHub test runner settings.
  'SF_TEST_PART', 'SF_TEST_CONCURRENCY', 'SF_TEST_BUSY_LOAD', 'SF_TEST_NICE', 'SF_TEST_FILE_TIMEOUT_MS',
]);
// Most npm_config_* values are excluded because they can hold registry credentials.
const PUBLIC_PREFIX = /^(?:LC_|XDG_|npm_package_|npm_lifecycle_)/;
const PUBLIC_NPM = new Set(['npm_command', 'npm_execpath', 'npm_node_execpath', 'npm_config_user_agent']);

const KEY_WORDS = 'key|token|secret|password|passwd|credentials?';
const QUOTED = `"(?:[^"\\\\\\n]|\\\\.)*"|'(?:[^'\\\\\\n]|\\\\.)*'`;

const SK_KEY: [RegExp, string] = [/\bsk-[A-Za-z0-9_-]{16,}/g, REDACTED];
const PATH_STOP = `\\s'"\`<>|;,()[\\]{}=`;
// Match spaces and tabs in credential paths that start with /, ~ or a variable.
// Start at a path boundary and require text after each whitespace run to limit backtracking.
const CREDENTIALS_PATH: [RegExp, string] = [
  new RegExp(`(?<![^${PATH_STOP}])(?:[/~$][^${PATH_STOP}]*(?:[ \\t]+(?![/~$])[^${PATH_STOP}]+)*?|[^${PATH_STOP}]*)\\/\\.credentials\\.json(?![\\w-]|\\.\\w)`, 'g'),
  REDACTED,
];

// Scrub recognizable sk- tokens and .credentials.json paths from login errors.
export function scrubCredentials(text: string): string {
  return text.replace(SK_KEY[0], SK_KEY[1]).replace(CREDENTIALS_PATH[0], CREDENTIALS_PATH[1]);
}

const KEY_PATTERNS: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, REDACTED],
  SK_KEY,
  CREDENTIALS_PATH,
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, REDACTED],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, REDACTED],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, REDACTED],
  [/\bAIza[0-9A-Za-z_-]{30,}/g, REDACTED],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+/g, REDACTED],
  // Require a digit or base64 punctuation to avoid matching prose after the HTTP scheme.
  [/\b(Bearer|Basic)\s+(?=[A-Za-z._~-]*[0-9+/=])[A-Za-z0-9._~+/=-]{8,}/g, `$1 ${REDACTED}`],
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s:@/]+:[^\s@/]+@/gi, `$1${REDACTED}@`],
  // Match uppercase environment assignments with names ending in a key word.
  [new RegExp(`(\\b[A-Z][A-Z0-9_]*(?:${KEY_WORDS.toUpperCase()})\\b\\s*[=:]\\s*)(?:${QUOTED}|[^\\s"']+)`, 'g'), `$1${REDACTED}`],
  // In JSON, TOML and INI, match quoted values under names with a whole key word suffix.
  [new RegExp(`((?:"(?:[^"\\n]*[_.-])?(?:${KEY_WORDS})"|\\b(?:[\\w-]*[_.-])?(?:${KEY_WORDS}))\\s*[:=]\\s*)(?:${QUOTED})`, 'gi'), `$1"${REDACTED}"`],
  // Also match quoted values under camelCase key names.
  [new RegExp(`((?:"[^"\\n]*[a-z0-9](?:Key|Token|Secret|Password|Credentials?)"|\\b[a-z][\\w]*[a-z0-9](?:Key|Token|Secret|Password|Credentials?))\\s*[:=]\\s*)(?:${QUOTED})`, 'g'), `$1"${REDACTED}"`],
];

const SHELL_WRAPPER = /^\s*(?:\S*\/)?(?:ba|z|da|k)?sh\s+-l?c\s+/;
const COMMAND_START = `(?:^|[;&|(\`'"\\n]|\\$\\()\\s*(?:(?:sudo|command|exec|time|nohup|xargs)\\s+)*`;
const ENV_DUMP = new RegExp([
  `${COMMAND_START}(?:\\S*\\/)?(?:env|printenv)(?=$|[\\s;&|)\`'"])`,
  `${COMMAND_START}(?:export|declare|typeset)(?=\\s*(?:$|[;&|)\`'"]|-[px]))`,
  `${COMMAND_START}set(?=\\s*(?:$|[;&|)\`'"]))`,
].join('|'));
const ENV_READ = /\bos\.environ\b|\bprocess\.env\b|\bgetenv\b|%ENV\b|\$ENV\b|\bENV\[|\/environ\b/;
// Check absolute paths separately against the worktree.
const OUTSIDE = /(?:^|[\s'"=:(<>])~|\$\{?(?:HOME|CODEX_HOME|USERPROFILE)\b|(?:^|[\s'"=/])\.\.(?:\/|$|[\s'"])|CODEX_HOME/;
const CD_HOME = /(?:^|[;&|(]\s*)(?:cd|pushd)\s*(?=$|[;&|)])/;
// Require an interpreter so searching for a reference like process.env does not count as a read.
const INTERPRETER = /(?:^|[\s;&|(`'"/])(?:python[0-9.]*|node|deno|bun|ruby|perl|php|awk|gawk)(?=$|[\s;&|)`'"])/;
const HOME_FILE_MENTION = /(?:~|\$\{?HOME\}?)\/\.[\w.-]+\/[\w.-]|\$\{?CODEX_HOME\}?\/[\w.-]/;
const ABSOLUTE_PATH = /(?:^|[\s'"=:(<>|,[{])(\/[^\s'"`;&|)<>,\]}]*)/g;
const PATH_END = /[\s:'"`,;)\]}>|]/;
const DEVICES = new Set(['/dev/null', '/dev/stdin', '/dev/stdout', '/dev/stderr']);
const VARIABLE = /\$\{?([A-Za-z_][A-Za-z0-9_]*)/g;
const KEY_NAME = new RegExp(`(?:${KEY_WORDS})`, 'i');
const ENV_LINE = /^(?:(?:declare -x|export)\s+)?[A-Za-z_][A-Za-z0-9_]*=/gm;
const ENV_LINES = 3;
// Keep protocol fields so consumers can identify events and match tool results to requests.
const STRUCTURAL_FIELDS = new Set(['type', 'subtype', 'role', 'id', 'tool_use_id', 'parent_tool_use_id', 'uuid', 'session_id', 'thread_id', 'status', 'stop_reason']);
const CODEX_KEPT = new Set([...STRUCTURAL_FIELDS, 'command']);
const REVIEW_KEPT = new Set([...STRUCTURAL_FIELDS, 'name']);
// Check path fields. Grep patterns are treated as text.
const PATH_FIELDS = ['file_path', 'path', 'notebook_path'];

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function replaceSecret(text: string, secret: string, label: string): string {
  return secret === '' ? text : text.replaceAll(secret, label);
}

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

export interface RedactorOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  home?: string;
  // Also scrub these literal secrets from saved output.
  secrets?: readonly string[];
}

// Short environment values often occur in quoted code.
const OUTPUT_MIN_VALUE = 8;
// List the text fields to redact. Preserve fields used to match findings and check scope.
const OUTPUT_LISTS: ReadonlyArray<[string, readonly string[]]> = [
  ['items', ['problem', 'expected']], ['suggestions', ['what', 'why']], ['findings', ['where', 'problem', 'expected']], ['comments', ['text']], ['previous', ['note']],
];

export class Redactor {
  readonly #cwd: string;
  readonly #home: string;
  readonly #codexHome: string;
  readonly #values = new Map<string, string>();
  readonly #names: Set<string>;
  readonly #valuePattern: RegExp | undefined;
  readonly #outputPattern: RegExp | undefined;
  readonly #withheld = new Set<string>();
  // Later prose may repeat a withheld tool result.
  #tainted = false;

  constructor(options: RedactorOptions) {
    const env = options.env ?? process.env;
    this.#cwd = options.cwd.replace(/\/+$/, '');
    this.#home = (options.home ?? homedir()).replace(/\/+$/, '');
    this.#codexHome = env.CODEX_HOME || join(this.#home, '.codex');
    for (const [name, value] of Object.entries(env)) {
      if (value === undefined || value === '' || PUBLIC_NAMES.has(name) || PUBLIC_NPM.has(name) || PUBLIC_PREFIX.test(name) || this.#values.has(value)) {
        continue;
      }
      this.#values.set(value, name);
    }
    this.#names = new Set(this.#values.values());
    const values = [...this.#values.keys()].sort((a, b) => b.length - a.length);
    this.#valuePattern = values.length > 0 ? new RegExp(`(?<![A-Za-z0-9])(?:${values.map(escape).join('|')})(?![A-Za-z0-9])`, 'g') : undefined;
    const literal = [...new Set([...values.filter((value) => value.length >= OUTPUT_MIN_VALUE), ...(options.secrets ?? []).filter((secret) => secret !== '')])].sort((a, b) => b.length - a.length);
    this.#outputPattern = literal.length > 0 ? new RegExp(`(?<![A-Za-z0-9])(?:${literal.map(escape).join('|')})(?![A-Za-z0-9])`, 'g') : undefined;
  }

  // Redact free-text fields in a copy. Keep the output structure for finding and scope matching.
  // Saved output uses field redaction even after the run starts withholding live prose.
  output<T>(value: T): T {
    const copy: unknown = structuredClone(value);
    if (!isObject(copy)) {
      return copy as T;
    }
    if (typeof copy.summary === 'string') {
      copy.summary = this.#outputText(copy.summary);
    }
    if (typeof copy.paraphrase === 'string') {
      copy.paraphrase = this.#outputText(copy.paraphrase);
    }
    for (const [list, fields] of OUTPUT_LISTS) {
      const entries = copy[list];
      if (!Array.isArray(entries)) {
        continue;
      }
      for (const entry of entries) {
        for (const field of fields) {
          if (isObject(entry) && typeof entry[field] === 'string') {
            entry[field] = this.#outputText(entry[field]);
          }
        }
      }
    }
    return copy as T;
  }

  // Apply the same redaction as for saved review text.
  freeText(text: string): string {
    return this.#outputText(text);
  }

  // Detect home file mentions and environment dumps in text that may be withheld.
  withholds(text: string): boolean {
    return this.#showsHomeFile(text) || this.#revealingOutput(text);
  }

  // Return zero-based line indexes from text.split('\n').
  // Undefined withholds an environment dump whole.
  withheldLines(text: string): Set<number> | undefined {
    if (this.#environmentDump(text)) {
      return undefined;
    }
    return new Set(text.split('\n').flatMap((line, index) => (this.withholds(line) ? [index] : [])));
  }

  // Withhold the entire log if masking a line could break a redaction across lines,
  // or if the masked log still triggers withholding. Return the replaced lines' starting offsets
  // in the redacted string so a later byte cap can count them.
  maskedLog(text: string): { text: string; withheld: number; at: number[] } | undefined {
    if (!this.withholds(text)) {
      return { text: this.freeText(text), withheld: 0, at: [] };
    }
    const lines = this.withheldLines(text);
    if (lines === undefined) {
      return undefined;
    }
    const masked = text.split('\n').map((line, index) => (lines.has(index) ? WITHHELD_LINE : line)).join('\n');
    if (this.withholds(masked) || this.#followLines(text, lines) === undefined) {
      return undefined;
    }
    const at = this.#followLines(masked, lines);
    return at === undefined ? undefined : { text: this.freeText(masked), withheld: lines.size, at };
  }

  #environmentDump(text: string): boolean {
    return (text.match(ENV_LINE)?.length ?? 0) >= ENV_LINES;
  }

  #outputSteps(): Array<readonly [RegExp, string]> {
    return [...(this.#outputPattern !== undefined ? [[this.#outputPattern, REDACTED] as const] : []), ...KEY_PATTERNS];
  }

  // Follow line offsets through each redaction. Withhold on a multiline match that touches a
  // marked line or if this replay differs from freeText. Replacements can refer only to $1.
  #followLines(text: string, lines: ReadonlySet<number>): number[] | undefined {
    let ranges: Array<[number, number]> = [];
    let at = 0;
    for (const [index, line] of text.split('\n').entries()) {
      if (lines.has(index)) {
        ranges.push([at, at + line.length]);
      }
      at += line.length + 1;
    }
    let result = text;
    for (const [pattern, replacement] of this.#outputSteps()) {
      const edits: Array<{ end: number; delta: number }> = [];
      let touches = false;
      result = result.replace(pattern, (match: string, ...args: unknown[]) => {
        // The offset is the only numeric argument.
        const start = args.find((arg): arg is number => typeof arg === 'number')!;
        const group = typeof args[0] === 'string' ? args[0] : '';
        const replaced = replacement.replace('$1', () => group);
        touches ||= match.includes('\n') && ranges.some(([from, to]) => start <= to && start + match.length >= from);
        edits.push({ end: start + match.length, delta: replaced.length - match.length });
        return replaced;
      });
      if (touches) {
        return undefined;
      }
      let shift = 0;
      let next = 0;
      ranges = ranges.map(([from, to]) => {
        for (; next < edits.length && edits[next]!.end <= from; next += 1) {
          shift += edits[next]!.delta;
        }
        const start = from + shift;
        for (; next < edits.length && edits[next]!.end <= to; next += 1) {
          shift += edits[next]!.delta;
        }
        return [start, to + shift];
      });
    }
    return result === this.#outputText(text) ? ranges.map(([from]) => from) : undefined;
  }

  #outputText(text: string): string {
    let result = text;
    for (const [pattern, replacement] of this.#outputSteps()) {
      result = result.replace(pattern, replacement);
    }
    return result;
  }

  text(text: string): string {
    let result = this.#valuePattern !== undefined ? text.replace(this.#valuePattern, (value) => `[redacted:${this.#values.get(value)}]`) : text;
    for (const [pattern, replacement] of KEY_PATTERNS) {
      result = result.replace(pattern, replacement);
    }
    return result;
  }

  // Keep the factory's prefix through the first colon and space when withholding detail.
  // Withhold the whole failure if that prefix itself triggers withholding.
  failure(message: string): string {
    const cut = message.indexOf(': ');
    const head = cut >= 0 ? message.slice(0, cut + 2) : message;
    const detail = cut >= 0 ? message.slice(cut + 2) : '';
    if (this.#revealingOutput(head)) {
      return WITHHELD;
    }
    if (detail !== '' && (this.#tainted || this.#revealingOutput(detail))) {
      return `${this.text(head)}${WITHHELD}`;
    }
    return this.text(message);
  }

  #deep(value: unknown): unknown {
    if (typeof value === 'string') {
      return this.text(value);
    }
    if (Array.isArray(value)) {
      return value.map((entry) => this.#deep(entry));
    }
    if (isObject(value)) {
      return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, STRUCTURAL_FIELDS.has(key) && typeof entry === 'string' ? entry : this.#deep(entry)]));
    }
    return value;
  }

  #reachesOutside(text: string): boolean {
    if (OUTSIDE.test(text) || text.includes(this.#codexHome)) {
      return true;
    }
    return [...text.matchAll(ABSOLUTE_PATH)].some(([, path]) => {
      const clean = path!.replace(/\/+$/, '') || '/';
      return !(this.#inWorktree(clean, 0) || DEVICES.has(clean));
    });
  }

  // Check the path boundary to exclude similarly named siblings and paths that climb out.
  #inWorktree(text: string, index: number): boolean {
    if (this.#cwd === '' || !text.startsWith(this.#cwd, index)) {
      return false;
    }
    const rest = text.slice(index + this.#cwd.length);
    if (rest === '' || PATH_END.test(rest.charAt(0))) {
      return true;
    }
    if (!rest.startsWith('/')) {
      return false;
    }
    const path = rest.split(PATH_END, 1)[0]!;
    return !/\/\.\.(?:\/|$)/.test(path);
  }

  #revealingCommand(command: string): boolean {
    const inner = command.replace(SHELL_WRAPPER, '');
    if (ENV_DUMP.test(inner) || (ENV_READ.test(inner) && INTERPRETER.test(inner)) || CD_HOME.test(inner) || this.#reachesOutside(inner)) {
      return true;
    }
    return [...inner.matchAll(VARIABLE)].some(([, name]) => this.#names.has(name!) || KEY_NAME.test(name!));
  }

  #showsHomeFile(text: string): boolean {
    return text.includes(this.#codexHome) || this.#showsHomeDotfile(text) || this.#environmentDump(text);
  }

  #revealingOutput(text: string): boolean {
    return this.#showsHomeFile(text) || HOME_FILE_MENTION.test(text);
  }

  #showsHomeDotfile(text: string): boolean {
    const dotted = `${this.#home}/.`;
    for (let index = text.indexOf(dotted); index >= 0; index = text.indexOf(dotted, index + 1)) {
      if (!this.#inWorktree(text, index)) {
        return true;
      }
    }
    return false;
  }

  #prose(original: string, redacted: string): string {
    return this.#tainted || this.#revealingOutput(original) ? WITHHELD : redacted;
  }

  #guarded(original: unknown, redacted: unknown): unknown {
    return this.#tainted || this.#revealingOutput(JSON.stringify(original) ?? '') ? WITHHELD : redacted;
  }

  #scrub(value: unknown, kept: Set<string>, key = ''): unknown {
    if (typeof value === 'string') {
      return kept.has(key) ? value : WITHHELD;
    }
    if (Array.isArray(value)) {
      return value.map((entry) => this.#scrub(entry, kept, key));
    }
    if (isObject(value)) {
      return Object.fromEntries(Object.entries(value).map(([field, entry]) => [field, this.#scrub(entry, kept, field)]));
    }
    return value;
  }

  // Apply the string allowlist only if the run was marked before this event.
  codexEvent(event: unknown): unknown {
    const marked = this.#tainted;
    const redacted = this.#codexEventOf(event);
    return marked ? this.#scrub(redacted, CODEX_KEPT) : redacted;
  }

  // A short home path in output can suppress that output without marking the run.
  // A non-null MCP tool result marks the run.
  #codexEventOf(event: unknown): unknown {
    const redacted = this.#deep(event);
    if (!isObject(event) || !isObject(redacted)) {
      return redacted;
    }
    if (typeof event.message === 'string' && this.#revealingOutput(event.message)) {
      redacted.message = WITHHELD;
    }
    if (isObject(event.error) && isObject(redacted.error) && typeof event.error.message === 'string' && this.#revealingOutput(event.error.message)) {
      redacted.error = { ...redacted.error, message: WITHHELD };
    }
    const item = isObject(event.item) ? event.item : undefined;
    if (item === undefined || !isObject(redacted.item)) {
      return redacted;
    }
    const copy = redacted.item;
    if (item.type === 'command_execution') {
      const command = Array.isArray(item.command) ? item.command.map(String).join(' ') : String(item.command ?? '');
      const output = String(item.aggregated_output ?? '');
      if (this.#revealingCommand(command) || this.#showsHomeFile(output)) {
        this.#tainted = true;
      }
      if ('aggregated_output' in item && (this.#revealingCommand(command) || this.#revealingOutput(output))) {
        redacted.item = { ...copy, aggregated_output: WITHHELD };
      }
    } else if (item.type === 'mcp_tool_call') {
      if ('result' in item && item.result !== null && item.result !== undefined) {
        this.#tainted = true;
      }
      redacted.item = {
        ...copy,
        ...('result' in item ? { result: WITHHELD } : {}),
        ...('arguments' in item ? { arguments: this.#guarded(item.arguments, copy.arguments) } : {}),
        ...('error' in item && item.error !== null ? { error: this.#revealingOutput(JSON.stringify(item.error) ?? '') ? WITHHELD : copy.error } : {}),
      };
    } else if ((item.type === 'agent_message' || item.type === 'reasoning') && typeof item.text === 'string') {
      redacted.item = { ...copy, text: this.#prose(item.text, String(copy.text)) };
    } else if (item.type === 'todo_list' && Array.isArray(item.items) && Array.isArray(copy.items)) {
      const copies = copy.items as unknown[];
      redacted.item = { ...copy, items: item.items.map((entry: unknown, index: number) => {
        const target = copies[index];
        return isObject(entry) && isObject(target) && typeof entry.text === 'string' ? { ...target, text: this.#prose(entry.text, String(target.text)) } : target;
      }) };
    } else if (item.type === 'error' && typeof item.message === 'string' && this.#revealingOutput(item.message)) {
      redacted.item = { ...copy, message: WITHHELD };
    }
    return redacted;
  }

  #revealingToolUse(name: unknown, input: unknown): boolean {
    const fields = isObject(input) ? input : {};
    const paths = [...PATH_FIELDS, ...(name === 'Glob' ? ['pattern'] : [])].map((key) => fields[key]).filter((value) => typeof value === 'string');
    return paths.some((path) => this.#reachesOutside(path) || ENV_READ.test(path));
  }

  // Scrub the outer message without hiding blocks that came before a sensitive tool use.
  reviewMessage(message: unknown): unknown {
    const redacted = this.#reviewMessageOf(message);
    if (!this.#tainted || !isObject(redacted)) {
      return redacted;
    }
    const content = isObject(redacted.message) ? redacted.message.content : undefined;
    const scrubbed = this.#scrub(redacted, REVIEW_KEPT) as Record<string, unknown>;
    if (content !== undefined && isObject(scrubbed.message)) {
      scrubbed.message = { ...scrubbed.message, content };
    }
    return scrubbed;
  }

  #reviewMessageOf(message: unknown): unknown {
    const redacted = this.#deep(message);
    if (!isObject(message) || !isObject(redacted)) {
      return redacted;
    }
    if (message.type === 'result') {
      if (typeof message.result === 'string') {
        redacted.result = this.#prose(message.result, String(redacted.result));
      }
      if (Array.isArray(message.errors) && Array.isArray(redacted.errors)) {
        const copies = redacted.errors as unknown[];
        redacted.errors = message.errors.map((error: unknown, index: number) => (typeof error === 'string' ? this.#prose(error, String(copies[index])) : copies[index]));
      }
      if (message.structured_output !== undefined && message.structured_output !== null) {
        redacted.structured_output = this.#guarded(message.structured_output, redacted.structured_output);
      }
    }
    if (!isObject(message.message) || !Array.isArray(message.message.content) || !isObject(redacted.message)) {
      return redacted;
    }
    const copies = redacted.message.content as unknown[];
    let withheld = false;
    // Check blocks in order so a later tool use cannot hide earlier prose.
    const blocks = message.message.content.map((block: unknown, index: number) => {
      const marked = this.#tainted;
      const done = this.#reviewBlock(block, copies[index], () => {
        withheld = true;
      });
      return marked ? this.#scrub(done, REVIEW_KEPT) : done;
    });
    return {
      ...redacted,
      message: { ...redacted.message, content: blocks },
      ...(withheld && 'tool_use_result' in redacted ? { tool_use_result: WITHHELD } : {}),
    };
  }

  #reviewBlock(block: unknown, copy: unknown, onWithheld: () => void): unknown {
    const original = isObject(block) ? block : {};
    if (!isObject(copy)) {
      return copy;
    }
    if (original.type === 'tool_use' && typeof original.id === 'string' && this.#revealingToolUse(original.name, original.input)) {
      this.#withheld.add(original.id);
      this.#tainted = true;
      return copy;
    }
    // Other tool inputs may repeat what the run read.
    if (original.type === 'tool_use' && original.name !== 'Read' && original.name !== 'Glob' && 'input' in original) {
      return { ...copy, input: this.#guarded(original.input, copy.input) };
    }
    if (original.type === 'text' && typeof original.text === 'string') {
      return { ...copy, text: this.#prose(original.text, String(copy.text)) };
    }
    if (original.type === 'thinking' && typeof original.thinking === 'string') {
      return { ...copy, thinking: this.#prose(original.thinking, String(copy.thinking)) };
    }
    if (original.type !== 'tool_result') {
      return copy;
    }
    const content = JSON.stringify(original.content ?? '');
    const reads = (typeof original.tool_use_id === 'string' && this.#withheld.has(original.tool_use_id)) || this.#showsHomeFile(content);
    if (reads) {
      this.#tainted = true;
    }
    if (!reads && !this.#revealingOutput(content)) {
      return copy;
    }
    onWithheld();
    return { ...copy, content: WITHHELD };
  }
}
