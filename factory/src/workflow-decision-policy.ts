// Validates decision bindings and action payloads.
// See ADR 0006, Decision modes, batches and the arbiter.
import type { Path, Problem } from './workflow-graph.js';
import { type DecisionBinding, ID_PATTERN, type Template } from './workflow-schema.js';

export const DECISION_CATEGORIES = ['cap_reached', 'simplify_offered', 'reviewer_dispute', 'infrastructure_error', 'last_review_comments'] as const;
export type DecisionCategory = (typeof DECISION_CATEGORIES)[number];

export const DECISION_REGISTRY_V1: Readonly<Record<DecisionCategory, readonly string[]>> = {
  cap_reached: ['stop', 'accept'],
  simplify_offered: ['skip', 'simplify'],
  reviewer_dispute: ['settle_findings', 'rerun_review'],
  infrastructure_error: ['retry', 'stop'],
  last_review_comments: ['select_comments', 'dismiss_comments'],
};

export const SETTLE_CHOICES = ['accept_risk', 'must_fix'] as const;
export type SettleChoice = (typeof SETTLE_CHOICES)[number];
export type SettleItem = { id: string; choice: SettleChoice };

export type PayloadSpec = { type: 'null' } | { type: 'array'; required_ids: string[]; choices: SettleChoice[] } | { type: 'string_array'; known_ids: string[] };
export type DecisionPayload = null | SettleItem[] | string[];

export interface Offer {
  action: string;
  handler: string;
  payload: PayloadSpec;
}

const VENDORS = ['claude', 'codex'] as const;
const OPPOSITE: Readonly<Record<(typeof VENDORS)[number], string>> = { claude: 'codex', codex: 'claude' };

export const isCategory = (value: string): value is DecisionCategory => (DECISION_CATEGORIES as readonly string[]).includes(value);

export function checkDecisionBindings(workflow: Template): Problem[] {
  const decisions = workflow.bindings.decisions ?? {};
  const problems: Problem[] = [];
  const seen = new Map<string, Path>();
  for (const [name, binding] of Object.entries(decisions)) {
    const at: Path = ['bindings', 'decisions', name];
    const category = binding.category_handler;
    if (!isCategory(category)) {
      problems.push({ path: [...at, 'category_handler'], message: 'Unknown decision category handler.' });
    } else if (seen.has(category)) {
      problems.push({ path: [...at, 'category_handler'], message: 'Each category handler is bound once.', alternatives: [seen.get(category)!] });
    } else {
      seen.set(category, [...at, 'category_handler']);
    }
    const registered = isCategory(category) ? DECISION_REGISTRY_V1[category] : undefined;
    for (const [local, handler] of Object.entries(binding.actions)) {
      if (registered !== undefined && !registered.includes(handler)) {
        problems.push({ path: [...at, 'actions', local], message: 'Not an action handler of the category.' });
      }
    }
    problems.push(...arbitrationProblems(workflow, binding, at));
  }
  return problems;
}

function arbitrationProblems(workflow: Template, binding: DecisionBinding, at: Path): Problem[] {
  const arbitration = binding.arbitration;
  if (binding.mode === 'human') {
    return arbitration === undefined ? [] : [{ path: [...at, 'arbitration'], message: 'The human mode takes no arbitration.', alternatives: [[...at, 'mode']] }];
  }
  if (arbitration === undefined) {
    return [{ path: [...at, 'arbitration'], message: 'Required field is missing.', alternatives: [[...at, 'mode']] }];
  }
  const problems: Problem[] = [];
  arbitration.actions.forEach((local, index) => {
    if (!Object.hasOwn(binding.actions, local)) {
      problems.push({ path: [...at, 'arbitration', 'actions', index], message: 'Not an action of this decision.' });
    }
  });
  const actions = workflow.bindings.actions ?? {};
  const executors = workflow.bindings.executors ?? {};
  for (const vendor of VENDORS) {
    const path: Path = [...at, 'arbitration', 'disputed_vendors', vendor];
    const name = arbitration.disputed_vendors[vendor];
    const action = Object.hasOwn(actions, name) ? actions[name]! : undefined;
    const executor = action !== undefined && Object.hasOwn(executors, action.executor) ? executors[action.executor]! : undefined;
    if (action === undefined) {
      problems.push({ path, message: 'Unknown action.' });
    } else if (executor === undefined || executor.kind !== 'agent' || executor.handler !== OPPOSITE[vendor]) {
      problems.push({ path, message: `Must name an agent action of ${OPPOSITE[vendor]}, the other vendor.`, alternatives: [['bindings', 'actions', name, 'executor']] });
    }
  }
  return problems;
}

export function decisionBinding(workflow: Template, category: DecisionCategory): { name: string; binding: DecisionBinding } | undefined {
  const entry = Object.entries(workflow.bindings.decisions ?? {}).find(([, binding]) => binding.category_handler === category);
  return entry === undefined ? undefined : { name: entry[0], binding: entry[1] };
}

// Offer actions in registry order, breaking ties by local action ID.
export function offersFor(binding: DecisionBinding, allowed: readonly string[], requiredIds: readonly string[] = []): Offer[] {
  const order = isCategory(binding.category_handler) ? DECISION_REGISTRY_V1[binding.category_handler] : [];
  return Object.entries(binding.actions)
    .filter(([, handler]) => allowed.includes(handler) && order.includes(handler))
    .sort((a, b) => order.indexOf(a[1]) - order.indexOf(b[1]) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([action, handler]) => ({ action, handler, payload: payloadSpec(handler, requiredIds) }));
}

export function payloadSpec(handler: string, requiredIds: readonly string[]): PayloadSpec {
  if (handler === 'select_comments') {
    return { type: 'string_array', known_ids: [...requiredIds] };
  }
  return handler === 'settle_findings' ? { type: 'array', required_ids: [...requiredIds], choices: [...SETTLE_CHOICES] } : { type: 'null' };
}

// Return the selection in the order of the known IDs, regardless of input order.
export function orderedSubset(known: readonly string[], ids: unknown): { ok: true; ids: string[] } | { ok: false; reason: 'empty' | 'duplicate' | 'unknown' | 'shape'; id?: string } {
  if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string')) {
    return { ok: false, reason: 'shape' };
  }
  if (ids.length === 0) {
    return { ok: false, reason: 'empty' };
  }
  const seen = new Set<string>();
  for (const id of ids as string[]) {
    if (seen.has(id)) {
      return { ok: false, reason: 'duplicate', id };
    }
    if (!known.includes(id)) {
      return { ok: false, reason: 'unknown', id };
    }
    seen.add(id);
  }
  return { ok: true, ids: known.filter((id) => seen.has(id)) };
}

const SUBSET_REASONS = {
  shape: 'This action takes a nonempty array of comment IDs.', empty: 'Choose at least one comment.', duplicate: 'Each comment is chosen once.', unknown: 'Each id must be one the request names.',
} as const;

// Normalize settlement items to required_ids order.
export function checkPayload(spec: PayloadSpec, payload: unknown): { ok: true; payload: DecisionPayload } | { ok: false; reason: string } {
  if (spec.type === 'null') {
    return payload === null ? { ok: true, payload: null } : { ok: false, reason: 'This action takes the payload null.' };
  }
  if (spec.type === 'string_array') {
    const chosen = orderedSubset(spec.known_ids, payload);
    return chosen.ok ? { ok: true, payload: chosen.ids } : { ok: false, reason: SUBSET_REASONS[chosen.reason] };
  }
  if (!Array.isArray(payload) || payload.length === 0) {
    return { ok: false, reason: 'This action takes a nonempty array of {"id","choice"} objects.' };
  }
  const choices = new Map<string, SettleChoice>();
  for (const item of payload as unknown[]) {
    if (typeof item !== 'object' || item === null || Array.isArray(item) || Object.keys(item).sort().join(',') !== 'choice,id') {
      return { ok: false, reason: 'Each item is exactly {"id","choice"}.' };
    }
    const { id, choice } = item as { id: unknown; choice: unknown };
    if (typeof id !== 'string' || !spec.required_ids.includes(id)) {
      return { ok: false, reason: 'Each id must be one the request names.' };
    }
    if (typeof choice !== 'string' || !(spec.choices as readonly string[]).includes(choice)) {
      return { ok: false, reason: `Each choice is ${spec.choices.join(' or ')}.` };
    }
    if (choices.has(id)) {
      return { ok: false, reason: 'Each id is settled once.' };
    }
    choices.set(id, choice as SettleChoice);
  }
  if (choices.size !== spec.required_ids.length) {
    return { ok: false, reason: 'Every id the request names must be settled.' };
  }
  return { ok: true, payload: spec.required_ids.map((id) => ({ id, choice: choices.get(id)! })) };
}

export const isActionId = (value: string): boolean => ID_PATTERN.test(value);
