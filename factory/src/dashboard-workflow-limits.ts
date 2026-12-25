// The limits in the Workflow page's answer (src/dashboard-workflow.ts projectWorkflowView): what the
// files say (limitsOf, for the answer's limits and the YAML pane), what the next job of the workspace
// gets on each engine with who set each (jobLimitsOf), and a transition's cap as that job counts it
// (resolvedCap). On the workflow engine a job's numbers are those its claim would freeze (claimLimits
// of src/workflow-snapshot.ts, the one rule of both); the classic engine reads the settings alone.
// This file takes only types from src/dashboard-workflow.ts, which calls it.
import type { WorkflowViewConfig, WorkflowViewPolicyValue } from './dashboard-workflow.js';
import type { LoadedWorkflow } from './workflow.js';
import { type Cap, CAP_LIMITS, factoryLimit, LIMIT_NAMES, type LimitName, type Limits, limitSetting, technicalRetries } from './workflow-schema.js';
import { claimLimits, type LimitSource, type ResolvedLimit } from './workflow-snapshot.js';
import type { WorkspaceEngine } from './workspace-engine.js';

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
  // The effective number, the default where no file names one (technicalRetries).
  technical_failure_retries: number;
};

// A limit of the next job: its number (the gate's budget: its two), where it comes from, as a value of
// the plan check's policy says it (setting: the environment sets it; default: the template's number or
// the factory's), and the limit's name in the environment, whoever set it.
type JobLimits = Record<LimitName, { value: number | Budget; from: WorkflowViewPolicyValue['from']; setting: string }>;
export type WorkflowViewJobLimits = Record<WorkspaceEngine, JobLimits>;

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

const FROM: Readonly<Record<LimitSource, WorkflowViewPolicyValue['from']>> = { overlay: 'overlay', shared: 'shared', environment: 'setting', template: 'default', default: 'default' };
const byName = (limits: ReadonlyArray<Pick<ResolvedLimit, 'field' | 'value' | 'source'>>): JobLimits =>
  Object.fromEntries(limits.map(({ field, value, source }) => [field, { value, from: FROM[source], setting: limitSetting(field) }])) as JobLimits;

// The limits of the workspace's next job, both engines beside each other.
export function jobLimitsOf(loaded: LoadedWorkflow, config: WorkflowViewConfig): WorkflowViewJobLimits {
  return {
    classic: byName(LIMIT_NAMES.map((field) => ({ field, value: factoryLimit(field, config), source: config.sources?.[limitSetting(field)] === 'environment' ? 'environment' : 'default' }))),
    workflow: byName(claimLimits(loaded, loaded.workflow.limits, config)),
  };
}

// A cap's number: its own, or for one that names a setting the workflow engine's limit of the same
// number (CAP_LIMITS), which that engine's edgeCapSettings counts by
// (src/execution/workflow-dispatch-recovery.ts); null without a cap (a command edge's cap: null included).
export function resolvedCap(cap: Cap | null | undefined, { workflow }: WorkflowViewJobLimits): number | null {
  if (cap === undefined || cap === null || typeof cap === 'number') {
    return cap ?? null;
  }
  const { value } = workflow[CAP_LIMITS[cap.setting]];
  return typeof value === 'number' ? value : null;
}
