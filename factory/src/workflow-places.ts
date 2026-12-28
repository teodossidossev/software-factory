// Classify inserts into planning, the job, or landing.
// Diagnostics identify fields without quoting supplied values.
import { planningExecutor } from './workflow-agent.js';
import { handlerIn, isCodex, type Path, place, type Problem, runOnProblem } from './workflow-graph.js';
import { CLAUDE_EFFORTS, CODEX_EFFORTS, isGroup, MERGE_STAGE, MESSAGE_HANDLER, OWN_JUDGE_ONLY, OWN_QUESTION_HANDLER, OWN_STEP_HANDLER, type Step, TASK_CHECK_STAGE, type Template } from './workflow-schema.js';

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type Container = Json[] | { [key: string]: Json };

export const isContainer = (value: unknown): value is Container => typeof value === 'object' && value !== null;

// Only own properties count. A missing path gives undefined.
export function valueAt(value: unknown, path: Path): unknown {
  let current = value;
  for (const key of path) {
    current = isContainer(current) && Object.hasOwn(current, key) ? (current as Record<string | number, unknown>)[key] : undefined;
  }
  return current;
}

const AFTER_JOB = 'After the job only a message can stand, right after the merge: write after: merge and action: message.';
const ONLY_AFTER_MERGE = 'A step with the action message stands only after the merge: add it with insert_after and after: merge.';
const NOT_SHARED = 'Set per workspace: a step after the merge sends something outside, so it stands only in a workspace\'s own file.';
const MESSAGE_FIELDS: Readonly<Record<string, string>> = {
  executor: 'The factory sends the message itself: write executor: builtin.',
  to: 'to is the name of the line that holds the address, best in secrets.env, never the address itself: SF_, capital letters, digits and _, and _SECRET at the end, for example SF_TEAM_SECRET.',
  text: 'text is the message, from 1 to 2,000 characters.',
};
const OTHER_FIELD = 'A step with the action message takes only id, executor, action, to and text: remove it here.';
const MESSAGE_WORDS = ['ticket', 'title', 'link'];
export const MESSAGE_WORD = /\{([\p{L}\p{N}_-]+)\}/gu;
const MAX_MESSAGE_CHARS = 2000;
export const ADDRESS_NAME = /^SF_[A-Z0-9_]+_SECRET$/;

const BEFORE_START = 'Before the start a step of your own stands only with the plan check: write after: task_check.';
const ONLY_SKILL = 'With the plan check only a step with the action skill can stand: write action: skill.';
const ONLY_READERS = 'Write executor: claude or executor: codex for a skill step beside the plan check.';
const PLAN_STEP_FIELDS = ['id', 'executor', 'action', 'skills', 'model', 'effort', 'timeout_ms', 'findings', 'optional', 'enabled'];
export const OTHER_PLAN_FIELD ='With the plan check a step takes only id, executor, action, skills, model, effort, timeout_ms, findings, optional and enabled: remove it here.';

type Insert = { after: string; step: Pick<Step, 'id' | 'action'> };
const isMessage = (bindings: Template['bindings'], { action }: Pick<Step, 'action'>): boolean => handlerIn(bindings.actions, action) === MESSAGE_HANDLER;
const hasStage = ({ landing }: Pick<Template, 'landing'>, id: string): boolean => landing?.stages.some((stage) => stage.id === id) === true;

// inJob means after names a job node, so it cannot also refer to a planning or landing stage.
// A message can go only after the landing merge stage.
export function insertPlace(workflow: Pick<Template, 'landing' | 'planning' | 'bindings'>, { after, step }: Insert, inJob: boolean): 'landing' | 'planning' | 'job' | Problem {
  const message = isMessage(workflow.bindings, step);
  const stage = !inJob && hasStage(workflow, after);
  if (workflow.landing === undefined || (!message && !stage)) {
    return inJob || message ? 'job' : planPlace(workflow, { after, step });
  }
  if (!stage) {
    return { path: ['after'], message: ONLY_AFTER_MERGE };
  }
  return after !== MERGE_STAGE ? { path: ['after'], message: AFTER_JOB } : message ? 'landing' : { path: ['step', 'action'], message: AFTER_JOB };
}

function planPlace({ planning, bindings }: Pick<Template, 'planning' | 'bindings'>, { after, step }: Insert): 'planning' | 'job' | Problem {
  const before = [...(planning?.stages ?? []), ...(planning?.steps ?? [])].some(({ id }) => id === after);
  if (!before) {
    return 'job';
  }
  return after !== TASK_CHECK_STAGE ? { path: ['after'], message: BEFORE_START }
    : handlerIn(bindings.actions, step.action) === OWN_STEP_HANDLER ? 'planning' : { path: ['step', 'action'], message: ONLY_SKILL };
}

// Only a workspace's own settings may add a message that sends data outside the factory.
// Check the shared file's action bindings so a message using an alias is refused too.
export function sharedInsertProblems(template: Template, inserts: readonly Insert[], actions: Template['bindings']['actions']): Problem[] {
  const bindings = { actions: { ...template.bindings.actions, ...actions } };
  const job = place(template.flow).map(({ node }) => node.id);
  return inserts.flatMap((insert, index) => {
    const named = job.includes(insert.after) || inserts.some((other) => other !== insert && other.step.id === insert.after);
    const outside = template.landing !== undefined && (isMessage(bindings, insert.step) || (insert.after === MERGE_STAGE && !named && hasStage(template, MERGE_STAGE)));
    return outside ? [{ path: ['insert_after', index, 'after'], message: NOT_SHARED }] : [];
  });
}

// Keep schema diagnostics for id and action. Report other issues at the top-level message field.
export function messageFieldProblem(problem: Problem, path: Path): Problem {
  const field = String(path.at(-1));
  return field === 'id' || field === 'action' ? problem : { path, message: Object.hasOwn(MESSAGE_FIELDS, field) ? MESSAGE_FIELDS[field]! : OTHER_FIELD };
}

// Skip undefined handlers. If the first value is null or there is none, use the action name.
const handlerOf = (action: unknown, files: readonly unknown[]): unknown => (typeof action !== 'string' ? undefined
  : files.map((file) => valueAt(file, ['bindings', 'actions', action, 'handler'])).find((bound) => bound !== undefined) ?? action);

const isPlanInsert = (entry: unknown, files: readonly unknown[]): boolean => valueAt(entry, ['after']) === TASK_CHECK_STAGE && handlerOf(valueAt(entry, ['step', 'action']), files) === OWN_STEP_HANDLER;

// For insert diagnostics, resolve actions in the input file, then the shared file.
// For patch errors, use plan step wording if the shared file inserted the step at the plan check.
export function ownWorded(problem: Problem, root: unknown, shared: unknown): Problem {
  const [bindings, actions, name, settings, field] = problem.path;
  if (bindings === 'insert_after' && name === 'step' && settings !== undefined) {
    const entry = valueAt(root, problem.path.slice(0, 2));
    if (handlerOf(valueAt(entry, ['step', 'action']), [root, shared]) === MESSAGE_HANDLER) {
      return messageFieldProblem(problem, problem.path.slice(0, 4));
    }
    if (isPlanInsert(entry, [root, shared]) && !PLAN_STEP_FIELDS.includes(String(settings))) {
      return { path: problem.path.slice(0, 4), message: OTHER_PLAN_FIELD };
    }
  }
  const [section, stepId, patched] = problem.path;
  if (section === 'steps' && patched !== undefined && !PLAN_STEP_FIELDS.includes(String(patched))) {
    const inserts = valueAt(shared, ['insert_after']);
    if (Array.isArray(inserts) && inserts.some((entry) => valueAt(entry, ['step', 'id']) === stepId && isPlanInsert(entry, [shared]))) {
      return { path: problem.path.slice(0, 3), message: OTHER_PLAN_FIELD };
    }
  }
  return problem.path.length === 5 && bindings === 'bindings' && actions === 'actions' && settings === 'settings' && field === 'run_on'
    ? runOnProblem(name!, valueAt(root, ['bindings', 'actions', name!, 'handler']), valueAt(root, problem.path)) ?? problem : problem;
}

// Message fields and actions are invalid in the job even on disabled steps.
export function messageProblems(workflow: Template): Problem[] {
  const { bindings, landing } = workflow;
  const nodes = place(workflow.flow);
  const inJob = nodes.flatMap(({ node, path }): Problem[] => (isGroup(node) ? []
    : isMessage(bindings, node) ? [{ path: [...path, 'action'], message: ONLY_AFTER_MERGE, alternatives: [['bindings', 'actions', node.action, 'handler']] }]
      : ['to', ...(handlerIn(bindings.actions, node.action) === OWN_QUESTION_HANDLER ? [] : ['text'])].filter((field) => Object.hasOwn(node, field)).map((field) => ({ path: [...path, field], message: `Only a step with the action message takes ${field}: remove it here.` }))));
  const ids = new Set([...nodes.map(({ node }) => node.id), ...(landing?.stages ?? []).map((stage) => stage.id)]);
  const builtin = (name: string | undefined): boolean => name !== undefined && bindings.executors !== undefined && Object.hasOwn(bindings.executors, name) && bindings.executors[name]!.kind === 'builtin';
  return [...inJob, ...(landing?.steps ?? []).flatMap((step, index) => {
    const problems: Problem[] = [];
    const refuse = (field: string, message: string): void => void problems.push({ path: ['landing', 'steps', index, field], message });
    if (ids.has(step.id)) {
      problems.push({ path: ['landing', 'steps', index, 'id'], message: 'Duplicate node ID.', alternatives: nodes.filter(({ node }) => node.id === step.id).map(({ path }) => [...path, 'id']) });
    }
    ids.add(step.id);
    if (!builtin(step.executor)) {
      refuse('executor', MESSAGE_FIELDS.executor!);
    } else if (!builtin(bindings.actions?.[step.action]?.executor)) {
      problems.push({ path: ['bindings', 'actions', step.action, 'executor'], message: MESSAGE_FIELDS.executor! });
    }
    if (typeof step.to !== 'string' || !ADDRESS_NAME.test(step.to)) {
      refuse('to', MESSAGE_FIELDS.to!);
    }
    if (typeof step.text !== 'string' || step.text.length === 0 || step.text.length > MAX_MESSAGE_CHARS) {
      refuse('text', MESSAGE_FIELDS.text!);
    } else if ([...step.text.matchAll(MESSAGE_WORD)].some(([, word]) => !MESSAGE_WORDS.includes(word!))) {
      refuse('text', 'text knows {ticket}, {title} and {link} only.');
    }
    Object.keys(step).filter((field) => !['id', 'executor', 'action', 'to', 'text'].includes(field)).forEach((field) => refuse(field, OTHER_FIELD));
    return problems;
  })];
}

// Installed skills are checked separately by planningSkillProblems.
export function planStepProblems(workflow: Template): Problem[] {
  const { planning, landing, bindings: { actions = {} } } = workflow;
  const ids = new Map<string, Path[]>();
  const taken = (id: string, path: Path): void => void ids.set(id, [...(ids.get(id) ?? []), path]);
  place(workflow.flow).forEach(({ node, path }) => taken(node.id, [...path, 'id']));
  for (const [section, value] of [['planning', planning], ['landing', landing]] as const) {
    value?.stages.forEach(({ id }, index) => taken(id, [section, 'stages', index, 'id']));
  }
  landing?.steps?.forEach(({ id }, index) => taken(id, ['landing', 'steps', index, 'id']));
  return (planning?.steps ?? []).flatMap((step, index) => {
    const problems: Problem[] = [];
    const at = (field: string): Path => ['planning', 'steps', index, field];
    const refuse = (field: string, message: string, alternatives?: Path[]): void => void problems.push({ path: at(field), message, ...(alternatives === undefined ? {} : { alternatives }) });
    const earlier = ids.get(step.id);
    if (earlier !== undefined) {
      refuse('id', 'Duplicate node ID.', earlier);
    }
    taken(step.id, at('id'));
    const executor = planningExecutor(workflow.bindings, step);
    const codex = isCodex(executor);
    const action = Object.hasOwn(actions, step.action) ? actions[step.action]! : undefined;
    if (action?.handler !== OWN_STEP_HANDLER) {
      refuse('action', ONLY_SKILL, action === undefined ? undefined : [['bindings', 'actions', step.action, 'handler']]);
    } else {
      if (executor?.kind !== 'agent' || (executor.handler !== 'claude' && !codex)) {
        refuse('executor', ONLY_READERS, [['bindings', 'executors', step.executor, 'handler'], ['bindings', 'executors', step.executor, 'kind']]);
      } else if (!codex && action.executor !== step.executor) {
        refuse('action', 'The action is bound to another executor.', [at('executor'), ['bindings', 'actions', step.action, 'executor']]);
      }
      if (step.findings === 'fail') {
        refuse('findings', OWN_JUDGE_ONLY.plan);
      }
      if ((step.skills ?? []).length === 0) {
        refuse('skills', 'A step with the action skill needs at least one skill: name it in skills, for example skills: [human-review].', [at('action')]);
      }
    }
    if (step.enabled === false && step.optional !== true) {
      refuse('enabled', 'Only an optional step can be disabled.');
    }
    const efforts: readonly string[] = codex ? CODEX_EFFORTS : CLAUDE_EFFORTS;
    if (step.effort !== undefined && step.effort !== null && !efforts.includes(step.effort)) {
      refuse('effort', `Effort must be one of ${efforts.join(', ')}.`);
    }
    Object.keys(step).filter((field) => !PLAN_STEP_FIELDS.includes(field)).forEach((field) => refuse(field, OTHER_PLAN_FIELD));
    return problems;
  });
}
