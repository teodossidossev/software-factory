// Health recovery in sf serve. Recovery delays down notifications while it tries a repair.
import { type HealthCheck, type HealthDeps, type HealthId, HealthMonitor, type HealthMonitorOptions } from './health.js';
import { type OrphanWatch, reapOrphanedSandboxes, REAP_EVERY_MS } from './sandbox-reaper.js';
import type { TunnelChild } from './tunnel.js';

export const RECOVERY_PASSES = 3;
export const RECOVERY_MAX_ATTEMPTS = 3;
export const RECOVERY_WINDOW_MS = 60 * 60_000;

export interface RecoveryAction {
  // Used in the log and health detail.
  action: string;
  applies(): boolean;
  // Shown during recovery and on ok within an hour of an attempt.
  note?: string;
  // A rejection supplies the error if the attempt fails.
  run(): Promise<void>;
}

interface Attempt {
  passes: number;
  error: string | undefined;
}

interface CheckState {
  // Start times within the rolling window.
  attempts: number[];
  current: Attempt | undefined;
  lastError: string | undefined;
}

export interface RecoveryOptions {
  actions: Partial<Record<HealthId, RecoveryAction>>;
  now?: () => number;
  log?: (line: string) => void;
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export class Recovery {
  readonly #actions: Partial<Record<HealthId, RecoveryAction>>;
  readonly #now: () => number;
  readonly #log: (line: string) => void;
  readonly #states = new Map<HealthId, CheckState>();

  constructor(options: RecoveryOptions) {
    this.#actions = options.actions;
    this.#now = options.now ?? Date.now;
    this.#log = options.log ?? ((line) => console.error(line));
  }

  // Keep the original result if a check's recovery logic throws. The logger must not throw.
  review(results: HealthCheck[]): HealthCheck[] {
    return results.map((result) => {
      const action = this.#actions[result.id];
      try {
        return action === undefined ? result : this.#reviewOne(result, action);
      } catch (error) {
        this.#log(`health recovery: ${result.id}: ${message(error)}`);
        return result;
      }
    });
  }

  #reviewOne(result: HealthCheck, action: RecoveryAction): HealthCheck {
    const now = this.#now();
    const state = this.#states.get(result.id) ?? { attempts: [], current: undefined, lastError: undefined };
    this.#states.set(result.id, state);
    state.attempts = state.attempts.filter((at) => now - at < RECOVERY_WINDOW_MS);
    const attempt = state.current;
    if (attempt !== undefined) {
      if (result.status === 'ok' || result.status === 'off') {
        state.current = undefined;
        this.#log(`health recovery: ${result.id}: ${action.action}: ${result.status === 'ok' ? 'succeeded' : 'ended, the check is off'}`);
        return this.#noted(result, action, state);
      }
      attempt.passes += 1;
      if (attempt.passes < RECOVERY_PASSES) {
        return this.#recovering(result, action, state);
      }
      state.current = undefined;
      state.lastError = attempt.error ?? result.detail;
      this.#log(`health recovery: ${result.id}: ${action.action}: failed: ${state.lastError}`);
    }
    if (result.status !== 'down') {
      return this.#noted(result, action, state);
    }
    if (!action.applies()) {
      return result;
    }
    if (state.attempts.length >= RECOVERY_MAX_ATTEMPTS) {
      return { ...result, detail: `recovery failed ${RECOVERY_MAX_ATTEMPTS} times: ${state.lastError ?? result.detail}` };
    }
    const started: Attempt = { passes: 0, error: undefined };
    state.current = started;
    state.attempts.push(now);
    action.run().catch((error: unknown) => {
      started.error = message(error);
    });
    return this.#recovering(result, action, state);
  }

  #recovering(result: HealthCheck, action: RecoveryAction, state: CheckState): HealthCheck {
    const note = action.note === undefined ? '' : `; ${action.note}`;
    return { ...result, status: 'recovering', detail: `${result.detail}; recovering: ${action.action} (attempt ${state.attempts.length} of ${RECOVERY_MAX_ATTEMPTS} this hour)${note}` };
  }

  #noted(result: HealthCheck, action: RecoveryAction, state: CheckState): HealthCheck {
    return result.status === 'ok' && action.note !== undefined && state.attempts.length > 0 ? { ...result, detail: `${result.detail}; ${action.note}` } : result;
  }
}

// A tunnel started elsewhere is left alone while it answers.
export function tunnelRecovery(tunnel: TunnelChild): RecoveryAction {
  return {
    action: 'restart the tunnel',
    applies: () => tunnel.owned || tunnel.leftAlone,
    note: 'the tunnel restarted: in ChatGPT, refresh the plugin and start a new chat if it still fails',
    run: () => tunnel.restart(),
  };
}

// Reap before each scan so a PID found in two consecutive scans has survived a reap.
export function reapThenScan(watch: Pick<OrphanWatch, 'scan'>, reap: () => Promise<unknown>): () => Promise<{ found: number; persisting: number[] }> {
  return async () => {
    await reap();
    return watch.scan();
  };
}

export interface UpkeepOptions {
  // False when SF_HEALTH is off.
  health: boolean;
  deps: Omit<HealthDeps, 'sandboxes'>;
  watch: Pick<OrphanWatch, 'scan'>;
  roots: () => readonly string[];
  tunnel: TunnelChild | undefined;
  monitor?: Omit<HealthMonitorOptions, 'recover'>;
  reap?: (roots: readonly string[]) => Promise<unknown>;
  reapEveryMs?: number;
  log?: (line: string) => void;
  now?: () => number;
}

export interface Upkeep {
  monitor: HealthMonitor | undefined;
  start(): void;
  close(): void;
}

// With health off, the reaper needs its own timer.
export function upkeep(options: UpkeepOptions): Upkeep {
  const reap = (): Promise<unknown> => (options.reap ?? reapOrphanedSandboxes)(options.roots());
  if (!options.health) {
    let timer: NodeJS.Timeout | undefined;
    return {
      monitor: undefined,
      start() {
        timer = setInterval(() => void reap(), options.reapEveryMs ?? REAP_EVERY_MS);
        timer.unref();
      },
      close: () => clearInterval(timer),
    };
  }
  const recovery = new Recovery({
    actions: options.tunnel === undefined ? {} : { tunnel: tunnelRecovery(options.tunnel) },
    ...(options.log !== undefined ? { log: options.log } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  });
  const monitor = new HealthMonitor({ ...options.deps, sandboxes: reapThenScan(options.watch, reap) }, { ...options.monitor, recover: (results) => recovery.review(results) });
  return { monitor, start: () => monitor.start(), close: () => monitor.close() };
}
