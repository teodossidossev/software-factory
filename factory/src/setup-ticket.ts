// New ticket and Refresh of the start screen (src/setup.ts wires them): Create writes a planner
// skeleton, or, in a workspace whose plan source is jira (src/planning-source.ts), the Jira plan of
// the issue the ticket key names (src/jira-plan.ts); Refresh reads a Jira plan's issue again and
// saves the changes. Both read Jira outside every lock; Create commits under the Execution's lock,
// Refresh under the run queue's lock of the ticket, then the Execution's, then the Task write lock
// (src/task-file.ts writeTaskWithText).
import { rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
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

// What Create and Refresh need of the Setup: its settings folder, jobs and locks (exclusive, the
// Execution's; withTicket, the run queue's lock of a ticket, none without the queue), the history
// record of a write by the user, the ticket's .owner and request files in the state directory, and
// the issue read (none: a Jira Create or Refresh is issue_import_unavailable).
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

// Create's answer: the ticket's place, its base and source; auto_planner (the workspace's, as this
// create read it) for a planner ticket alone.
export interface CreatedTicket {
  workspace: string;
  ticket: string;
  path: string;
  base: string;
  planning_source: PlanningSource;
  auto_planner?: true;
}

// Refresh's answer: whether the Task changed, the sha256 of the Task as saved, and the estimate read.
export interface RefreshedPlan {
  changed: boolean;
  sha256: string;
  jira_points: JiraPoints | null;
}

// The issue read of a Jira Create or Refresh; issue_import_unavailable without one.
const importerOf = (deps: TicketDeps): IssueImporter => {
  if (deps.importer === undefined) {
    throw new FactoryError('issue_import_unavailable', 'The issue read is not available here.');
  }
  return deps.importer;
};

// The workspace again under the lock, refused (workspace_invalid) when its checkout is no longer the
// one the issue was read for.
async function sameCheckout(deps: TicketDeps, name: string, ticket: string, before: Workspace): Promise<Workspace> {
  const now = await resolveWorkspace(name, deps.configDir);
  if (now.workCheckout !== before.workCheckout) {
    throw new FactoryError('workspace_invalid', `The checkout of workspace "${name}" changed while ${ticket} was read; try again.`);
  }
  return now;
}

// New ticket: the workspace name, then the source (createSource, with the form's intent), then the
// planner skeleton or the Jira plan.
export async function createTicket(deps: TicketDeps, input: TicketInput): Promise<CreatedTicket> {
  checkNames(input.workspace);
  const source = await createSource(input.workspace, deps.configDir, input.planning_source);
  return source === 'jira' ? createJiraTicket(deps, input) : createPlannerTicket(deps, input);
}

// The Jira plan of New ticket: the key (ISSUE_KEY_PATTERN, issue_key_invalid), the ticket name, then
// the issue read afresh outside the lock with the issue_import settings workspaces.json has (the
// form's title, request and estimate are not used); the read refuses settings changed since.
// Under the Execution's lock the source, the checkout and those issue_import settings (prefixes,
// site, hook, points_field: issue_import_refused when any changed) are checked again, and the plan
// is written only while no record holds the key (refuseTakenKey, under the Task write lock:
// ticket_exists), recorded as created; the ticket's owner
// is the form's (chatgpt by default), with no request file.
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
    // A new ticket starts without images: a folder left behind by a Task file removed by hand goes.
    if (canHaveAttachments(ticket)) {
      await rm(join(workspace.workCheckout, TASK_DIR, ticket), { recursive: true, force: true });
    }
    await deps.writeOwner(name, ticket, input.owner ?? 'chatgpt');
    await rm(deps.requestPath(name, ticket), { force: true });
    return { workspace: name, ticket, path, base, planning_source: 'jira' };
  });
}

// The planner skeleton of New ticket, under the Execution's lock: the names, the source checked again
// for a planner Create (createSource: invalid_content when the workspace takes its plans from Jira
// now, whatever the form's intent was), a one-line title, the request's bounds (it may be blank),
// the Jira estimate as jiraDraftRaw allows it, then the skeleton through the Task file writer, only
// while no record holds the key (refuseTakenKey, under the Task write lock: ticket_exists), the
// user's words (an empty file for blank words) and the owner (chatgpt by default) in the state
// directory, answered with the workspace's auto_planner.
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
    const jiraRaw = await jiraDraftRaw(input.jira_points, ticket, name, dirname(deps.jobs.root));
    const path = `${TASK_DIR}/${ticket}.md`;
    const base = await defaultBranch(workspace.workCheckout);
    await writeTask(workspace, ticket, draftContent(ticket, title, base, jiraRaw), deps.jobs, {
      createOnly: true, refuseIf: () => refuseTakenKey(workspace, ticket, deps.jobs), record: deps.record(name, ticket, 'created'),
    });
    // A new ticket starts without images: a folder left behind by a Task file removed by
    // hand goes, once the skeleton is written (the writer's guard has passed).
    if (canHaveAttachments(ticket)) {
      await rm(join(workspace.workCheckout, TASK_DIR, ticket), { recursive: true, force: true });
    }
    await deps.writeOwner(name, ticket, input.owner ?? 'chatgpt');
    await writeFileAtomic(deps.requestPath(name, ticket), Buffer.from(request.trim() === '' ? '' : request.replace(/\r\n/g, '\n'), 'utf8'));
    return { workspace: name, ticket, path, base, planning_source: 'planner', ...(workspace.autoPlanner === true ? { auto_planner: true as const } : {}) };
  });
}

// Refresh of a Jira plan (sf plan refresh, the ticket page): the names; the Task as saved now, its
// sha256 the version refreshed (expectedSha256, the page's: task_changed when the file is another);
// its saved source (jira_plan_missing without one, jira_plan_conflict when its managed data is not
// intact), whatever the workspace's source is now, though its workflow must load; the issue read
// again outside every lock, on the saved source's site, with the issue_import settings workspaces.json
// has (planSettings). Under the run queue's lock of the ticket, the Execution's lock and the Task write
// lock, the checkout, those settings (issue_import_refused when any changed), the file's sha256 and
// its baseline are checked again and a live job (paused aside) refuses it, also when nothing changed;
// a change is written with a new revision, every local byte and image kept, recorded as edited.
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
  const next = refreshedJiraPlan(text, ticket, issue);
  const changed = next !== text;
  const commit = (): Promise<{ result: { sha256: string } }> => deps.exclusive(async () => {
    const workspace = await sameCheckout(deps, name, ticket, before);
    await planSettings(name, deps.configDir, { site: plan.site, settings });
    return writeTaskWithText(workspace, ticket, next, deps.jobs, { expectedSha256: sha256, refreshJira: true, ...(changed ? { record: deps.record(name, ticket, 'edited') } : {}) });
  });
  const written = await (deps.withTicket === undefined ? commit() : deps.withTicket(name, ticket, commit));
  return { changed, sha256: written.result.sha256, jira_points: issue.jira_points ?? null };
}
