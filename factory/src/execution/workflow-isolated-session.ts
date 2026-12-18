// The isolated sessions of src/execution/workflow-agent-launch.ts's arbiter launch (that file's
// header): the workflow arbiter's session (runArbiterSession: Claude or Codex) and a Codex session
// with a task of its own (runIsolatedCodex: a screenshot judgement's, src/execution/screenshot-
// judgement.ts). Both: one fresh session in bubblewrap, Codex's flag probe first, the launch prepared
// (prepareWorkflowAgentLaunch, with a Codex session's read-only inputs), the startup acknowledgement
// of the attempt's nonce, and one deadline (ARBITER_DEADLINE_MS unless given) for the acknowledgement
// and the validated reply. workflow-agent-launch.ts re-exports what is exported here.
import type { SpawnedProcess, SpawnOptions as SdkSpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import { resolve } from 'node:path';
import type { CodexEffort, ReviewEffort } from '../config.js';
import { FactoryError } from '../errors.js';
import { type CodexTask, gateArgs, runCodex } from '../gate.js';
import { runStructuredSession } from '../review.js';
import { spawnSeccomped } from '../seccomp.js';
import { claudeExecutable } from '../session-wrapper.js';
import { ARBITER_DEADLINE_MS, ARBITER_REPLY_JSON_SCHEMA, arbiterReplySchema, parseReply } from '../workflow-arbiter.js';
import type { ArbiterReply, ArbiterUsage, ArbiterVendor } from '../workflow-decision-records.js';
import {
  Acknowledgement, ARBITER_MAX_TURNS, ARBITER_VENDOR_UNAVAILABLE, CODEX_FLAGS, codexHasFlags, type PreparedLaunch, prepareWorkflowAgentLaunch, SANDBOX_UNAVAILABLE,
} from './workflow-agent-launch.js';

// The arbiter's private schema and answer files in its scratch's output folder.
const CODEX_SCHEMA_FILE = 'arbiter-schema.json';
const CODEX_OUTPUT_FILE = 'arbiter-output.json';
// The SDK's own variables of the CLI it starts, kept under the prepared environment.
const SDK_NAMES = /^CLAUDE_(CODE_ENTRYPOINT|AGENT_SDK_VERSION)$/;

// What one session gave: a validated reply, or why not (sandbox_unavailable and
// arbiter_vendor_unavailable: the launch refused; timeout; cancelled; invalid: no valid reply), with
// its usage (null when unknown) and model.
export type IsolatedOutcome<T> = { usage: ArbiterUsage; model: string | null; startedAt: string; endedAt: string }
  & ({ ok: true; reply: T } | { ok: false; code: 'sandbox_unavailable' | 'arbiter_vendor_unavailable' | 'timeout' | 'cancelled' | 'invalid'; message: string });
export type SessionOutcome = IsolatedOutcome<ArbiterReply>;

// What a session runs with: the provider's executable (Claude's CLI, else the SDK's own; Codex's),
// the bwrap executable, the model and effort, the host's environment, the folders to hide, the
// scratch root, the attempt's signal, whether the attempt is still current, and the deadline; a
// Codex session's read-only inputs (LaunchInput.readOnly) and the images among them it attaches.
export interface SessionInput {
  vendor: ArbiterVendor;
  executable: string | undefined;
  bwrapPath: string | undefined;
  model: string | undefined;
  effort: string | undefined;
  env: NodeJS.ProcessEnv;
  hide: readonly string[];
  tmpRoot: string;
  signal: AbortSignal;
  current: () => boolean;
  deadlineMs?: number;
  platform?: NodeJS.Platform;
  readOnly?: readonly string[];
  images?: readonly string[];
}

// The usage nothing was spent on: a launch refused before the provider ran.
const zero = (vendor: ArbiterVendor): ArbiterUsage => (vendor === 'claude' ? { claude_usd: 0 } : { codex_tokens: 0 });

// The arbiter's Codex task: its reply schema and private files.
const ARBITER_CODEX_TASK: CodexTask<ArbiterReply> = {
  noun: 'arbitration', schema: ARBITER_REPLY_JSON_SCHEMA, schemaFile: CODEX_SCHEMA_FILE, outputFile: CODEX_OUTPUT_FILE,
  parse: (json) => {
    const parsed = parseReply(json);
    return parsed.ok ? { ok: true, output: parsed.reply } : { ok: false, message: parsed.message };
  },
};

// Runs one arbiter session (the file's header). Never throws: every failure is an outcome.
export function runArbiterSession(prompt: string, input: SessionInput): Promise<SessionOutcome> {
  return isolatedSession(input, (prepared, ack, signal, deadlineAt) => (input.vendor === 'claude'
    ? claudeSession(prompt, input, prepared, ack, signal) : codexSession(prompt, input, prepared, ack, signal, deadlineAt, ARBITER_CODEX_TASK)));
}

// Runs one isolated Codex session with its own task (a screenshot judgement's): the arbiter's
// launch, flag probe, acknowledgement and deadline, the task's schema and reply. Never throws.
export function runIsolatedCodex<T>(prompt: string, input: SessionInput & { vendor: 'codex' }, task: CodexTask<T>): Promise<IsolatedOutcome<T>> {
  return isolatedSession(input, (prepared, ack, signal, deadlineAt) => codexSession(prompt, input, prepared, ack, signal, deadlineAt, task));
}

// One isolated session (the file's header) run by session. Never throws: every failure is an outcome.
async function isolatedSession<T>(input: SessionInput, session: (prepared: PreparedLaunch, ack: Acknowledgement, signal: AbortSignal, deadlineAt: number) => Promise<IsolatedOutcome<T>>): Promise<IsolatedOutcome<T>> {
  const startedAt = new Date().toISOString();
  const refuse = (code: 'sandbox_unavailable' | 'arbiter_vendor_unavailable', message: string): IsolatedOutcome<T> => (
    { ok: false, code, message: message.slice(0, 1000), usage: zero(input.vendor), model: null, startedAt, endedAt: new Date().toISOString() }
  );
  // An attempt cancelled before its provider started (before the probe, the preparation or the
  // launch) starts nothing: nothing spent.
  const cancelled = (): IsolatedOutcome<T> | undefined => (input.signal.aborted
    ? { ok: false, code: 'cancelled', message: 'The arbitration was cancelled before it started.', usage: zero(input.vendor), model: null, startedAt, endedAt: new Date().toISOString() }
    : undefined);
  const early = cancelled();
  if (early !== undefined) {
    return early;
  }
  if (input.bwrapPath === undefined || (input.platform ?? process.platform) !== 'linux') {
    return refuse(SANDBOX_UNAVAILABLE, 'The arbiter runs only inside bubblewrap, on Linux.');
  }
  const deadlineAt = Date.now() + (input.deadlineMs ?? ARBITER_DEADLINE_MS);
  if (input.vendor === 'codex' && (input.executable === undefined || !(await codexHasFlags(input.executable, input.env)))) {
    return cancelled() ?? refuse(ARBITER_VENDOR_UNAVAILABLE, `Codex is missing, or its exec does not offer ${CODEX_FLAGS.join(', ')}.`);
  }
  let prepared: PreparedLaunch;
  try {
    prepared = await prepareWorkflowAgentLaunch({ vendor: input.vendor, env: input.env, hide: input.hide, tmpRoot: input.tmpRoot, ...(input.readOnly !== undefined ? { readOnly: input.readOnly } : {}) });
  } catch (error) {
    return cancelled() ?? refuse(SANDBOX_UNAVAILABLE, error instanceof FactoryError ? error.message : `The arbiter's scratch folder could not be made: ${(error as Error).message}`);
  }
  const late = cancelled();
  if (late !== undefined) {
    await prepared.dispose().catch((error: unknown) => console.error(error));
    return late;
  }
  // Stops the session: the deadline, the attempt's cancellation, or a refused acknowledgement.
  const stop = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    stop.abort();
  }, Math.max(0, deadlineAt - Date.now()));
  const onCancel = (): void => stop.abort();
  input.signal.addEventListener('abort', onCancel, { once: true });
  const ack = new Acknowledgement(prepared.nonce, () => !input.signal.aborted && input.current(), () => stop.abort());
  try {
    const ran = await session(prepared, ack, stop.signal, deadlineAt);
    // A launch that never acknowledged never ran the provider: nothing was spent.
    const usage = ack.state === 'waiting' ? zero(input.vendor) : ran.usage;
    const failed = (code: 'sandbox_unavailable' | 'timeout' | 'cancelled', message: string): IsolatedOutcome<T> => ({ ...ran, usage, ok: false, code, message }) as IsolatedOutcome<T>;
    if (input.signal.aborted) {
      return failed('cancelled', 'The arbitration was cancelled.');
    }
    if (ack.state !== 'ok') {
      return failed(SANDBOX_UNAVAILABLE, 'The arbiter\'s sandbox did not acknowledge its mounts and filter for this attempt.');
    }
    return timedOut ? failed('timeout', 'The arbiter gave no valid reply within its deadline.') : { ...ran, usage };
  } finally {
    clearTimeout(timer);
    input.signal.removeEventListener('abort', onCancel);
    await prepared.dispose().catch((error: unknown) => console.error(error));
  }
}

// One Claude session in the wrapper (runStructuredSession with the guarded spawn).
async function claudeSession(prompt: string, input: SessionInput, prepared: PreparedLaunch, ack: Acknowledgement, signal: AbortSignal): Promise<SessionOutcome> {
  const spawnGuarded = (options: SdkSpawnOptions): SpawnedProcess => {
    const sdk = Object.fromEntries(Object.entries(options.env).filter((entry): entry is [string, string] => entry[1] !== undefined && SDK_NAMES.test(entry[0])));
    // The CLI itself (the script after a runtime, else the command), started as command() does from
    // the paths the wrapper binds; the runtime the SDK named is not used.
    const script = claudeExecutable(options);
    const args = script === resolve(options.command) ? options.args : options.args.slice(1);
    const child = spawnSeccomped(input.bwrapPath!, prepared.wrapper(script), prepared.command(script, args), {
      cwd: prepared.work, env: { ...sdk, ...prepared.env }, signal: options.signal, stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.stderr?.on('data', (chunk: Buffer) => ack.chunk(chunk.toString('utf8')));
    return child as unknown as SpawnedProcess;
  };
  const outcome = await runStructuredSession(prompt, {
    cwd: prepared.work, claudePath: input.executable, sandbox: undefined, model: input.model, effort: (input.effort ?? 'high') as ReviewEffort, maxTurns: ARBITER_MAX_TURNS, signal,
    tools: [], settingSources: [], spawnClaudeCodeProcess: spawnGuarded,
  }, { schema: ARBITER_REPLY_JSON_SCHEMA, output: arbiterReplySchema, noun: 'arbitration', outputNoun: 'reply' });
  const usd = outcome.usage?.costUsd ?? (outcome.ok ? outcome.costUsd : null);
  const usage: ArbiterUsage = typeof usd === 'number' && Number.isFinite(usd) && usd >= 0 ? { claude_usd: usd } : null;
  const { model, startedAt, endedAt } = outcome;
  return outcome.ok ? { ok: true, reply: outcome.output as ArbiterReply, usage, model, startedAt, endedAt } : { ok: false, code: 'invalid', message: outcome.message, usage, model, startedAt, endedAt };
}

// One Codex run in the wrapper (runCodex with the isolated argv and environment) for task.
async function codexSession<T>(prompt: string, input: SessionInput, prepared: PreparedLaunch, ack: Acknowledgement, signal: AbortSignal, deadlineAt: number, task: CodexTask<T>): Promise<IsolatedOutcome<T>> {
  const executable = input.executable!;
  // The gate's argv (ephemeral, read-only, no memories; the scratch's work folder, schema and output;
  // the attached images, read-only inputs of the session) with the isolating flags after its sandbox.
  const gate = gateArgs({ cwd: prepared.work, dir: prepared.out, model: input.model, effort: input.effort as CodexEffort | undefined, ...(input.images !== undefined ? { images: [...input.images] } : {}) }, task);
  const sandboxAt = gate.indexOf('read-only') + 1;
  const args = [...gate.slice(0, sandboxAt), ...CODEX_FLAGS, ...gate.slice(sandboxAt)];
  const startedAt = new Date().toISOString();
  let wrapper: string[];
  try {
    wrapper = prepared.wrapper(executable);
  } catch (error) {
    return { ok: false, code: 'invalid', message: (error as Error).message, usage: zero('codex'), model: null, startedAt, endedAt: startedAt };
  }
  const [shell, ...argv] = prepared.command(executable, args);
  let measured: number | null = null;
  const outcome = await runCodex(prompt, {
    codexPath: shell!, argv, env: prepared.env, cwd: prepared.work, dir: prepared.out, model: input.model, effort: input.effort as CodexEffort | undefined,
    timeoutMs: Math.max(1, deadlineAt - Date.now()), signal, wrapper, bwrapPath: input.bwrapPath, platform: input.platform,
    onStderr: (chunk) => ack.chunk(chunk),
    onEvent: async (event) => {
      const usage = (event as { type?: unknown; usage?: Record<string, unknown> }).type === 'turn.completed' ? (event as { usage?: Record<string, unknown> }).usage : undefined;
      const valid = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
      if (usage !== undefined && valid(usage.input_tokens) && valid(usage.output_tokens)) {
        measured = (measured ?? 0) + usage.input_tokens + usage.output_tokens;
      }
    },
  }, task);
  const usage: ArbiterUsage = measured === null ? null : { codex_tokens: measured };
  const base = { usage, model: input.model ?? null, startedAt: outcome.startedAt, endedAt: outcome.endedAt };
  return outcome.ok ? { ok: true, reply: outcome.output, ...base } : { ok: false, code: 'invalid', message: outcome.message, ...base };
}

