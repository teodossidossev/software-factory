// Workflow predicates use three-valued logic so missing facts and results stay unknown under not.
// Only true matches. In all, false takes precedence over unknown. In any, true does.
import type { ResultFinding } from './review-results.js';
import { BLOCKING_SEVERITIES, type BlockingSeverity, type Predicate, type Status, type Step } from './workflow-schema.js';

// Undefined means unknown.
export type Truth = boolean | undefined;

// A skipped step never ran. Its status matches no status test or edge.
export const SKIPPED = 'skipped';
export type ResultStatus = Status | typeof SKIPPED;

export interface ConditionResult {
  status: ResultStatus;
  findings: readonly Pick<ResultFinding, 'severity'>[];
}

export interface Conditions {
  facts: Readonly<Record<string, boolean>>;
  results: Readonly<Record<string, ConditionResult>>;
}

export function highestBlocking(findings: readonly Pick<ResultFinding, 'severity'>[]): BlockingSeverity | undefined {
  return BLOCKING_SEVERITIES.find((severity) => findings.some((finding) => finding.severity === severity));
}

export function effectiveStatus(result: ConditionResult): ResultStatus {
  return result.status === 'findings' && highestBlocking(result.findings) === undefined ? 'pass' : result.status;
}

export const isBlocking = (result: ConditionResult): boolean => {
  const status = effectiveStatus(result);
  return status === 'findings' || status === 'fail';
};

// Ignore inherited properties such as toString in sparse workflow maps.
export const own = <K extends PropertyKey, T>(map: Readonly<Partial<Record<K, T>>>, key: K): T | undefined => (Object.hasOwn(map, key) ? map[key] : undefined);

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

export function stepEligible(step: Step, conditions: Conditions): boolean {
  return step.enabled !== false && (step.when === undefined || evaluatePredicate(step.when, conditions) === true);
}
