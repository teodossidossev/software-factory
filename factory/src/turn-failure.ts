import { FactoryError } from './errors.js';
import type { AgentHold } from './execution/workflow-agent-launch.js';
import { scrubCredentials } from './redact.js';
import { USER_SETTINGS_WEAKEN_SANDBOX } from './sandbox-denials.js';
import { SANDBOX_UNAVAILABLE } from './session-wrapper.js';
import { type Stall, stallStopMessage } from './tool-stall.js';

// Provider lines omit the factory lead-in. Scrub credentials before storing them.
// status is the provider's HTTP status when the SDK supplies it.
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

// A denied entry disappears before bwrap mounts it. The retry rebuilds the denials.
export class VanishedEntryFailure extends TurnError {
  constructor(code: string, message: string, readonly vanished: string, diagnostics?: Diagnostics) {
    super(code, message, diagnostics);
  }
}

// If Claude Code replaces its config during the bind, retry after a short wait.
export class ConfigBindFailure extends TurnError {
  constructor(code: string, message: string, readonly configBind: string, diagnostics?: Diagnostics) {
    super(code, message, diagnostics);
  }
}

export const sandboxFailure = (message: string, vanished: string | undefined, code = SANDBOX_UNAVAILABLE, diagnostics?: Diagnostics, configBind?: string): TurnError => (
  vanished !== undefined ? new VanishedEntryFailure(code, message, vanished, diagnostics) : configBind !== undefined ? new ConfigBindFailure(code, message, configBind, diagnostics) : new TurnError(code, message, diagnostics)
);

export class StallError extends TurnError {
  constructor(readonly stall: Stall) {
    super('tool_stalled', stallStopMessage(stall));
  }
}

// Scrub the thrown message before cutting it.
// Keep the user settings refusal's code even though its message mentions the sandbox.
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

// Scrub provider lines before joining them and keep the scrubbed lines as diagnostics.
// Only the success subtype carries api_error_status here, even when marked is_error.
export function resultFailure(result: { subtype: string; is_error: boolean; result?: string; errors?: string[]; api_error_status?: number | null }): TurnError {
  const lines = (result.subtype === 'success' ? [result.result ?? ''] : (result.errors ?? [])).map(scrubCredentials);
  const status = result.subtype === 'success' ? result.api_error_status : undefined;
  return new TurnError(result.subtype === 'error_max_turns' ? 'max_turns' : 'turn_failed', `The turn ended with ${result.subtype}: ${lines.join('; ')}`.trim(), {
    diagnostics: lines, ...(status !== undefined ? { status } : {}),
  });
}
