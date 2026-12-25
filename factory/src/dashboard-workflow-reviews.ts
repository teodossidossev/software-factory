// The reviews in the Workflow page's answer (src/dashboard-workflow.ts projectWorkflowView): which Tasks
// get the Claude review, when the Codex gate runs in full and which more paths make a change full or
// sensitive, as the next job of the workspace gets them with who set each (jobReviewsOf),
// and the section reviews of the YAML pane, what the files say (reviewsDefinition). A job's values are the
// files', each else its setting's (claudeReviewDecision of src/config.ts, reviewRules
// of src/execution/workflow-step-model.ts). A pattern that may be a path of the machine is NOT_SHOWN in both.
import type { SourcedSetting } from './config.js';
import { NOT_SHOWN, settingsFileOf, type WorkflowViewConfig, type WorkflowViewPolicyValue } from './dashboard-workflow.js';
import type { LoadedWorkflow } from './workflow.js';
import type { Template } from './workflow-schema.js';
import { reviewsOff } from './workflow-snapshot.js';

// The setting behind each field of a settings file's reviews, in the section's order.
const SETTINGS = {
  claude_review: 'SF_CLAUDE_REVIEW', gate_level: 'SF_GATE_LEVEL', gate_full_paths: 'SF_GATE_FULL_PATHS', sensitive_paths: 'SF_SENSITIVE_PATHS',
} as const satisfies Record<keyof NonNullable<Template['reviews']>, SourcedSetting>;
type ReviewField = keyof typeof SETTINGS;
const FIELDS = Object.keys(SETTINGS) as ReviewField[];

// A value of the next job's reviews: the word or the patterns, where it comes from as a value of the plan
// check's policy says it (setting: the environment sets it; default: nobody does), and its setting's name,
// whoever set it. claude_review is every where the job has no Codex gate: Claude then reviews it whatever
// the word says, and from and setting stay those of the word.
export type WorkflowViewJobReviews = Record<ReviewField, { value: string | string[]; from: WorkflowViewPolicyValue['from']; setting: string }>;

// A pattern that begins as a path of the machine does (/, ~, a drive), leads out of the repository or
// holds what no path pattern of a repository needs.
const MAY_BE_PATH = /^(?:[/~]|[A-Za-z]:)|\.\.|\\|\p{Cc}/u;
const shown = (value: string | readonly string[]): string | string[] => (typeof value === 'string' ? value : value.map((pattern) => (MAY_BE_PATH.test(pattern) ? NOT_SHOWN : pattern)));

// The reviews of the workspace's next job. What a Config made by hand
// leaves out counts as always (as in claudeReviewDecision), auto, an empty list and a gate that is on.
export function jobReviewsOf(loaded: LoadedWorkflow, config: WorkflowViewConfig): WorkflowViewJobReviews {
  const settings: Record<ReviewField, string | readonly string[]> = {
    claude_review: config.claudeReview ?? 'always', gate_level: config.gateLevel ?? 'auto', gate_full_paths: config.gateFullPaths ?? [], sensitive_paths: config.sensitivePaths ?? [],
  };
  const fileOf = settingsFileOf(loaded);
  const reviews = Object.fromEntries(FIELDS.map((field): [ReviewField, WorkflowViewJobReviews[ReviewField]] => {
    const stated = loaded.workflow.reviews?.[field];
    const fromSetting = config.sources?.[SETTINGS[field]] === 'environment' ? 'setting' : 'default';
    return [field, { value: shown(stated ?? settings[field]), from: stated === undefined ? fromSetting : fileOf(['reviews', field]) ?? 'default', setting: SETTINGS[field] }];
  })) as WorkflowViewJobReviews;
  const gateOff = config.gate?.on === false || reviewsOff(loaded.workflow).codex;
  return gateOff ? { ...reviews, claude_review: { ...reviews.claude_review, value: 'every' } } : reviews;
}

// The section reviews as the merged workflow has it, for the YAML pane; undefined where no file has it.
export function reviewsDefinition({ reviews }: Template): Record<string, unknown> | undefined {
  return reviews === undefined ? undefined : Object.fromEntries(FIELDS.flatMap((field) => (reviews[field] === undefined ? [] : [[field, shown(reviews[field])]])));
}
