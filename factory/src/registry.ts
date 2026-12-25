// The workspace registry: ${SF_CONFIG_DIR:-${XDG_CONFIG_HOME:-~/.config}/software-factory}/workspaces.json.
// Strictly parsed; an invalid file is an error, a missing file an empty registry. Only sf run reads
// it in runner mode (RegistryReadMode): unknown keys in workspace entries are left out and logged.
// The checkout path is verified at use time: it must be the root of a non-bare Git work tree. A workspace is
// one checkout: the Implementer works in a worktree of it, so a separate work checkout
// (`work_checkout`) is read for compatibility and ignored. A workspace's optional `handoff` wins
// over SF_HANDOFF for its jobs; its optional `color` marks its cards on the board; its optional
// `label` is what the dashboard's cards call the workspace instead of its name; its optional
// `rules_skip` names the repository rule files not given to the agents. A workspace has an optional
// `description`, `app` (workspaces of one app share one daily) and `digest: {track, my_work}`, and
// the registry an optional top-level `digest` (the morning digest's times, weekdays only, model and
// language) and `explain` (the plain explanation of each stop: on, model and language). A workspace
// has an optional `guard` (src/guard.ts: its pushes and MR texts are checked for the names of the
// user's other workspaces; absent: false) and an optional `product` (src/rules.ts processProblem:
// the Implementer's MR text is refused as well when it tells how the change was made; set by
// editing the file; absent: false) and an optional `test_command` (src/test-command.ts: the
// factory runs it in a sandbox before a job is ready; absent: no run) with an optional `test_merged`
// (src/execution/test-step.ts: true runs it on the change merged into the target once the target
// moved since the job's base; set by editing the file; absent: false) and an optional `e2e_command`
// (src/e2e-command.ts: run as the test command, after it, one run at a time on the machine; absent:
// no e2e run) with an optional `e2e_ports` (1 to 8 distinct host ports from 1024 to 65535 the e2e
// sandbox may reach; only with e2e_command; absent: none) and an optional `notify`
// (full, brief or off: how much its notifications tell; absent: full) and an optional `auto_queue`
// (src/queue.ts addByItself: a Task whose plan is ready joins the run queue by itself; absent: false)
// and an optional `auto_planner` (New ticket on the dashboard with the owner Claude Code starts the
// ticket's planner session once its images are stored; absent: false) and an optional
// `last_review_skill` (src/last-review.ts: the absolute path of the folder of the last review's
// skill, read where the workflow gives the step last_review no skills list, which wins over it; with
// neither: no last review) and an optional `issue_import` (src/issue-import.ts: on, the issue
// key prefixes, the Jira site, the allowlist hook of the issue read and an optional points_field;
// absent or off: no import) and an optional `plan_revision` (src/plan-revision.ts: `rounds`, a whole
// number from 1 to 5, and `force_majors`, absent false: the factory revises a queued Task from its
// check's findings up to rounds times, and with force_majors starts a plan held only by majors after
// the last check; absent: no revision) and an optional `auto_land` (src/execution/auto-land.ts: sf
// serve lands the workspace's ready jobs by itself; only the workspace software-factory without
// product may set it (autoLandEligible), by editing the file or with the dashboard's Edit of the
// workspace, which saves handoff "off" with it; absent: false) and an optional `auto_land_update`
// (src/auto-update.ts: whether sf serve installs by itself what it has landed, read only while auto_land
// is on; the same workspace alone may set it, true or false, by editing the file; absent: true).
// The registry's optional top-level `worklog` sets the daily worklog (worklogSettings; absent or
// off: no runs).
import { mkdir, readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as z from 'zod/v4';
import { writeFileAtomic } from './atomic.js';
import { FactoryError } from './errors.js';
import { gitToplevel } from './git.js';
import { MAX_TEST_COMMAND_CHARS } from './test-command.js';

export const WORKSPACE_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
export const WORKSPACE_NAME_DESCRIPTION = '1-64 characters of a-z, 0-9 and "-", starting and ending with a letter or digit';
const REGISTRY_FILE = 'workspaces.json';

// The workspace's test command: 1 to MAX_TEST_COMMAND_CHARS characters, no NUL.
const testCommand = z
  .string()
  .min(1)
  .max(MAX_TEST_COMMAND_CHARS)
  .refine((value) => !value.includes('\0'), 'must be a command without NUL');

// The host ports the e2e command's sandbox reaches: 1 to MAX_E2E_PORTS distinct ports from 1024 to
// 65535 (the listener inside the sandbox has no privileges).
export const MAX_E2E_PORTS = 8;
const e2ePorts = z
  .array(z.number().int().min(1024).max(65535))
  .min(1)
  .max(MAX_E2E_PORTS)
  .refine((ports) => new Set(ports).size === ports.length, 'must be distinct ports');

const absolutePath = z
  .string()
  .min(1)
  .refine((value) => isAbsolute(value) && !value.includes('\0'), 'must be an absolute path without NUL');

// A workspace's issue import (src/issue-import.ts): on, the issue key prefixes it may read, the
// Jira site's host (the cloudId of every call) and the user's allowlist hook every call goes through.
export const ISSUE_PREFIX_PATTERN = /^[A-Z][A-Z0-9_]{0,19}$/;
export const ISSUE_SITE_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
// The refusal of a site that is not ISSUE_SITE_PATTERN (the issue import's and the worklog's).
export const JIRA_SITE_MESSAGE = 'must be the Jira site\'s host name in lower case, such as example.atlassian.net';
export const MAX_ISSUE_PREFIXES = 20;
export const MAX_POINTS_FIELD_CHARS = 200;
// A workspace's plan revision (src/plan-revision.ts): the rounds, 1 to MAX_REVISION_ROUNDS, and
// force_majors (absent: false).
export const MAX_REVISION_ROUNDS = 5;
const planRevisionSchema = z.strictObject({
  rounds: z.number().int().min(1).max(MAX_REVISION_ROUNDS),
  force_majors: z.boolean().optional(),
});

const issueImportSchema = z.strictObject({
  on: z.boolean(),
  prefixes: z.array(z.string().regex(ISSUE_PREFIX_PATTERN, 'must be an issue key prefix: A-Z, then up to 19 of A-Z, 0-9 and _')).min(1).max(MAX_ISSUE_PREFIXES),
  site: z.string().regex(ISSUE_SITE_PATTERN, JIRA_SITE_MESSAGE),
  hook: absolutePath,
  // The Jira field of a workflow workspace's estimate (src/issue-import.ts issueEstimate): a
  // customfield_<digits> ID or a field's display name; trimmed, one line of 1 to 200 characters.
  points_field: z.string().trim().min(1).max(MAX_POINTS_FIELD_CHARS).regex(/^[^\r\n]*$/, 'must be one line').optional(),
});
export type IssueImportSettings = Omit<z.infer<typeof issueImportSchema>, 'on'>;

// The hand-over settings: checkout hands a job ready for review over to the
// workspace's checkout; off leaves it in ready_for_human_review.
export const HANDOFF_MODES = ['checkout', 'off'] as const;
export type HandoffMode = (typeof HANDOFF_MODES)[number];
// The handoff_skipped code of a job that was not handed over because hand-over is off:
// a setting, not a refusal.
export const HANDOFF_OFF_CODE = 'handoff_off';

export function isHandoffMode(value: unknown): value is HandoffMode {
  return (HANDOFF_MODES as readonly unknown[]).includes(value);
}

// How much a workspace's notifications tell (src/notify.ts): full, the whole notification; brief,
// on ntfy only the title and one line with the workspace's name (and an error's code); off, none.
// Absent: full.
export const NOTIFY_MODES = ['full', 'brief', 'off'] as const;
export type NotifyMode = (typeof NOTIFY_MODES)[number];

export function isNotifyMode(value: unknown): value is NotifyMode {
  return (NOTIFY_MODES as readonly unknown[]).includes(value);
}

// The workspace colours: the board's palette, each a light and a dark token --ws-<name> in
// static/app.css. A workspace's optional `color` picks one; without it, workspaceColor hashes the name.
export const WORKSPACE_COLORS = ['blue', 'teal', 'green', 'olive', 'orange', 'red', 'purple', 'grey'] as const;
export type WorkspaceColor = (typeof WORKSPACE_COLORS)[number];

export function isWorkspaceColor(value: unknown): value is WorkspaceColor {
  return (WORKSPACE_COLORS as readonly unknown[]).includes(value);
}

// The colour of a workspace: its configured one, else the palette entry at the sum of the UTF-16
// code units of its name mod the palette's size (stable across starts and machines).
export function workspaceColor(name: string, color?: WorkspaceColor): WorkspaceColor {
  if (color !== undefined) {
    return color;
  }
  let sum = 0;
  for (let index = 0; index < name.length; index += 1) {
    sum += name.charCodeAt(index);
  }
  return WORKSPACE_COLORS[sum % WORKSPACE_COLORS.length]!;
}

// The morning digest: a workspace's description and app, at most this long.
export const MAX_DESCRIPTION_CHARS = 2000;
export const MAX_APP_CHARS = 64;
// A workspace's label: what fits a board card's first line beside a ticket key.
export const MAX_LABEL_CHARS = 24;
// "HH:MM", 00:00 to 23:59.
export const DIGEST_TIME_PATTERN = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
export const MAX_LANGUAGE_CHARS = 40;

// A workspace's digest switches: track, followed in the morning digest; my_work, my commits
// here go into the daily of its app. Absent: false.
const workspaceDigestSchema = z.strictObject({ track: z.boolean().optional(), my_work: z.boolean().optional() });

// The scheduled digest's times of day: 1 to MAX_DIGEST_TIMES distinct HH:MM, in any order
// (digestSettings sorts them).
export const MAX_DIGEST_TIMES = 4;
const clockTime = z.string().regex(DIGEST_TIME_PATTERN, 'must be HH:MM (00:00 to 23:59)');
export const digestTimesSchema = z.array(clockTime).min(1).max(MAX_DIGEST_TIMES)
  .refine((times) => new Set(times).size === times.length, 'must not hold a time twice');

// at: the single time of older files; times wins when both are there.
const digestSettingsSchema = z.strictObject({
  times: digestTimesSchema.optional(),
  at: clockTime.optional(),
  weekdays_only: z.boolean().optional(),
  model: z.string().min(1).optional(),
  language: z.string().trim().min(1).max(MAX_LANGUAGE_CHARS).optional(),
});

// The plain explanation of each stop: on, its language and model; every field optional.
const explainSettingsSchema = z.strictObject({
  on: z.boolean().optional(),
  language: z.string().trim().min(1).max(MAX_LANGUAGE_CHARS).optional(),
  model: z.string().min(1).optional(),
});

// The daily worklog (src/worklog.ts): on (absent: off), the proposal command's absolute path
// (absent: the repository's scripts/worklog/propose.sh), the daily target in minutes, and for
// Approve's writes to Jira (src/worklog-jira.ts) the Jira site's host (the cloudId of every call),
// the absolute path of the user's allowlist hook every call goes through, and the user's Jira
// accountId (jira_account_id: a non-empty string kept exactly as Jira gives it, a colon included,
// such as "712020:0f1e2d3c-4b5a-6789-abcd-ef0123456789"; Approve matches, updates and deletes only
// the worklogs whose author has it) (any of the three absent: no write).
export const WORKLOG_DAY_MINUTES = { min: 60, max: 720, default: 480 } as const;
// The refusal of an empty jira_account_id (the registry's and the settings').
export const JIRA_ACCOUNT_ID_MESSAGE = 'must be a non-empty string';
const worklogSettingsSchema = z.strictObject({
  on: z.boolean().optional(),
  command: absolutePath.optional(),
  day_minutes: z.number().int().min(WORKLOG_DAY_MINUTES.min).max(WORKLOG_DAY_MINUTES.max).optional(),
  site: z.string().regex(ISSUE_SITE_PATTERN, JIRA_SITE_MESSAGE).optional(),
  hook: absolutePath.optional(),
  jira_account_id: z.string().min(1, JIRA_ACCOUNT_ID_MESSAGE).optional(),
});

// A workspace's label: what the dashboard's cards call it instead of its name; one line, trimmed.
// The control characters are checked before the trim, so a line break or tab at either end is
// refused, not trimmed away.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;
const workspaceLabel = z.string()
  .refine((label) => !CONTROL_CHARACTER.test(label), 'must be one line without control characters')
  .trim().min(1).max(MAX_LABEL_CHARS);

const registrySchema = z.strictObject({
  workspaces: z.record(
    z.string().regex(WORKSPACE_NAME_PATTERN),
    z.strictObject({
      read_checkout: absolutePath, work_checkout: absolutePath.optional(), handoff: z.enum(HANDOFF_MODES).optional(), color: z.enum(WORKSPACE_COLORS).optional(),
      label: workspaceLabel.optional(),
      notify: z.enum(NOTIFY_MODES).optional(),
      rules_skip: z.array(z.string().min(1)).optional(),
      description: z.string().max(MAX_DESCRIPTION_CHARS).optional(),
      app: z.string().trim().min(1).max(MAX_APP_CHARS).optional(),
      digest: workspaceDigestSchema.optional(),
      guard: z.boolean().optional(),
      product: z.boolean().optional(),
      test_command: testCommand.optional(),
      test_merged: z.boolean().optional(),
      e2e_command: testCommand.optional(),
      e2e_ports: e2ePorts.optional(),
      auto_queue: z.boolean().optional(),
      auto_planner: z.boolean().optional(),
      last_review_skill: absolutePath.optional(),
      issue_import: issueImportSchema.optional(),
      plan_revision: planRevisionSchema.optional(),
      auto_land: z.boolean().optional(),
      auto_land_update: z.boolean().optional(),
      // The heap cap in MB of the Node processes of the workspace's job agents (src/runner-memory.ts).
      job_node_heap_mb: z.number().int().positive().optional(),
    }).refine((entry) => entry.e2e_ports === undefined || entry.e2e_command !== undefined, { message: 'e2e_ports needs e2e_command', path: ['e2e_ports'] }),
  ),
  digest: digestSettingsSchema.optional(),
  explain: explainSettingsSchema.optional(),
  worklog: worklogSettingsSchema.optional(),
}).superRefine((registry, context) => {
  for (const [name, entry] of Object.entries(registry.workspaces)) {
    if (entry.auto_land === true && !autoLandEligible(name, entry)) {
      context.addIssue({ code: 'custom', message: `auto_land is only for the workspace ${AUTO_LAND_WORKSPACE} without product`, path: ['workspaces', name, 'auto_land'] });
    }
    if (entry.auto_land_update !== undefined && !autoLandEligible(name, entry)) {
      context.addIssue({ code: 'custom', message: `auto_land_update is only for the workspace ${AUTO_LAND_WORKSPACE} without product`, path: ['workspaces', name, 'auto_land_update'] });
    }
  }
});

// The one workspace whose ready jobs sf serve may land by itself (auto_land), the factory's own.
export const AUTO_LAND_WORKSPACE = 'software-factory';

// Whether a workspace may set auto_land and auto_land_update: the factory's own (AUTO_LAND_WORKSPACE)
// without product. The one rule of registrySchema, the Setup's rows (src/setup-display.ts rowOf), its
// Edit (src/setup.ts editWorkspace) and resolveWorkspace.
export function autoLandEligible(name: string, entry: { product?: boolean | undefined }): boolean {
  return name === AUTO_LAND_WORKSPACE && entry.product !== true;
}

// Whether sf serve installs by itself what it has landed (src/auto-update.ts): off with auto_land_update
// false, on with true or without it; undefined: the landing workspace does not land by itself (auto_land).
export function landingUpdates(registry: Registry): 'on' | 'off' | undefined {
  const entry = Object.hasOwn(registry.workspaces, AUTO_LAND_WORKSPACE) ? registry.workspaces[AUTO_LAND_WORKSPACE] : undefined;
  return entry?.auto_land !== true ? undefined : entry.auto_land_update === false ? 'off' : 'on';
}

export type Registry = z.infer<typeof registrySchema>;
export type WorkspaceEntry = Registry['workspaces'][string];

// The morning digest's settings with their defaults.
export interface DigestSettings {
  // Sorted ascending: times[0] is the earliest.
  times: string[];
  weekdays_only: boolean;
  model: string;
  language: string;
}
export const DIGEST_DEFAULTS: DigestSettings = { times: ['08:00'], weekdays_only: true, model: 'sonnet', language: 'English' };

// The settings: times from digest.times, else [digest.at], else the default, sorted ascending.
export function digestSettings(registry: Registry): DigestSettings {
  const { times, at, weekdays_only, model, language } = registry.digest ?? {};
  return {
    times: [...(times ?? (at !== undefined ? [at] : DIGEST_DEFAULTS.times))].sort(),
    weekdays_only: weekdays_only ?? DIGEST_DEFAULTS.weekdays_only,
    model: model ?? DIGEST_DEFAULTS.model,
    language: language ?? DIGEST_DEFAULTS.language,
  };
}

// The stop explanations' settings with their defaults.
export interface ExplainSettings {
  on: boolean;
  language: string;
  model: string;
}
export const EXPLAIN_DEFAULTS: ExplainSettings = { on: true, language: 'English', model: 'sonnet' };

export function explainSettings(registry: Registry): ExplainSettings {
  return { ...EXPLAIN_DEFAULTS, ...registry.explain };
}

// The daily worklog's settings with their defaults: command_default says the command is the
// repository's scripts/worklog/propose.sh (dist/src/registry.js is three levels below the
// repository root), not one the file names.
export interface WorklogSettings {
  on: boolean;
  command: string;
  command_default: boolean;
  day_minutes: number;
  // Approve's Jira site, allowlist hook and the user's Jira accountId; null when not set.
  site: string | null;
  hook: string | null;
  jira_account_id: string | null;
}

export function defaultWorklogCommand(): string {
  return fileURLToPath(new URL('../../../scripts/worklog/propose.sh', import.meta.url));
}

export function worklogSettings(registry: Registry): WorklogSettings {
  const { on, command, day_minutes, site, hook, jira_account_id } = registry.worklog ?? {};
  return {
    on: on === true, command: command ?? defaultWorklogCommand(), command_default: command === undefined, day_minutes: day_minutes ?? WORKLOG_DAY_MINUTES.default,
    site: site ?? null, hook: hook ?? null, jira_account_id: jira_account_id ?? null,
  };
}

// A workspace's digest switches, absent ones false.
export function workspaceDigest(entry: WorkspaceEntry): { track: boolean; my_work: boolean } {
  return { track: entry.digest?.track === true, my_work: entry.digest?.my_work === true };
}

// A workspace's app: its own, else its name (one repository, one project).
export function workspaceApp(name: string, entry: WorkspaceEntry): string {
  return entry.app ?? name;
}

// A workspace's issue import when it is on: its prefixes, site, hook and points_field when set;
// undefined when the key is absent or "on" is false.
export function workspaceIssueImport(entry: WorkspaceEntry): IssueImportSettings | undefined {
  const settings = entry.issue_import;
  if (settings === undefined || !settings.on) {
    return undefined;
  }
  return { prefixes: [...settings.prefixes], site: settings.site, hook: settings.hook, ...(settings.points_field !== undefined ? { points_field: settings.points_field } : {}) };
}

// A workspace's notify setting, absent full.
export function workspaceNotify(entry: WorkspaceEntry): NotifyMode {
  return entry.notify ?? 'full';
}

// The notify setting of a workspace as the registry holds it now: read for each notification, so
// sf workspace notify applies to the next one; a workspace not registered, or a registry that
// cannot be read, is full.
export async function workspaceNotifyMode(name: string, dir = configDir()): Promise<NotifyMode> {
  try {
    const { workspaces } = await loadRegistry(dir);
    return Object.hasOwn(workspaces, name) ? workspaceNotify(workspaces[name]!) : 'full';
  } catch { // an unreadable or invalid registry: the notification goes out in full
    return 'full';
  }
}

// sf workspace notify: sets the notify setting of a registered workspace (full removes the key,
// the default); workspace_not_found when it is not registered.
export async function setWorkspaceNotify(name: string, notify: NotifyMode, dir = configDir()): Promise<void> {
  const registry = await loadRegistry(dir);
  if (!Object.hasOwn(registry.workspaces, name)) {
    throw new FactoryError('workspace_not_found', `workspace "${name}" is not registered.`);
  }
  const { notify: _old, ...rest } = registry.workspaces[name]!;
  registry.workspaces[name] = notify === 'full' ? rest : { ...rest, notify };
  await saveRegistry(registry, dir);
}

// sf workspace auto-planner: on writes "auto_planner": true, off removes the key (the default);
// workspace_not_found when it is not registered.
export async function setWorkspaceAutoPlanner(name: string, on: boolean, dir = configDir()): Promise<void> {
  const registry = await loadRegistry(dir);
  if (!Object.hasOwn(registry.workspaces, name)) {
    throw new FactoryError('workspace_not_found', `workspace "${name}" is not registered.`);
  }
  const { auto_planner: _old, ...rest } = registry.workspaces[name]!;
  registry.workspaces[name] = on ? { ...rest, auto_planner: true } : rest;
  await saveRegistry(registry, dir);
}

// What the Setup's Edit replaces; "" removes description, app and label, 'default' the handoff
// key, 'auto' the color key, and digest with both false the digest key; each field left out keeps
// the entry's own value, so an edit of some fields leaves the others as stored. work_checkout,
// rules_skip, guard, product, test_command, test_merged, e2e_command, e2e_ports, notify,
// auto_queue, auto_planner, last_review_skill, issue_import and auto_land_update (also when the edit
// removes auto_land) stay as they are.
export interface WorkspaceEdit {
  read_checkout: string;
  description?: string;
  app?: string;
  handoff?: HandoffMode | 'default';
  color?: WorkspaceColor | 'auto';
  // "" removes the label, a text sets it (through checkLabel), absent keeps it.
  label?: string;
  digest?: { track: boolean; my_work: boolean };
  // true sets auto_land, false removes it, absent keeps it; an entry that ends up with auto_land
  // saves handoff "off" (src/setup.ts editWorkspace refuses true for an entry that may not set it,
  // or with another handoff than "off").
  auto_land?: boolean;
}

// A label as sf workspace add --label and the Edit take it: trimmed, "" (also after trimming) is
// none (undefined); refused with workspace_invalid when it is not one line of at most
// MAX_LABEL_CHARS characters. A control character is refused even when it is all there is, so a
// lone line break or tab does not remove the label.
export function checkLabel(text: string): string | undefined {
  if (text.trim() === '' && !CONTROL_CHARACTER.test(text)) return undefined;
  const parsed = workspaceLabel.safeParse(text);
  if (!parsed.success) {
    throw new FactoryError('workspace_invalid', `The label must be one line of at most ${MAX_LABEL_CHARS} characters.`);
  }
  return parsed.data;
}

export function editedEntry(entry: WorkspaceEntry, edit: WorkspaceEdit): WorkspaceEntry {
  const { read_checkout: _read, description: _description, app: _app, handoff: _handoff, color: _color, label: _label, digest: _digest, auto_land: _autoLand, ...kept } = entry;
  // Each field: absent, the entry's own value; else the edit's, its "none" ("", 'default', 'auto',
  // both switches off) dropping the key.
  const description = edit.description === undefined ? entry.description : edit.description.trim() || undefined;
  const app = edit.app === undefined ? entry.app : edit.app.trim() || undefined;
  const label = typeof edit.label === 'string' ? checkLabel(edit.label) : entry.label;
  // Absent: the entry's own value (a stored false too); false: no key; true: the key.
  const autoLand = edit.auto_land === undefined ? entry.auto_land : edit.auto_land || undefined;
  const handoff = autoLand === true ? 'off' : edit.handoff === undefined ? entry.handoff : edit.handoff === 'default' ? undefined : edit.handoff;
  const color = edit.color === undefined ? entry.color : edit.color === 'auto' ? undefined : edit.color;
  const digest = edit.digest === undefined ? entry.digest
    : edit.digest.track || edit.digest.my_work ? { track: edit.digest.track, my_work: edit.digest.my_work } : undefined;
  return {
    ...kept,
    read_checkout: edit.read_checkout,
    ...(handoff !== undefined ? { handoff } : {}),
    ...(autoLand !== undefined ? { auto_land: autoLand } : {}),
    ...(color !== undefined ? { color } : {}),
    ...(label !== undefined ? { label } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(app !== undefined ? { app } : {}),
    ...(digest !== undefined ? { digest } : {}),
  };
}

// The workspace's fields as the registry would hold them: refused with workspace_invalid when
// the description or the app is too long.
export function checkWorkspaceText(description: string, app: string): void {
  if (description.trim().length > MAX_DESCRIPTION_CHARS) {
    throw new FactoryError('workspace_invalid', `The description must be at most ${MAX_DESCRIPTION_CHARS} characters.`);
  }
  if (app.trim().length > MAX_APP_CHARS) {
    throw new FactoryError('workspace_invalid', `The app must be at most ${MAX_APP_CHARS} characters.`);
  }
}

export interface Workspace {
  name: string;
  // The real path of the checkout, verified as a Git work tree root; for file operations only,
  // never returned to clients. Both names hold the same path: the Context owner reads
  // it, the Task files live in it, and every job's worktree is created from it.
  readCheckout: string;
  workCheckout: string;
  // The workspace's own hand-over setting; absent: SF_HANDOFF applies.
  handoff?: HandoffMode;
  // The repository rule files not given to the agents, as globs.
  rulesSkip?: string[];
  // "guard": true in workspaces.json; absent otherwise.
  guard?: boolean;
  // "product": true in workspaces.json (the Implementer's MR text may not tell how the change was
  // made); absent otherwise.
  product?: boolean;
  // The workspace's test_command; absent: no test run before a job is ready.
  testCommand?: string;
  // "test_merged": true in workspaces.json (MR preparation runs testCommand on the change merged
  // into the target once the target moved since the job's base); absent otherwise.
  testMerged?: boolean;
  // The workspace's e2e_command; absent: no e2e run before a job is ready.
  e2eCommand?: string;
  // The workspace's e2e_ports: the host ports its e2e sandbox reaches; absent: none.
  e2ePorts?: number[];
  // "auto_queue": true in workspaces.json; absent otherwise.
  autoQueue?: boolean;
  // "auto_planner": true in workspaces.json; absent otherwise.
  autoPlanner?: boolean;
  // The workspace's last_review_skill: the folder of the last review's skill where the workflow gives
  // its step no list (src/skills.ts's lastReviewSkills); absent and without a list: no last review.
  lastReviewSkill?: string;
  // The workspace's plan_revision: the rounds and force_majors (false when absent); absent: no revision.
  planRevision?: PlanRevisionSettings;
  // "auto_land": true in workspaces.json (only software-factory without product, registrySchema); absent otherwise.
  autoLand?: boolean;
  // The workspace's auto_land_update as set: false, sf serve does not install by itself what it has landed; absent as true.
  autoLandUpdate?: boolean;
}

export interface PlanRevisionSettings {
  rounds: number;
  forceMajors: boolean;
}

// sf serve's warning lines on the registry at its start: the workspaces whose ignored work_checkout
// differs from the checkout, then those that still name the last review's skill here.
export function registryWarnings(registry: Registry): string[] {
  const named = (which: (entry: WorkspaceEntry) => boolean): string => Object.entries(registry.workspaces).filter(([, entry]) => which(entry)).map(([name]) => name).join(', ');
  const ignored = named((entry) => entry.work_checkout !== undefined && entry.work_checkout !== entry.read_checkout);
  const skilled = named((entry) => entry.last_review_skill !== undefined);
  return [
    ...(ignored === '' ? [] : [`warning: the work_checkout of workspace(s) ${ignored} is ignored: every job works in a worktree of the checkout.`]),
    ...(skilled === '' ? [] : [`warning: the last_review_skill of workspace(s) ${skilled} will go: name the installed skill in the workflow file instead (steps.last_review.skills); a list there wins over it.`]),
  ];
}

export function configDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.SF_CONFIG_DIR) {
    return env.SF_CONFIG_DIR;
  }
  return join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'software-factory');
}

// How a registry read treats a key the schema does not know inside a workspace entry or one of its
// nested objects: strict refuses the file (registry_invalid); a runner (sf run, which may have been
// built before an update added the key) leaves such keys out and logs their qualified names in one
// line through its log. The root, the workspace names, the known keys' values and the cross-field
// rules are validated the same in both.
export type RegistryReadMode = 'strict' | { runner: (line: string) => void };

let defaultReadMode: RegistryReadMode = 'strict';

// The mode of every registry read that names none: sf run sets the runner mode for its lifetime and
// sets strict back at its end.
export function setRegistryReadMode(mode: RegistryReadMode): void {
  defaultReadMode = mode;
}

// A qualified name as one log line shows it: quoted as JSON when it holds anything beyond letters,
// digits, "_", "-" and ".", so a key with a line break stays on the line.
function shownKeyName(name: string): string {
  return /^[\w.-]+$/.test(name) ? name : JSON.stringify(name);
}

// The unknown keys of the workspace entries (and their nested objects) of a failed strict parse,
// removed from data in place; their qualified names, empty when the failure has none.
function dropUnknownEntryKeys(data: unknown, issues: readonly z.core.$ZodIssue[]): string[] {
  const names: string[] = [];
  for (const issue of issues) {
    if (issue.code !== 'unrecognized_keys' || issue.path.length < 2 || issue.path[0] !== 'workspaces') {
      continue;
    }
    let holder: unknown = data;
    for (const segment of issue.path) {
      holder = holder !== null && typeof holder === 'object' && Object.hasOwn(holder, segment) ? (holder as Record<PropertyKey, unknown>)[segment] : undefined;
    }
    if (holder === null || typeof holder !== 'object') {
      continue;
    }
    for (const key of issue.keys) {
      if (Object.hasOwn(holder, key)) {
        delete (holder as Record<string, unknown>)[key];
        names.push([...issue.path.map(String), key].join('.'));
      }
    }
  }
  return names;
}

function registryInvalid(issues: readonly z.core.$ZodIssue[]): FactoryError {
  const lines = issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`);
  return new FactoryError('registry_invalid', `${REGISTRY_FILE} is invalid: ${lines.join('; ')}.`);
}

export function parseRegistry(text: string, mode: RegistryReadMode = 'strict'): Registry {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch { // not JSON: reported as registry_invalid
    throw new FactoryError('registry_invalid', `${REGISTRY_FILE} is not valid JSON.`);
  }
  const parsed = registrySchema.safeParse(data);
  if (parsed.success) {
    return parsed.data;
  }
  if (mode === 'strict') {
    throw registryInvalid(parsed.error.issues);
  }
  // A runner: the entries' unknown keys left out, the rest parsed strictly again; logged only when
  // that parse succeeds.
  const dropped = dropUnknownEntryKeys(data, parsed.error.issues);
  if (dropped.length === 0) {
    throw registryInvalid(parsed.error.issues);
  }
  const again = registrySchema.safeParse(data);
  if (!again.success) {
    throw registryInvalid(again.error.issues);
  }
  mode.runner(`${REGISTRY_FILE}: this runner ignores settings it does not know (added after it started): ${dropped.sort().map(shownKeyName).join(', ')}`);
  return again.data;
}

export async function loadRegistry(dir = configDir(), mode: RegistryReadMode = defaultReadMode): Promise<Registry> {
  let text: string;
  try {
    text = await readFile(join(dir, REGISTRY_FILE), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { workspaces: {} };
    }
    throw new FactoryError('registry_invalid', `${REGISTRY_FILE} could not be read (${(error as NodeJS.ErrnoException).code ?? 'unknown error'}).`);
  }
  return parseRegistry(text, mode);
}

export async function saveRegistry(registry: Registry, dir = configDir()): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFileAtomic(join(dir, REGISTRY_FILE), Buffer.from(`${JSON.stringify(registrySchema.parse(registry), null, 2)}\n`));
}

// Returns the real path of a checkout that is the root of a non-bare Git work tree; the
// message names only the role, never the path.
export async function verifyCheckout(path: string, role: string): Promise<string> {
  let real: string;
  try {
    real = await realpath(path);
  } catch { // the path does not resolve: reported as workspace_invalid
    throw new FactoryError('workspace_invalid', `The ${role} does not exist.`);
  }
  if ((await gitToplevel(real)) !== real) {
    throw new FactoryError('workspace_invalid', `The ${role} is not the root of a non-bare Git work tree.`);
  }
  return real;
}

export async function resolveWorkspace(name: string, dir = configDir()): Promise<Workspace> {
  const { workspaces } = await loadRegistry(dir);
  // Own properties only: "constructor" is a valid name but must not reach Object.prototype.
  const entry = WORKSPACE_NAME_PATTERN.test(name) && Object.hasOwn(workspaces, name) ? workspaces[name] : undefined;
  if (entry === undefined) {
    throw new FactoryError('workspace_not_found', `Workspace "${name}" is not registered.`);
  }
  try {
    const checkout = await verifyCheckout(entry.read_checkout, 'checkout');
    return {
      name, readCheckout: checkout, workCheckout: checkout, ...(entry.handoff !== undefined ? { handoff: entry.handoff } : {}),
      ...(entry.rules_skip !== undefined ? { rulesSkip: entry.rules_skip } : {}),
      ...(entry.guard === true ? { guard: true } : {}),
      ...(entry.product === true ? { product: true } : {}),
      ...(entry.test_command !== undefined ? { testCommand: entry.test_command } : {}),
      ...(entry.test_merged === true ? { testMerged: true } : {}),
      ...(entry.e2e_command !== undefined ? { e2eCommand: entry.e2e_command } : {}),
      ...(entry.e2e_ports !== undefined ? { e2ePorts: [...entry.e2e_ports] } : {}),
      ...(entry.auto_queue === true ? { autoQueue: true } : {}),
      ...(entry.auto_planner === true ? { autoPlanner: true } : {}),
      ...(entry.last_review_skill !== undefined ? { lastReviewSkill: entry.last_review_skill } : {}),
      ...(entry.plan_revision !== undefined ? { planRevision: { rounds: entry.plan_revision.rounds, forceMajors: entry.plan_revision.force_majors === true } } : {}),
      ...(entry.auto_land === true && autoLandEligible(name, entry) ? { autoLand: true } : {}),
      ...(entry.auto_land_update !== undefined && autoLandEligible(name, entry) ? { autoLandUpdate: entry.auto_land_update } : {}),
    };
  } catch (error) {
    if (error instanceof FactoryError) {
      throw new FactoryError(error.code, `Workspace "${name}": ${error.message}`);
    }
    throw error;
  }
}
