// The model and the turn limits of each agent launch of a job, for the reviewers' launches (launchModel)
// and each Implementer turn (turnModel, with the watch of its commands), the limits of its reviews
// (reviewLimits: the rounds without progress and the gate's token budget), their rules (reviewRules:
// when the gate runs in full and which paths are sensitive), the size of its quick fixes
// (quickFixLimits) and the form of its merge request (mrForm), while its run is on the workflow engine.
// The model: its step's in the workflow frozen at the claim (src/workflow-agent.ts's resolveWorkflowModel: the literal, else
// the setting the action binding names); the factory setting for a launch whose step is not found. An
// Implementer turn and a reviewer's launch also get the effort of the step the model comes from, raised
// by escalate; none when that step sets none (no setting stands in for it here). The turn takes it, and
// of the reviewers the simplification, which starts before its step runs (simplify-step.ts); the others
// take theirs from their running step (workflow-dispatch-steps.ts's override). The limits, which are
// the job's and not a step's: each the value the claim froze when the snapshot's resolved_limits names
// it (frozenLimit, which the code that holds a verified snapshot asks too), else the factory setting.
// The rules, the job's too: each as the frozen workflow's reviews section states it, else the setting.
// Everywhere else the factory settings, and no effort: a classic claim and a run pinned to the classic
// engine (in job.json or in its checkpoint).
//
// The run is read from the job's folder as the launch or the round starts, as a Fix or a quick fix is
// judged, as a quick fix's turn is written or as a rule or the form is asked for, never from the
// caller's copy of the job. None of them stops because the run cannot be read: that is logged and
// leaves the settings (the factory's form).
// A step that holds what the loader refuses (src/workflow-graph.ts's modelProblems), which only a
// snapshot frozen before that check can, leaves the model's.
//
// The read of the frozen run (frozenRun, stepOf) is shared with the command launches' settings
// (workflow-command-settings.ts), which log an unreadable run in their own words, and with what the code
// that starts a step asks: stepOff, whether the run has the Codex gate or the hand-over off, and
// simplifyOn, whether Simplify runs, by the run's word or else the setting.
import type { ReviewEffort } from '../config.js';
import { type ActionBinding, type ExecutorBinding, type ModelLaunch, resolveWorkflowEffort, resolveWorkflowModel, takesModel } from '../workflow-agent.js';
import type { ReviewRules } from '../gate-level.js';
import type { Job } from '../jobs.js';
import { DEFAULT_MR_FORM, type MrForm, mrHeadings } from '../mr-form.js';
import type { JobLimit, ReviewLimits } from '../round.js';
import type { ToolStallOptions } from '../tool-stall.js';
import { READ_ONLY_SCRUB } from '../workflow-checkpoint-budget.js';
import { activeAttempts, type WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { WorkflowCheckpointStore } from '../workflow-checkpoint.js';
import { SKIPPED } from '../workflow-conditions.js';
import { place } from '../workflow-graph.js';
import { declaredLimit, factoryLimit, type Group, isGroup, type LimitName, type LimitValue, type Step } from '../workflow-schema.js';
import { readVerifiedSnapshot, stateError } from '../workflow-snapshot.js';
import type { EffectiveWorkflow } from '../workflow.js';
import type { JobStorePort, SettingsPort } from './ports.js';
import { failedAttempts } from './workflow-agent-session.js';
import { jobEngine, runEngine } from './workflow-dispatch.js';

// What the selection reads: the job's files, the engine selector and the factory's model settings.
export interface StepModelPorts {
  store: Pick<JobStorePort, 'jobs'>;
  settings: Pick<SettingsPort, 'config' | 'engine'>;
}

// A launch's model as requested (undefined: the provider's own default) and whether the frozen step
// holds it as a literal.
export interface StepModel {
  model: string | undefined;
  literal: boolean;
}

// A reviewer's launch: its model, its step's own effort (absent: the step sets none, or no step was
// found) and the turn cap of the Claude review, Simplify and the last review (the Codex gate takes none).
export interface LaunchSelection extends StepModel { effort?: ReviewEffort; maxTurns: number }

// An Implementer turn: its model, its effort (absent: none is passed), its turn cap, whether the claim
// froze that cap, the continuations its chain may have after a turn limit, and how long a command may
// stay open with no process running (absent: no command is watched).
export interface TurnSelection extends StepModel { effort?: ReviewEffort; maxTurns: number; frozenCap: boolean; turnLimitContinues: number; toolStall?: Pick<ToolStallOptions, 'afterMs'> }

const TURN_HANDLERS: readonly string[] = ['implement', 'fix', 'mr_text'] satisfies ModelLaunch[];

// A step of the frozen flow: its action binding with its handler, and the group it is a child of.
export interface FrozenStep { step: Step; action: ActionBinding | undefined; handler: string | undefined; parent: Group | undefined }

// The frozen run a selection reads, its steps in flow order; resolved: the limits its claim froze;
// checkpoint: undefined when there is none yet.
export interface FrozenRun { workflow: EffectiveWorkflow; steps: FrozenStep[]; resolved: readonly LimitName[]; checkpoint: WorkflowCheckpointV1 | undefined }

// The factory setting a launch uses without a frozen step.
function settingOf(ports: StepModelPorts, handler: ModelLaunch): StepModel {
  const { config } = ports.settings;
  return { model: handler === 'codex_gate' ? config.codexModel : TURN_HANDLERS.includes(handler) ? config.model : config.reviewModel, literal: false };
}

// The job's run while it is on the workflow engine (the file's header); undefined otherwise.
// unreadable: logs a run that cannot be read in place of the agent launches' own line.
export async function frozenRun(ports: StepModelPorts, given: Job, unreadable?: (error: unknown) => void): Promise<FrozenRun | undefined> {
  const { workspace, ticket } = given;
  try {
    const job = await ports.store.jobs.read(workspace, ticket);
    if (job === undefined || job.created_at !== given.created_at || runEngine(ports.settings.engine ?? jobEngine, job) !== 'workflow') {
      return undefined;
    }
    const dir = ports.store.jobs.dir(workspace, ticket);
    const snapshot = await readVerifiedSnapshot(dir, jobEngine(job));
    const checkpoint = await new WorkflowCheckpointStore(dir, job, READ_ONLY_SCRUB).load();
    if (snapshot === undefined || checkpoint?.superseded !== undefined) {
      return undefined;
    }
    // The store checked the checkpoint against its own read of the snapshot, which may be another file's.
    if (checkpoint !== undefined && checkpoint.snapshot_digest !== snapshot.digest) {
      throw stateError('checkpoint', 'mismatch');
    }
    const { workflow } = snapshot.payload;
    const actions = workflow.bindings.actions ?? {};
    const steps = place(workflow.flow).flatMap(({ node, ancestors }): FrozenStep[] => {
      if (isGroup(node)) {
        return [];
      }
      const action = Object.hasOwn(actions, node.action) ? actions[node.action] : undefined;
      return [{ step: node, action, handler: action?.handler, parent: ancestors.at(-2) as Group | undefined }];
    });
    return { workflow, steps, resolved: snapshot.payload.resolved_limits ?? [], checkpoint };
  } catch (error) {
    if (unreadable !== undefined) {
      unreadable(error);
    } else {
      console.error(`${workspace}/${ticket}: the workflow run cannot be read; the launch uses the factory's model and turn limit settings:`, error);
    }
    return undefined;
  }
}

function executorOf(run: FrozenRun, { executor }: Step): ExecutorBinding | undefined {
  const { executors = {} } = run.workflow.bindings;
  return Object.hasOwn(executors, executor) ? executors[executor] : undefined;
}

// Whether parallel steps of the step's handler name different values of the field (absent and null
// alike): their launches cannot tell them apart.
const differs = (run: FrozenRun, { step, handler, parent }: FrozenStep, field: 'model' | 'effort'): boolean => (
  parent?.kind === 'parallel' && run.steps.some((other) => other.parent === parent && other.handler === handler && (other.step[field] ?? null) !== (step[field] ?? null))
);

// Whether the launch takes the frozen step's model; not for a step the loader would refuse now: a
// literal its launch does not take, or parallel steps of one handler that differ.
const modelTaken = (run: FrozenRun, at: FrozenStep): boolean => (
  (typeof at.step.model !== 'string' || takesModel(executorOf(run, at.step), at.action)) && !differs(run, at, 'model')
);

// The model of the frozen step a launch runs for; the setting without one, and for one not taken.
function modelOf(ports: StepModelPorts, run: FrozenRun | undefined, at: FrozenStep | undefined, launch: ModelLaunch): StepModel {
  return run === undefined || at === undefined || !modelTaken(run, at) ? settingOf(ports, launch)
    : { model: resolveWorkflowModel(at.step, at.action, ports.settings.config), literal: typeof at.step.model === 'string' };
}

// The effort of the frozen step a launch or a turn runs for, raised by escalate after its failed attempts; none
// where modelOf falls back to settingOf, and for parallel steps of one handler whose efforts differ.
function effortOf(run: FrozenRun | undefined, at: FrozenStep | undefined): ReviewEffort | undefined {
  if (run === undefined || at === undefined || !modelTaken(run, at) || differs(run, at, 'effort')) {
    return undefined;
  }
  const executor = executorOf(run, at.step);
  if (executor === undefined) {
    return undefined;
  }
  const failed = run.checkpoint === undefined ? 0 : failedAttempts(run.checkpoint, at.step.id);
  // The loader checked the effort against the list of the step's agent.
  return resolveWorkflowEffort(at.step, executor, undefined, failed) as ReviewEffort | undefined;
}

// The part of a snapshot's payload that holds the limits its claim froze.
export interface FrozenLimits { workflow: Pick<EffectiveWorkflow, 'limits'>; resolved_limits?: readonly LimitName[] | undefined }

// The value of a limit the claim froze: undefined when resolved_limits does not name it, whatever number
// the workflow holds (the template's alone).
export function frozenLimit<N extends LimitName>({ workflow, resolved_limits: resolved = [] }: FrozenLimits, name: N): LimitValue<N> | undefined {
  return resolved.includes(name) ? declaredLimit(name, workflow.limits) : undefined;
}

// A limit of the job and whether its claim froze it (the file's header).
function limitOf<N extends LimitName>(ports: StepModelPorts, run: FrozenRun | undefined, name: N): JobLimit<N> {
  const frozen = run === undefined ? undefined : frozenLimit({ workflow: run.workflow, resolved_limits: run.resolved }, name);
  return { value: frozen ?? factoryLimit(name, ports.settings.config), frozen: frozen !== undefined };
}

// The limits of the job's reviews, from one read of its run: taken once as a round starts
// (review-round.ts's roundBudget) and once by each Fix that is judged (turns.ts's fix).
export async function reviewLimits(ports: StepModelPorts, job: Job): Promise<ReviewLimits> {
  const run = await frozenRun(ports, job, (error) => console.error(`${job.workspace}/${job.ticket}: the workflow run cannot be read, so the review's limits are the factory's settings:`, error));
  return {
    stalled_review_rounds: limitOf(ports, run, 'stalled_review_rounds'), stalled_gate_rounds: limitOf(ports, run, 'stalled_gate_rounds'), gate_token_budget: limitOf(ports, run, 'gate_token_budget'),
  };
}

// The most changed lines and files a quick fix of the job may have and still go on without a review,
// from one read of its run: for the note of its turn (user-turns.ts) and the judgement of its change
// (quick-fix-step.ts).
export async function quickFixLimits(ports: StepModelPorts, job: Job): Promise<{ maxLines: number; maxFiles: number }> {
  const run = await frozenRun(ports, job, (error) => console.error(`${job.workspace}/${job.ticket}: the workflow run cannot be read, so the quick fix's limits are the factory's settings:`, error));
  return { maxLines: limitOf(ports, run, 'quick_fix_max_lines').value, maxFiles: limitOf(ports, run, 'quick_fix_max_files').value };
}

// The rules of the job's reviews, from one read of its run: when the gate runs in full, the full paths
// and the sensitive ones, each as the frozen reviews section states it (an empty list too), else the
// setting (the file's header). Asked where the gate's level (reviews.ts), a quick fix
// (quick-fix-step.ts), a delta round's whole files (review-attempt-input.ts), the marks of the changed
// files (turns.ts) and the hand-over at the end of MR preparation (workflow-dispatch-adapters.ts) are decided.
export async function reviewRules(ports: StepModelPorts, job: Job): Promise<ReviewRules> {
  const run = await frozenRun(ports, job, (error) => console.error(`${job.workspace}/${job.ticket}: the workflow run cannot be read, so the review's rules are the factory's settings:`, error));
  const { config } = ports.settings;
  const reviews = run?.workflow.reviews ?? {};
  const stated = (['gate_level', 'gate_full_paths'] as const).filter((field) => reviews[field] !== undefined);
  return {
    setting: reviews.gate_level ?? config.gateLevel, fullPaths: reviews.gate_full_paths ?? config.gateFullPaths, sensitivePaths: reviews.sensitive_paths ?? config.sensitivePaths,
    ...(stated.length > 0 ? { stated } : {}),
  };
}

export const stepOf = (run: FrozenRun, stepId: string): FrozenStep | undefined => run.steps.find((each) => each.step.id === stepId);

// The step of one of the handlers the workflow stands on: one whose attempt runs (the cursor's, or a
// child's of a parallel attempt), else the cursor's own.
function standing(run: FrozenRun, handlers: readonly string[]): FrozenStep | undefined {
  const { checkpoint } = run;
  if (checkpoint === undefined) {
    return undefined;
  }
  const running = [...activeAttempts(checkpoint)].map((id) => checkpoint.attempts[id]).filter((record) => record?.disposition === 'active').map((record) => record!.stepId);
  return [...running, checkpoint.position.stepId].map((id) => stepOf(run, id)).find((each) => each?.handler !== undefined && handlers.includes(each.handler));
}

// The simplification step of a pass that starts while the workflow stands on Clean: the first enabled
// one after it in flow order.
function afterClean(run: FrozenRun): FrozenStep | undefined {
  const clean = run.steps.findIndex((each) => each.step.id === run.checkpoint?.position.stepId && each.handler === 'clean');
  return clean < 0 ? undefined : run.steps.slice(clean + 1).find((each) => each.handler === 'simplify' && each.step.enabled !== false);
}

// The step of one of the handlers whose attempt started last; a parallel child settled as skipped never ran.
function lastRan(run: FrozenRun, handlers: readonly string[]): FrozenStep | undefined {
  const { attempts = {}, joins = {} } = run.checkpoint ?? {};
  const skipped = new Set(Object.values(joins).flatMap((join) => join.completions.flatMap((done) => [done.result, ...done.descendantResults]))
    .filter((result) => result.status === SKIPPED).map((result) => result.attempt));
  const last = Object.entries(attempts).filter(([id, record]) => !skipped.has(id) && handlers.includes(stepOf(run, record.stepId)?.handler ?? ''))
    .sort(([, a], [, b]) => Date.parse(a.startedAt) - Date.parse(b.startedAt)).at(-1);
  return last === undefined ? undefined : stepOf(run, last[1].stepId);
}

// The form of the job's merge request, from one read of its run: the title and the template of the step
// that writes the text (the handler mr_text), each the factory's where the step does not state it. The
// step is the one the workflow stands on, else the one that ran last, else the first enabled one in flow
// order. Asked by the text's writer and its check (mr-text-step.ts) and by the Merge request screen, its
// Save and the push's check (mr-screen.ts).
export async function mrForm(ports: StepModelPorts, job: Job): Promise<MrForm> {
  const run = await frozenRun(ports, job, (error) => console.error(`${job.workspace}/${job.ticket}: the workflow run cannot be read, so the merge request uses the factory's form:`, error));
  const at = run === undefined ? undefined : standing(run, ['mr_text']) ?? lastRan(run, ['mr_text']) ?? run.steps.find((each) => each.handler === 'mr_text' && each.step.enabled !== false);
  const { title = DEFAULT_MR_FORM.title, template } = at?.step ?? {};
  return template === undefined ? { ...DEFAULT_MR_FORM, title } : { title, headings: mrHeadings(template), template };
}

// The enabled of each step of a handler in the job's frozen run, as it is written (undefined: no word).
// Empty without a run on the workflow engine (frozenRun): the settings alone decide then, as they do
// for a run that cannot be read, which is logged.
async function enabledWords(ports: StepModelPorts, job: Job): Promise<(handler: string) => Array<boolean | undefined>> {
  const run = await frozenRun(ports, job, (error) => console.error(`${job.workspace}/${job.ticket}: the workflow run cannot be read, so the step runs as the settings say:`, error));
  return (handler) => (run?.steps ?? []).filter((each) => each.handler === handler).map(({ step }) => step.enabled);
}

const allOff = (words: ReadonlyArray<boolean | undefined>): boolean => words.length > 0 && words.every((word) => word === false);

// Whether the job's frozen run has the step of this handler off: it has one, and every one of them
// enabled: false. The gate counts as off only beside a Claude review that is on: a run without one
// was claimed with SF_REVIEW=off, which writes both reviews as off whatever the workflow says, or has
// the gate as its only reviewer.
export async function stepOff(ports: StepModelPorts, job: Job, handler: 'codex_gate' | 'handover'): Promise<boolean> {
  const words = await enabledWords(ports, job);
  return allOff(words(handler)) && (handler !== 'codex_gate' || words('claude_review').some((word) => word !== false));
}

// Whether the job gets the simplification pass once it is due: yes where a Simplify step of its frozen
// run says enabled: true, no where there is one and every one says false, else as SF_SIMPLIFY says.
export async function simplifyOn(ports: StepModelPorts, job: Job): Promise<boolean> {
  const own = (await enabledWords(ports, job))('simplify');
  return own.includes(true) || (ports.settings.config.simplify && !allOff(own));
}

// The model, the effort and the turn cap of a reviewer's launch, read once as it starts: the model and
// the effort of the step it runs for.
export async function launchModel(ports: StepModelPorts, job: Job, handler: ModelLaunch): Promise<LaunchSelection> {
  const run = await frozenRun(ports, job);
  const at = run === undefined ? undefined : standing(run, [handler]) ?? (handler === 'simplify' ? afterClean(run) : undefined);
  const effort = effortOf(run, at);
  return { ...modelOf(ports, run, at, handler), ...(effort !== undefined ? { effort } : {}), maxTurns: limitOf(ports, run, 'review_max_turns').value };
}

// The model, the effort and the limits of an Implementer turn, read once as the turn is taken from its
// session's queue: the model and the effort of the Implementer step the workflow stands on, else of
// the one that ran last, else Implement's.
export async function turnModel(ports: StepModelPorts, job: Job): Promise<TurnSelection> {
  const run = await frozenRun(ports, job);
  const at = run === undefined ? undefined : standing(run, TURN_HANDLERS) ?? lastRan(run, TURN_HANDLERS) ?? run.steps.find((each) => each.handler === 'implement');
  const cap = limitOf(ports, run, 'implementer_max_turns');
  const effort = effortOf(run, at);
  const stallMinutes = limitOf(ports, run, 'tool_stall_minutes').value;
  return {
    ...modelOf(ports, run, at, 'implement'), ...(effort !== undefined ? { effort } : {}), maxTurns: cap.value, frozenCap: cap.frozen, turnLimitContinues: limitOf(ports, run, 'implementer_turn_limit_continues').value,
    ...(stallMinutes > 0 ? { toolStall: { afterMs: stallMinutes * 60_000 } } : {}),
  };
}
