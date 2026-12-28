// The steps of a workflow that has only the workspace's own steps, or its own steps before Implement
// while they have the job, as the pages show them. They are read from the saved workflow and its
// checkpoint. The states and visits are those of ADR 0006.
import { latestResults } from './execution/earlier-results.js';
import { type Job, type JobState, type JobStore, oldRun } from './jobs.js';
import type { ReviewResult } from './review-results.js';
import { WorkflowCheckpointStore } from './workflow-checkpoint.js';
import { READ_ONLY_SCRUB } from './workflow-checkpoint-budget.js';
import type { WorkflowCheckpointV1 } from './workflow-checkpoint-schema.js';
import { effectiveStatus, own } from './workflow-conditions.js';
import { handlerIn, isBackward, ownSequence, place, type Placed } from './workflow-graph.js';
import { handedOver, type Reader, runningReaders } from './workflow-readers.js';
import { isGroup, type Predicate, type Step, type Template } from './workflow-schema.js';
import { readVerifiedSnapshot } from './workflow-snapshot.js';

export interface OwnStepView {
  id: string;
  kind: 'skill' | 'command' | 'question';
  state: 'waiting' | 'running' | 'asks' | 'passed' | 'failed' | 'left_out';
  visits: number;
  // Only while the job asks whether the failure of a step that used up its rounds is good enough.
  capped?: true;
  answer?: 'yes' | 'no';
  exit_code?: number;
  changes?: true;
  condition?: { id: string; status: 'pass' | 'fail' };
  edges: { to: string; back: boolean; status: 'pass' | 'fail'; cap?: number }[];
}

// The step in place is counted from 0. A completed workflow has none.
export interface OwnStepsView { steps: OwnStepView[]; current: number | null }

// The step in place in a job's row. Its number is counted from 1.
export type OwnStepSummary = Pick<OwnStepView, 'id' | 'kind' | 'state' | 'visits' | 'capped'> & { number: number; total: number };

type SavedPlace = Pick<WorkflowCheckpointV1, 'position' | 'attempts' | 'results'> & { context: Pick<WorkflowCheckpointV1['context'], 'edgeCapSettings'> };
type StepAt = Placed & { node: Step; kind: OwnStepView['kind'] };

const KINDS: Readonly<Record<string, OwnStepView['kind']>> = { skill: 'skill', run: 'command', question: 'question' };
// The states in which a job at iteration 0 can have a step in place.
const STEP_STATES: readonly JobState[] = ['running_step', 'needs_human', 'paused', 'waiting_limit', 'aborted'];
const FAILED_STOPS: readonly string[] = ['own_step_failed', 'own_command_failed'];
const CAP_STOP = 'workflow_edge_question';
const ASKING_STOPS: readonly string[] = ['workflow_question', 'own_command_unknown', CAP_STOP];

// Only a look at the pass or the fail of one step has words, and one `not` around it the opposite ones.
function conditionOf(when: Predicate | undefined): OwnStepView['condition'] {
  if (when === undefined) {
    return undefined;
  }
  const test = 'not' in when ? when.not : when;
  if (!('result' in test) || test.blocking_severity !== undefined || (test.status !== 'pass' && test.status !== 'fail')) {
    return undefined;
  }
  return { id: test.result, status: 'not' in when ? (test.status === 'pass' ? 'fail' : 'pass') : test.status };
}

// An edge enters the first enabled step inside its target. Without such a step it does nothing, and
// neither does one that leads back on a pass. One with a condition of its own is not named.
function edgesOf({ transitions }: Template, placed: readonly Placed[], steps: readonly StepAt[], from: StepAt, caps: SavedPlace['context']['edgeCapSettings']): OwnStepView['edges'] {
  return (transitions ?? []).flatMap((edge) => {
    const { node, status } = edge.from;
    if (node !== from.node.id || edge.when !== undefined || (status !== 'pass' && status !== 'fail')) {
      return [];
    }
    const to = placed.find((at) => at.node.id === edge.to);
    if (to === undefined) {
      return [];
    }
    const back = isBackward(from, to);
    const target = back && status === 'pass' ? undefined : steps.find((step) => step.entry >= to.entry && step.exit <= to.exit);
    if (target === undefined) {
      return [];
    }
    const cap = typeof edge.cap === 'object' && edge.cap !== null ? own(caps, edge.cap.setting) : edge.cap ?? undefined;
    return [{ to: target.node.id, back, status, ...(cap === undefined ? {} : { cap }) }];
  });
}

// How a visit ended. The checkpoint says pass or fail, and only the saved result has the details.
function endOf(kind: OwnStepView['kind'], result: WorkflowCheckpointV1['results'][string], saved: ReviewResult | undefined): Pick<OwnStepView, 'state' | 'answer' | 'exit_code' | 'changes'> {
  const { answer, exit_code: code } = saved?.own ?? {};
  const failed = effectiveStatus(result) !== 'pass';
  return {
    state: failed ? 'failed' : 'passed', ...(answer === undefined ? {} : { answer }), ...(typeof code === 'number' ? { exit_code: code } : {}),
    ...(kind === 'skill' && failed && (saved?.own?.changes_requested !== undefined || effectiveStatus(saved ?? result) === 'findings') ? { changes: true as const } : {}),
  };
}

export function projectOwnSteps(workflow: Template, checkpoint: SavedPlace, job: Pick<Job, 'state' | 'error'>, saved: ReadonlyMap<string, ReviewResult> = new Map()): OwnStepsView | undefined {
  const readers = new Set(runningReaders(workflow).map(({ step }) => step.id));
  if (readers.size === 0 && !ownSequence(workflow)) {
    return undefined;
  }
  const placed = place(workflow.flow);
  const steps = placed.flatMap((at): StepAt[] => {
    const { node } = at;
    const kind = isGroup(node) || node.enabled === false || (readers.size > 0 && !readers.has(node.id)) ? undefined : own(KINDS, handlerIn(workflow.bindings.actions, node.action) ?? '');
    return isGroup(node) || kind === undefined ? [] : [{ ...at, node, kind }];
  });
  const { position, attempts, results, context } = checkpoint;
  const completed = job.state === 'completed';
  const here = steps.findIndex(({ node }) => node.id === position.stepId);
  // Until its first step is chosen, a workflow stands at its root.
  if (steps.length === 0 || (here === -1 && !completed)) {
    return undefined;
  }
  const stop = job.state === 'needs_human' ? job.error?.code ?? '' : undefined;
  const ended = Object.values(attempts).filter(({ disposition }) => disposition === 'completed');
  // A step whose visit ended stays in place when the workflow stopped there or was cut before its next step.
  const visit = position.attempt === null ? undefined : own(attempts, position.attempt);
  const visitEnded = visit?.disposition === 'completed';

  const stateOf = ({ node, kind }: StepAt, index: number): Pick<OwnStepView, 'state' | 'capped' | 'answer' | 'exit_code' | 'changes'> => {
    const result = own(results, node.id);
    const end = result === undefined || result.status === 'skipped' ? undefined : endOf(kind, result, saved.get(node.id));
    if (completed || index !== here) {
      return end ?? { state: completed || index < here ? 'left_out' : 'waiting' };
    }
    const atStop = visitEnded && result?.attempt === position.attempt ? end : undefined;
    if (stop === undefined) {
      // A person has answered at this visit's cap, and the job is about to leave the step.
      return visit?.cap_answer !== undefined && atStop !== undefined ? atStop : { state: 'running' };
    }
    if (ASKING_STOPS.includes(stop)) {
      return { state: 'asks', ...(stop === CAP_STOP ? { capped: true as const } : {}) };
    }
    if (FAILED_STOPS.includes(stop)) {
      return atStop?.state === 'failed' ? atStop : { state: 'failed' };
    }
    return atStop ?? { state: 'running' };
  };

  return {
    steps: steps.map((step, index) => {
      const condition = conditionOf(step.node.when);
      const visits = ended.filter(({ stepId }) => stepId === step.node.id).length;
      return {
        id: step.node.id, kind: step.kind, ...stateOf(step, index), visits: visits + (!completed && index === here && !visitEnded ? 1 : 0),
        ...(condition === undefined ? {} : { condition }), edges: edgesOf(workflow, placed, steps, step, context.edgeCapSettings),
      };
    }),
    current: completed ? null : here,
  };
}

export function ownStepSummary(view: OwnStepsView | undefined): OwnStepSummary | undefined {
  const step = view === undefined || view.current === null ? undefined : view.steps[view.current];
  return step === undefined ? undefined : { id: step.id, kind: step.kind, state: step.state, visits: step.visits, ...(step.capped === true ? { capped: true as const } : {}), number: view!.current! + 1, total: view!.steps.length };
}

const COMMAND_LINES = 4;

// The last thing that a step said, from its latest result alone: the summary of a skill, or the last
// lines of a command's output without the blank ones at its end, also of a command that failed. A
// person's answer is no result. The results come in the order of the visits.
export function lastWords(results: ReadonlyMap<string, ReviewResult>): string | null {
  for (const { own: said } of [...results.values()].reverse()) {
    if (said === undefined || said.answer !== undefined || said.summary.trim() === '') {
      continue;
    }
    if (said.exit_code === undefined) {
      return said.summary;
    }
    const lines = said.summary.split('\n');
    const end = lines.findLastIndex((line) => line.trim() !== '') + 1;
    return lines.slice(Math.max(0, end - COMMAND_LINES), end).join('\n');
  }
  return null;
}

// The mark of a job whose verified workflow has the workspace's own steps alone, or whose own steps
// before Implement still have it. Its result is null before the workflow has completed and when no step
// said anything.
export interface OwnWorkflowView { result: string | null }

// Without a view the job's list of steps cannot be shown.
export interface OwnWorkflow { view?: OwnStepsView; own_workflow: OwnWorkflowView }

// Whether the enabled steps before Implement still have the job. An aborted one stays with them only where it
// ended at one of them, or before the first.
function withReaders(job: Job, readers: readonly Reader[], checkpoint: WorkflowCheckpointV1 | undefined, root: string): boolean {
  switch (job.state) {
    case 'starting':
    case 'running_step':
    case 'failed':
      return true;
    case 'paused':
    case 'waiting_limit':
      return job.paused?.from === 'running_step';
    case 'needs_human':
      return !handedOver(job, readers, checkpoint);
    case 'aborted':
      return checkpoint === undefined ? job.workflow_decision === undefined
        : checkpoint.position.stepId === root || readers.some(({ step }) => step.id === checkpoint.position.stepId);
    default:
      return false;
  }
}

// Never throws. Undefined leaves the pages as they are for a workflow with an Implementer. The saved
// results are read for the job's detail and for a completed job, and only the detail shows a job that
// neither can have a step in place nor has completed.
export async function readOwnSteps(jobs: JobStore, job: Job, detail = false): Promise<OwnWorkflow | undefined> {
  const completed = job.state === 'completed';
  if (oldRun(job) || job.iteration !== 0 || (!detail && !completed && !STEP_STATES.includes(job.state))) {
    return undefined;
  }
  const dir = jobs.dir(job.workspace, job.ticket);
  let snapshot: Awaited<ReturnType<typeof readVerifiedSnapshot>>;
  try {
    snapshot = await readVerifiedSnapshot(dir, job.engine);
  } catch { // The saved workflow cannot be read or is invalid: nothing says that its steps are own ones.
    return undefined;
  }
  if (snapshot === undefined) {
    return undefined;
  }
  const { workflow } = snapshot.payload;
  const readers = runningReaders(workflow);
  if (readers.length === 0 && !ownSequence(workflow)) {
    return undefined;
  }
  let checkpoint: WorkflowCheckpointV1 | undefined;
  try {
    const read = await new WorkflowCheckpointStore(dir, job, READ_ONLY_SCRUB).load();
    checkpoint = read?.snapshot_digest === snapshot.digest ? read : undefined;
  } catch { // The checkpoint cannot be read or is invalid: the job has no list and no result.
  }
  if (readers.length > 0 && !withReaders(job, readers, checkpoint, workflow.flow.id)) {
    return undefined;
  }
  try {
    if (checkpoint !== undefined) {
      const saved = detail || completed ? await latestResults(jobs, job, checkpoint) : undefined;
      const view = projectOwnSteps(workflow, checkpoint, job, saved);
      return { ...(view === undefined ? {} : { view }), own_workflow: { result: completed && saved !== undefined ? lastWords(saved) : null } };
    }
  } catch { // A saved result cannot be read: the job has no list and no result.
  }
  return { own_workflow: { result: null } };
}
