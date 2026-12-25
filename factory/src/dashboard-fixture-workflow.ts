// The Workflow page's data in the dashboard capture's fixture (src/dashboard-fixtures.ts, which a
// capture compiles from the reviewed worktree with everything it imports).
/// <reference path="../web/types.d.ts" />
import { readFileSync } from 'node:fs';
import { loadConfig } from './config.js';
import { projectWorkflowView } from './dashboard-workflow.js';
import { PACKAGE_ROOT } from './package-root.js';
import { buildWorkflow } from './workflow.js';
import { EFFORT_LADDERS } from './workflow-agent.js';
import { SHARED_FILE } from './workflow-source.js';

// Implement's effort: what the settings file of either answer sets.
const EFFORT = 'steps.implement.effort';
const FILE = 'schema_version: 1\nextends: classic\nsteps:\n  implement:\n    effort: medium\n';

// The package's classic workflow (in a capture, the worktree's workflows/classic.yaml), as the
// Workflow page shows it for the workspace named, whose own file sets Implement's effort and who
// checks a plan, with the form's controls; or for SHARED_FILE, whose file sets that effort, which the
// first of the two registered workspaces (names) takes and the second has its own of.
export function workflowView(workspace: string, names: [string, string]): WorkflowViewPayload {
  const text = readFileSync(new URL('workflows/classic.yaml', PACKAGE_ROOT), 'utf8');
  const all = workspace === SHARED_FILE;
  const loaded = buildWorkflow('classic', text, { workspace, text: all ? FILE : `${FILE}planning:\n  task_check:\n    executor: claude\n` });
  return {
    workspaces: [...names], selection: projectWorkflowView(workspace, loaded, all ? undefined : { read_checkout: '/fixture' }, loadConfig({})), can_edit_overlay: true,
    form: {
      engine: 'workflow', models: { claude: ['claude-opus-5-5', 'claude-opus-5-6[1m]'], codex: ['gpt-5.6-codex'] }, efforts: { claude: [...EFFORT_LADDERS.claude!], codex: [...EFFORT_LADDERS.codex!] },
      ...(all ? { reach: names.map((name, index) => ({ workspace: name, reads: true, engine: 'workflow' as const, own: index === 0 ? [] : [EFFORT] })) } : {}),
    },
  };
}
