// The Workflow page's data in the dashboard capture's fixture (src/dashboard-fixtures.ts, which a
// capture compiles from the reviewed worktree with everything it imports).
/// <reference path="../web/types.d.ts" />
import { readFileSync } from 'node:fs';
import { loadConfig } from './config.js';
import { projectWorkflowView } from './dashboard-workflow.js';
import { PACKAGE_ROOT } from './package-root.js';
import { buildWorkflow } from './workflow.js';
import { EFFORT_LADDERS } from './workflow-agent.js';

// The package's classic workflow (in a capture, the worktree's workflows/classic.yaml), as the
// Workflow page shows it for the workspace named, whose own file sets Implement's effort and who
// checks a plan, with the form's controls.
export function workflowView(workspace: string): WorkflowViewPayload {
  const text = readFileSync(new URL('workflows/classic.yaml', PACKAGE_ROOT), 'utf8');
  const loaded = buildWorkflow('classic', text, { workspace, text: 'schema_version: 1\nextends: classic\nsteps:\n  implement:\n    effort: medium\nplanning:\n  task_check:\n    executor: claude\n' });
  return {
    workspaces: [workspace], selection: projectWorkflowView(workspace, loaded, { read_checkout: '/fixture' }, loadConfig({})), can_edit_overlay: true,
    form: { engine: 'workflow', models: { claude: ['claude-opus-5-5', 'claude-opus-5-6[1m]'], codex: ['gpt-5.6-codex'] }, efforts: { claude: [...EFFORT_LADDERS.claude!], codex: [...EFFORT_LADDERS.codex!] } },
  };
}
