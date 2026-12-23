// The gate: the Codex review of an iteration, in the same round as the Claude review on a job with
// it (src/round.ts) or alone on a job without it, run by the Codex CLI (`codex exec`) on the user's ChatGPT plan. Codex reads the worktree itself in its
// read-only sandbox; the factory gives it the Claude review's material in the prompt, the strict
// form of its output schema, and reads back the verdict, the token usage and the errors. Knows
// nothing about job states; the Execution applies the verdict.
// Codex runs inside bubblewrap under the Claude sessions' read denials (the wrapper,
// src/sandbox-denials.ts) and its socket filter (src/seccomp.ts), and never without them while the
// sandbox is on; it gets a short list of environment variables, and the raw output file is removed
// once read. The same runner, runCodex, also runs the Task check's Codex part
// (src/task-check-codex.ts) with its own schema, output file and reading of the answer. Both
// record the model and reasoning effort a run starts with (codexRunSettings: the overrides, else
// Codex's config.toml), and sf health reads Codex's model cache for an upgrade (codexModelUpgrade).
import { spawn, type SpawnOptions } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { open, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { Writable } from 'node:stream';
import type { CodexEffort } from './config.js';
import type { AgentHold, AgentLaunch } from './execution/workflow-agent-launch.js';
import type { GateTokens } from './jobs.js';
import type { Redactor } from './redact.js';
import { jobNodeOptions } from './runner-memory.js';
import { type ConfigBind, configBindFailed, configBindWait, type GateSandbox, logSandboxRestart, type RestartLog, SANDBOX_RESTARTS, sandboxRestart, StartLine, startedCommand, vanishedEntry } from './sandbox-restart.js';
import { filterSupports, spawnSeccomped } from './seccomp.js';
import { issues, oneLine, REVIEW_SCHEMA, reviewBody, type ReviewInput, reviewOutput, type ReviewOutput } from './review.js';

// The reviewer name of the gate in gate.json and the review events.
export const GATE_REVIEWER = 'codex';
// The files of a gate run, in the iteration's directory of the job.
export const GATE_SCHEMA_FILE = 'gate-schema.json';
export const GATE_OUTPUT_FILE = 'gate-output.json';
// After SIGTERM (timeout or cancel), SIGKILL follows after this long.
const KILL_AFTER_MS = 5000;
// How much of stderr is kept for the failure message.
const MAX_STDERR_BYTES = 16 * 1024;
// The code of a gate the factory did not start because bubblewrap cannot hold it.
export const GATE_SANDBOX_UNAVAILABLE = 'gate_sandbox_unavailable';

// The schema in the strict form OpenAI structured outputs need: every object has
// additionalProperties false and every one of its properties required; no $schema.
export function strictSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) {
    return schema.map(strictSchema);
  }
  if (schema === null || typeof schema !== 'object') {
    return schema;
  }
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key !== '$schema') {
      result[key] = strictSchema(value);
    }
  }
  if (result.type === 'object' || result.properties !== undefined) {
    const properties = (result.properties ?? {}) as Record<string, unknown>;
    result.properties = properties;
    result.required = Object.keys(properties);
    result.additionalProperties = false;
  }
  return result;
}

// The schema sent with --output-schema: the Claude review's, strict.
export const GATE_SCHEMA = strictSchema(REVIEW_SCHEMA) as Record<string, unknown>;

export interface GateInput extends ReviewInput {
  // The commit the Patch is against: Codex runs git diff against it.
  baseCommit: string;
  // The gate is the job's only reviewer (its Claude review is off).
  onlyReviewer?: boolean;
}

// The gate's role in the prompt: the only reviewer of a job without the Claude review, else one of
// the joint round's two reviewers (src/round.ts), at the same time as the Claude review.
export const ONLY_REVIEWER_LINE = 'You are the only reviewer of this iteration, and your verdict decides.';
export const JOINT_REVIEWER_LINE = "You are one of two independent reviewers of this iteration; either's blocker or major item makes a fix.";

// The prompt of the gate: the Claude review's prompt, adapted to Codex in a read-only worktree; in a
// delta round with the command that shows the delta.
export function gatePrompt(input: GateInput): string {
  const role = input.onlyReviewer === true ? ONLY_REVIEWER_LINE : JOINT_REVIEWER_LINE;
  return [
    `Code review of iteration ${input.iteration} of ticket ${input.ticket}. ${role} You review; you change nothing.`,
    `The current directory is the job's worktree: it holds the change of this iteration, not committed, against the base commit ${input.baseCommit}.`,
    `You work read-only. You may run read-only commands in the worktree: \`git diff ${input.baseCommit}\`, \`git status\`, \`rg\`, reading files. Do not leave the worktree. Do not read credentials: \`.env*\` files, keys, \`~/.ssh\`, \`~/.config\`.`,
    ...(input.delta !== undefined ? [`\`git diff ${input.delta.fromTree} ${input.delta.toTree}\` shows the delta since the clean round of iteration ${input.delta.from} (the two trees, new files included).`] : []),
    'Answer with JSON matching the output schema: verdict, summary, items and accepted_sensitive.',
    ...reviewBody(input),
  ].join('\n');
}

export interface GateOptions {
  codexPath: string;
  // The job's worktree.
  cwd: string;
  // The iteration's directory of the job: the schema file and the output file go there.
  dir: string;
  model: string | undefined;
  // The reasoning effort (SF_CODEX_EFFORT), passed as -c model_reasoning_effort; undefined leaves
  // it to Codex's own config.
  effort?: CodexEffort | undefined;
  timeoutMs: number;
  // Cancels the run (abort, reset, a newer review): the process is killed.
  signal: AbortSignal;
  // Every JSONL event of stdout that parses, in order, as it arrives; runCodex waits for
  // the calls before it returns, and a failing call changes nothing of the outcome.
  onEvent?: (event: unknown) => Promise<void>;
  // The Task's images: absolute paths of the job's copy, one --image each.
  images?: readonly string[] | undefined;
  // The bwrap arguments Codex runs under (gateWrapper); undefined runs it unwrapped (the
  // sandbox off, SF_SANDBOX=off).
  wrapper: string[] | undefined;
  // The bwrap executable (findBwrap); with a wrapper and none, Codex does not start.
  bwrapPath: string | undefined;
  // The entries the wrapper's denials listed (gateSandboxFor's listed), and the wrapper built again
  // with them from denials built anew (gateSandboxFor): a start under a wrapper that failed on one of
  // them gone since (vanishedEntry), its start line never written, runs again under a new one, at most
  // SANDBOX_RESTARTS times. Without both, nothing starts again; a guarded launch starts again its
  // own way (runGuardedCodex). configBind: the wrapper's hide of Claude Code's global config
  // (gateSandboxFor's): a start whose bind of it failed (configBindFailed) runs again too, after a short wait.
  listed?: readonly string[] | undefined;
  configBind?: ConfigBind | undefined;
  rewrap?: (() => Promise<GateSandbox>) | undefined;
  // Where each such restart is written (logSandboxRestart: the job's events.jsonl), the guarded
  // launch's too; without it, its line goes to stderr.
  onRestart?: RestartLog | undefined;
  // The platform (default process.platform): the wrapper holds on Linux only.
  platform?: NodeJS.Platform;
  // The architecture (default process.arch): the wrapper's socket filter holds on x64 and arm64.
  arch?: NodeJS.Architecture;
  // Called once Codex's process has spawned (a Task check's caller: the attempt was launched); a
  // failing call changes nothing of the outcome.
  onSpawn?: () => void;
  // The argv after the executable (default gateArgs for the task) and the environment (default
  // gateEnvironment()): the workflow arbiter's isolated session gives its own
  // (src/execution/workflow-agent-launch.ts).
  argv?: string[];
  env?: NodeJS.ProcessEnv;
  // Every chunk of stderr as it arrives (the arbiter reads its sandbox's acknowledgement there).
  onStderr?: (chunk: string) => void;
  // A workflow claim's guarded launch (src/execution/workflow-agent-launch.ts's runGuardedCodex
  // takes the run over); its output is private: read back only as a regular file of a single link,
  // through no link, of at most MAX_PRIVATE_OUTPUT_BYTES.
  agentLaunch?: AgentLaunch | undefined;
  privateOutput?: boolean;
  // A guarded run's approval pipe (its wrapper's descriptor 4, which the guarded launch writes its
  // approval to before the provider may start), handed over as the process spawns.
  approval?: ((stream: Writable) => void) | undefined;
}

// The largest answer a guarded run's output file may hold.
export const MAX_PRIVATE_OUTPUT_BYTES = 4 * 1024 * 1024;

// A private output file's text: opened without following a link, a regular file of a single link
// within MAX_PRIVATE_OUTPUT_BYTES; undefined when there is none; anything else throws.
async function readPrivateOutput(path: string): Promise<string | undefined> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') {
      return undefined;
    }
    throw error;
  });
  if (handle === undefined) {
    return undefined;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_PRIVATE_OUTPUT_BYTES) {
      throw new Error(`the output is not a regular file of a single link within ${MAX_PRIVATE_OUTPUT_BYTES} bytes`);
    }
    return await handle.readFile('utf8');
  } finally {
    await handle.close();
  }
}

// What one codex exec run is for: its noun in the messages ("gate", "Codex check"), the schema
// sent with --output-schema, the names of its schema and output files in options.dir, and how its
// output is read.
export interface CodexTask<T> {
  noun: string;
  schema: Record<string, unknown>;
  schemaFile: string;
  outputFile: string;
  parse: (json: unknown) => { ok: true; output: T } | { ok: false; message: string };
}

export type CodexOutcome<T> = { tokens: GateTokens; startedAt: string; endedAt: string } & (
  | { ok: true; output: T }
  // code: the job's error code when it is not gate_failed (gate_sandbox_unavailable); hold: a
  // guarded workflow launch's typed hold (src/execution/workflow-agent-launch.ts's AgentHold).
  | { ok: false; message: string; code?: string; hold?: AgentHold }
);

export type GateOutcome = CodexOutcome<ReviewOutput>;

// The gate's run: the review's strict schema, its files in the iteration's directory, and a
// verdict that parses as the review's, with items when it is fix.
export const GATE_TASK: CodexTask<ReviewOutput> = {
  noun: 'gate',
  schema: GATE_SCHEMA,
  schemaFile: GATE_SCHEMA_FILE,
  outputFile: GATE_OUTPUT_FILE,
  parse: (json) => {
    const parsed = reviewOutput.safeParse(json);
    if (!parsed.success) {
      return { ok: false, message: `Codex returned an invalid verdict: ${issues(parsed.error)}` };
    }
    if (parsed.data.verdict === 'fix' && parsed.data.items.length === 0) {
      return { ok: false, message: 'Codex returned fix without items.' };
    }
    return { ok: true, output: parsed.data };
  },
};

// The usage of a run that reported none.
export const noTokens = (): GateTokens => ({ input: 0, cached_input: 0, output: 0 });

// The outcome as gate.json, the events, the job's error, the Fix section and the prompts get it.
// A failure message (Codex's stderr or error event) is withheld or redacted like the run's prose
// (src/redact.ts, failure); a gate the factory refused to start (a code: gate_sandbox_unavailable)
// keeps its own text, naming the cause. A verdict is redacted.
export function redactedGateOutcome<T>(outcome: CodexOutcome<T>, redactor: Pick<Redactor, 'failure' | 'output'>): CodexOutcome<T> {
  if (!outcome.ok) {
    return outcome.code === undefined ? { ...outcome, message: redactor.failure(outcome.message) } : outcome;
  }
  return { ...outcome, output: redactor.output(outcome.output) };
}

// The argv of `codex exec`; the prompt goes to stdin ("-"). The user's Codex memories stay out:
// the memories feature off, and no memories injected should a later Codex read them without it.
// The user's global AGENTS.md has no documented switch and still loads. The Task's images go
// before --cd, so each --image is followed by another option, never by the
// final "-" (--image takes several values). files names the schema and output files in options.dir
// (the gate's by default). The effort, when given, overrides Codex's own config.
export function gateArgs(options: Pick<GateOptions, 'cwd' | 'dir' | 'model' | 'effort' | 'images'>, files: Pick<CodexTask<unknown>, 'schemaFile' | 'outputFile'> = GATE_TASK): string[] {
  return [
    'exec', '--ephemeral', '--sandbox', 'read-only',
    '--disable', 'memories', '-c', 'memories.use_memories=false',
    ...(options.effort !== undefined ? ['-c', `model_reasoning_effort=${options.effort}`] : []),
    ...(options.images ?? []).flatMap((path) => ['--image', path]),
    '--cd', options.cwd,
    '--output-schema', join(options.dir, files.schemaFile), '--output-last-message', join(options.dir, files.outputFile), '--json',
    ...(options.model !== undefined ? ['--model', options.model] : []),
    '-',
  ];
}

// The variables of the factory's environment the gate gets: the shell's and the locale's,
// the proxy's, and Codex's and OpenAI's own. Nothing else: no SF_* setting, no SSH agent,
// no other tool's key. NODE_OPTIONS only as a job runner's heap cap (src/runner-memory.ts), never
// the given environment's.
const GATE_NAMES = new Set(['PATH', 'HOME', 'LANG', 'LANGUAGE', 'TERM', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'TZ']);
const GATE_PREFIX = /^(?:LC_|XDG_|OPENAI_|CODEX_)/;
const PROXY_NAMES = new Set(['http_proxy', 'https_proxy', 'all_proxy', 'no_proxy']);

export function gateEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const kept = (name: string): boolean => GATE_NAMES.has(name) || GATE_PREFIX.test(name) || PROXY_NAMES.has(name.toLowerCase());
  const result = Object.fromEntries(Object.entries(env).filter(([name, value]) => value !== undefined && kept(name)));
  const nodeOptions = jobNodeOptions();
  return nodeOptions === undefined ? result : { ...result, NODE_OPTIONS: nodeOptions };
}

// Codex's own directory, as the launched Codex finds it in its environment (gateEnvironment):
// a nonempty CODEX_HOME, else $HOME/.codex.
export function codexHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.CODEX_HOME || join(env.HOME || homedir(), '.codex');
}

// Where a Codex setting came from: env (SF_CODEX_MODEL, SF_CODEX_EFFORT), overlay (a workspace
// workflow's plan check policy, src/task-check-settings.ts), config (config.toml's top level),
// config:<name> (its [profiles.<name>] table, selected by its top-level profile) or unknown.
export type CodexSettingSource = 'env' | 'overlay' | 'config' | `config:${string}` | 'unknown';

// The model and reasoning effort one Codex run uses, each with its source; null when unknown.
export interface CodexRunSettings {
  model: string | null;
  model_source: CodexSettingSource;
  reasoning_effort: string | null;
  reasoning_effort_source: CodexSettingSource;
}

// One key of a [table] header or a key line of config.toml: bare, "basic" or 'literal'; and a
// one-line string value with what may follow it.
const TOML_KEY = /\s*(?:([A-Za-z0-9_-]+)|("(?:[^"\\]|\\.)*")|'([^']*)')\s*/y;
const TOML_STRING = /^\s*(?:("(?:[^"\\]|\\.)*")|'([^']*)')\s*(?:#.*)?$/;

// A "basic" string's text, its escapes read as JSON's; undefined for one JSON cannot read (\e, \U).
function basicString(quoted: string): string | undefined {
  try {
    return JSON.parse(quoted) as string;
  } catch { // an escape JSON lacks: this display-only reader leaves the value unknown
    return undefined;
  }
}

// The dotted key at the start of text and the text after it; undefined when text starts with none.
function tomlKey(text: string): { keys: string[]; rest: string } | undefined {
  const keys: string[] = [];
  for (let at = 0; ; at++) {
    TOML_KEY.lastIndex = at;
    const part = TOML_KEY.exec(text);
    const key = part === null ? undefined : part[1] ?? part[3] ?? basicString(part[2]!);
    if (part === null || key === undefined) {
      return undefined;
    }
    keys.push(key);
    at = TOML_KEY.lastIndex;
    if (text[at] !== '.') {
      return { keys, rest: text.slice(at) };
    }
  }
}

// What a value leaves open at the end of a line: the delimiter (""" or ''') of a multi-line string,
// and how many arrays and inline tables are around it.
interface OpenValue { quote: string | undefined; depth: number }

// What is still open at the end of line, given what was open at its start. A closing delimiter takes
// up to two more quotes before it, which are the string's own text.
function openValue(line: string, { quote, depth }: OpenValue): OpenValue {
  const token = /"""|'''|"(?:[^"\\]|\\.)*"?|'[^']*'?|[[\]{}]|#/g;
  for (let at = 0; ;) {
    if (quote !== undefined) {
      const closing = quote === '"""' ? /(?<!\\)(?:\\\\)*"{3,5}/g : /'{3,5}/g;
      closing.lastIndex = at;
      if (closing.exec(line) === null) {
        return { quote, depth };
      }
      at = closing.lastIndex;
      quote = undefined;
    }
    token.lastIndex = at;
    const next = token.exec(line)?.[0];
    if (next === undefined || next === '#') {
      return { quote, depth };
    }
    if (next === '"""' || next === "'''") {
      quote = next;
    } else if (next === '[' || next === '{') {
      depth++;
    } else if (next === ']' || next === '}') {
      depth = Math.max(0, depth - 1);
    }
    at = token.lastIndex;
  }
}

// config.toml's one-line string values by table (the JSON of its key path; [] is the top level),
// null for a value that is no one-line string. A line scan for display, not a TOML parser: it reads
// [table] headers and `key = value` lines, skips [[array]] entries, the lines inside a multi-line
// value and the table of a header it cannot read (its keys are no other table's), and validates
// nothing, since Codex itself refuses a config that is not TOML.
function scanToml(text: string): Map<string, Map<string, string | null>> {
  const tables = new Map<string, Map<string, string | null>>([['[]', new Map()]]);
  let table = tables.get('[]');
  let open: OpenValue = { quote: undefined, depth: 0 };
  for (const line of text.split(/\r?\n/)) {
    const inside = open.quote !== undefined || open.depth > 0;
    open = openValue(line, open);
    if (inside) {
      continue;
    }
    if (/^\s*\[/.test(line)) {
      const array = /^\s*\[\[/.test(line);
      const header = tomlKey(line.replace(/^\s*\[\[?/, ''));
      const read = header !== undefined && (array ? /^\]\]\s*(?:#.*)?$/ : /^\]\s*(?:#.*)?$/).test(header.rest);
      const path = read && !array ? JSON.stringify(header.keys) : undefined;
      table = path === undefined ? undefined : tables.get(path) ?? tables.set(path, new Map()).get(path);
      continue;
    }
    const key = tomlKey(line);
    if (key === undefined || !key.rest.startsWith('=')) {
      continue;
    }
    if (table !== undefined && key.keys.length === 1) {
      const string = TOML_STRING.exec(key.rest.slice(1));
      table.set(key.keys[0]!, string === null ? null : string[2] ?? basicString(string[1]!) ?? null);
    }
  }
  return tables;
}

// The settings of config.toml in Codex's home: a lookup of one key's nonblank string value and its
// source, from the profile its top-level profile selects, else from the top level. Undefined when
// the file cannot be read, the selector is not a nonblank string, or the selected table is missing.
async function configLookup(env: NodeJS.ProcessEnv): Promise<((key: string) => { value: string; source: CodexSettingSource } | undefined) | undefined> {
  let tables: ReturnType<typeof scanToml>;
  try {
    tables = scanToml(await readFile(join(codexHome(env), 'config.toml'), 'utf8'));
  } catch { // no config.toml or one that cannot be read: nothing to resolve from
    return undefined;
  }
  const top = tables.get('[]')!;
  const selector = top.get('profile');
  const name = typeof selector === 'string' && selector.trim() !== '' ? selector : undefined;
  const profile = name === undefined ? undefined : tables.get(JSON.stringify(['profiles', name]));
  if (selector !== undefined && profile === undefined) {
    return undefined;
  }
  const found = (value: string | null | undefined, source: CodexSettingSource): { value: string; source: CodexSettingSource } | undefined =>
    (typeof value === 'string' && value.trim() !== '' ? { value, source } : undefined);
  return (key) => (profile?.has(key) === true ? found(profile.get(key), `config:${name!}`) : found(top.get(key), 'config'));
}

// The model and reasoning effort of one Codex run, read once when it starts: each from its override
// (SF_CODEX_MODEL, SF_CODEX_EFFORT) when set, else from config.toml in Codex's home (codexHome),
// else unknown. Only the resolved values leave the reader.
export async function codexRunSettings(overrides: { model?: string | undefined; effort?: string | undefined }, env: NodeJS.ProcessEnv = process.env): Promise<CodexRunSettings> {
  const lookup = await configLookup(env);
  const resolve = (override: string | undefined, key: string): [string | null, CodexSettingSource] => {
    if (override !== undefined) {
      return [override, 'env'];
    }
    const found = lookup?.(key);
    return found === undefined ? [null, 'unknown'] : [found.value, found.source];
  };
  const [model, modelSource] = resolve(overrides.model, 'model');
  const [effort, effortSource] = resolve(overrides.effort, 'model_reasoning_effort');
  return { model, model_source: modelSource, reasoning_effort: effort, reasoning_effort_source: effortSource };
}

// The model Codex offers in place of model: upgrade.model of the entry of models_cache.json in
// Codex's home whose slug is model, when it is a printable name other than model. Undefined when
// model is unknown, or the cache is missing, unreadable or malformed, or offers nothing for it.
export async function codexModelUpgrade(model: string | null, env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  if (model === null) {
    return undefined;
  }
  let cache: unknown;
  try {
    cache = JSON.parse(await readFile(join(codexHome(env), 'models_cache.json'), 'utf8'));
  } catch { // no cache, or one that cannot be read or parsed: no advice to give
    return undefined;
  }
  const object = (value: unknown): Record<string, unknown> | undefined => (value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined);
  const models = object(cache)?.models;
  const entry = Array.isArray(models) ? models.map(object).find((candidate) => candidate?.slug === model) : undefined;
  const upgrade = object(entry?.upgrade)?.model;
  return typeof upgrade === 'string' && /^[\x21-\x7e]+$/.test(upgrade) && upgrade !== model ? upgrade : undefined;
}

// sf health's advice, given to warn (stderr) once, when the gate is on and Codex offers an upgrade
// (codexModelUpgrade) of the model a gate run would use now; nothing otherwise.
export async function warnCodexUpgrade(gateOn: boolean, overrides: { model?: string | undefined; effort?: string | undefined }, warn: (line: string) => void, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (!gateOn) {
    return;
  }
  const { model } = await codexRunSettings(overrides, env);
  const upgrade = await codexModelUpgrade(model, env);
  if (upgrade !== undefined) {
    warn(`sf health: Codex offers ${upgrade} in place of ${model}. Set SF_CODEX_MODEL=${upgrade}`);
  }
}

// sf info's row of an enabled gate: codex <version> (<path>), or codex <path> without a version,
// then the model a gate run would use now and where it comes from.
export async function gateInfoRow(codexPath: string, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const version = await codexVersion(codexPath);
  const { model, model_source: source } = await codexRunSettings({ model: env.SF_CODEX_MODEL || undefined }, env);
  const from = source === 'env' ? 'SF_CODEX_MODEL' : source === 'config' ? 'Codex config' : source === 'unknown' ? 'unknown' : `Codex config profile ${source.slice('config:'.length)}`;
  return `codex ${version === undefined ? codexPath : `${version} (${codexPath})`}, model ${model ?? 'unknown'} (${from})`;
}

// The bwrap executable on PATH, or undefined.
export function findBwrap(env: NodeJS.ProcessEnv = process.env): string | undefined {
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (dir === '' || !isAbsolute(dir)) {
      continue;
    }
    try {
      accessSync(join(dir, 'bwrap'), constants.X_OK);
      return join(dir, 'bwrap');
    } catch { // not here or not executable: the next PATH directory
    }
  }
  return undefined;
}

// Why the wrapper cannot hold the run here, or undefined when it can (or there is none); noun names
// the run ("gate", "Codex check").
function sandboxUnavailable(options: GateOptions, noun: string): string | undefined {
  if (options.wrapper === undefined) {
    return undefined;
  }
  const platform = options.platform ?? process.platform;
  if (platform !== 'linux') {
    return `The ${noun} did not start: it runs only inside bubblewrap, on Linux, and this is ${platform} (${GATE_SANDBOX_UNAVAILABLE}); SF_SANDBOX=off runs it without (and without the sandbox).`;
  }
  const arch = options.arch ?? process.arch;
  if (!filterSupports(arch)) {
    return `The ${noun} did not start: the gate's socket filter does not support ${arch} (${GATE_SANDBOX_UNAVAILABLE}); SF_SANDBOX=off runs it without (and without the sandbox).`;
  }
  if (options.bwrapPath === undefined) {
    return `The ${noun} did not start: it runs only inside bubblewrap, and there is no bwrap on PATH (${GATE_SANDBOX_UNAVAILABLE}); install bubblewrap, then go on.`;
  }
  return undefined;
}

// One JSONL line of `codex exec --json` as an event object; undefined for a line that does not
// parse to an object.
function parseEvent(line: string): Record<string, unknown> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch { // not JSON: not an event
    return undefined;
  }
  return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
}

// Counts one event of `codex exec --json`: the usage of turn.completed, the message of an error.
function tallyEvent(event: Record<string, unknown>, tokens: GateTokens, errors: string[]): void {
  const count = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : 0);
  if (event.type === 'turn.completed' && event.usage !== null && typeof event.usage === 'object') {
    const usage = event.usage as Record<string, unknown>;
    tokens.input += count(usage.input_tokens);
    tokens.cached_input += count(usage.cached_input_tokens);
    tokens.output += count(usage.output_tokens);
  } else if (event.type === 'error') {
    errors.push(oneLine(String(event.message ?? 'error')));
  } else if (event.type === 'turn.failed') {
    const error = event.error as Record<string, unknown> | undefined;
    errors.push(oneLine(String(error?.message ?? 'turn failed')));
  }
}

// The last non-empty line of text, on one line.
function lastLine(text: string): string | undefined {
  return text.split('\n').map(oneLine).filter((line) => line !== '').at(-1);
}

// Runs one gate (runCodex with GATE_TASK).
export function runGate(prompt: string, options: GateOptions): Promise<GateOutcome> {
  return runCodex(prompt, options, GATE_TASK);
}

// Runs one codex exec for task. Never throws: a non-zero exit, a timeout, a Codex error event, or a
// missing or invalid output (task.parse) is a failed outcome. Nothing is retried but a wrapper that
// failed to start on a hidden entry gone since or on its hide of the config (options.rewrap).
export async function runCodex<T>(prompt: string, options: GateOptions, task: CodexTask<T>): Promise<CodexOutcome<T>> {
  if (options.agentLaunch !== undefined) {
    // Loaded here: the guarded launch's module imports this one.
    const { runGuardedCodex } = await import('./execution/agent-runs.js');
    return runGuardedCodex(prompt, { ...options, agentLaunch: options.agentLaunch }, task);
  }
  const startedAt = new Date().toISOString();
  const tokens = noTokens();
  const failed = (message: string, code?: string): CodexOutcome<T> => ({ ok: false, message: message.slice(0, 1000), ...(code !== undefined ? { code } : {}), tokens, startedAt, endedAt: new Date().toISOString() });
  const outputPath = join(options.dir, task.outputFile);
  const unavailable = sandboxUnavailable(options, task.noun);
  if (unavailable !== undefined) {
    return failed(unavailable, GATE_SANDBOX_UNAVAILABLE);
  }
  try {
    await writeFile(join(options.dir, task.schemaFile), `${JSON.stringify(task.schema, null, 2)}\n`, { mode: 0o600 });
    // A file left by an earlier, killed run is not this run's answer.
    await rm(outputPath, { force: true });
  } catch (error) {
    return failed(`The ${task.noun} could not start: ${(error as Error).message}`);
  }
  if (options.signal.aborted) {
    return failed(`The ${task.noun} was cancelled.`);
  }
  const errors: string[] = [];
  let stderr = '';
  // Whether this start's stderr outgrew MAX_STDERR_BYTES (what is kept is then cut).
  let overflowed = false;
  // The start line of a start that may begin again (startedCommand: options.rewrap and listed).
  let startLine: StartLine | undefined;
  let timedOut = false;
  // The onEvent calls, one after the other.
  let delivered = Promise.resolve();
  const onLine = (line: string): void => {
    const event = parseEvent(line);
    if (event === undefined) {
      return;
    }
    tallyEvent(event, tokens, errors);
    const { onEvent } = options;
    if (onEvent !== undefined) {
      delivered = delivered.then(() => onEvent(event)).catch((error: unknown) => console.error(error));
    }
  };
  type Ended = { code: number | null; signal: NodeJS.Signals | null } | { spawnError: Error };
  // Codex's stderr (its start line cut out): its last MAX_STDERR_BYTES kept, and each piece handed on.
  const heard = (text: string): void => {
    if (text !== '') {
      overflowed ||= stderr.length + text.length > MAX_STDERR_BYTES;
      stderr = (stderr + text).slice(-MAX_STDERR_BYTES);
      options.onStderr?.(text);
    }
  };
  // One start of Codex, under wrapper when there is one; one that may begin again starts it after a
  // start line (startedCommand), read and cut out by startLine.
  const start = (wrapper: string[] | undefined): Promise<Ended> => new Promise<Ended>((resolve) => {
    startLine = wrapper !== undefined && options.rewrap !== undefined && options.listed !== undefined ? new StartLine() : undefined;
    const line = startLine;
    // With an approval: nothing of ours on 3 (the filter's, spawnSeccomped), the approval pipe on 4.
    const spawnOptions: SpawnOptions = { cwd: options.cwd, env: options.env ?? gateEnvironment(), stdio: options.approval === undefined ? ['pipe', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe', 'ignore', 'pipe'] };
    const argv = options.argv ?? gateArgs(options, task);
    const child = wrapper === undefined
      ? spawn(options.codexPath, argv, spawnOptions)
      : spawnSeccomped(options.bwrapPath!, wrapper, line === undefined ? [options.codexPath, ...argv] : startedCommand(line.nonce, [options.codexPath, ...argv]), spawnOptions);
    const approvalPipe = child.stdio[4];
    if (options.approval !== undefined && approvalPipe instanceof Writable) {
      options.approval(approvalPipe);
    }
    let killTimer: NodeJS.Timeout | undefined;
    const kill = (): void => {
      if (child.exitCode !== null || child.signalCode !== null) {
        return;
      }
      child.kill('SIGTERM');
      killTimer ??= setTimeout(() => child.kill('SIGKILL'), KILL_AFTER_MS);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, options.timeoutMs);
    // sf serve does not leave a gate running behind it.
    const onExit = (): void => {
      child.kill('SIGKILL');
    };
    process.once('exit', onExit);
    options.signal.addEventListener('abort', kill, { once: true });
    let pending = '';
    child.stdout!.on('data', (chunk: Buffer) => {
      pending += chunk.toString('utf8');
      const lines = pending.split('\n');
      pending = lines.pop()!;
      for (const line of lines) {
        onLine(line);
      }
    });
    // Decoded as a stream: a character split between two chunks stays whole.
    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', (text: string) => heard(line === undefined ? text : line.chunk(text)));
    // Codex may exit before it reads the whole prompt; that shows in its exit.
    child.stdin!.on('error', () => {});
    child.stdin!.end(prompt);
    const finish = (result: { code: number | null; signal: NodeJS.Signals | null } | { spawnError: Error }): void => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      process.off('exit', onExit);
      options.signal.removeEventListener('abort', kill);
      // An error and then a close both end here; the last line counts once.
      onLine(pending);
      pending = '';
      heard(line?.end() ?? '');
      resolve(result);
    };
    child.once('error', (error) => finish({ spawnError: error }));
    child.once('close', (code, signal) => finish({ code, signal }));
    child.once('spawn', () => {
      try {
        options.onSpawn?.();
      } catch (error) {
        console.error(error);
      }
    });
  });
  let wrapper = options.wrapper;
  let listed = options.listed;
  let configBind = options.configBind;
  let ended = await start(wrapper);
  // A wrapper that failed to start on one of its listed entries gone since (vanishedEntry: bwrap's
  // one line all the start wrote on stderr, and no start line, so Codex never ran) starts again under
  // a wrapper built anew (rewrap); one whose hide of the config failed (configBindFailed: the same,
  // its child closed with a nonzero code and its stderr whole) after configBindWait, unless cancelled
  // meanwhile. At most SANDBOX_RESTARTS times for both, each written to onRestart with the failed
  // start's entry; then, or cancelled meanwhile, the last start's failure stands as any other. A
  // wrapper that cannot be built again fails the run as one that could not start.
  for (let restarts = 0; restarts < SANDBOX_RESTARTS && options.rewrap !== undefined && wrapper !== undefined && listed !== undefined; restarts += 1) {
    const silent = !('spawnError' in ended) && ended.code !== 0 && !timedOut && !options.signal.aborted && startLine?.started === false;
    const vanished = silent ? vanishedEntry(stderr, listed) : undefined;
    const closedNonzero = silent && !('spawnError' in ended) && ended.code !== null && !overflowed;
    const bind = vanished === undefined && closedNonzero && configBind !== undefined && configBindFailed(stderr, configBind) ? configBind : undefined;
    if (vanished === undefined && bind === undefined) {
      break;
    }
    if (bind !== undefined) {
      await configBindWait();
      if (options.signal.aborted) {
        break;
      }
    }
    try {
      ({ wrapper, listed, configBind } = await options.rewrap());
    } catch (error) {
      await delivered;
      return failed(`The ${task.noun} could not start: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (options.signal.aborted) {
      break;
    }
    const restart = bind === undefined
      ? sandboxRestart(`The ${task.noun}'s sandbox`, vanished!, restarts + 1, options.env?.HOME || process.env.HOME || homedir())
      : sandboxRestart(`The ${task.noun}'s sandbox`, bind.entry, restarts + 1, bind.home, 'config_bind');
    await logSandboxRestart(restart, options.onRestart);
    // Cancelled while the restart was written: nothing starts again.
    if (options.signal.aborted) {
      break;
    }
    stderr = '';
    overflowed = false;
    ended = await start(wrapper);
  }
  await delivered;
  // The outcome from the run and its output file, which goes once read: the verdict the
  // factory keeps is the redacted one, never Codex's raw answer.
  const outcome = async (): Promise<CodexOutcome<T>> => {
    if ('spawnError' in ended) {
      return failed(`The ${task.noun} could not start: ${ended.spawnError.message}`);
    }
    if (options.signal.aborted) {
      return failed(`The ${task.noun} was cancelled.`);
    }
    const detail = errors.at(-1) ?? lastLine(stderr);
    if (timedOut) {
      return failed(`Codex timed out after ${options.timeoutMs} ms and was stopped${ended.signal !== null ? ` (${ended.signal})` : ''}.`);
    }
    if (ended.code !== 0) {
      const how = ended.signal !== null ? `was killed by ${ended.signal}` : `exited with code ${ended.code}`;
      return failed(`Codex ${how}${detail !== undefined ? `: ${detail}` : '.'}`);
    }
    if (errors.length > 0) {
      return failed(`Codex reported an error: ${errors.at(-1)}`);
    }
    let text: string | undefined;
    try {
      text = options.privateOutput === true ? await readPrivateOutput(outputPath) : await readFile(outputPath, 'utf8');
    } catch (error) { // no output file: the run fails, saying so; a private one that is not a plain file says why
      return failed(options.privateOutput === true && (error as NodeJS.ErrnoException).code !== 'ENOENT' ? `Codex's output was refused: ${(error as Error).message}.` : 'Codex wrote no output.');
    }
    if (text === undefined) {
      return failed('Codex wrote no output.');
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch { // not JSON: the run fails, quoting the output
      return failed(`Codex returned output that is not JSON: ${oneLine(text).slice(0, 200)}`);
    }
    const parsed = task.parse(json);
    if (!parsed.ok) {
      return failed(parsed.message);
    }
    return { ok: true, output: parsed.output, tokens, startedAt, endedAt: new Date().toISOString() };
  };
  try {
    return await outcome();
  } finally {
    await rm(outputPath, { force: true }).catch((error: unknown) => console.error(error));
  }
}

// `codex --version` for sf info; undefined when it does not answer within a few seconds.
export function codexVersion(codexPath: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    const child = spawn(codexPath, ['--version'], { env: gateEnvironment(), stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 });
    let out = '';
    child.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
    });
    child.once('error', () => resolve(undefined));
    child.once('close', (code) => resolve(code === 0 ? lastLine(out) : undefined));
  });
}
