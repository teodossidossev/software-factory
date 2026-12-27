// A workspace's own workflow (ADR 0006, A workspace can write its own workflow): what its file may
// leave out, and the rules, texts and warnings that templates do not have.
// Such a workflow holds only sequences of read-only skill steps, so a rule refuses what its run
// could never follow.
import { CAP_REQUIRED, handlerIn, isBackward, type Path, place, type Placed, type Problem, UNCAPPED } from './workflow-graph.js';
import { type Group, isGroup, OWN_STEP_HANDLER, type OwnWorkflow, type Predicate, type Status, type Template } from './workflow-schema.js';
import type { Diagnostic, Source } from './workflow-source.js';

// The classic template gives the bindings that skill steps and messages need. A name that the file
// binds replaces that one binding whole.
export function expandOwn(written: OwnWorkflow, classic: Template): Template {
  const { executors, actions } = classic.bindings;
  const bindings = {
    ...written.bindings,
    executors: { claude: executors!.claude!, builtin: executors!.builtin!, ...written.bindings?.executors },
    actions: { skill: actions!.skill!, message: actions!.message!, ...written.bindings?.actions },
  };
  return {
    ...written, facts: written.facts ?? [], bindings, flow: expandGroup(written.flow, bindings.actions),
    limits: { iterations: null, cost_usd: null, codex_tokens: null, calibrated_budget: false, ...written.limits },
  };
}

// An action that nobody has bound leaves the executor to claude, so that the refusal names the action.
function expandGroup(group: OwnWorkflow['flow'], actions: NonNullable<Template['bindings']['actions']>): Group {
  const children = group.children.map((node) => ('kind' in node ? expandGroup(node, actions)
    : { ...node, executor: node.executor ?? (Object.hasOwn(actions, node.action) ? actions[node.action]!.executor : 'claude'), findings: node.findings ?? 'comments' as const }));
  return { ...group, children };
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
export function ownFlowProblems(workflow: Template, classic: Template): Problem[] {
  const stages = new Set([...(classic.planning?.stages ?? []), ...(classic.landing?.stages ?? [])].map(({ id }) => id));
  const problems: Problem[] = (workflow.facts ?? []).length > 0 ? [{ path: ['facts'], message: 'Remove facts. A condition of this workflow reads the results of its steps.' }] : [];
  for (const { node, path } of place(workflow.flow)) {
    if (stages.has(node.id)) {
      problems.push({ path: [...path, 'id'], message: 'A stage of the factory has this name. Choose another.' });
    }
    if (isGroup(node)) {
      if (node.kind !== 'sequential' || !hasStep(node)) {
        problems.push({ path, message: 'Write a sequence with at least one skill step.' });
      }
      continue;
    }
    if (handlerIn(workflow.bindings.actions, node.action) !== OWN_STEP_HANDLER) {
      problems.push({ path: [...path, 'action'], message: 'Use the read-only skill action.', alternatives: [['bindings', 'actions', node.action, 'handler']] });
    }
    // Only a step that the settings insert can leave findings out here. Left out they mean a Fix.
    if (node.findings !== 'comments') {
      problems.push({ path: node.findings === undefined ? path : [...path, 'findings'], message: 'Use findings: comments. This workflow has no Fix step.' });
    }
  }
  return problems;
}

const ends = (status: Status): boolean => status === 'pass' || status === 'fail';
const OWN_STATUS = 'Write status: pass or status: fail. A step passes also when it has comments.';

// The conditions and the edges of a workflow of skill steps. An ID that stands twice means its first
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

// Start and Restart do not repeat these warnings, only the command that checks the file gives them.
export function ownWarnings(workflow: Template, cite: (path: Path, message: string) => Diagnostic): Diagnostic[] {
  const handled = new Set((workflow.transitions ?? []).filter(({ from }) => from.status === 'fail').map(({ from }) => from.node));
  return place(workflow.flow).flatMap(({ node, path }) => (isGroup(node) || node.enabled === false || handled.has(node.id) ? []
    : [cite(path, 'If this step still fails after the automatic tries, the job pauses for a person. Add a failure transition to send it to another step.')]));
}
