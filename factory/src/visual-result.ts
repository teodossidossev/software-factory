// The paired screenshots' unified result (ADR 0006, "Paired screenshots"): the visual
// branch of src/review-results.ts's parseResult and the names of its evidence. One attempt of the
// workflow's optional visual step captures the pinned target (base) and the reviewed change under
// matching conditions; its result is visual-<iteration>.result-<attempt>.json in the job's folder,
// its PNGs evidence/visual/<attempt>/<role>-<index>.png (src/result-evidence.ts recordVisualResult),
// the attempt the checkpoint's own (src/execution/workflow-visual.ts). The result carries no
// findings, earns no quality-floor credit and stays out of the MR text: its status is pass for a
// complete capture (all equal, or with differences the user confirms on the job page) and
// needs_human with one of the fixed reasons otherwise; its visual field holds what was compared
// and each case, every PNG named by exactly one case's role.
import type { ResultEvidence, ResultOmission, ResultStatus } from './review-results.js';

// The step, its producer and the stem of its result files in the job's folder.
export const VISUAL_STEP = 'visual';

// The roles of a case's PNGs: the target's, the change's, their difference and a failure's own.
export const VISUAL_ROLES = ['base', 'change', 'diff', 'failure'] as const;
export type VisualRole = (typeof VISUAL_ROLES)[number];
// How a case ended: the two sides match, differ, or the case failed.
export const VISUAL_CASE_STATUSES = ['equal', 'different', 'failed'] as const;
export type VisualCaseStatus = (typeof VISUAL_CASE_STATUSES)[number];
// The side a failed case failed on.
export const VISUAL_SIDES = ['base', 'change', 'both'] as const;
export type VisualSide = (typeof VISUAL_SIDES)[number];
// Why a case failed: the wrapper's own reasons, then the factory's (a PNG that is not one, or that
// breaks a limit: artifact_invalid; sides or a diff of other dimensions: dimension_mismatch).
export const VISUAL_WRAPPER_FAILURES = ['setup_failed', 'capture_failed', 'timeout'] as const;
export const VISUAL_FAILURES = [...VISUAL_WRAPPER_FAILURES, 'artifact_invalid', 'dimension_mismatch'] as const;
export type VisualFailure = (typeof VISUAL_FAILURES)[number];

// The fixed reasons of a visual result that is not a pass (needs_human).
export const VISUAL_REASONS = {
  inputs: 'Visual inputs are unavailable.',
  unavailable: 'Visual capture is unavailable.',
  timedOut: 'Visual capture timed out.',
  incomplete: 'Visual capture is incomplete.',
  unsaved: 'Visual evidence could not be saved.',
} as const;
export type VisualReason = (typeof VISUAL_REASONS)[keyof typeof VISUAL_REASONS];

// One case as the result keeps it: its 1-based index, its id and label (redacted, or withheld), how
// it ended, a failed case's side and reason (null otherwise) and its PNGs by role, each the
// job-relative path of a file the result lists as evidence.
export interface VisualCase {
  index: number;
  id: string;
  label: string;
  status: VisualCaseStatus;
  side: VisualSide | null;
  reason: VisualFailure | null;
  files: Partial<Record<VisualRole, string>>;
}

// What a visual result compared: the pinned target commit and the reviewed change's tree (null when
// they could not be resolved), the wrapper's profile digest (null without a readable report) and its
// cases (null when none were captured).
export interface VisualFacts {
  target_commit: string | null;
  change_tree: string | null;
  profile_sha256: string | null;
  cases: VisualCase[] | null;
}

// The roles each case status keeps: equal its pair, different its pair and their diff, failed at
// most its failure PNG.
export const CASE_ROLES: Readonly<Record<VisualCaseStatus, readonly VisualRole[]>> = { equal: ['base', 'change'], different: ['base', 'change', 'diff'], failed: ['failure'] };

// The folder of an attempt's PNGs, relative to the job's folder, and the name of a role's PNG.
export const visualFolder = (attempt: string): string => `evidence/${VISUAL_STEP}/${attempt}/`;
export const visualEvidence = (role: VisualRole, index: number): string => `${role}-${index}.png`;
const VISUAL_EVIDENCE = /^(base|change|diff|failure)-([1-9][0-9]*)\.png$/u;

// A case id the result keeps as it is: an ASCII slug (letters, digits, - and _, a letter or digit
// at each end); any other becomes withheld-<index>.
export const VISUAL_ID = /^[A-Za-z0-9](?:[A-Za-z0-9_-]*[A-Za-z0-9])?$/u;
const SHA256_HEX = /^[0-9a-f]{64}$/u;
const GIT_OBJECT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

// Whether a file of a visual attempt's folder may be evidence of kind: a screenshot under one of the
// role names, nothing else.
export const visualEvidenceNamed = (kind: unknown, name: string): boolean => kind === 'screenshot' && VISUAL_EVIDENCE.test(name);

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const exactKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean => Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const nullableMatch = (value: unknown, pattern: RegExp): boolean => value === null || (typeof value === 'string' && pattern.test(value));

// One case read back at its position (index - 1), its PNGs those of its status' roles, each at its
// canonical path in the attempt's folder; undefined otherwise.
function readCase(value: unknown, position: number, attempt: string): VisualCase | undefined {
  if (!isObject(value) || !exactKeys(value, ['index', 'id', 'label', 'status', 'side', 'reason', 'files']) || value.index !== position + 1 || typeof value.id !== 'string'
    || !VISUAL_ID.test(value.id) || typeof value.label !== 'string' || !(VISUAL_CASE_STATUSES as readonly unknown[]).includes(value.status) || !isObject(value.files)) {
    return undefined;
  }
  const status = value.status as VisualCaseStatus;
  const failed = status === 'failed';
  if (failed ? !(VISUAL_SIDES as readonly unknown[]).includes(value.side) || !(VISUAL_FAILURES as readonly unknown[]).includes(value.reason) : value.side !== null || value.reason !== null) {
    return undefined;
  }
  const roles = Object.keys(value.files);
  const required = failed ? [] : CASE_ROLES[status];
  if (roles.some((role) => !CASE_ROLES[status].includes(role as VisualRole)) || required.some((role) => !roles.includes(role))) {
    return undefined;
  }
  const files: Partial<Record<VisualRole, string>> = {};
  for (const role of roles as VisualRole[]) {
    const path = value.files[role];
    if (path !== `${visualFolder(attempt)}${visualEvidence(role, position + 1)}`) {
      return undefined;
    }
    files[role] = path;
  }
  return { index: position + 1, id: value.id, label: value.label, status, side: failed ? (value.side as VisualSide) : null, reason: failed ? (value.reason as VisualFailure) : null, files };
}

// The visual field of a visual result as read back (parseResult's visual branch): exactly its four
// fields, a Git commit and tree or null, a lowercase SHA-256 or null, and its cases or null: 1 to
// any number, each at its 1-based index, ids unique; every evidence entry a screenshot the visual
// step made, noted by its role, named by exactly one case's role, and every case's file listed once.
// A pass has cases, none failed, and no reason; needs_human a reason; any other status, findings, a
// classic reason or a reuse is not a visual result. Undefined for anything else.
export function readVisual(value: unknown, result: { attempt: string; status: ResultStatus; reason: string | null; classic_reason: string | null; reused_from: number | null; findings: readonly unknown[]; evidence: readonly ResultEvidence[]; omissions: readonly ResultOmission[] }): VisualFacts | undefined {
  if (!isObject(value) || !exactKeys(value, ['target_commit', 'change_tree', 'profile_sha256', 'cases']) || !nullableMatch(value.target_commit, GIT_OBJECT) || !nullableMatch(value.change_tree, GIT_OBJECT)
    || !nullableMatch(value.profile_sha256, SHA256_HEX) || !(value.cases === null || (Array.isArray(value.cases) && value.cases.length > 0))) {
    return undefined;
  }
  if (result.findings.length > 0 || result.classic_reason !== null || result.reused_from !== null || !(result.status === 'pass' || result.status === 'needs_human')) {
    return undefined;
  }
  const cases = value.cases === null ? null : (value.cases as unknown[]).map((entry, position) => readCase(entry, position, result.attempt));
  if (cases !== null && (cases.some((entry) => entry === undefined) || new Set(cases.map((entry) => entry!.id)).size !== cases.length)) {
    return undefined;
  }
  const kept = (cases ?? []) as VisualCase[];
  if (result.status === 'pass' ? result.reason !== null || cases === null || kept.some((entry) => entry.status === 'failed') : result.reason === null) {
    return undefined;
  }
  const named = new Map(kept.flatMap((entry) => (Object.entries(entry.files) as Array<[VisualRole, string]>).map(([role, path]) => [path, role] as const)));
  const listed = result.evidence.map((entry) => entry.path);
  if (new Set(listed).size !== listed.length || listed.length !== named.size || result.evidence.some((entry) => entry.kind !== 'screenshot' || entry.producer !== VISUAL_STEP || named.get(entry.path) !== entry.note)) {
    return undefined;
  }
  return {
    target_commit: value.target_commit as string | null, change_tree: value.change_tree as string | null, profile_sha256: value.profile_sha256 as string | null,
    cases: cases === null ? null : kept.map((entry) => ({ ...entry, files: { ...entry.files } })),
  };
}

// Whether a visual result has a case whose sides differ (what the user confirms before automatic
// landing; failed cases beside it do not matter).
export const hasDifferences = (visual: VisualFacts | undefined): boolean => (visual?.cases ?? []).some((entry) => entry.status === 'different');
