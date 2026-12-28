// Limits and transition caps for the Workflow page. Use claimLimits so the page agrees
// with the values a new job would freeze.
import type { WorkflowViewConfig, WorkflowViewFileOf, WorkflowViewFrom } from './dashboard-workflow.js';
import type { LoadedWorkflow } from './workflow.js';
import { type Cap, CAP_LIMITS, type LimitName, type Limits, limitSetting, technicalRetries } from './workflow-schema.js';
import { claimLimits, type LimitSource } from './workflow-snapshot.js';

type Budget = { tokens_per_block: number; changed_lines_per_block: number };

export type WorkflowViewLimits = {
  iterations: number | null;
  cost_usd: number | null;
  codex_tokens: number | null;
  stalled_review_rounds: number | null;
  stalled_gate_rounds: number | null;
  implementer_max_turns: number | null;
  implementer_turn_limit_continues: number | null;
  review_max_turns: number | null;
  gate_token_budget: Budget | null;
  quick_fix_max_lines: number | null;
  quick_fix_max_files: number | null;
  tool_stall_minutes: number | null;
  // Includes the default when the workflow omits it.
  technical_failure_retries: number;
};

// The setting name is present even when a file supplies the value.
export type WorkflowViewJobLimits = Record<LimitName, { value: number | Budget; from: WorkflowViewFrom; setting: string }>;

export function limitsOf(value: Limits): WorkflowViewLimits {
  return {
    iterations: value.iterations, cost_usd: value.cost_usd, codex_tokens: value.codex_tokens,
    stalled_review_rounds: value.stalled_review_rounds ?? null, stalled_gate_rounds: value.stalled_gate_rounds ?? null,
    implementer_max_turns: value.implementer_max_turns ?? null, implementer_turn_limit_continues: value.implementer_turn_limit_continues ?? null,
    review_max_turns: value.review_max_turns ?? null,
    gate_token_budget: value.gate_token_budget === undefined ? null : { tokens_per_block: value.gate_token_budget.tokens_per_block, changed_lines_per_block: value.gate_token_budget.changed_lines_per_block },
    quick_fix_max_lines: value.quick_fix_max_lines ?? null, quick_fix_max_files: value.quick_fix_max_files ?? null, tool_stall_minutes: value.tool_stall_minutes ?? null,
    technical_failure_retries: technicalRetries(value),
  };
}

const FROM: Readonly<Record<LimitSource, WorkflowViewFrom>> = { overlay: 'overlay', shared: 'shared', environment: 'setting', template: 'default', default: 'default' };

// A claim counts the workspace's own files as its overlay. fileOf tells them apart where it names them.
export const jobLimitsOf = (loaded: LoadedWorkflow, config: WorkflowViewConfig, fileOf: WorkflowViewFileOf): WorkflowViewJobLimits =>
  Object.fromEntries(claimLimits(loaded, loaded.workflow.limits, config).map(({ field, value, source }) => [
    field, { value, from: (source === 'overlay' ? fileOf(['limits', field]) : null) ?? FROM[source], setting: limitSetting(field) },
  ])) as WorkflowViewJobLimits;

// Resolve named caps against the job's stalled-round limits, as edgeCapSettings does.
export function resolvedCap(cap: Cap | null | undefined, limits: WorkflowViewJobLimits): number | null {
  if (cap === undefined || cap === null || typeof cap === 'number') {
    return cap ?? null;
  }
  const { value } = limits[CAP_LIMITS[cap.setting]];
  return typeof value === 'number' ? value : null;
}
