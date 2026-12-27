// Maps workflow dispatch boundaries to the steps they can complete.
import { place } from '../workflow-graph.js';
import { isGroup, OWN_HANDLERS } from '../workflow-schema.js';
import type { EffectiveWorkflow } from '../workflow.js';
import { stepHandler } from './workflow-dispatch-adapters.js';
import type { Boundary } from './workflow-dispatch-steps.js';

export const ENDS: Readonly<Record<Boundary, readonly string[]>> = {
  turn: ['implement', 'fix'], skill: OWN_HANDLERS, review: ['claude_review', 'codex_gate'], prepare: ['clean', 'simplify'],
  // Include last review triage at the MR text boundary so Dismiss can resume Commit.
  tests: ['tests', 'e2e', 'mr_text'], e2e: ['tests', 'e2e', 'mr_text'], dashboard_screenshots: ['dashboard_screenshots'], mr_text: ['tests', 'e2e', 'mr_text', 'last_review_triage'], commit: ['commit'], handover: ['handover'],
  visual: ['visual'],
};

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

export function endsHere(workflow: EffectiveWorkflow, stepId: string, boundary: Boundary): boolean {
  const node = nodeOf(workflow, stepId);
  const handlers = ENDS[boundary];
  if (node === undefined) {
    return false;
  }
  return node.group ? node.parallel && node.children.every((child) => handlers.includes(stepHandler(workflow, child) ?? '')) : handlers.includes(node.handler ?? '');
}
