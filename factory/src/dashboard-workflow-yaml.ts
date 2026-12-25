// The YAML in the Workflow page's answer (src/dashboard-workflow.ts projectWorkflowView): the workflow
// as the page's YAML shows it (definition), an allowlist as the rest of the answer is, and the lines of
// each step in that text (stepLines).
import { isMap, isSeq, LineCounter, parseDocument, type YAMLMap } from 'yaml';
import { budgetCopy, modelOrNull, plainOrNull, predicateCopy, sessionCopy, type WorkflowViewTransition } from './dashboard-workflow.js';
import type { WorkflowViewLimits } from './dashboard-workflow-limits.js';
import { declaredPlanner, declaredPolicy, declaredRevision } from './dashboard-workflow-planning.js';
import { reviewsDefinition } from './dashboard-workflow-reviews.js';
import { APPROVAL_STAGE, isGroup, type Node, PLAN_REVISION_STAGE, PLANNER_SESSION_STAGE, REQUEST_STAGE, type Step, TASK_CHECK_STAGE, type Template } from './workflow-schema.js';

type Definition = Record<string, unknown>;

// A step's fields in the definition's order, each only when the step declares it, copied by name.
function stepDefinition(value: Step): Definition {
  const fields: Array<[string, unknown]> = [
    ['id', value.id], ['executor', value.executor], ['action', value.action], ['model', modelOrNull(value.model)], ['effort', plainOrNull(value.effort)],
    ['when', value.when === undefined ? undefined : predicateCopy(value.when)], ['session', value.session === undefined ? undefined : sessionCopy(value.session)],
    ['escalate', value.escalate], ['skills', value.skills === undefined ? undefined : [...value.skills]], ['principles', value.principles === undefined ? undefined : [...value.principles]],
    ['timeout_ms', value.timeout_ms],
    ['budget', value.budget === undefined ? undefined : Object.fromEntries(Object.entries(budgetCopy(value.budget)).filter(([, amount]) => amount !== null))],
    ['optional', value.optional], ['enabled', value.enabled], ['floor', value.floor], ['command', value.command], ['lock', plainOrNull(value.lock)],
    ['ports', value.ports === undefined ? undefined : [...value.ports]], ['findings', value.findings],
    ['title', value.title], ['template', value.template],
  ];
  return Object.fromEntries(fields.filter(([, field]) => field !== undefined));
}

function nodeDefinition(value: Node): Definition {
  if (!isGroup(value)) {
    return stepDefinition(value);
  }
  return { id: value.id, kind: value.kind, ...(value.kind === 'parallel' ? { join: value.join } : {}), children: value.children.map(nodeDefinition) };
}

// The Definition pane's document: the limits, the settings files' reviews (reviewsDefinition), the declared budget of rule files (planning.rules_max_bytes), the plan check's declared policy, the plan
// revision's declared patch, the plan approval's declared mode, the plan source and the planner's declared skills (declaredPolicy, declaredRevision, declaredPlanner,
// as planning.task_check, planning.plan_revision, planning.approval, planning.request and planning.planner_session, when a settings file or, for skills, the template sets them), the flow (stepDefinition), the transitions, and
// the bindings as their names, kinds and handlers (no action settings, no command bodies or credentials).
export function definition(workflow: Template, edges: WorkflowViewTransition[], shownLimits: WorkflowViewLimits): Definition {
  const { executors = {}, actions = {}, commands = {} } = workflow.bindings;
  const approvalMode = workflow.planning?.stages.find((stage) => stage.id === APPROVAL_STAGE)?.mode;
  const source = workflow.planning?.stages.find((stage) => stage.id === REQUEST_STAGE)?.planning_source;
  const declared = Object.entries({
    rules_max_bytes: workflow.planning?.rules_max_bytes, [TASK_CHECK_STAGE]: declaredPolicy(workflow.planning), [PLAN_REVISION_STAGE]: declaredRevision(workflow.planning), [APPROVAL_STAGE]: approvalMode === undefined ? undefined : { mode: approvalMode },
    [REQUEST_STAGE]: source === undefined ? undefined : { planning_source: source }, [PLANNER_SESSION_STAGE]: declaredPlanner(workflow.planning),
  }).filter(([, value]) => value !== undefined);
  const reviews = reviewsDefinition(workflow);
  return {
    schema_version: workflow.schema_version,
    id: workflow.id,
    limits: Object.fromEntries(Object.entries(shownLimits).filter(([key, value]) => value !== null || key === 'iterations' || key === 'cost_usd' || key === 'codex_tokens')),
    ...(reviews === undefined ? {} : { reviews }), ...(declared.length > 0 ? { planning: Object.fromEntries(declared) } : {}),
    flow: nodeDefinition(workflow.flow),
    transitions: (workflow.transitions ?? []).map((edge, index) => ({
      id: edge.id, from: { node: edge.from.node, status: edge.from.status }, to: edge.to,
      ...(edge.when !== undefined ? { when: predicateCopy(edge.when) } : {}), ...(edge.cap !== undefined ? { cap: edges[index]!.cap } : {}),
    })),
    bindings: {
      executors: Object.fromEntries(Object.entries(executors).map(([name, entry]) => [name, { kind: entry.kind, handler: entry.handler }])),
      actions: Object.fromEntries(Object.entries(actions).map(([name, entry]) => [name, { executor: entry.executor, handler: entry.handler }])),
      commands: Object.keys(commands),
    },
  };
}

// Each step's first and last line in the YAML text, found by walking the flow of the text read back.
export function stepLines(text: string): Record<string, { start: number; end: number }> {
  const counter = new LineCounter();
  const doc = parseDocument(text, { lineCounter: counter });
  const lines: Record<string, { start: number; end: number }> = {};
  const lastLine = (start: number, end: number): number => {
    let at = end;
    while (at > start && /\s/.test(text[at - 1]!)) {
      at -= 1;
    }
    return counter.linePos(Math.max(start, at - 1)).line;
  };
  const visit = (map: YAMLMap): void => {
    const children = map.get('children');
    if (isSeq(children)) {
      for (const item of children.items) {
        if (isMap(item)) {
          visit(item);
        }
      }
      return;
    }
    const id = map.get('id');
    const range = map.range;
    if (typeof id === 'string' && range !== null && range !== undefined) {
      lines[id] = { start: counter.linePos(range[0]).line, end: lastLine(range[0], range[1]) };
    }
  };
  const flow = isMap(doc.contents) ? doc.contents.get('flow') : undefined;
  if (isMap(flow)) {
    visit(flow);
  }
  return lines;
}
