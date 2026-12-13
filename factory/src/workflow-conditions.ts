// The conditions of a workflow (src/workflow-schema.ts's Predicate), shared by the evaluator
// (src/workflow-evaluator.ts) and the parallel groups to come: a predicate's three-valued truth over
// facts and named results, a result's blocking status, and whether a step is eligible to run.
//
// A missing fact or result is unknown, and stays unknown under not. A false operand decides all, a
// true operand decides any; otherwise an unknown operand makes the whole unknown. Only true
// matches. A findings result with neither a blocker nor a major counts as a pass, as
// review-results.ts's verdictResult judges a review; its nits and advice stay in the result. A
// skipped result (a step that never ran) matches no status: never passed, never blocking.
import type { ResultFinding } from './review-results.js';
import { BLOCKING_SEVERITIES, type BlockingSeverity, type Predicate, type Status, type Step } from './workflow-schema.js';

// true, false, or undefined when unknown.
export type Truth = boolean | undefined;

// A step that never ran (a child of a parallel group after a check of it that did not pass): it
// matches no predicate's status and no edge's, so it never counts as passed.
export const SKIPPED = 'skipped';
export type ResultStatus = Status | typeof SKIPPED;

// What a predicate reads of a result.
export interface ConditionResult {
  status: ResultStatus;
  findings: readonly Pick<ResultFinding, 'severity'>[];
}

// The inputs of the predicates, sparse: a fact or a node's result that is not there is unknown.
export interface Conditions {
  facts: Readonly<Record<string, boolean>>;
  results: Readonly<Record<string, ConditionResult>>;
}

// The worst blocking severity among the findings; undefined when there is none.
export function highestBlocking(findings: readonly Pick<ResultFinding, 'severity'>[]): BlockingSeverity | undefined {
  return BLOCKING_SEVERITIES.find((severity) => findings.some((finding) => finding.severity === severity));
}

// The status a result counts as: findings without a blocking one count as a pass.
export function effectiveStatus(result: ConditionResult): ResultStatus {
  return result.status === 'findings' && highestBlocking(result.findings) === undefined ? 'pass' : result.status;
}

// Whether a result blocks: blocking findings or a failure.
export const isBlocking = (result: ConditionResult): boolean => {
  const status = effectiveStatus(result);
  return status === 'findings' || status === 'fail';
};

// A sparse map's own entry; undefined when it has none (an inherited name such as toString
// included).
export const own = <K extends PropertyKey, T>(map: Readonly<Partial<Record<K, T>>>, key: K): T | undefined => (Object.hasOwn(map, key) ? map[key] : undefined);

// The predicate's truth over the conditions.
export function evaluatePredicate(predicate: Predicate, conditions: Conditions): Truth {
  if ('fact' in predicate) {
    const value = own(conditions.facts, predicate.fact);
    return typeof value === 'boolean' ? value === predicate.equals : undefined;
  }
  if ('result' in predicate) {
    const result = own(conditions.results, predicate.result);
    if (result === undefined) {
      return undefined;
    }
    return effectiveStatus(result) === predicate.status
      && (predicate.blocking_severity === undefined || highestBlocking(result.findings) === predicate.blocking_severity);
  }
  if ('all' in predicate) {
    const values = predicate.all.map((inner) => evaluatePredicate(inner, conditions));
    return values.includes(false) ? false : values.includes(undefined) ? undefined : true;
  }
  if ('any' in predicate) {
    const values = predicate.any.map((inner) => evaluatePredicate(inner, conditions));
    return values.includes(true) ? true : values.includes(undefined) ? undefined : false;
  }
  const inner = evaluatePredicate(predicate.not, conditions);
  return inner === undefined ? undefined : !inner;
}

// Whether a step runs: not disabled, and its when, if any, is true (false and unknown skip it).
export function stepEligible(step: Step, conditions: Conditions): boolean {
  return step.enabled !== false && (step.when === undefined || evaluatePredicate(step.when, conditions) === true);
}
