// Create planner skeletons or Jira plans and refresh saved Jira plans.
// Read Jira before locking. Refresh takes the queue's ticket lock, if available, so
// the queue cannot start from a Task being replaced. Take the Execution and Task locks next.
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from './atomic.js';
import { canHaveAttachments } from './attachments.js';
import type { TicketOwner } from './conversation.js';
import { FactoryError } from './errors.js';
import type { ExclusiveScope } from './execution.js';
import { ISSUE_KEY_PATTERN, type JiraPoints } from './issue-import.js';
import { JIRA_PLAN_MISSING, readJiraPlan, refreshedJiraPlan, renderJiraPlan } from './jira-plan.js';
import type { JobStore } from './jobs.js';
import { createSource, type IssueImporter, planSettings, requireLoadingWorkflow } from './planning-source.js';
import { resolveWorkspace, type Workspace } from './registry.js';
import { checkNames, defaultBranch, MAX_REQUEST_BYTES, MAX_TITLE_CHARS, type TicketInput } from './setup.js';
import { refuseTakenKey } from './setup-ticket-keys.js';
import { draftContent, jiraDraftRaw, readTask, type RecordWrite, TASK_DIR, taskSha256, writeTask, writeTaskWithText } from './task-file.js';
import type { PlanningSource } from './workflow-schema.js';

export interface TicketDeps {
  configDir: string;
  jobs: JobStore;
  exclusive: <T>(work: (scope: ExclusiveScope) => Promise<T>) => Promise<T>;
  withTicket: (<T>(workspace: string, ticket: string, work: () => Promise<T>) => Promise<T>) | undefined;
  record(name: string, ticket: string, kind: 'created' | 'edited'): RecordWrite | undefined;
  writeOwner(name: string, ticket: string, owner: TicketOwner): Promise<void>;
  requestPath(name: string, ticket: string): string;
  importer: IssueImporter | undefined;
}

// auto_planner is only returned for planner tickets.
export interface CreatedTicket {
  workspace: string;
  ticket: string;
  path: string;
  base: string;
  planning_source: PlanningSource;
  auto_planner?: true;
}

export interface RefreshedPlan {
  changed: boolean;
  sha256: string;
  jira_points: JiraPoints | null;
}

const importerOf = (deps: TicketDeps): IssueImporter => {
  if (deps.importer === undefined) {
    throw new FactoryError('issue_import_unavailable', 'The issue read is not available here.');
  }
  return deps.importer;
};

// Recheck under the lock so a Jira read cannot be applied to a different checkout.
async function sameCheckout(deps: TicketDeps, name: string, ticket: string, before: Workspace): Promise<Workspace> {
  const now = await resolveWorkspace(name, deps.configDir);
  if (now.workCheckout !== before.workCheckout) {
    throw new FactoryError('workspace_invalid', `The checkout of workspace "${name}" changed while ${ticket} was read; try again.`);
  }
  return now;
}

export async function createTicket(deps: TicketDeps, input: TicketInput): Promise<CreatedTicket> {
  checkNames(input.workspace);
  const source = await createSource(input.workspace, deps.configDir, input.planning_source);
  return source === 'jira' ? createJiraTicket(deps, input) : createPlannerTicket(deps, input);
}

// Read the issue with the workspace's import settings before locking. Recheck the
// source, checkout and import settings before using that snapshot.
// Jira supplies the title, request and estimate regardless of what the form submits.
async function createJiraTicket(deps: TicketDeps, input: TicketInput): Promise<CreatedTicket> {
  const { workspace: name, ticket } = input;
  if (!ISSUE_KEY_PATTERN.test(ticket)) {
    throw new FactoryError('issue_key_invalid', `"${ticket}" is not an issue key such as ABC-123.`);
  }
  checkNames(name, ticket);
  const importer = importerOf(deps);
  const before = await resolveWorkspace(name, deps.configDir);
  const settings = await planSettings(name, deps.configDir);
  const issue = await importer.plan(name, ticket, { settings });
  return deps.exclusive(async () => {
    await createSource(name, deps.configDir, 'jira');
    const workspace = await sameCheckout(deps, name, ticket, before);
    await planSettings(name, deps.configDir, { settings });
    const base = await defaultBranch(workspace.workCheckout);
    const path = `${TASK_DIR}/${ticket}.md`;
    await writeTask(workspace, ticket, renderJiraPlan(ticket, settings.site, base, issue), deps.jobs, {
      createOnly: true, refreshJira: true, refuseIf: () => refuseTakenKey(workspace, ticket, deps.jobs), record: deps.record(name, ticket, 'created'),
    });
    // After the Task write succeeds, remove any images left by a manually deleted Task.
    if (canHaveAttachments(ticket)) {
      await rm(join(workspace.workCheckout, TASK_DIR, ticket), { recursive: true, force: true });
    }
    await deps.writeOwner(name, ticket, input.owner ?? 'chatgpt');
    await rm(deps.requestPath(name, ticket), { force: true });
    return { workspace: name, ticket, path, base, planning_source: 'jira' };
  });
}

// Recheck the planning source under the lock in case it changed after Create began.
async function createPlannerTicket(deps: TicketDeps, input: TicketInput): Promise<CreatedTicket> {
  return deps.exclusive(async () => {
    const { workspace: name, ticket } = input;
    checkNames(name, ticket);
    await createSource(name, deps.configDir, 'planner');
    const title = input.title.trim();
    if (title === '' || /[\r\n\0]/.test(title) || title.length > MAX_TITLE_CHARS) {
      throw new FactoryError('invalid_content', `The title must be one line of 1 to ${MAX_TITLE_CHARS} characters.`);
    }
    const request = input.request;
    if (request.includes('\0') || /\p{Surrogate}/u.test(request) || Buffer.byteLength(request, 'utf8') > MAX_REQUEST_BYTES) {
      throw new FactoryError('invalid_content', `The request must be at most ${MAX_REQUEST_BYTES} UTF-8 bytes and contain no NUL or unpaired surrogate.`);
    }
    const workspace = await resolveWorkspace(name, deps.configDir);
    const jiraRaw = jiraDraftRaw(input.jira_points, ticket);
    const path = `${TASK_DIR}/${ticket}.md`;
    const base = await defaultBranch(workspace.workCheckout);
    await writeTask(workspace, ticket, draftContent(ticket, title, base, jiraRaw), deps.jobs, {
      createOnly: true, refuseIf: () => refuseTakenKey(workspace, ticket, deps.jobs), record: deps.record(name, ticket, 'created'),
    });
    // After the Task write succeeds, remove any images left by a manually deleted Task.
    if (canHaveAttachments(ticket)) {
      await rm(join(workspace.workCheckout, TASK_DIR, ticket), { recursive: true, force: true });
    }
    await deps.writeOwner(name, ticket, input.owner ?? 'chatgpt');
    await writeFileAtomic(deps.requestPath(name, ticket), Buffer.from(request.trim() === '' ? '' : request.replace(/\r\n/g, '\n'), 'utf8'));
    return { workspace: name, ticket, path, base, planning_source: 'planner', ...(workspace.autoPlanner === true ? { auto_planner: true as const } : {}) };
  });
}

// Use the saved Jira site even if the workspace's planning source changes.
// The workflow must load. Recheck the checkout, Jira settings and Task version before writing.
// The writer checks for a nonterminal, unpaused job even on a no-op.
export async function refreshPlan(deps: TicketDeps, name: string, ticket: string, expectedSha256?: string): Promise<RefreshedPlan> {
  checkNames(name, ticket);
  const before = await resolveWorkspace(name, deps.configDir);
  const text = await readTask(before, ticket);
  const sha256 = taskSha256(text);
  if (expectedSha256 !== undefined && expectedSha256 !== sha256) {
    throw new FactoryError('task_changed', `${TASK_DIR}/${ticket}.md changed since this version was read; reload it before saving.`);
  }
  const plan = readJiraPlan(text, ticket);
  if (plan === undefined) {
    throw new FactoryError('jira_plan_missing', JIRA_PLAN_MISSING);
  }
  await requireLoadingWorkflow(name, deps.configDir);
  const importer = importerOf(deps);
  const settings = await planSettings(name, deps.configDir, { site: plan.site });
  const issue = await importer.plan(name, ticket, { site: plan.site, settings });
  // Refresh replaces the Jira-managed content and keeps local plan notes and attachments.
  const next = refreshedJiraPlan(text, ticket, issue);
  const changed = next !== text;
  const commit = (): Promise<{ result: { sha256: string } }> => deps.exclusive(async () => {
    const workspace = await sameCheckout(deps, name, ticket, before);
    await planSettings(name, deps.configDir, { site: plan.site, settings });
    return writeTaskWithText(workspace, ticket, next, deps.jobs, { expectedSha256: sha256, refreshJira: true, ...(changed ? { record: deps.record(name, ticket, 'edited') } : {}) });
  });
  const written = await (deps.withTicket === undefined ? commit() : deps.withTicket(name, ticket, commit));
  return { changed, sha256: written.result.sha256, jira_points: issue.jira_points };
}
