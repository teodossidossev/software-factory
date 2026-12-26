// Runs Codex for review with a strict output schema and a read-only sandbox.
// A wrapped launch must start inside bubblewrap with read denials and the socket filter.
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

export const GATE_REVIEWER = 'codex';
export const GATE_SCHEMA_FILE = 'gate-schema.json';
export const GATE_OUTPUT_FILE = 'gate-output.json';
// Allow SIGTERM this long before sending SIGKILL.
const KILL_AFTER_MS = 5000;
// The stderr cap is measured in string code units.
const MAX_STDERR_BYTES = 16 * 1024;
export const GATE_SANDBOX_UNAVAILABLE = 'gate_sandbox_unavailable';

// OpenAI structured output requires every object property and forbids extra properties.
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

export const GATE_SCHEMA = strictSchema(REVIEW_SCHEMA) as Record<string, unknown>;

export interface GateInput extends ReviewInput {
  // The base for Codex's worktree diff.
  baseCommit: string;
  onlyReviewer?: boolean;
}

export const ONLY_REVIEWER_LINE = 'You are the only reviewer of this iteration, and your verdict decides.';
export const JOINT_REVIEWER_LINE = "You are one of two independent reviewers of this iteration; either's blocker or major item makes a fix.";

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
  cwd: string;
  // Iteration directory for the schema and output.
  dir: string;
  model: string | undefined;
  // Undefined leaves reasoning effort to Codex's config.
  effort?: CodexEffort | undefined;
  timeoutMs: number;
  signal: AbortSignal;
  // Events are delivered in order and awaited. Callback errors are logged.
  onEvent?: (event: unknown) => Promise<void>;
  // Absolute paths to the job's copies of the Task images.
  images?: readonly string[] | undefined;
  // Undefined runs without bubblewrap when SF_SANDBOX is off.
  wrapper: string[] | undefined;
  // A wrapped run refuses to start without bwrap.
  bwrapPath: string | undefined;
  // Supply listed and rewrap together to retry eligible bubblewrap failures before Codex starts.
  listed?: readonly string[] | undefined;
  // Identifies the mount that hides Claude Code's global config so a bind failure can be retried.
  configBind?: ConfigBind | undefined;
  rewrap?: (() => Promise<GateSandbox>) | undefined;
  // Restarts go to stderr by default.
  onRestart?: RestartLog | undefined;
  platform?: NodeJS.Platform;
  arch?: NodeJS.Architecture;
  // Fires when the child process spawns, including when that child is bubblewrap.
  onSpawn?: () => void;
  // Defaults to gateArgs and gateEnvironment.
  argv?: string[];
  env?: NodeJS.ProcessEnv;
  onStderr?: (chunk: string) => void;
  agentLaunch?: AgentLaunch | undefined;
  // Use for guarded runs because the agent controls the file at the output path.
  privateOutput?: boolean;
  // The guarded wrapper waits for approval on descriptor 4 before starting Codex.
  approval?: ((stream: Writable) => void) | undefined;
}

export const MAX_PRIVATE_OUTPUT_BYTES = 4 * 1024 * 1024;

// Refuse a symlink at the output path. Require a regular file with one link within the size cap.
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

export interface CodexTask<T> {
  noun: string;
  schema: Record<string, unknown>;
  schemaFile: string;
  outputFile: string;
  parse: (json: unknown) => { ok: true; output: T } | { ok: false; message: string };
}

export type CodexOutcome<T> = { tokens: GateTokens; startedAt: string; endedAt: string } & (
  | { ok: true; output: T }
  | { ok: false; message: string; code?: string; hold?: AgentHold }
);

export type GateOutcome = CodexOutcome<ReviewOutput>;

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

export const noTokens = (): GateTokens => ({ input: 0, cached_input: 0, output: 0 });

// Keep coded startup diagnostics. Uncoded failures can quote Codex output and need redaction.
export function redactedGateOutcome<T>(outcome: CodexOutcome<T>, redactor: Pick<Redactor, 'failure' | 'output'>): CodexOutcome<T> {
  if (!outcome.ok) {
    return outcome.code === undefined ? { ...outcome, message: redactor.failure(outcome.message) } : outcome;
  }
  return { ...outcome, output: redactor.output(outcome.output) };
}

// Disable stored memories. Codex can load the global AGENTS.md.
// Put --image before --cd so a multi-value --image cannot consume the final stdin marker.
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

// Allowlist the default child environment so unrelated credentials stay with the factory.
// Set NODE_OPTIONS only from the job runner's heap cap.
const GATE_NAMES = new Set(['PATH', 'HOME', 'LANG', 'LANGUAGE', 'TERM', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'TZ']);
const GATE_PREFIX = /^(?:LC_|XDG_|OPENAI_|CODEX_)/;
const PROXY_NAMES = new Set(['http_proxy', 'https_proxy', 'all_proxy', 'no_proxy']);

export function gateEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const kept = (name: string): boolean => GATE_NAMES.has(name) || GATE_PREFIX.test(name) || PROXY_NAMES.has(name.toLowerCase());
  const result = Object.fromEntries(Object.entries(env).filter(([name, value]) => value !== undefined && kept(name)));
  const nodeOptions = jobNodeOptions();
  return nodeOptions === undefined ? result : { ...result, NODE_OPTIONS: nodeOptions };
}

export function codexHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.CODEX_HOME || join(env.HOME || homedir(), '.codex');
}

// config:<name> identifies the selected profile. overlay identifies workflow policy.
export type CodexSettingSource = 'env' | 'overlay' | 'config' | `config:${string}` | 'unknown';

export interface CodexRunSettings {
  model: string | null;
  model_source: CodexSettingSource;
  reasoning_effort: string | null;
  reasoning_effort_source: CodexSettingSource;
}

const TOML_KEY = /\s*(?:([A-Za-z0-9_-]+)|("(?:[^"\\]|\\.)*")|'([^']*)')\s*/y;
const TOML_STRING = /^\s*(?:("(?:[^"\\]|\\.)*")|'([^']*)')\s*(?:#.*)?$/;

function basicString(quoted: string): string | undefined {
  try {
    return JSON.parse(quoted) as string;
  } catch { // Invalid JSON string escape. Leave the display value unknown.
    return undefined;
  }
}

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

interface OpenValue { quote: string | undefined; depth: number }

// A multiline TOML string can end with up to two literal quotes before the closing delimiter.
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

// Record unusable settings as null so a bad profile value can still override a top-level value.
// Skip array tables, unreadable tables and lines inside multiline values to avoid false keys.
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

// A selected profile's key takes precedence even if its value is unusable.
async function configLookup(env: NodeJS.ProcessEnv): Promise<((key: string) => { value: string; source: CodexSettingSource } | undefined) | undefined> {
  let tables: ReturnType<typeof scanToml>;
  try {
    tables = scanToml(await readFile(join(codexHome(env), 'config.toml'), 'utf8'));
  } catch { // Unreadable or missing config. Its settings are unknown.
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

// Read upgrade.model from the matching models_cache.json entry for display.
export async function codexModelUpgrade(model: string | null, env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  if (model === null) {
    return undefined;
  }
  let cache: unknown;
  try {
    cache = JSON.parse(await readFile(join(codexHome(env), 'models_cache.json'), 'utf8'));
  } catch { // Missing, unreadable or invalid cache. Skip the upgrade hint.
    return undefined;
  }
  const object = (value: unknown): Record<string, unknown> | undefined => (value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined);
  const models = object(cache)?.models;
  const entry = Array.isArray(models) ? models.map(object).find((candidate) => candidate?.slug === model) : undefined;
  const upgrade = object(entry?.upgrade)?.model;
  return typeof upgrade === 'string' && /^[\x21-\x7e]+$/.test(upgrade) && upgrade !== model ? upgrade : undefined;
}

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

export async function gateInfoRow(codexPath: string, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const version = await codexVersion(codexPath);
  const { model, model_source: source } = await codexRunSettings({ model: env.SF_CODEX_MODEL || undefined }, env);
  const from = source === 'env' ? 'SF_CODEX_MODEL' : source === 'config' ? 'Codex config' : source === 'unknown' ? 'unknown' : `Codex config profile ${source.slice('config:'.length)}`;
  return `codex ${version === undefined ? codexPath : `${version} (${codexPath})`}, model ${model ?? 'unknown'} (${from})`;
}

export function findBwrap(env: NodeJS.ProcessEnv = process.env): string | undefined {
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (dir === '' || !isAbsolute(dir)) {
      continue;
    }
    try {
      accessSync(join(dir, 'bwrap'), constants.X_OK);
      return join(dir, 'bwrap');
    } catch { // Missing or not executable. Try the next PATH directory.
    }
  }
  return undefined;
}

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

function parseEvent(line: string): Record<string, unknown> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch { // Invalid JSON. Skip the event.
    return undefined;
  }
  return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
}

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

function lastLine(text: string): string | undefined {
  return text.split('\n').map(oneLine).filter((line) => line !== '').at(-1);
}

export function runGate(prompt: string, options: GateOptions): Promise<GateOutcome> {
  return runCodex(prompt, options, GATE_TASK);
}

// Codex exit failures, timeouts, error events and missing or invalid output return failed outcomes.
export async function runCodex<T>(prompt: string, options: GateOptions, task: CodexTask<T>): Promise<CodexOutcome<T>> {
  if (options.agentLaunch !== undefined) {
    // Load lazily because agent-runs imports this module.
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
    // Remove stale output before spawning so it cannot pass as this run's answer.
    await rm(outputPath, { force: true });
  } catch (error) {
    return failed(`The ${task.noun} could not start: ${(error as Error).message}`);
  }
  if (options.signal.aborted) {
    return failed(`The ${task.noun} was cancelled.`);
  }
  const errors: string[] = [];
  let stderr = '';
  let overflowed = false;
  let startLine: StartLine | undefined;
  let timedOut = false;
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
  const heard = (text: string): void => {
    if (text !== '') {
      overflowed ||= stderr.length + text.length > MAX_STDERR_BYTES;
      stderr = (stderr + text).slice(-MAX_STDERR_BYTES);
      options.onStderr?.(text);
    }
  };
  const start = (wrapper: string[] | undefined): Promise<Ended> => new Promise<Ended>((resolve) => {
    startLine = wrapper !== undefined && options.rewrap !== undefined && options.listed !== undefined ? new StartLine() : undefined;
    const line = startLine;
    // spawnSeccomped supplies the filter on descriptor 3 and preserves approval on 4.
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
    // Kill the child if the factory exits.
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
    // Decode UTF-8 across chunk boundaries before reading the startup marker.
    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', (text: string) => heard(line === undefined ? text : line.chunk(text)));
    // Codex can close its input before reading the whole prompt. Use its exit status.
    child.stdin!.on('error', () => {});
    child.stdin!.end(prompt);
    const finish = (result: { code: number | null; signal: NodeJS.Signals | null } | { spawnError: Error }): void => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      process.off('exit', onExit);
      options.signal.removeEventListener('abort', kill);
      // Both error and close can arrive. Consume the last line once.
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
  // Retry only before Codex starts, for a vanished denied path or a failed config bind.
  // Wait briefly after a config bind failure and rebuild the wrapper for each retry.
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
    // Recheck cancellation after the restart log write so an aborted run cannot relaunch.
    if (options.signal.aborted) {
      break;
    }
    stderr = '';
    overflowed = false;
    ended = await start(wrapper);
  }
  await delivered;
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
    } catch (error) {
      return failed(options.privateOutput === true && (error as NodeJS.ErrnoException).code !== 'ENOENT' ? `Codex's output was refused: ${(error as Error).message}.` : 'Codex wrote no output.');
    }
    if (text === undefined) {
      return failed('Codex wrote no output.');
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch { // Invalid JSON. Report failure with a short excerpt.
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
    // Delete the raw answer after reading it. The saved verdict goes through redaction.
    await rm(outputPath, { force: true }).catch((error: unknown) => console.error(error));
  }
}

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
