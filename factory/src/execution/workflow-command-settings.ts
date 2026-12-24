// The settings of one launch of a workspace's test or e2e command, while the job's run is on the
// workflow engine: its step's in the workflow frozen at the claim, read once as the launch starts. The
// step is the one the guarded launch selected (src/execution/workflow-command-launch.ts), never looked
// up again. Everywhere else the existing settings: a launch without a guard (a classic claim, a Move's
// test), a run pinned to the classic engine and a run that cannot be read.
//
// Timeout: the step's timeout_ms when it is a whole number the factory setting would accept; else the
// factory setting the action's settings.timeout_ms names (SF_TEST_TIMEOUT_MS, SF_E2E_TIMEOUT_MS).
// Lane and merged tree, of a test run: the literals on and off of settings.lane, true and false of
// settings.merged. Any other string is a binding's name: SF_TEST_LANE, the factory setting, and
// test_merged, which the test step reads from the registry when it chooses the tree. The quality
// floor's Retry comes before both: its preparation runs the tests on the job's worktree.
// GitHub's machines, of a test run: settings.run_on, github or here (without it, here). No setting of
// the factory stands behind it, so any other value is only logged and means here.
// The e2e ports are never taken from here: they are the registry's e2e_ports, and the guard compares
// them with what the step declares. A settings.ports that names anything else is only logged.
//
// The selection never throws and decides no admission. What it cannot use is logged with the job, the
// step and the field, never with the value, and leaves the existing setting.
import { DEFAULT_E2E_TIMEOUT_MS, DEFAULT_TEST_TIMEOUT_MS, MAX_E2E_TIMEOUT_MS, MAX_TEST_TIMEOUT_MS } from '../config.js';
import type { Job } from '../jobs.js';
import type { WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import type { Step } from '../workflow-schema.js';
import { FLOOR_UNMET } from './workflow-command-adapters.js';
import type { CommandHandler, GuardedCommand } from './workflow-command-launch.js';
import { frozenRun, type StepModelPorts, stepOf } from './workflow-step-model.js';

// A test run's settings; merged: undefined leaves it to the registry's test_merged; github: the run
// goes to GitHub's machines first (src/execution/github-tests.ts).
export interface TestLaunchSettings {
  timeoutMs: number;
  lane: boolean;
  merged: boolean | undefined;
  github: boolean;
}

// An e2e run's settings; boundedProbes: the limit is the step's own, so the port probes after a
// failed run end by it too (E2eRun.boundedProbes); the factory setting's leaves them their full time.
export interface E2eLaunchSettings {
  timeoutMs: number;
  boundedProbes: boolean;
}

// The frozen step a launch runs, its action's settings, the run's checkpoint, and the log of a field
// that is not usable.
interface FrozenCommand {
  step: Step;
  settings: Readonly<Record<string, string>>;
  checkpoint: WorkflowCheckpointV1 | undefined;
  unusable: (field: string) => void;
}

// An error's code, or its kind without one: its message may quote the file it could not read.
function errorKind(error: unknown): string {
  const code = (error as { code?: unknown } | undefined)?.code;
  return typeof code === 'string' ? code : error instanceof Error ? error.name : 'unknown error';
}

// The guard's step in the job's frozen run; undefined where the existing settings apply.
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

// The step's own limit (the file's header), at most max as the configuration takes it; undefined
// leaves the factory setting, whose name is the one binding its action may give.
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

// A two-valued setting: its literal, or undefined for its binding (name; undefined when no setting of
// the factory stands behind it), an absent or an unknown one.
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

// Whether the cursor's MR preparation is the one a Retry at the quality floor's stop began. Read from
// the checkpoint's continuation, as the Retry's own gate reads it (GateAnswer.onWorktree), so a
// preparation replayed after its runner ended still knows it.
function floorRetried(checkpoint: WorkflowCheckpointV1 | undefined): boolean {
  const attempt = checkpoint?.position.attempt ?? null;
  return attempt !== null && Object.values(checkpoint?.continuations ?? {})
    .some((each) => each.action === 'retry' && each.route === 'workflow' && each.destination_attempt === attempt && each.original_stop.code === FLOOR_UNMET);
}

// The settings of a test run's launch; guard: its guarded launch, undefined for a classic one.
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

// The limit of an e2e run's launch, and of its comparison's run at the target; guard: as above.
export async function e2eLaunchSettings(ports: StepModelPorts, job: Job, guard: GuardedCommand | undefined): Promise<E2eLaunchSettings> {
  const command = await frozenCommand(ports, job, 'e2e', guard);
  const own = ownTimeout(command, 'SF_E2E_TIMEOUT_MS', MAX_E2E_TIMEOUT_MS);
  const declared = command?.settings.ports;
  if (declared !== undefined && declared !== 'e2e_ports') {
    command!.unusable('settings.ports');
  }
  return { timeoutMs: own ?? ports.settings.config.e2eTimeoutMs ?? DEFAULT_E2E_TIMEOUT_MS, boundedProbes: own !== undefined };
}
