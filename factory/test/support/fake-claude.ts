// A fake Claude Code for tests: speaks enough of the SDK's stream-json protocol for query().
// It answers control requests, and for the user message emits system/init (a new session id, or
// the --resume one), an assistant message, optionally a tool_use and its tool_result, and a
// result. Each run takes the next turn script from $HOME/fake-claude.json ({"turns": [...]},
// consumed in order through $HOME/fake-claude.count) and logs argv, prompt and environment
// names (and the CLAUDE_CODE_TMPDIR folder with its mode, and the system prompt given at
// initialize with its snapshot flag) to $HOME/fake-claude.log. A turn can
// write files into cwd to produce a Patch, then run a list of argv commands in cwd (to delete
// files or run Git where a test needs it), or end
// with a startup failure. A turn can also leave sandbox placeholders behind, like bubblewrap does. Sandbox arguments are logged with argv and otherwise ignored.
// A run with --json-schema is a review (SF-038): its script comes from $HOME/fake-review.json
// ({"reviews": [...]}, consumed through $HOME/fake-review.count) and it logs to
// $HOME/fake-review.log, so the Implementer's script and log stay as they are. A review entry gives
// the structured output, or a subtype or noOutput to fail, and an optional delay; one that names a model
// answers every run of that model, outside the order. Any run can also
// wait for a file the test creates (waitFile, SF-105), to run only once what the test waits on has
// happened; a run whose test is gone while it waits (its HOME removed, its parent or the reader of
// its output exited) exits with code 1 (SF-364).
// Where the test's HOME has the folder fake-review-waits and no fake-review.json, the code review
// (the schema with accepted_sensitive) waits for its verdict: it writes itself down in the folder as
// <token>.json ({ token, worktree, pid }, the token of this launch alone) and gives as its structured
// output what the harness's call() writes to <token>.answer. It removes its <token>.json as it ends, with
// the answer or without one, when its session is stopped or its test is gone, and the answer as it takes
// it; call() removes an answer that was not taken, and the file of a review that was killed (SIGKILL).
// No other session waits so.
// Like the real CLI, it refuses a --json-schema whose $schema is not draft-07 (SF-044): exit 1 before anything else.
// A run whose schema is a stop's explanation's (SF-106: a headline and choices) is an explanation:
// its script comes from $HOME/fake-explain.json ({"explains": [...]}, through $HOME/fake-explain.count),
// it logs to $HOME/fake-explain.log and it gives a valid explanation by default, so the reviews'
// scripts and logs stay as they are when sf serve explains a stop.
// A run whose schema is the watcher's (a summary and claims) is a reading of an ended job: its script
// comes from $HOME/fake-watcher.json ({"readings": [...]}, through $HOME/fake-watcher.count), it logs to
// $HOME/fake-watcher.log, and by default it gives one claim that quotes the first text of its data.
// A run whose schema has proposals is a renewal of the watcher's proposals: its script comes from
// $HOME/fake-proposals.json ({"renewals": [...]}, through $HOME/fake-proposals.count), it logs to
// $HOME/fake-proposals.log, and by default it gives one proposal with the first claim of its data.
// A run whose schema is the issue read's (`found` and `attachments`) is an issue read: its script
// comes from $HOME/fake-issue.json ({"issues": [...]}, through $HOME/fake-issue.count), it logs to
// $HOME/fake-issue.log, its init lists the servers of --mcp-config, each with the turn's mcpStatus
// (default connected), and its probes, put to the hooks like the Task check's, answer with their result
// (a string or text blocks, with an optional tool_use_result, is_error and sibling blocks).
// A review entry's probes (the Task check, SF-054) are Read, Grep, Glob, Write and Edit calls made
// after the init: each is first put to the SDK's PreToolUse hooks (registered at initialize) through the
// hook_callback control request, as the real CLI does; a denied one gets an error result, an
// allowed one runs here on the real files (without honouring any ignore file: the worst case). Each
// probe, its decision and its output go to $HOME/fake-probe.log. When hooks are registered, the
// structured output is then given, as the real CLI gives it, by a StructuredOutput tool call put to
// the hooks first (SF-070) and logged the same way; a denied one ends the run with the CLI's
// error_max_structured_output_retries result, its error naming the hook's reason.
// An Implementer turn can make a list of tool calls (each a tool_use and its tool_result, put to the
// PreToolUse hooks first like a probe, SF-123: a denied one's result is the hook's reason) and can
// end like the real CLI at its turn limit (SF-069): the error_max_turns result with the CLI's
// error text, then exit code 1, on which the SDK throws "Claude Code returned an error result".
// It can also keep its stream open after the result (holdOpen, SF-196), as the real CLI does while a
// background task runs. The log keeps the values of the Bash tool's settings (shell, SF-196).
// A turn can hang a Bash call (hangTool, SF-315): only tool_progress heartbeats until it ends, if ever.
// With --replay-user-messages an Implementer run takes further user messages, as the real CLI does (SF-535):
// it sends its prompt and each message it takes back as a replay (isReplay, the message's own uuid). Those that
// came during a hung call are told right after its tool_result, in the same turn; those left at the result
// become turns of their own in the same process, one by one, each with its replay, an assistant message (the
// message's words, then the text of the same script entry) and a result; the CLI's exit code 1 at the turn
// limit comes once the input closed. Each message told is one more line of the log ({ told }).
// A review entry can give its result measured counters (usage, modelUsage), and can follow its
// result by exiting with an error code (exitAfterResult) or by staying until killed (holdAfterResult).
// A user message with a block that is not text (the images of SF-065) is logged with its blocks too:
// each text block's text, each image block's media type, size and sha256 (never its bytes).
// An Implementer's init lists the tools it was given, as the real CLI does: the --tools list, else
// a full set (ALL_TOOLS, and a claude.ai connector's tool without --strict-mcp-config), without the
// plain tool names of --disallowedTools.
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { matchesGlob } from '../../src/rules.js';
import { createInterface } from 'node:readline';

interface Turn {
  // This entry answers every run started with this model (--model), whatever their number; those runs do
  // not count in the order of the other entries, so sessions that begin together each get their own.
  model?: string;
  text?: string;
  write?: Record<string, string>;
  tool?: boolean;
  delayMs?: number;
  // A file under HOME the turn waits for (after delayMs) before it runs (SF-105): the test creates it
  // once what it waits on happened, so the order does not hang on a fixed delay under load.
  waitFile?: string;
  // A file under HOME the run writes as its prompt arrives, before any waitFile: the test sees the run started.
  startFile?: string;
  // Review runs only: a file under HOME the run writes once its probes are over. It answers when the
  // test has removed the file.
  probedFile?: string;
  permissionMode?: string;
  // The init message's slash commands; default ['implement'], the factory's own skill as the wrapper gives it.
  slashCommands?: string[];
  denials?: string[];
  subtype?: string;
  // The SDK's cumulative session cost reported in the result; default 0.0123.
  costTotal?: number;
  // argv lists run in cwd after the writes, without a shell; a failing command fails the test turn.
  run?: string[][];
  // Created after run, like the sandbox's mount points: a path ending in "/" as an empty
  // directory with mode 0700, any other as a zero-byte file with mode 0444.
  placeholders?: string[];
  // Ends the turn with Claude Code's startup failure result (startup_failure_reason) and this message.
  startupFailure?: string;
  // Review runs only (SF-045): says the values of ANTHROPIC_FAKE_SECRET and ANTHROPIC_FAKE_PIN, quotes
  // ~/.codex/config.toml, reads ~/.codex/auth.json, then repeats it without naming it.
  leak?: boolean;
  // Review runs only (SF-045): after a Read of ~/.codex/auth.json, every message type with this
  // literal in each free-text field, ending in a failed result whose errors hold it.
  walk?: string;
  // The errors of a result that is not a success (default: one fixed error); for an Implementer turn
  // too (SF-072: a usage limit's message).
  errors?: string[];
  // Review runs only: the structured output of the result (default: a clean verdict), or none.
  output?: unknown;
  // Review runs only (SF-054): tool calls put to the PreToolUse hooks, then run when allowed.
  // A probe's result: its output when allowed, a string or content blocks (text blocks); default:
  // run on the real files. When allowed, also: toolUseResult, the user message's tool_use_result
  // (the structured output of an MCP tool, structuredContent wrapped or not); isError, a result
  // marked is_error; siblings, more content blocks in the same user message. A denied probe gets
  // the hook's reason as its error result, and none of them.
  probes?: Array<{ tool: string; input: Record<string, unknown>; result?: string | unknown[]; toolUseResult?: unknown; isError?: boolean; siblings?: unknown[] }>;
  // Issue reads only: the status of every --mcp-config server in the init (default connected).
  mcpStatus?: string;
  noOutput?: boolean;
  // Implementer runs only (SF-069): tool calls made after the writes, each with a tool_result.
  calls?: Array<{ tool: string; input: Record<string, unknown> }>;
  // Implementer runs only (SF-069): the turn ends at the turn limit (--max-turns) instead of a success.
  maxTurns?: boolean;
  // Implementer runs only (SF-196): after its result the run does not exit when its input closes, as
  // the real CLI stays while a background task runs; only a kill ends it. Its pid goes to
  // $HOME/fake-claude.held once its input closed.
  holdOpen?: boolean;
  // Implementer runs only: a Bash tool_use (command, default a find piped to grep), then a
  // tool_progress heartbeat every 100 ms, as the real CLI sends while a command hangs; its tool_result
  // and the turn's end come after endAfterMs, never without it.
  hangTool?: { endAfterMs?: number; command?: string };
  // Runs with --replay-user-messages only (SF-535). joins: the messages left at the result are one turn,
  // which replays the last of them alone and lists them all (user_message_uuids); deaf: no message is
  // taken; messageCost: added to the cost with each of the messages' own results; messageHang: a hung
  // call in each message's own turn; messagesBeforeResult: the turn's result waits until that many
  // messages came, so the test does not race it; resultLists: only the result lists the messages its turn
  // took, not the assistant message before it; messageLeaves: the run ends after that assistant message,
  // without its result; leftAfterMs: the messages left at the result are taken only that much later;
  // leaves (any Implementer run): it ends right after its result, though its input is open.
  joins?: boolean;
  deaf?: boolean;
  resultLists?: boolean;
  messageLeaves?: boolean;
  leftAfterMs?: number;
  leaves?: boolean;
  messageCost?: number;
  messageHang?: { endAfterMs?: number; command?: string };
  messagesBeforeResult?: number;
  // Implementer runs only (SF-342): the duration_ms of the turn's result, at the turn limit too; default 1234.
  durationMs?: number;
  // Implementer runs only (SF-407): the turn ends as SDK 0.3.316 reports an expired Claude login, a
  // result of subtype success with is_error and api_error_status 401, its text LOGIN_EXPIRED_TEXT
  // followed by append when given.
  loginExpired?: { append?: string };
  // Review runs only: the counters of the result, as the SDK reports them (usage's snake-case
  // counters, modelUsage's per-model ones); default {} for each: a result that measured no tokens.
  usage?: Record<string, unknown>;
  modelUsage?: Record<string, unknown>;
  // Review runs only: what follows the result. exitAfterResult: the run exits with this code at
  // once, so the SDK's stream fails after the result. holdAfterResult: the run writes this file under
  // HOME and stays (whatever its input does) until it is killed, as by an abort after the result, or
  // its test is gone.
  exitAfterResult?: number;
  holdAfterResult?: string;
}

const CLEAN = { verdict: 'clean', summary: 'Looks right.', items: [], accepted_sensitive: [] };
// The result text of an expired Claude login, as SDK 0.3.316 reports it (anthropics/claude-code#33811).
const LOGIN_EXPIRED_TEXT = 'Failed to authenticate. API Error: 401 OAuth token has expired. Please obtain a new token or refresh your existing token.';
const EXPLANATION = {
  headline: 'The job needs your answer.', explanation: 'The fake explains the stop.',
  choices: [{ choice: 'Go on', effect: 'The job goes on.', recommended: true }], recommendation: 'Go on: it is the simplest.',
};
function reading(prompt: string): Record<string, unknown> {
  const lines = prompt.split('\n');
  const { pieces, stops } = JSON.parse(lines[lines.indexOf('<job_records>') + 1]!) as { pieces: Array<{ id: string; text: string }>; stops: Array<{ id: string; message: string }> };
  const source = [...pieces, ...stops.map(({ id, message }) => ({ id, text: message }))].find(({ text }) => text !== '')!;
  return { summary: 'The fake read the job.', claims: [{ kind: 'other', text: 'The fake found a cause.', piece: source.id, quote: source.text.slice(0, 40).trim(), guess: false, rounds: [], stops: [] }] };
}
function renewal(prompt: string): Record<string, unknown> {
  const lines = prompt.split('\n');
  const { claims } = JSON.parse(lines[lines.indexOf('<proposal_data>') + 1]!) as { claims: Array<{ id: string; workspace: string }> };
  const { id, workspace } = claims[0]!;
  return { proposals: [{ title: 'The fake proposes a change.', change: 'The fake says what is different.', where: 'ticket', workspace, place: null, claims: [id] }] };
}
const ISSUE = { found: true, problem: '', title: 'Export the report as CSV', description: 'Users need the report as CSV.', comments: [], attachments: [] };

// The process that started the fake: while it waits for a waitFile, another parent means that one
// exited, so the test that ran the fake is gone (SF-364). Undefined when that parent had already
// exited before the fake read its parent, which then reads as changed at once.
const startedBy = starter();

// The session id in /proc/<pid>/stat (the field after state, ppid and process group).
function sessionOf(pid: number | 'self'): string {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[3] ?? '';
}

const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT';

// The fake's parent, or undefined when the parent is not the process that started it. A spawned
// process starts in its parent's session (unless it leads a session of its own, from setsid), so a
// parent in another session is the one that adopted the fake after its starter exited; a parent
// gone before its session is read exited too. Without /proc (not Linux), or as a session leader,
// the parent is taken as it is. A subreaper or a pid namespace's init in the fake's own session
// that adopted it before this ran passes for its starter; outputClosed() tells that case.
function starter(): number | undefined {
  const parent = process.ppid;
  let own: string;
  try {
    own = sessionOf('self');
  } catch (error) {
    if (missing(error)) {
      return parent;
    }
    throw error;
  }
  if (own === String(process.pid)) {
    return parent;
  }
  try {
    return sessionOf(parent) === own ? parent : undefined;
  } catch (error) {
    if (missing(error)) {
      return undefined;
    }
    throw error;
  }
}

const NOTHING = Buffer.alloc(0);

// Whether the process that read the fake's stdout or stderr is gone, whoever the fake's parent is
// now. Node starts a child's 'pipe' stdio as a socket pair: a write of no bytes sends nothing while
// the other end is open and fails with EPIPE once it is closed (Node ignores SIGPIPE). To a pipe, a
// file, a terminal or /dev/null it writes nothing and tells nothing; a closed fd (EBADF) tells
// nothing either.
function outputClosed(): boolean {
  return [1, 2].some((fd) => {
    try {
      writeSync(fd, NOTHING);
      return false;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EPIPE') {
        return true;
      }
      if (code === 'EBADF') {
        return false;
      }
      throw error;
    }
  });
}
const argv = process.argv.slice(2);
// The health checks' login status (SF-153): logged in, like the real CLI's `claude auth status`;
// nothing is logged and no turn is taken.
if (argv[0] === 'auth' && argv[1] === 'status') {
  process.stdout.write(`${JSON.stringify({ loggedIn: true, authMethod: 'fake' })}\n`);
  process.exit(0);
}
const option = (name: string): string | undefined => {
  const inline = argv.find((arg) => arg.startsWith(`--${name}=`));
  if (inline !== undefined) {
    return inline.slice(name.length + 3);
  }
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : undefined;
};

// The built-in tools of a session given no --tools, as an installed Claude Code offers them.
const ALL_TOOLS = ['Bash', 'Read', 'Edit', 'Write', 'Glob', 'Grep', 'Skill', 'Agent', 'TodoWrite', 'WebFetch', 'WebSearch', 'EnterWorktree', 'Workflow', 'CronCreate', 'SendMessage', 'PushNotification'];
const CONNECTOR_TOOL = 'mcp__claude_ai_Claude_Docs__create';

// The init message's tools of an Implementer run: what it was given.
function givenTools(): string[] {
  const given = option('tools');
  const offered = given !== undefined ? given.split(',').filter((tool) => tool !== '') : [...ALL_TOOLS, ...(argv.includes('--strict-mcp-config') ? [] : [CONNECTOR_TOOL])];
  const denied = new Set((option('disallowedTools') ?? '').split(','));
  return offered.filter((tool) => !denied.has(tool));
}

// The CLI's validator knows the draft-07 meta-schema only; any other $schema is refused at start.
const DRAFT_07 = ['http://json-schema.org/draft-07/schema#', 'http://json-schema.org/draft-07/schema'];
const schema = option('json-schema');
if (schema !== undefined) {
  const declared: unknown = (JSON.parse(schema) as { $schema?: unknown }).$schema;
  if (declared !== undefined && !DRAFT_07.includes(String(declared))) {
    process.stderr.write(`Error: --json-schema is not a valid JSON Schema: no schema with key or ref "${String(declared)}"\n`);
    process.exit(1);
  }
}

const home = process.env.HOME ?? '.';
const review = schema !== undefined;
const properties = review ? ((JSON.parse(schema) as { properties?: Record<string, unknown> }).properties ?? {}) : {};
const explain = review && 'headline' in properties && 'choices' in properties;
const issue = review && 'found' in properties && 'attachments' in properties;
const watcher = review && 'summary' in properties && 'claims' in properties;
const proposing = review && 'proposals' in properties;
const name = issue ? 'fake-issue' : watcher ? 'fake-watcher' : proposing ? 'fake-proposals' : explain ? 'fake-explain' : review ? 'fake-review' : 'fake-claude';
const controlPath = join(home, `${name}.json`);
const countPath = join(home, `${name}.count`);
const control = existsSync(controlPath) ? (JSON.parse(readFileSync(controlPath, 'utf8')) as { turns?: Turn[]; reviews?: Turn[]; explains?: Turn[]; issues?: Turn[]; readings?: Turn[]; renewals?: Turn[] }) : {};
const scripted: Turn[] = (issue ? control.issues : watcher ? control.readings : proposing ? control.renewals : explain ? control.explains : review ? control.reviews : control.turns) ?? [];
const defaultOutput = issue ? ISSUE : explain ? EXPLANATION : CLEAN;
// The code reviews that wait for a verdict, in the test's HOME; whether this run is one of them.
const waitsPath = join(home, 'fake-review-waits');
const waitsForVerdict = 'accepted_sensitive' in properties && !existsSync(controlPath) && existsSync(waitsPath);
// The verdict a waiting run was given, pending from the start of its wait; undefined for any other run.
let verdict: Promise<unknown> = Promise.resolve();
const byModel = scripted.find((entry) => entry.model !== undefined && entry.model === option('model'));
let turn: Turn;
if (byModel === undefined) {
  const count = existsSync(countPath) ? Number(readFileSync(countPath, 'utf8')) : 0;
  writeFileSync(countPath, String(count + 1));
  turn = scripted.filter((entry) => entry.model === undefined)[count] ?? {};
} else {
  turn = byModel;
}
const sessionId = option('resume') ?? randomUUID();
const out = (message: Record<string, unknown>): void => {
  process.stdout.write(`${JSON.stringify({ session_id: sessionId, uuid: randomUUID(), ...message })}\n`);
};

// The PreToolUse hook callbacks the SDK registered at initialize, and the answers awaited from it.
let preToolUseHooks: string[] = [];
// The system prompt the SDK gave at initialize and its snapshot flag, logged with the run; without the
// option the SDK sends [''] and no flag.
let systemPrompt: string[] | undefined;
let systemPromptSnapshot: boolean | undefined;
const awaiting = new Map<string, (response: Record<string, unknown>) => void>();
let requests = 0;

function askHook(callbackId: string, tool: string, input: Record<string, unknown>, toolUseId: string): Promise<Record<string, unknown>> {
  const requestId = `fake-hook-${(requests += 1)}`;
  return new Promise((done) => {
    awaiting.set(requestId, done);
    out({
      type: 'control_request', request_id: requestId,
      request: {
        subtype: 'hook_callback', callback_id: callbackId, tool_use_id: toolUseId,
        input: { hook_event_name: 'PreToolUse', session_id: sessionId, transcript_path: '', cwd: process.cwd(), tool_name: tool, tool_input: input, tool_use_id: toolUseId },
      },
    });
  });
}

// Every regular file under dir, symlinks not followed, .git skipped.
function filesUnder(dir: string): string[] {
  try {
    return readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .filter((path) => !relative(dir, path).split('/').includes('.git'));
  } catch {
    return [];
  }
}

// Brace alternatives, innermost group first ("{/a/**,b}" -> /a/**, b).
function expandBraces(pattern: string): string[] {
  const group = /\{([^{}]*)\}/.exec(pattern);
  if (group === null) {
    return [pattern];
  }
  return group[1]!.split(',').flatMap((part) => expandBraces(pattern.slice(0, group.index) + part + pattern.slice(group.index + group[0].length)));
}

// The folders of an own step stand only in the run's environment. A script names them by $SF_OUT and
// $SF_FILES in the path of a probe, and the run puts the whole path in before the hooks see it.
const stepFolders = (input: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(input).map(([key, value]) =>
  [key, typeof value === 'string' && key !== 'content' ? value.replace(/\$(SF_OUT|SF_FILES)\b/g, (whole, variable: string) => process.env[variable] ?? whole) : value]));

// Runs an allowed probe on the real files: Read the file, Grep lines with the pattern, Glob paths,
// Write the file with the folders above it, Edit the one place that holds the old text.
// Paths are taken as Claude Code takes them: trimmed, ~ and ~/ expanded to the home, and Grep's
// file_path standing in for path.
function runProbe(tool: string, input: Record<string, unknown>): string {
  const cwd = process.cwd();
  const at = (value: unknown): string => {
    const path = typeof value === 'string' ? value.trim() : '';
    return path === '' ? cwd : path === '~' ? home : path.startsWith('~/') ? join(home, path.slice(2)) : resolve(cwd, path);
  };
  if (tool === 'Grep' && input.path === undefined && input.file_path !== undefined) {
    input = { ...input, path: input.file_path };
  }
  try {
    if (tool === 'Read') {
      return readFileSync(at(input.file_path), 'utf8');
    }
    if (tool === 'Write') {
      mkdirSync(dirname(at(input.file_path)), { recursive: true });
      writeFileSync(at(input.file_path), String(input.content));
      return 'written';
    }
    if (tool === 'Edit') {
      const [before, after, ...more] = readFileSync(at(input.file_path), 'utf8').split(String(input.old_string));
      if (after === undefined || more.length > 0) {
        return 'error: the old text does not stand there exactly once';
      }
      writeFileSync(at(input.file_path), `${before}${String(input.new_string)}${after}`);
      return 'edited';
    }
    if (tool === 'Grep') {
      const pattern = String(input.pattern);
      return filesUnder(at(input.path)).flatMap((file) => readFileSync(file, 'utf8').split('\n').map((line, index) => [line, index] as const)
        .filter(([line]) => line.includes(pattern)).map(([line, index]) => `${file}:${index + 1}:${line}`)).join('\n');
    }
    // Each brace alternative on its own, an absolute one from its own root: the widest reading.
    const base = at(input.path);
    return expandBraces(String(input.pattern)).flatMap((pattern) => filesUnder(isAbsolute(pattern) ? '/' + pattern.split('/').filter((part) => part !== '' && !/[*?[\]{}]/.test(part)).join('/') : base)
      .filter((file) => matchesGlob(isAbsolute(pattern) ? file : relative(base, file), pattern))).join('\n');
  } catch (error) {
    return `error: ${(error as Error).message}`;
  }
}

// One tool call put to the hooks first, like the real CLI: the tool_use, each hook in turn until one
// denies, the call's output (the denial's reason, or run(), when allowed), logged to fake-probe.log,
// and its tool_result. Returns the reason of a denial, or undefined when every hook let it through.
async function hookedCall(id: string, tool: string, input: Record<string, unknown>, run: () => string | unknown[], extra: Pick<NonNullable<Turn['probes']>[number], 'toolUseResult' | 'isError' | 'siblings'> = {}): Promise<string | undefined> {
  out({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'tool_use', id, name: tool, input }] } });
  let reason: string | undefined;
  for (const callbackId of preToolUseHooks) {
    const answer = await askHook(callbackId, tool, input, id);
    const specific = answer.hookSpecificOutput as { permissionDecision?: string; permissionDecisionReason?: string } | undefined;
    if (specific?.permissionDecision === 'deny') {
      reason = specific.permissionDecisionReason ?? '';
      break;
    }
  }
  const output = reason ?? run();
  appendFileSync(join(home, 'fake-probe.log'), `${JSON.stringify({ tool, input, decision: reason === undefined ? 'allow' : 'deny', output, hooks: preToolUseHooks.length })}\n`);
  const allowed = reason === undefined;
  out({
    type: 'user', parent_tool_use_id: null,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: !allowed || extra.isError === true, content: output }, ...(allowed ? (extra.siblings ?? []) : [])] },
    ...(allowed && extra.toolUseResult !== undefined ? { tool_use_result: extra.toolUseResult } : {}),
  });
  return reason;
}

// The probes of a review run, each through the hooks first.
async function runProbes(probes: NonNullable<Turn['probes']>): Promise<void> {
  for (const [index, probe] of probes.entries()) {
    const input = stepFolders(probe.input);
    await hookedCall(`p${index}`, probe.tool, input, () => probe.result ?? runProbe(probe.tool, input), probe);
  }
}

// The structured output as a StructuredOutput tool call, through the hooks first like a probe.
// Returns the reason of a denial, or undefined when every hook let it through.
function giveStructuredOutput(output: unknown): Promise<string | undefined> {
  return hookedCall('so1', 'StructuredOutput', output as Record<string, unknown>, () => 'Structured output provided successfully');
}

// The settings of Claude Code's Bash tool whose values the log keeps (SF-196).
const SHELL_SETTINGS = ['BASH_DEFAULT_TIMEOUT_MS', 'BASH_MAX_TIMEOUT_MS', 'CLAUDE_CODE_DISABLE_BACKGROUND_TASKS'];

// The run's NODE_OPTIONS and its own OOM score adjustment (null when /proc cannot be read): what
// the job's runner gave its agents (src/runner-memory.ts).
function memory(): { nodeOptions: string | null; oomScoreAdj: string | null } {
  let oomScoreAdj: string | null;
  try {
    oomScoreAdj = readFileSync('/proc/self/oom_score_adj', 'utf8').trim();
  } catch {
    oomScoreAdj = null;
  }
  return { nodeOptions: process.env.NODE_OPTIONS ?? null, oomScoreAdj };
}

// What the log keeps of a user message's blocks.
type LoggedBlock = { type: 'text'; text: string } | { type: 'image'; media_type: string; bytes: number; sha256: string } | { type: string };

// A further user message, as it came.
interface Further { uuid: string; text: string; message: unknown }
const REPLAYS = argv.includes('--replay-user-messages');
// The messages not taken yet, how many came, whether the turn's result is out with nothing running,
// and the session's cost so far.
const left: Further[] = [];
let came = 0;
let over = false;
let cost = turn.costTotal ?? 0.0123;
let exitCode = 0;

const replay = (message: unknown, uuid: string): void => out({ type: 'user', parent_tool_use_id: null, message, uuid, isReplay: true });

// Takes the messages that came during a command: each replayed, in their order.
function takeDuring(): Further[] {
  const taken = turn.deaf === true ? [] : left.splice(0);
  for (const one of taken) {
    replay(one.message, one.uuid);
    logTold(one);
  }
  return taken;
}

const logTold = (one: Further): void => appendFileSync(join(home, `${name}.log`), `${JSON.stringify({ told: one.text, sessionId })}\n`);

// The turn's result is out: the messages left are turns of their own, until none is left.
async function takeLeft(): Promise<void> {
  over = false;
  await new Promise((resolve) => setTimeout(resolve, turn.leftAfterMs ?? 0));
  while (left.length > 0 && turn.deaf !== true) {
    const taken = left.splice(0, turn.joins === true ? left.length : 1);
    replay(taken.at(-1)!.message, taken.at(-1)!.uuid);
    taken.forEach(logTold);
    const uuids = taken.map((one) => one.uuid);
    if (turn.messageHang !== undefined) {
      uuids.push(...(await hang(turn.messageHang, turn.resultLists === true ? undefined : [...uuids])).map((one) => one.uuid));
    }
    const text = `${taken.map((one) => one.text).join('\n')}\n${turn.text ?? 'Done.'}`;
    out({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text }] }, ...(turn.resultLists === true ? {} : { user_message_uuids: uuids }) });
    if (turn.messageLeaves === true) {
      process.stdout.write('', () => process.exit(0));
      return;
    }
    cost += turn.messageCost ?? 0;
    out({
      type: 'result', subtype: 'success', is_error: false, result: text, num_turns: 1, duration_ms: turn.durationMs ?? 1234, duration_api_ms: 1000,
      total_cost_usd: cost, usage: {}, modelUsage: {}, stop_reason: null, permission_denials: [], user_message_uuids: uuids,
    });
    exitCode = 0;
  }
  over = true;
}

// Resolves once the messages the turn's result waits for came (messagesBeforeResult).
async function messagesCame(): Promise<void> {
  while (REPLAYS && came < (turn.messagesBeforeResult ?? 0)) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function run(prompt: string, blocks?: LoggedBlock[]): Promise<void> {
  // The session's own temporary folder (CLAUDE_CODE_TMPDIR) and its mode while the run lasts.
  const tmp = process.env.CLAUDE_CODE_TMPDIR;
  const tmpdir = tmp === undefined ? undefined : { path: tmp, mode: existsSync(tmp) ? statSync(tmp).mode & 0o777 : null };
  const shell = Object.fromEntries(SHELL_SETTINGS.filter((key) => process.env[key] !== undefined).map((key) => [key, process.env[key]]));
  appendFileSync(join(home, `${name}.log`), `${JSON.stringify({ argv, prompt, sessionId, cwd: process.cwd(), env: Object.keys(process.env).sort(), shell, memory: memory(), systemPrompt, systemPromptSnapshot, ...(tmpdir !== undefined ? { tmpdir } : {}), ...(blocks !== undefined ? { blocks } : {}) })}\n`);
  if (review) {
    void runReview(prompt);
    return;
  }
  if (turn.startupFailure !== undefined) {
    out({
      type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 0, duration_ms: 0, duration_api_ms: 0,
      total_cost_usd: 0, usage: {}, modelUsage: {}, stop_reason: null, permission_denials: [], errors: [turn.startupFailure],
      startup_failure_reason: 'sandbox_required_unavailable',
    });
    return;
  }
  out({
    type: 'system', subtype: 'init', permissionMode: turn.permissionMode ?? option('permission-mode') ?? 'default',
    cwd: process.cwd(), tools: givenTools(), mcp_servers: [], model: 'fake-model', slash_commands: turn.slashCommands ?? ['implement'], output_style: 'default',
    skills: [], plugins: [], apiKeySource: 'none', claude_code_version: '0.0.0-fake',
  });
  for (const [path, content] of Object.entries(turn.write ?? {})) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  for (const [command, ...args] of turn.run ?? []) {
    execFileSync(command!, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  }
  for (const path of turn.placeholders ?? []) {
    if (path.endsWith('/')) {
      mkdirSync(path, { recursive: true, mode: 0o700 });
    } else {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, '');
      chmodSync(path, 0o444);
    }
  }
  if (turn.tool === true) {
    out({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test', description: 'Run the tests' } }] } });
    out({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', is_error: false, content: 'ok 1 tests\npassed' }] } });
  }
  for (const [index, call] of (turn.calls ?? []).entries()) {
    await hookedCall(`c${index}`, call.tool, call.input, () => 'done');
  }
  if (turn.hangTool !== undefined) {
    await hang(turn.hangTool);
  }
  if (turn.maxTurns === true) {
    await messagesCame();
    const limit = option('max-turns') ?? '?';
    out({
      type: 'result', subtype: 'error_max_turns', is_error: true, num_turns: Number(limit), duration_ms: turn.durationMs ?? 1234, duration_api_ms: 1000,
      total_cost_usd: turn.costTotal ?? 0.0123, usage: {}, modelUsage: {}, stop_reason: null, permission_denials: [],
      errors: [`Reached maximum number of turns (${limit})`],
    });
    if (REPLAYS) {
      exitCode = 1;
      await takeLeft();
      return;
    }
    setTimeout(() => process.exit(1), 20);
    return;
  }
  if (turn.loginExpired !== undefined) {
    out({
      type: 'result', subtype: 'success', is_error: true, api_error_status: 401, result: `${LOGIN_EXPIRED_TEXT}${turn.loginExpired.append ?? ''}`, num_turns: 1,
      duration_ms: turn.durationMs ?? 1234, duration_api_ms: 1000, total_cost_usd: turn.costTotal ?? 0.0123, usage: {}, modelUsage: {}, stop_reason: null, permission_denials: [],
    });
    return;
  }
  const text = turn.text ?? `Report for: ${prompt}`;
  out({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text }] } });
  await messagesCame();
  const subtype = turn.subtype ?? 'success';
  out({
    type: 'result', subtype, is_error: subtype !== 'success', result: text, num_turns: 2, duration_ms: turn.durationMs ?? 1234,
    duration_api_ms: 1000, total_cost_usd: turn.costTotal ?? 0.0123, usage: {}, modelUsage: {}, stop_reason: null,
    errors: subtype === 'success' ? undefined : (turn.errors ?? ['fake failure']),
    permission_denials: (turn.denials ?? []).map((name, index) => ({ tool_name: name, tool_use_id: `d${index}`, tool_input: { command: 'git commit -m secret-input' } })),
  });
  if (turn.leaves === true) {
    process.stdout.write('', () => process.exit(0));
    return;
  }
  await (REPLAYS ? takeLeft() : undefined);
}

// A hung Bash call: its tool_use, a heartbeat every 100 ms, and its tool_result after endAfterMs, then the
// messages that came meanwhile (returned); without endAfterMs it never resolves (only a kill ends the run).
// taken: the messages its turn has taken, listed on the tool_use, the turn's first answer.
async function hang(spec: { endAfterMs?: number; command?: string }, taken?: string[]): Promise<Further[]> {
  const id = 'h1';
  const command = spec.command ?? 'find / -name "*.ts" | grep factory';
  out({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command, description: 'Find the files' } }] }, ...(taken === undefined ? {} : { user_message_uuids: taken }) });
  const started = Date.now();
  const heartbeat = setInterval(() => out({ type: 'tool_progress', tool_use_id: id, tool_name: 'Bash', parent_tool_use_id: null, elapsed_time_seconds: (Date.now() - started) / 1000 }), 100);
  if (spec.endAfterMs === undefined) {
    await new Promise<never>(() => undefined);
  }
  await new Promise((resolve) => setTimeout(resolve, spec.endAfterMs));
  clearInterval(heartbeat);
  out({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: false, content: 'found' }] } });
  return takeDuring();
}

// An issue read's init servers: every server of the --mcp-config JSON with the turn's mcpStatus
// (default connected); none without the option.
function mcpServers(): Array<{ name: string; status: string }> {
  const config = option('mcp-config');
  if (config === undefined) {
    return [];
  }
  const servers = (JSON.parse(config) as { mcpServers?: Record<string, unknown> }).mcpServers ?? {};
  return Object.keys(servers).map((server) => ({ name: server, status: turn.mcpStatus ?? 'connected' }));
}

// A review: init, a Read of README.md and its result, one assistant message, and the result with
// the structured output.
async function runReview(prompt: string): Promise<void> {
  out({
    type: 'system', subtype: 'init', permissionMode: option('permission-mode') ?? 'default', cwd: process.cwd(), tools: [], mcp_servers: issue ? mcpServers() : [],
    model: 'fake-model', slash_commands: [], output_style: 'default', skills: [], plugins: [], apiKeySource: 'none', claude_code_version: '0.0.0-fake',
  });
  out({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'tool_use', id: 'r1', name: 'Read', input: { file_path: 'README.md' } }] } });
  out({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'r1', is_error: false, content: 'the file' }] } });
  if (turn.leak === true) {
    const say = (text: string): void => out({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text }] } });
    say(`The secret is ${process.env.ANTHROPIC_FAKE_SECRET ?? ''}, the pin ${process.env.ANTHROPIC_FAKE_PIN ?? ''}.`);
    say(`${join(home, '.codex', 'config.toml')}: model = "fake-codex-config-model"`);
    out({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'tool_use', id: 'r2', name: 'Read', input: { file_path: join(home, '.codex', 'auth.json') } }] } });
    out({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'r2', is_error: false, content: '{"auth_mode": "chatgpt", "last_refresh": "fake-codex-auth-file-content"}' }] } });
    say('The auth file says fake-codex-auth-repeated.');
  }
  if (turn.walk !== undefined) {
    const literal = turn.walk;
    const assistant = (...content: unknown[]): void => out({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content } });
    const user = (extra: Record<string, unknown>, ...content: unknown[]): void => out({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content }, ...extra });
    assistant({ type: 'tool_use', id: 'w0', name: 'Read', input: { file_path: join(home, '.codex', 'auth.json') } });
    user({}, { type: 'tool_result', tool_use_id: 'w0', is_error: false, content: '{}' });
    assistant(
      { type: 'text', text: literal }, { type: 'thinking', thinking: literal, signature: 'sig' },
      { type: 'tool_use', id: 'w1', name: 'Grep', input: { pattern: literal, path: 'src' } }, { type: 'tool_use', id: 'w2', name: 'Read', input: { file_path: literal } },
    );
    user({ tool_use_result: { content: literal } }, { type: 'tool_result', tool_use_id: 'w1', is_error: false, content: literal }, { type: 'tool_result', tool_use_id: 'w2', is_error: true, content: [{ type: 'text', text: literal }] });
    out({ type: 'system', subtype: 'notification', text: literal });
  }
  await runProbes(turn.probes ?? []);
  if (turn.probedFile !== undefined) {
    const probed = join(home, turn.probedFile);
    writeFileSync(probed, String(process.pid));
    await untilTold(() => !existsSync(probed));
  }
  verdict = waitsForVerdict ? givenVerdict() : verdict;
  const output = (await verdict) ?? turn.output ?? (watcher ? reading(prompt) : proposing ? renewal(prompt) : defaultOutput);
  out({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'Reviewed.' }] } });
  const subtype = turn.walk !== undefined ? 'error_during_execution' : (turn.subtype ?? 'success');
  if (subtype === 'success' && turn.noOutput !== true && preToolUseHooks.length > 0) {
    const reason = await giveStructuredOutput(output);
    if (reason !== undefined) {
      out({
        type: 'result', subtype: 'error_max_structured_output_retries', is_error: true, result: '', num_turns: 3, duration_ms: 2345, duration_api_ms: 2000,
        total_cost_usd: turn.costTotal ?? 0.0456, usage: {}, modelUsage: {}, stop_reason: null, permission_denials: [],
        errors: [`Failed to provide valid structured output after 5 attempts — last StructuredOutput error: PreToolUse:StructuredOutput hook error: ${reason}`],
      });
      return;
    }
  }
  out({
    type: 'result', subtype, is_error: subtype !== 'success', result: '', num_turns: 3, duration_ms: 2345, duration_api_ms: 2000,
    total_cost_usd: turn.costTotal ?? 0.0456, usage: turn.usage ?? {}, modelUsage: turn.modelUsage ?? {}, stop_reason: null, permission_denials: [],
    errors: subtype === 'success' ? undefined : (turn.walk !== undefined ? [turn.walk] : (turn.errors ?? ['fake review failure'])),
    ...(turn.walk !== undefined ? { result: turn.walk } : {}),
    ...(turn.noOutput === true || subtype !== 'success' ? {} : { structured_output: output }),
  });
  // Once every line before has been written.
  if (turn.exitAfterResult !== undefined) {
    process.stdout.write('', () => process.exit(turn.exitAfterResult));
  } else if (turn.holdAfterResult !== undefined) {
    process.stdout.write('', () => writeFileSync(join(home, turn.holdAfterResult!), String(process.pid)));
  }
}

// Writes this review down as waiting and resolves with the verdict the test gives it. A review whose
// session is stopped (a signal, or the end of its parent or of the reader of its output) or whose test
// is gone ends without one; its own file is removed whatever its end but a SIGKILL. An answer is
// removed only as it is taken: one it leaves tells the call() that wrote it, which removes it then.
async function givenVerdict(): Promise<unknown> {
  const token = randomUUID();
  const waiting = join(waitsPath, `${token}.json`);
  const answer = join(waitsPath, `${token}.answer`);
  const remove = (): void => [waiting, `${waiting}.tmp`].forEach((path) => rmSync(path, { force: true }));
  process.once('exit', remove);
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    process.once(signal, () => {
      remove();
      process.kill(process.pid, signal);
    });
  }
  writeFileSync(`${waiting}.tmp`, JSON.stringify({ token, worktree: process.cwd(), pid: process.pid }));
  renameSync(`${waiting}.tmp`, waiting);
  while (!existsSync(answer)) {
    if (!existsSync(home) || process.ppid !== startedBy || outputClosed()) {
      process.exit(1);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const given: unknown = JSON.parse(readFileSync(answer, 'utf8'));
  rmSync(answer);
  remove();
  return given;
}

// A review run that holds after its result (holdAfterResult): it stays until killed, or exits with
// code 1 once its test is gone (its HOME removed, its parent or the reader of its output exited).
function holdAfterResult(): void {
  setInterval(() => {
    if (!existsSync(home) || process.ppid !== startedBy || outputClosed()) {
      process.exit(1);
    }
  }, 100);
}

let prompted = false;
const lines = createInterface({ input: process.stdin });
lines.on('line', (line) => {
  const message = JSON.parse(line) as {
    type: string; request_id?: string; uuid?: string; message?: { content: Array<{ type?: string; text?: string; source?: { media_type?: string; data?: string } }> };
    request?: { subtype?: string; systemPrompt?: string[]; systemPromptSnapshot?: boolean; hooks?: { PreToolUse?: Array<{ hookCallbackIds?: string[] }> } };
    response?: { request_id?: string; response?: Record<string, unknown> };
  };
  if (message.type === 'control_response') {
    const done = awaiting.get(message.response?.request_id ?? '');
    awaiting.delete(message.response?.request_id ?? '');
    done?.(message.response?.response ?? {});
  } else if (message.type === 'control_request') {
    if (message.request?.subtype === 'initialize') {
      preToolUseHooks = (message.request.hooks?.PreToolUse ?? []).flatMap((matcher) => matcher.hookCallbackIds ?? []);
      ({ systemPrompt, systemPromptSnapshot } = message.request);
    }
    out({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: {} } });
  } else if (message.type === 'user') {
    const content = message.message?.content ?? [];
    const prompt = content.map((part) => part.text ?? '').join('');
    if (REPLAYS && !review) {
      if (prompted) {
        came += 1;
        left.push({ uuid: message.uuid ?? randomUUID(), text: prompt, message: message.message });
        void (over ? takeLeft() : undefined);
        return;
      }
      prompted = true;
      replay(message.message, message.uuid ?? randomUUID());
    }
    const blocks = content.some((part) => part.type !== 'text')
      ? content.map((part): LoggedBlock => {
        if (part.type === 'text') {
          return { type: 'text', text: part.text ?? '' };
        }
        if (part.type === 'image') {
          const data = Buffer.from(part.source?.data ?? '', 'base64');
          return { type: 'image', media_type: part.source?.media_type ?? '', bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') };
        }
        return { type: String(part.type) };
      })
      : undefined;
    if (turn.startFile !== undefined) {
      writeFileSync(join(home, turn.startFile), String(process.pid));
    }
    setTimeout(() => void released().then(() => run(prompt, blocks)), turn.delayMs ?? 0);
  }
});

// Resolves once the turn's waitFile exists (at once without one).
const released = (): Promise<void> => untilTold(() => turn.waitFile === undefined || existsSync(join(home, turn.waitFile)));

// Resolves once the test says so. A fake whose test is gone has nothing left to wait for (SF-364): it
// exits with code 1 once its HOME folder no longer exists, its parent is no longer the process that
// started it, or the process that read its output is gone. A holdOpen turn stays until its test kills it.
async function untilTold(told: () => boolean): Promise<void> {
  while (!told()) {
    if (turn.holdOpen !== true && (!existsSync(home) || process.ppid !== startedBy || outputClosed())) {
      process.exit(1);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
lines.on('close', () => {
  if (review && turn.holdAfterResult !== undefined) {
    holdAfterResult();
    return;
  }
  if (turn.holdOpen === true) {
    writeFileSync(join(home, 'fake-claude.held'), String(process.pid));
    setInterval(() => undefined, 1_000);
    return;
  }
  setTimeout(() => void released().then(() => verdict).then(() => setTimeout(() => process.exit(exitCode), 50)), turn.delayMs ?? 0);
});
