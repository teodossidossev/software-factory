// Read settings from the frozen step selected by the command guard.
// Use the usual defaults without a guard or a readable step.
// Log unusable fields by name because their values may be sensitive.
// This lookup only chooses settings. The command guard decides whether the launch is allowed.
import { DEFAULT_E2E_TIMEOUT_MS, DEFAULT_TEST_TIMEOUT_MS, MAX_E2E_TIMEOUT_MS, MAX_TEST_TIMEOUT_MS } from '../config.js';
import type { Job } from '../jobs.js';
import type { WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import type { Step } from '../workflow-schema.js';
import { FLOOR_UNMET } from './workflow-command-adapters.js';
import type { CommandHandler, GuardedCommand } from './workflow-command-launch.js';
import { frozenRun, type StepModelPorts, stepOf } from './workflow-step-model.js';

export interface TestLaunchSettings {
  timeoutMs: number;
  lane: boolean;
  merged: boolean | undefined; // Undefined uses the registry's test_merged.
  github: boolean; // Try GitHub first and use its result if available.
}

export interface E2eLaunchSettings {
  timeoutMs: number;
  boundedProbes: boolean; // Count port probes against the step deadline.
}

interface FrozenCommand {
  step: Step;
  settings: Readonly<Record<string, string>>;
  checkpoint: WorkflowCheckpointV1 | undefined;
  unusable: (field: string) => void;
}

// Use the error code or kind to avoid exposing the error message.
function errorKind(error: unknown): string {
  const code = (error as { code?: unknown } | undefined)?.code;
  return typeof code === 'string' ? code : error instanceof Error ? error.name : 'unknown error';
}

async function frozenCommand(ports: StepModelPorts, job: Job, handler: CommandHandler, guard: GuardedCommand | undefined): Promise<FrozenCommand | undefined> {
  if (guard === undefined) {
    return undefined;
  }
  const stepId = guard.launch.context.step_id;
  const at = `${job.workspace}/${job.ticket}: the ${handler} command's settings in the workflow (step ${stepId})`;
  const run = await frozenRun(ports, job, (error) => console.error(`${at} cannot be read (${errorKind(error)}); the launch uses the existing settings.`));
  if (run === undefined) {
    return undefined;
  }
  const found = stepOf(run, stepId);
  if (found?.handler !== handler) {
    console.error(`${at} cannot be read (no such ${handler} step); the launch uses the existing settings.`);
    return undefined;
  }
  return {
    step: found.step, settings: found.action?.settings ?? {}, checkpoint: run.checkpoint,
    unusable: (field) => console.error(`${at}: ${field} is not usable; the launch uses the existing setting.`),
  };
}

function ownTimeout(command: FrozenCommand | undefined, name: string, max: number): number | undefined {
  if (command === undefined) {
    return undefined;
  }
  const { step: { timeout_ms: own }, settings: { timeout_ms: bound }, unusable } = command;
  if (own !== undefined && own !== null) {
    if (Number.isInteger(own) && own >= 1 && own <= max) {
      return own;
    }
    unusable('timeout_ms');
  }
  if (bound !== undefined && bound !== name) {
    unusable('settings.timeout_ms');
  }
  return undefined;
}

// Undefined leaves the default in effect. The recognized binding name needs no warning.
function literalOf(command: FrozenCommand | undefined, field: string, name: string | undefined, yes: string, no: string): boolean | undefined {
  const value = command?.settings[field];
  if (value === yes || value === no) {
    return value === yes;
  }
  if (value !== undefined && value !== name) {
    command!.unusable(`settings.${field}`);
  }
  return undefined;
}

// Read the saved quality-floor Retry so replay tests the job's worktree even after restart.
function floorRetried(checkpoint: WorkflowCheckpointV1 | undefined): boolean {
  const attempt = checkpoint?.position.attempt ?? null;
  return attempt !== null && Object.values(checkpoint?.continuations ?? {})
    .some((each) => each.action === 'retry' && each.route === 'workflow' && each.destination_attempt === attempt && each.original_stop.code === FLOOR_UNMET);
}

export async function testLaunchSettings(ports: StepModelPorts, job: Job, guard: GuardedCommand | undefined): Promise<TestLaunchSettings> {
  const { config } = ports.settings;
  const command = await frozenCommand(ports, job, 'tests', guard);
  const own = ownTimeout(command, 'SF_TEST_TIMEOUT_MS', MAX_TEST_TIMEOUT_MS);
  const lane = literalOf(command, 'lane', 'SF_TEST_LANE', 'on', 'off');
  const merged = literalOf(command, 'merged', 'test_merged', 'true', 'false');
  return {
    timeoutMs: own ?? config.testTimeoutMs ?? DEFAULT_TEST_TIMEOUT_MS,
    lane: lane ?? config.testLane === true,
    merged: floorRetried(command?.checkpoint) ? false : merged,
    github: literalOf(command, 'run_on', undefined, 'github', 'here') === true,
  };
}

export async function e2eLaunchSettings(ports: StepModelPorts, job: Job, guard: GuardedCommand | undefined): Promise<E2eLaunchSettings> {
  const command = await frozenCommand(ports, job, 'e2e', guard);
  const own = ownTimeout(command, 'SF_E2E_TIMEOUT_MS', MAX_E2E_TIMEOUT_MS);
  // This setting only names the binding. The registry supplies the e2e ports.
  const declared = command?.settings.ports;
  if (declared !== undefined && declared !== 'e2e_ports') {
    command!.unusable('settings.ports');
  }
  return { timeoutMs: own ?? ports.settings.config.e2eTimeoutMs ?? DEFAULT_E2E_TIMEOUT_MS, boundedProbes: own !== undefined };
}
