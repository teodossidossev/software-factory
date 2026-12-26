// Project review settings for the next job and the Workflow page's YAML.
// Redact patterns that could expose host paths in both views.
import type { SourcedSetting } from './config.js';
import { NOT_SHOWN, settingsFileOf, type WorkflowViewConfig, type WorkflowViewPolicyValue } from './dashboard-workflow.js';
import type { LoadedWorkflow } from './workflow.js';
import type { Template } from './workflow-schema.js';
import { reviewsOff } from './workflow-snapshot.js';

const SETTINGS = {
  claude_review: 'SF_CLAUDE_REVIEW', gate_level: 'SF_GATE_LEVEL', gate_full_paths: 'SF_GATE_FULL_PATHS', sensitive_paths: 'SF_SENSITIVE_PATHS',
} as const satisfies Record<keyof NonNullable<Template['reviews']>, SourcedSetting>;
type ReviewField = keyof typeof SETTINGS;
const FIELDS = Object.keys(SETTINGS) as ReviewField[];

// With the Codex gate off, Claude reviews every Task. Keep the source of the configured rule.
export type WorkflowViewJobReviews = Record<ReviewField, { value: string | string[]; from: WorkflowViewPolicyValue['from']; setting: string }>;

const MAY_BE_PATH = /^(?:[/~]|[A-Za-z]:)|\.\.|\\|\p{Cc}/u;
const shown = (value: string | readonly string[]): string | string[] => (typeof value === 'string' ? value : value.map((pattern) => (MAY_BE_PATH.test(pattern) ? NOT_SHOWN : pattern)));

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

export function reviewsDefinition({ reviews }: Template): Record<string, unknown> | undefined {
  return reviews === undefined ? undefined : Object.fromEntries(FIELDS.flatMap((field) => (reviews[field] === undefined ? [] : [[field, shown(reviews[field])]])));
}
