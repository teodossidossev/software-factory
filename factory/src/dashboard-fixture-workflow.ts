// Workflow page fixtures for dashboard captures.
/// <reference path="../web/types.d.ts" />
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parse, stringify } from 'yaml';
import { loadConfig } from './config.js';
import { at } from './dashboard-fixture-streams.js';
import { projectWorkflowFile, projectWorkflowView, refusedWorkflowFile } from './dashboard-workflow.js';
import { PACKAGE_ROOT } from './package-root.js';
import { buildWorkflow, type BuiltWorkflow } from './workflow.js';
import { EFFORT_LADDERS } from './workflow-agent.js';
import { workflowPlaces } from './workflow-edit.js';
import type { Path } from './workflow-graph.js';
import { completeOwnFlow, expandOwn } from './workflow-own.js';
import type { OwnWorkflow, Template } from './workflow-schema.js';
import { DEFAULT_BASE, diagnostic, differencesExtend, parseOwnWorkflow, SHARED_FILE, WorkflowError } from './workflow-source.js';

const EFFORT = 'steps.implement.effort';
const FILE = 'schema_version: 1\nextends: classic\nsteps:\n  implement:\n    effort: medium\n';
// Keep a long comment in the workspace YAML to exercise wrapping.
const OWN_FILE = `# What this workspace does its own way.\n${FILE}# ${'Claude alone checks a plan here, because the plans of this workspace are small and their author reads each one again. '.repeat(2).trim()}\nplanning:\n  task_check:\n    executor: claude\n`;
// Use enough paths to wrap in the workflow details. The first workspace always uses the full gate.
const FULL_PATHS = [
  'migrations/**', 'src/billing/**', 'src/auth/**', 'src/payments/**', 'src/api/public/**', 'config/production/**', 'deploy/kubernetes/**', 'packages/shared-contracts/src/**', 'scripts/release-*.sh', '**/*.proto',
];
const SENSITIVE_PATHS = ['src/billing/**', 'config/production/**'];
const listed = (patterns: readonly string[]): string => patterns.map((pattern) => `    - "${pattern}"\n`).join('');
const PLAN_STEP = 'insert_after:\n  - after: task_check\n    step:\n      id: plan_security\n      executor: codex\n      action: skill\n      skills: [security-audit]\n      optional: true\n';
const messageStep = (id: string, to: string, text: string): string => `  - after: merge\n    step:\n      id: ${id}\n      executor: builtin\n      action: message\n      to: ${to}\n      text: "${text}"\n`;
const MESSAGES = messageStep('tell_boss', 'SF_BOSS_SECRET', '{ticket} is merged.') + messageStep('tell_team', 'SF_TEAM_SECRET', '{ticket} is merged: {title} {link}');
const ADDRESSES = { SF_TEAM_SECRET: true, SF_BOSS_SECRET: false };
export const FIRST_FILE = `${OWN_FILE}reviews:\n  claude_review: ticket\n  gate_level: full\n  gate_full_paths:\n${listed(FULL_PATHS)}  sensitive_paths:\n${listed(SENSITIVE_PATHS)}${PLAN_STEP}${MESSAGES}`;
const SECOND_FILE = `${OWN_FILE.replace('effort: medium', 'effort: max')}insert_before:\n  - before: implement\n    step:\n      id: read_task\n      executor: claude\n      action: skill\n      skills: [codebase-design]\n      findings: fail\n      optional: true\ninsert_after:\n  - after: implement\n    step:\n      id: change_wording\n      executor: codex\n      action: skill\n      skills: [code-review]\n      findings: comments\n      optional: true\n`;

// In a capture, PACKAGE_ROOT points to the staged package with the worktree's workflows.
const classicText = (): string => readFileSync(new URL('workflows/classic.yaml', PACKAGE_ROOT), 'utf8');

function shown(workspace: string, text: string): ReturnType<typeof projectWorkflowView> {
  return projectWorkflowView(workspace, buildWorkflow('classic', classicText(), { workspace, text }), workspace === SHARED_FILE ? undefined : { read_checkout: '/fixture' }, loadConfig({}));
}

export const sentMessage = (ticket: string, title: string, url: string, time: string): MessageView => ({
  step: 'tell_team', status: 'sent', attempts: 1, attempted_at: time, next_at: null, reason: null, text: `${ticket} is merged: ${title} ${url}`,
});

export function messageRuns(workspace: string, like: ArchivedMrView): ArchivedMrView[] {
  const run = (ticket: string, title: string, number: number, day: string, extra: Partial<MessageView>): ArchivedMrView => {
    const url = `https://example.invalid/fixture/pull/${number}`;
    return {
      ...like, workspace, ticket, created_at: at('09:00', day), branch: `${ticket}-fixture`, text: `feat(${ticket}): ${title}\n\n## Summary\n\n${title}.\n`,
      mr: { host: 'github', number, url, state: 'merged', merged_at: at('11:00', day) },
      delivery: { ...like.delivery, auto_land: false, mode: 'manual', steps: [] }, messages: [{ ...sentMessage(ticket, title, url, at('11:01', day)), ...extra }],
    };
  };
  return [
    run('SF-22', 'Greet each visitor by name', 48, '2026-12-08', {}),
    run('SF-21', 'Keep the last greeting', 47, '2026-12-07', { status: 'failed', attempts: 3, attempted_at: at('11:21', '2026-12-07'), reason: 'The address answered 404.' }),
  ];
}

export const lastMessages = (runs: readonly ArchivedMrView[]): NonNullable<WorkflowViewPayload['last_messages']> => ({
  tell_boss: [], tell_team: runs.flatMap(({ ticket, created_at: run, messages }) => (Array.isArray(messages) ? messages : []).map(({ text: _text, ...result }) => ({ ticket, run, ...result }))),
});

// Show one workspace inheriting the shared Implement effort and one overriding it.
export function workflowView(workspace: string, names: [string, string], last: NonNullable<WorkflowViewPayload['last_messages']> = {}): WorkflowViewPayload {
  return {
    workspaces: [...names], selection: shown(workspace, workspace === SHARED_FILE ? FILE : workspace === names[0] ? FIRST_FILE : SECOND_FILE), can_edit_overlay: true,
    ...(workspace === names[0] ? { addresses: ADDRESSES, last_messages: last } : {}),
    form: {
      models: { claude: ['claude-opus-5-5', 'claude-opus-5-6[1m]'], codex: ['gpt-5.6-codex'] }, efforts: { claude: [...EFFORT_LADDERS.claude!], codex: [...EFFORT_LADDERS.codex!] },
      own_step: 'runs', own_step_places: ['implement'],
      ...(workspace === SHARED_FILE ? { reach: names.map((name, index) => ({ workspace: name, reads: true, own: index === 0 ? [] : [EFFORT] })) } : {}),
    },
  };
}

// The first workspace's own workflows. The second names a skill that is not installed, and the third
// starts from the workspace's default.
const OWN_WORKFLOWS: Readonly<Record<string, { text: string; missing?: Path }>> = {
  symphony: { text: `# A piece in three steps: an idea, your word on it, and the score.
schema_version: 1
id: symphony
flow:
  id: composing
  kind: sequential
  children:
    # One melody alone, before anything else is written.
    - id: idea
      action: skill
      skills: [invent-melody]
      effort: high
      findings: fail
    - id: like_it
      action: ask
      text: Do you like the melody?
    - id: score
      action: skill
      skills: [write-score, check-voices]
      timeout_ms: 1200000
` },
  'read-guide': { text: `# Somebody new reads the guide and says where it loses them.
schema_version: 1
id: read-guide
flow:
  id: reading
  kind: sequential
  children:
    - id: read_guide
      action: skill
      skills: [new-reader] # not installed on every machine
`, missing: ['flow', 'children', 0, 'skills', 0] },
  'quick-check': { text: `# A small change, with less thinking than usual.
schema_version: 1
extends: default
steps:
  implement:
    effort: low
` },
};

// The page of one of those workflows. The loader reads files asynchronously, so its results are built
// here: the workflow with what the file leaves out, also over the settings of the first workspace, and
// the refusal of the missing skill.
export function workflowFilePage(workspace: string, names: readonly string[], { id, description, problem }: Pick<WorkflowListRow, 'id' | 'description' | 'problem'>): WorkflowFilePayload | undefined {
  const own = Object.hasOwn(OWN_WORKFLOWS, id) ? OWN_WORKFLOWS[id]! : undefined;
  if (own === undefined) {
    return undefined;
  }
  const source = parseOwnWorkflow(workspace, id, own.text);
  const selection = (): WorkflowViewSelection => {
    if (own.missing !== undefined) {
      return refusedWorkflowFile(workspace, new WorkflowError([diagnostic({ source, path: own.missing }, 'The skill is not installed.')]), problem ?? '');
    }
    const page = (loaded: BuiltWorkflow): WorkflowViewSelection => projectWorkflowFile(workspace, loaded, { read_checkout: '/fixture' }, loadConfig({}));
    if (differencesExtend(source.value) === DEFAULT_BASE) {
      return page(buildWorkflow('classic', classicText(), { workspace, text: FIRST_FILE }, undefined, { workspace, id, text: own.text }));
    }
    const classic = parse(classicText()) as Template;
    const { workflow } = expandOwn(source.value as OwnWorkflow, classic);
    completeOwnFlow(workflow, classic);
    return page({ ...buildWorkflow(id, stringify(workflow)), own: true, complete: true, template: source.label });
  };
  const edit = { saved_sha256: createHash('sha256').update(own.text).digest('hex'), edit_problem: null };
  return { workspaces: [...names], selection: selection(), can_edit_overlay: false, id, description, file: source.label, saved_text: own.text, ...edit };
}

export function workflowFile(workspace: string): WorkflowOverlaySource {
  return { content: FIRST_FILE, sha256: createHash('sha256').update(FIRST_FILE).digest('hex'), check: { valid: true, projection: shown(workspace, FIRST_FILE), places: workflowPlaces(FIRST_FILE) } };
}
