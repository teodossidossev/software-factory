// The test files (dist/test/<name>.test.js) whose jobs start on the classic engine in a workspace
// without an engine file; every other file that uses the harness starts them on the workflow engine
// (test/support/harness.ts). The classic engine is to be removed (ADR 0006): a name leaves the list
// once its file passes on the workflow engine, and none is added for a new file. In groups, each
// emptied by a change of its own: its first and last line stay, so that two changes never meet in
// neighbouring lines. Sorted within a group, one name per line.

// The workspace's test and e2e commands, and a runner killed in the middle of its work.
const CHECKS: readonly string[] = [
  'decision-records-flow',
  'e2e-flow',
  'ready-to-test',
  'test-command',
  'test-results',
  'tests-flow',
  'unreviewed-change',
  'workflow-decision-flow',
  'workflow-journal-guard',
  'workflow-journal-kill',
  'workflow-message-entry',
  'workflow-preparation-retry',
];

// Approve, the push and the merge request, the hand-over, the quick fix, the landing.
const DELIVERY: readonly string[] = [
  'approve',
  'auto-land',
  'continues',
  'dashboard-actions',
  'handoff',
  'handoff-merged',
  'handoff-recover',
  'handoff-sensitive-flow',
  'landing-messages',
  'managed-preview',
  'merge-request',
  'quick-fix-flow',
  'retry',
  'workflow-change-request',
  'workflow-landing-recovery',
];

// The runner, its turns and messages, the pause, the sandbox, the queue.
const RUNNER: readonly string[] = [
  'abort-notify',
  'dashboard-setup',
  'execution',
  'execution-sessions',
  'goals',
  'pause',
  'pause-preparation',
  'pause-restart',
  'prompt-sender-flow',
  'question-stop',
  'queue',
  'runner',
  'runner-memory',
  'sandbox-denials',
  'session-wrapper',
  'turn-limit',
  'workflow-agent-launch',
];

// The review rounds, their reviewers and their limits.
const REVIEWS: readonly string[] = [
  'check-notes',
  'escalation-fix-flow',
  'execution-guards',
  'findings-prompt',
  'gate',
  'gate-level-flow',
  'gate-limits',
  'important-flow',
  'review',
  'review-base',
  'review-delta-flow',
  'review-setting-flow',
  'review-task',
  'round-flow',
];

// The findings and their settlement, the guard, the simplification, the last review.
const SETTLEMENTS: readonly string[] = [
  'guard-flow',
  'last-review-flow',
  'ledger-flow',
  'review-results-flow',
  'rule-checks-flow',
  'simplify-flow',
  'workflow-dispute-settlement',
  'workflow-journal-answers',
];

// The starts, the workflow files and their page, the plan check, a ticket from Jira.
const SETTINGS: readonly string[] = [
  'dashboard',
  'issue-import',
  'issue-import-route',
  'planner-flow',
  'task-check',
  'task-check-codex',
  'workflow-chosen-skills',
  'workflow-overlay',
  'workflow-shared',
  'workflow-shared-page',
  'workflow-start',
  'workflow-step-model',
  'workflow-steps-off',
];

// The parts of a ticket, the usage limits, the arbiter.
const PARTS: readonly string[] = [
  'builds-on',
  'pause-limits',
  'task-check-builds-on',
  'workflow-arbiter',
  'workflow-principles',
];

// What is about both engines or the switch between them, and stays until the classic engine is gone.
const UNTIL_IT_GOES: readonly string[] = [
  'live-smoke',
  'live-smoke-budget',
  'live-smoke-gate',
  'live-smoke-halt',
  'live-smoke-sandbox',
  'smoke-session',
  'workflow-cutover',
];

// All of them, sorted (test/architecture.test.ts).
export const classicFiles: readonly string[] = [...CHECKS, ...DELIVERY, ...RUNNER, ...REVIEWS, ...SETTLEMENTS, ...SETTINGS, ...PARTS, ...UNTIL_IT_GOES].sort();
