// A workspace's own workflow (ADR 0006, A workspace can write its own workflow): what its file may
// leave out, and the rules, texts and warnings that templates do not have.
// Such a workflow holds only sequences of the workspace's own steps, so a rule refuses what its run
// could never follow. A step right before or after Implement may leave out the same, so its bindings and
// its fields are filled in here too.
import type { Scrub } from './result-text.js';
import { CAP_REQUIRED, commandProblems, handlerIn, isBackward, type Path, place, type Placed, type Problem, questionProblems, UNCAPPED } from './workflow-graph.js';
import { asksByFailure, placedBefore, readersAfter } from './workflow-readers.js';
import { type Group, isGroup, OWN_COMMAND_HANDLER, OWN_QUESTION_HANDLER, OWN_STEP_HANDLER, type OwnWorkflow, type Predicate, type Status, type Step, type Template, type WrittenStep } from './workflow-schema.js';
import type { Diagnostic, Source } from './workflow-source.js';

type Bindings = Template['bindings'];
type Commands = NonNullable<Bindings['commands']>;
// named: the commands that a file lists itself.
interface Expansion { actions: NonNullable<Bindings['actions']>; commands: Commands; named: Readonly<Record<string, unknown>>; problems: Problem[] }

// No template holds a command of a workspace or a question to a person, so these two are bound here.
const OWN_ACTIONS = { run: { executor: 'command', handler: OWN_COMMAND_HANDLER }, ask: { executor: 'builtin', handler: OWN_QUESTION_HANDLER } } as const;

// What a step beside Implement with the action run or ask adds to the bindings that stand: the action
// and its usual executor, each where it is missing. An action that has another handler is none of the
// two, so it adds nothing.
export function missingBindings({ actions = {}, executors = {} }: Bindings, action: string): Pick<Bindings, 'actions' | 'executors'> {
  if (action !== 'run' && action !== 'ask') {
    return {};
  }
  const { executor, handler } = OWN_ACTIONS[action];
  const bound = handlerIn(actions, action);
  return {
    ...(bound === undefined ? { actions: { [action]: { executor, handler } } } : {}),
    ...((bound ?? handler) === handler && !Object.hasOwn(executors, executor) ? { executors: { [executor]: { kind: executor, handler: executor } } } : {}),
  };
}

// The classic template gives the bindings that own steps and messages need. A name that the file binds
// replaces that one binding whole. The problems are those of shell, which no saved workflow has.
export function expandOwn(written: OwnWorkflow, classic: Template): { workflow: Template; problems: Problem[] } {
  const { executors, actions } = classic.bindings;
  const into: Expansion = {
    actions: { skill: actions!.skill!, ...OWN_ACTIONS, message: actions!.message!, ...written.bindings?.actions },
    commands: { ...written.bindings?.commands }, named: written.bindings?.commands ?? {}, problems: [],
  };
  const flow = expandGroup(written.flow, ['flow'], into);
  const bindings = {
    ...written.bindings, actions: into.actions,
    executors: { claude: executors!.claude!, command: executors!.command!, builtin: executors!.builtin!, ...written.bindings?.executors },
    ...(Object.keys(into.commands).length === 0 ? {} : { commands: into.commands }),
  };
  return { problems: into.problems, workflow: {
    ...written, facts: written.facts ?? [], bindings, flow,
    limits: { iterations: null, cost_usd: null, codex_tokens: null, calibrated_budget: false, ...written.limits },
  } };
}

function expandGroup(group: OwnWorkflow['flow'], path: Path, into: Expansion): Group {
  return { ...group, children: group.children.map((node, index) => {
    const at = [...path, 'children', index];
    return 'kind' in node ? expandGroup(node, at, into) : expandStep(node, at, into);
  }) };
}

// An action that nobody has bound leaves the executor to claude, so that the refusal names the action.
// The text of a command goes into the list of the bindings, under the name of its step.
export function expandStep({ shell, ...step }: WrittenStep, path: Path, { actions, commands, named, problems }: Expansion): Step {
  const executor = step.executor ?? (Object.hasOwn(actions, step.action) ? actions[step.action]!.executor : 'claude');
  const refuse = (message: string): void => void problems.push({ path: [...path, 'shell'], message });
  const handler = handlerIn(actions, step.action);
  if (handler !== OWN_COMMAND_HANDLER) {
    if (shell !== undefined) {
      refuse('Only a step with the action run takes shell.');
    }
    return { ...step, executor };
  }
  if (shell === undefined && step.command === undefined) {
    refuse('Write the command in shell.');
  } else if (shell !== undefined && step.command !== undefined) {
    refuse('Write shell or command, not both.');
  } else if (shell !== undefined && Object.hasOwn(named, step.id)) {
    refuse('bindings.commands has a command with this step\'s name. Rename the step, or name that command in command.');
  }
  if (shell !== undefined) {
    commands[step.id] = { shell };
  }
  return { ...step, executor, lock: step.lock ?? null, ports: step.ports ?? [], ...(shell === undefined ? {} : { command: step.id }) };
}

// These two come together with what the schema refuses. A file that is no mapping is the schema's.
export function ownInputProblems({ value }: Source, id: string): Problem[] {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return [];
  }
  return [
    ...((value as { id?: unknown }).id === id ? [] : [{ path: ['id'], message: 'Set id to match the file name without .yaml.' }]),
    ...(Object.hasOwn(value, 'extends') ? [{ path: ['extends'], message: 'Remove extends. This file defines the whole workflow.' }] : []),
  ];
}

const hasStep = (group: Group): boolean => group.children.some((child) => !isGroup(child) || hasStep(child));

// What makes a workflow another kind than this one. The other rules would only explain it wrongly,
// so they are asked of a workflow without these. Settings files put their steps after the stages of
// the classic template by name, so no node takes one of these names.
// A skill step without findings gets comments here, where a step that the settings insert is in too.
export function completeOwnFlow(workflow: Template, classic: Template): Problem[] {
  const stages = new Set([...(classic.planning?.stages ?? []), ...(classic.landing?.stages ?? [])].map(({ id }) => id));
  const problems: Problem[] = (workflow.facts ?? []).length > 0 ? [{ path: ['facts'], message: 'Remove facts. A condition of this workflow reads the results of its steps.' }] : [];
  for (const { node, path } of place(workflow.flow)) {
    if (stages.has(node.id)) {
      problems.push({ path: [...path, 'id'], message: 'A stage of the factory has this name. Choose another.' });
    }
    if (isGroup(node)) {
      if (node.kind !== 'sequential' || !hasStep(node)) {
        problems.push({ path, message: 'Write a sequence with at least one step.' });
      }
      continue;
    }
    const handler = handlerIn(workflow.bindings.actions, node.action);
    if (handler === OWN_COMMAND_HANDLER) {
      problems.push(...commandProblems(workflow.bindings, node, path));
      continue;
    }
    if (handler === OWN_QUESTION_HANDLER) {
      problems.push(...questionProblems(workflow.bindings, node, path));
      continue;
    }
    if (handler !== OWN_STEP_HANDLER) {
      problems.push({ path: [...path, 'action'], message: 'Use the action skill, which reads, run, which runs a command, or ask, which asks a person.', alternatives: [['bindings', 'actions', node.action, 'handler']] });
    }
    if (node.findings === 'fix') {
      problems.push({ path: [...path, 'findings'], message: 'Use findings: comments or findings: fail. This workflow has no Fix step.' });
    } else if (handler === OWN_STEP_HANDLER) {
      node.findings ??= 'comments';
    }
  }
  return problems;
}

const ends = (status: Status): boolean => status === 'pass' || status === 'fail';
const OWN_STATUS = 'Write status: pass or status: fail.';

// The conditions and the edges of a workflow of own steps. An ID that stands twice means its first
// node, so a settings file whose step takes the ID of another can cause a fault here: the
// alternatives name the ID, to cite that file.
export function ownRouteProblems(workflow: Template): Problem[] {
  const placed = place(workflow.flow);
  const byId = new Map<string, Placed>();
  for (const each of placed) {
    byId.set(each.node.id, byId.get(each.node.id) ?? each);
  }
  const named = (...nodes: readonly Placed[]): Path[] => nodes.map(({ path }) => [...path, 'id']);

  // earlier says whether a step has a result by then. Without it the order is not asked.
  const condition = (predicate: Predicate, at: Path, earlier?: (step: Placed) => boolean): Problem[] => {
    if ('all' in predicate) {
      return predicate.all.flatMap((inner, index) => condition(inner, [...at, 'all', index], earlier));
    }
    if ('any' in predicate) {
      return predicate.any.flatMap((inner, index) => condition(inner, [...at, 'any', index], earlier));
    }
    if ('not' in predicate) {
      return condition(predicate.not, [...at, 'not'], earlier);
    }
    if ('fact' in predicate) {
      return [{ path: [...at, 'fact'], message: 'Use the result of a step. This workflow has no facts.' }];
    }
    const step = byId.get(predicate.result);
    const problems: Problem[] = [];
    if (step === undefined || isGroup(step.node)) {
      problems.push({ path: [...at, 'result'], message: 'The result step does not exist. Name a step of this workflow.', ...(step === undefined ? {} : { alternatives: named(step) }) });
    } else if (earlier !== undefined && !earlier(step)) {
      problems.push({ path: [...at, 'result'], message: 'Use the result of an earlier step.', alternatives: named(step) });
    }
    if (!ends(predicate.status)) {
      problems.push({ path: [...at, 'status'], message: OWN_STATUS });
    }
    if (predicate.blocking_severity !== undefined) {
      problems.push({ path: [...at, 'blocking_severity'], message: 'Remove blocking_severity. A condition of this workflow reads only how a step ended.' });
    }
    return problems;
  };

  // An edge between two nodes that stand gets one refusal. No edge here waits for a command, so
  // none is without a limit.
  const edge = ({ from: { status }, cap }: NonNullable<Template['transitions']>[number], at: (...field: string[]) => Path, from: Placed, to: Placed): Problem[] => {
    const back = isBackward(from, to);
    if (!ends(status)) {
      return [{ path: at('from', 'status'), message: OWN_STATUS }];
    }
    if (back && status === 'pass') {
      return [{ path: at('to'), message: 'After a pass the workflow only goes forward. Name a later step, or go back on status: fail.', alternatives: named(from, to) }];
    }
    if (cap === null) {
      return [{ path: at('cap'), message: UNCAPPED }];
    }
    return back && cap === undefined ? [{ path: at('cap'), message: CAP_REQUIRED, alternatives: named(from, to) }] : [];
  };

  const steps = placed.flatMap(({ node, path, entry }) => (isGroup(node) || node.when === undefined ? [] : condition(node.when, [...path, 'when'], (step) => step.entry < entry)));
  const edges = (workflow.transitions ?? []).flatMap((transition, index): Problem[] => {
    const at = (...field: string[]): Path => ['transitions', index, ...field];
    const [from, to] = [byId.get(transition.from.node), byId.get(transition.to)];
    const source = from === undefined || isGroup(from.node) ? undefined : from;
    const problems: Problem[] = [];
    if (source === undefined) {
      problems.push({ path: at('from', 'node'), message: 'The source step does not exist. Name a step of this workflow.', ...(from === undefined ? {} : { alternatives: named(from) }) });
    }
    if (to === undefined) {
      problems.push({ path: at('to'), message: 'The destination does not exist. Name a step or a group of this workflow.' });
    }
    if (transition.when !== undefined) {
      problems.push(...condition(transition.when, at('when'), source === undefined ? undefined : (step) => step.entry <= source.entry));
    }
    return source === undefined || to === undefined ? problems : [...problems, ...edge(transition, at, source, to)];
  });
  return [...steps, ...edges];
}

// A question as it is shown: redacted, with each line break as a space. Zl and Zp are the separators
// of lines and paragraphs. A line break can hide a secret from the redaction, and a secret can hold
// one itself, so the text is redacted both as it is written and on its one line.
export function questionLine(text: string, scrub: Scrub): string {
  return scrub.freeText(scrub.freeText(text).replace(/\s*[\r\n\p{Zl}\p{Zp}]\s*/gu, ' ').trim());
}

const ONWARD = 'Add a failure transition to send it to another step.';
const OWN_FAILURE: Readonly<Record<string, string>> = {
  [OWN_STEP_HANDLER]: `If this step still fails after the automatic tries, the job pauses for a person. ${ONWARD}`,
  [OWN_COMMAND_HANDLER]: `If this command fails, the job pauses for a person. ${ONWARD}`,
  [OWN_QUESTION_HANDLER]: `If the answer is No, the job asks again. ${ONWARD}`,
};
const JUDGE_FAILURE = 'If this step asks for changes, the job stops for you. Add a failure transition to send them back to another step.';

// Start and Restart do not repeat these warnings, only the command that checks the file gives them. A
// step before Implement gets none, because no file can write a failure transition for it, and so does a
// command or a question after Implement, whose failure goes into the Fix.
export function ownWarnings(workflow: Template, cite: (path: Path, message: string) => Diagnostic): Diagnostic[] {
  const beside = [...placedBefore(workflow), ...readersAfter(workflow).readers.filter(asksByFailure)];
  const handled = new Set([...(workflow.transitions ?? []).filter(({ from }) => from.status === 'fail').map(({ from }) => from.node), ...beside.map(({ step }) => step.id)]);
  return place(workflow.flow).flatMap(({ node, path }) => (isGroup(node) || node.enabled === false || handled.has(node.id) ? []
    : [cite(path, node.findings === 'fail' ? JUDGE_FAILURE : OWN_FAILURE[handlerIn(workflow.bindings.actions, node.action) ?? ''] ?? OWN_FAILURE[OWN_STEP_HANDLER]!)]));
}
