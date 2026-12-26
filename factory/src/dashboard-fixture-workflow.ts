// The Workflow page's data in the dashboard capture's fixture (src/dashboard-fixtures.ts, which a
// capture compiles from the reviewed worktree with everything it imports).
/// <reference path="../web/types.d.ts" />
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { loadConfig } from './config.js';
import { projectWorkflowView } from './dashboard-workflow.js';
import { PACKAGE_ROOT } from './package-root.js';
import { buildWorkflow } from './workflow.js';
import { EFFORT_LADDERS } from './workflow-agent.js';
import { workflowPlaces } from './workflow-edit.js';
import { SHARED_FILE } from './workflow-source.js';

// Implement's effort: what the settings file of either answer sets.
const EFFORT = 'steps.implement.effort';
const FILE = 'schema_version: 1\nextends: classic\nsteps:\n  implement:\n    effort: medium\n';
// What both workspaces' own files are made from: with a comment, and one that is longer than the page's text is wide.
const OWN_FILE = `# What this workspace does its own way.\n${FILE}# ${'Claude alone checks a plan here, because the plans of this workspace are small and their author reads each one again. '.repeat(2).trim()}\nplanning:\n  task_check:\n    executor: claude\n`;
// The paths that make a change full in the first workspace: more than one line of the page's details holds.
const FULL_PATHS = [
  'migrations/**', 'src/billing/**', 'src/auth/**', 'src/payments/**', 'src/api/public/**', 'config/production/**', 'deploy/kubernetes/**', 'packages/shared-contracts/src/**', 'scripts/release-*.sh', '**/*.proto',
];
const SENSITIVE_PATHS = ['src/billing/**', 'config/production/**'];
const listed = (patterns: readonly string[]): string => patterns.map((pattern) => `    - "${pattern}"\n`).join('');
// A step of the first workspace's own that reads each plan beside the plan check.
const PLAN_STEP = 'insert_after:\n  - after: task_check\n    step:\n      id: plan_security\n      executor: claude\n      action: skill\n      skills: [security-audit]\n      optional: true\n';
// The first workspace's two messages after the merge (MESSAGES), and whether each has an address (ADDRESSES).
const messageStep = (id: string, to: string, text: string): string => `  - after: merge\n    step:\n      id: ${id}\n      executor: builtin\n      action: message\n      to: ${to}\n      text: "${text}"\n`;
const MESSAGES = messageStep('tell_boss', 'SF_BOSS_SECRET', '{ticket} is merged.') + messageStep('tell_team', 'SF_TEAM_SECRET', '{ticket} is merged: {title} {link}');
const ADDRESSES = { SF_TEAM_SECRET: true, SF_BOSS_SECRET: false };
// The first workspace's own file: OWN_FILE, with who reviews its jobs and how closely, PLAN_STEP and MESSAGES.
const FIRST_FILE = `${OWN_FILE}reviews:\n  claude_review: ticket\n  gate_level: full\n  gate_full_paths:\n${listed(FULL_PATHS)}  sensitive_paths:\n${listed(SENSITIVE_PATHS)}${PLAN_STEP}${MESSAGES}`;
// The second workspace's own file: OWN_FILE with another effort for Implement, and a step after it whose
// findings stay as comments.
const SECOND_FILE = `${OWN_FILE.replace('effort: medium', 'effort: max')}insert_after:\n  - after: implement\n    step:\n      id: change_wording\n      executor: claude\n      action: skill\n      skills: [code-review]\n      findings: comments\n      optional: true\n`;

// The package's classic workflow (in a capture, the worktree's workflows/classic.yaml), as the
// Workflow page shows it for the workspace named, whose own file (text) sets Implement's effort and who
// checks a plan, or for SHARED_FILE, whose file sets that effort.
function shown(workspace: string, text: string): ReturnType<typeof projectWorkflowView> {
  const template = readFileSync(new URL('workflows/classic.yaml', PACKAGE_ROOT), 'utf8');
  return projectWorkflowView(workspace, buildWorkflow('classic', template, { workspace, text }), workspace === SHARED_FILE ? undefined : { read_checkout: '/fixture' }, loadConfig({}));
}

// The page's read, with the form's controls; for SHARED_FILE the first of the two registered
// workspaces (names) takes the effort and the second has its own of it.
export function workflowView(workspace: string, names: [string, string]): WorkflowViewPayload {
  return {
    workspaces: [...names], selection: shown(workspace, workspace === SHARED_FILE ? FILE : workspace === names[0] ? FIRST_FILE : SECOND_FILE), can_edit_overlay: true,
    ...(workspace === names[0] ? { addresses: ADDRESSES } : {}),
    form: {
      models: { claude: ['claude-opus-5-5', 'claude-opus-5-6[1m]'], codex: ['gpt-5.6-codex'] }, efforts: { claude: [...EFFORT_LADDERS.claude!], codex: [...EFFORT_LADDERS.codex!] },
      own_step: 'runs', own_step_places: ['implement'],
      ...(workspace === SHARED_FILE ? { reach: names.map((name, index) => ({ workspace: name, reads: true, own: index === 0 ? [] : [EFFORT] })) } : {}),
    },
  };
}

// The first workspace's file as the page's YAML view reads it, with its check.
export function workflowFile(workspace: string): WorkflowOverlaySource {
  return { content: FIRST_FILE, sha256: createHash('sha256').update(FIRST_FILE).digest('hex'), check: { valid: true, projection: shown(workspace, FIRST_FILE), places: workflowPlaces(FIRST_FILE) } };
}
