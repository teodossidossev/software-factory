// Which steps a classic boundary of the workflow's dispatch ends (src/execution/workflow-dispatch-steps.ts):
// ENDS by boundary, and endsHere for the cursor's node.
import { place } from '../workflow-graph.js';
import { isGroup } from '../workflow-schema.js';
import type { EffectiveWorkflow } from '../workflow.js';
import { stepHandler } from './workflow-dispatch-adapters.js';
import type { Boundary } from './workflow-dispatch-steps.js';

// The action handlers each boundary ends (a step of them, or a parallel group of such steps).
// visual: the paired screenshots' capture ended (src/execution/workflow-visual.ts).
export const ENDS: Readonly<Record<Boundary, readonly string[]>> = {
  turn: ['implement', 'fix'], skill: ['skill'], review: ['claude_review', 'codex_gate'], prepare: ['clean', 'simplify'],
  // mr_text: the triage too, whose separate attempt a decision ends (its decision's commit republished at the MR text's gate).
  tests: ['tests', 'e2e', 'mr_text'], e2e: ['tests', 'e2e', 'mr_text'], dashboard_screenshots: ['dashboard_screenshots'], mr_text: ['tests', 'e2e', 'mr_text', 'last_review_triage'], commit: ['commit'], handover: ['handover'],
  visual: ['visual'],
};

// The step or group a node ID names, with the action handler of a step.
export function nodeOf(workflow: EffectiveWorkflow, id: string): { group: boolean; parallel: boolean; handler: string | undefined; children: string[] } | undefined {
  const node = place(workflow.flow).find((placed) => placed.node.id === id)?.node;
  if (node === undefined) {
    return undefined;
  }
  if (isGroup(node)) {
    return { group: true, parallel: node.kind === 'parallel', handler: undefined, children: node.children.map((child) => child.id) };
  }
  const actions = workflow.bindings.actions ?? {};
  return { group: false, parallel: false, handler: Object.hasOwn(actions, node.action) ? actions[node.action]!.handler : undefined, children: [] };
}

// Whether the cursor's node is one the boundary ends: a step of the boundary's handlers, or a
// parallel group of such steps.
export function endsHere(workflow: EffectiveWorkflow, stepId: string, boundary: Boundary): boolean {
  const node = nodeOf(workflow, stepId);
  const handlers = ENDS[boundary];
  if (node === undefined) {
    return false;
  }
  return node.group ? node.parallel && node.children.every((child) => handlers.includes(stepHandler(workflow, child) ?? '')) : handlers.includes(node.handler ?? '');
}
