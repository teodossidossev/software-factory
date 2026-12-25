// How an Implementer turn failed (src/session.ts): the session's own refusals (TurnError, StallError
// for a hung Bash call), and the code, message and diagnostics of any failure as the idle outcome and
// the turn's settlement give them (failureOf, resultFailure).
import { FactoryError } from './errors.js';
import type { AgentHold } from './execution/workflow-agent-launch.js';
import { scrubCredentials } from './redact.js';
import { USER_SETTINGS_WEAKEN_SANDBOX } from './sandbox-denials.js';
import { SANDBOX_UNAVAILABLE } from './session-wrapper.js';
import { type Stall, stallStopMessage } from './tool-stall.js';

// What Claude Code or the SDK itself said of a failed turn, without the factory's lead-in and with
// its login's secrets scrubbed (scrubCredentials): diagnostics, its lines (a failed result's text, each
// error of error_during_execution, a thrown error's message), and status, the HTTP status the SDK gave
// (a failed result's api_error_status, a thrown error's status); each absent when it gave none. hold:
// a guarded workflow launch's typed hold (src/execution/workflow-agent-launch.ts), on its own failure.
export interface Diagnostics { diagnostics?: string[]; status?: number | null; hold?: AgentHold }

export class TurnError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly diagnostics?: Diagnostics,
  ) {
    super(message);
  }
}

// A wrapper that failed to start on a denied entry gone since its denials were built (vanished):
// the failure as any other wrapper's (sandbox_unavailable with bwrap's line; a guarded launch's
// refusal with its hold), which the session starts again (restartOnVanished, src/sandbox-restart.ts).
export class VanishedEntryFailure extends TurnError {
  constructor(code: string, message: string, readonly vanished: string, diagnostics?: Diagnostics) {
    super(code, message, diagnostics);
  }
}

// A classic wrapper that failed to start on the bind of Claude Code's global config, rewritten
// meanwhile (configBind: the config's path; WrappedSpawn.configBindFailure): sandbox_unavailable with
// bwrap's line, which the session starts again after a short wait (restartOnVanished).
export class ConfigBindFailure extends TurnError {
  constructor(code: string, message: string, readonly configBind: string, diagnostics?: Diagnostics) {
    super(code, message, diagnostics);
  }
}

// A failed wrapper's failure (sandbox_unavailable by default): a VanishedEntryFailure when it names a
// vanished entry, else a ConfigBindFailure when it names a failed config bind (configBind).
export const sandboxFailure = (message: string, vanished: string | undefined, code = SANDBOX_UNAVAILABLE, diagnostics?: Diagnostics, configBind?: string): TurnError => (
  vanished !== undefined ? new VanishedEntryFailure(code, message, vanished, diagnostics) : configBind !== undefined ? new ConfigBindFailure(code, message, configBind, diagnostics) : new TurnError(code, message, diagnostics)
);

// A turn the session ended because a Bash call of it hung.
export class StallError extends TurnError {
  constructor(readonly stall: Stall) {
    super('tool_stalled', stallStopMessage(stall));
  }
}

// A failed turn's code and message, as its idle outcome gives them, and its diagnostics: a TurnError's
// own, else a thrown error's message and its structured status when it has one. A thrown refusal of the
// user settings guard (checkUserSettings) keeps its code: its message speaks of the sandbox, but the
// settings file is at fault, not the machine's sandbox. Any other error that speaks of the sandbox is
// sandbox_unavailable. Every text is scrubbed of the login's secrets before it is cut or goes anywhere.
export function failureOf(error: unknown): { code: string; message: string } & Diagnostics {
  const raw = scrubCredentials(error instanceof Error ? error.message : String(error));
  const message = raw.slice(0, 1000);
  if (error instanceof TurnError) {
    return { code: error.code, message, ...error.diagnostics };
  }
  const status = (error as { status?: unknown } | null)?.status;
  const weakened = error instanceof FactoryError && error.code === USER_SETTINGS_WEAKEN_SANDBOX;
  return {
    code: weakened ? error.code : /sandbox/i.test(message) ? SANDBOX_UNAVAILABLE : 'session_failed', message, diagnostics: [raw],
    ...(typeof status === 'number' ? { status } : {}),
  };
}

// The failure of a result that is not a success (or is marked is_error): turn_failed (max_turns for
// error_max_turns) with "The turn ended with <subtype>: <its lines>", each line as Claude Code wrote
// it and scrubbed before the lines are joined and given the lead-in, kept as its diagnostics with the
// result's api_error_status.
export function resultFailure(result: { subtype: string; is_error: boolean; result?: string; errors?: string[]; api_error_status?: number | null }): TurnError {
  const lines = (result.subtype === 'success' ? [result.result ?? ''] : (result.errors ?? [])).map(scrubCredentials);
  const status = result.subtype === 'success' ? result.api_error_status : undefined;
  return new TurnError(result.subtype === 'error_max_turns' ? 'max_turns' : 'turn_failed', `The turn ended with ${result.subtype}: ${lines.join('; ')}`.trim(), {
    diagnostics: lines, ...(status !== undefined ? { status } : {}),
  });
}
