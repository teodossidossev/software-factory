// Workspace settings in workspaces.json under configDir(). Missing files mean an empty registry.
// Resolve both checkout fields from read_checkout. Keep work_checkout for sandbox path exclusions.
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

const testCommand = z
  .string()
  .min(1)
  .max(MAX_TEST_COMMAND_CHARS)
  .refine((value) => !value.includes('\0'), 'must be a command without NUL');

// Sandbox listeners are unprivileged, so e2e ports start at 1024.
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

export const ISSUE_PREFIX_PATTERN = /^[A-Z][A-Z0-9_]{0,19}$/;
export const ISSUE_SITE_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
export const JIRA_SITE_MESSAGE = 'must be the Jira site\'s host name in lower case, such as example.atlassian.net';
export const MAX_ISSUE_PREFIXES = 20;
export const MAX_POINTS_FIELD_CHARS = 200;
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
  // The estimate field can be a customfield_<digits> ID or a display name.
  points_field: z.string().trim().min(1).max(MAX_POINTS_FIELD_CHARS).regex(/^[^\r\n]*$/, 'must be one line').optional(),
});
export type IssueImportSettings = Omit<z.infer<typeof issueImportSchema>, 'on'>;

// Off leaves the job in ready_for_human_review.
export const HANDOFF_MODES = ['checkout', 'off'] as const;
export type HandoffMode = (typeof HANDOFF_MODES)[number];
// This handoff_skipped code marks hand-over disabled by settings or workflow.
export const HANDOFF_OFF_CODE = 'handoff_off';

export function isHandoffMode(value: unknown): value is HandoffMode {
  return (HANDOFF_MODES as readonly unknown[]).includes(value);
}

// Brief changes the ntfy body only. The default is full.
export const NOTIFY_MODES = ['full', 'brief', 'off'] as const;
export type NotifyMode = (typeof NOTIFY_MODES)[number];

export function isNotifyMode(value: unknown): value is NotifyMode {
  return (NOTIFY_MODES as readonly unknown[]).includes(value);
}

// Keep the palette in sync with the light and dark --ws-<name> tokens in static/app.css.
export const WORKSPACE_COLORS = ['blue', 'teal', 'green', 'olive', 'orange', 'red', 'purple', 'grey'] as const;
export type WorkspaceColor = (typeof WORKSPACE_COLORS)[number];

export function isWorkspaceColor(value: unknown): value is WorkspaceColor {
  return (WORKSPACE_COLORS as readonly unknown[]).includes(value);
}

// Keep fallback colours stable across starts and machines.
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

export const MAX_DESCRIPTION_CHARS = 2000;
export const MAX_APP_CHARS = 64;
// Leave room for the ticket key on a board card.
export const MAX_LABEL_CHARS = 24;
export const DIGEST_TIME_PATTERN = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
export const MAX_LANGUAGE_CHARS = 40;

// track includes the workspace in the morning digest. my_work includes your commits in the daily.
const workspaceDigestSchema = z.strictObject({ track: z.boolean().optional(), my_work: z.boolean().optional() });

export const MAX_DIGEST_TIMES = 4;
const clockTime = z.string().regex(DIGEST_TIME_PATTERN, 'must be HH:MM (00:00 to 23:59)');
export const digestTimesSchema = z.array(clockTime).min(1).max(MAX_DIGEST_TIMES)
  .refine((times) => new Set(times).size === times.length, 'must not hold a time twice');

// The single time at is a fallback when times is absent.
const digestSettingsSchema = z.strictObject({
  times: digestTimesSchema.optional(),
  at: clockTime.optional(),
  weekdays_only: z.boolean().optional(),
  model: z.string().min(1).optional(),
  language: z.string().trim().min(1).max(MAX_LANGUAGE_CHARS).optional(),
});

const explainSettingsSchema = z.strictObject({
  on: z.boolean().optional(),
  language: z.string().trim().min(1).max(MAX_LANGUAGE_CHARS).optional(),
  model: z.string().min(1).optional(),
});

// Approve requires site, hook and jira_account_id for Jira writes. Preserve the account ID
// exactly because it is matched against the worklog author.
export const WORKLOG_DAY_MINUTES = { min: 60, max: 720, default: 480 } as const;
export const JIRA_ACCOUNT_ID_MESSAGE = 'must be a non-empty string';
const worklogSettingsSchema = z.strictObject({
  on: z.boolean().optional(),
  command: absolutePath.optional(),
  day_minutes: z.number().int().min(WORKLOG_DAY_MINUTES.min).max(WORKLOG_DAY_MINUTES.max).optional(),
  site: z.string().regex(ISSUE_SITE_PATTERN, JIRA_SITE_MESSAGE).optional(),
  hook: absolutePath.optional(),
  jira_account_id: z.string().min(1, JIRA_ACCOUNT_ID_MESSAGE).optional(),
});

// Check controls before trimming so a stray newline or tab cannot disappear.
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

export const AUTO_LAND_WORKSPACE = 'software-factory';

export function autoLandEligible(name: string, entry: { product?: boolean | undefined }): boolean {
  return name === AUTO_LAND_WORKSPACE && entry.product !== true;
}

// Undefined means automatic landing is off, so there is nothing to install automatically.
export function landingUpdates(registry: Registry): 'on' | 'off' | undefined {
  const entry = Object.hasOwn(registry.workspaces, AUTO_LAND_WORKSPACE) ? registry.workspaces[AUTO_LAND_WORKSPACE] : undefined;
  return entry?.auto_land !== true ? undefined : entry.auto_land_update === false ? 'off' : 'on';
}

export type Registry = z.infer<typeof registrySchema>;
export type WorkspaceEntry = Registry['workspaces'][string];

export interface DigestSettings {
  // Earliest first.
  times: string[];
  weekdays_only: boolean;
  model: string;
  language: string;
}
export const DIGEST_DEFAULTS: DigestSettings = { times: ['08:00'], weekdays_only: true, model: 'sonnet', language: 'English' };

export function digestSettings(registry: Registry): DigestSettings {
  const { times, at, weekdays_only, model, language } = registry.digest ?? {};
  return {
    times: [...(times ?? (at !== undefined ? [at] : DIGEST_DEFAULTS.times))].sort(),
    weekdays_only: weekdays_only ?? DIGEST_DEFAULTS.weekdays_only,
    model: model ?? DIGEST_DEFAULTS.model,
    language: language ?? DIGEST_DEFAULTS.language,
  };
}

export interface ExplainSettings {
  on: boolean;
  language: string;
  model: string;
}
export const EXPLAIN_DEFAULTS: ExplainSettings = { on: true, language: 'English', model: 'sonnet' };

export function explainSettings(registry: Registry): ExplainSettings {
  return { ...EXPLAIN_DEFAULTS, ...registry.explain };
}

export interface WorklogSettings {
  on: boolean;
  command: string;
  command_default: boolean;
  day_minutes: number;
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

export function workspaceDigest(entry: WorkspaceEntry): { track: boolean; my_work: boolean } {
  return { track: entry.digest?.track === true, my_work: entry.digest?.my_work === true };
}

export function workspaceApp(name: string, entry: WorkspaceEntry): string {
  return entry.app ?? name;
}

export function workspaceIssueImport(entry: WorkspaceEntry): IssueImportSettings | undefined {
  const settings = entry.issue_import;
  if (settings === undefined || !settings.on) {
    return undefined;
  }
  return { prefixes: [...settings.prefixes], site: settings.site, hook: settings.hook, ...(settings.points_field !== undefined ? { points_field: settings.points_field } : {}) };
}

export function workspaceNotify(entry: WorkspaceEntry): NotifyMode {
  return entry.notify ?? 'full';
}

// Read on each notification so a setting change takes effect on the next send.
export async function workspaceNotifyMode(name: string, dir = configDir()): Promise<NotifyMode> {
  try {
    const { workspaces } = await loadRegistry(dir);
    return Object.hasOwn(workspaces, name) ? workspaceNotify(workspaces[name]!) : 'full';
  } catch { // The registry could not be read. Use full notifications.
    return 'full';
  }
}

export async function setWorkspaceNotify(name: string, notify: NotifyMode, dir = configDir()): Promise<void> {
  const registry = await loadRegistry(dir);
  if (!Object.hasOwn(registry.workspaces, name)) {
    throw new FactoryError('workspace_not_found', `workspace "${name}" is not registered.`);
  }
  const { notify: _old, ...rest } = registry.workspaces[name]!;
  registry.workspaces[name] = notify === 'full' ? rest : { ...rest, notify };
  await saveRegistry(registry, dir);
}

export async function setWorkspaceAutoPlanner(name: string, on: boolean, dir = configDir()): Promise<void> {
  const registry = await loadRegistry(dir);
  if (!Object.hasOwn(registry.workspaces, name)) {
    throw new FactoryError('workspace_not_found', `workspace "${name}" is not registered.`);
  }
  const { auto_planner: _old, ...rest } = registry.workspaces[name]!;
  registry.workspaces[name] = on ? { ...rest, auto_planner: true } : rest;
  await saveRegistry(registry, dir);
}

// Omitted fields keep their saved values. Empty text, default handoff, auto colour and a digest
// with both switches off clear those settings.
export interface WorkspaceEdit {
  read_checkout: string;
  description?: string;
  app?: string;
  handoff?: HandoffMode | 'default';
  color?: WorkspaceColor | 'auto';
  label?: string;
  digest?: { track: boolean; my_work: boolean };
  // False clears the key. Automatic landing forces handoff off.
  auto_land?: boolean;
}

// Blank text clears the label, but a control character always makes it invalid.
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
  const description = edit.description === undefined ? entry.description : edit.description.trim() || undefined;
  const app = edit.app === undefined ? entry.app : edit.app.trim() || undefined;
  const label = typeof edit.label === 'string' ? checkLabel(edit.label) : entry.label;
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
  // Both fields hold the same verified Git worktree root. Keep it out of client responses.
  readCheckout: string;
  workCheckout: string;
  // The settings folder that resolveWorkspace read. The key of a plan check reads the workflow's files
  // there, and gets no line of them without it. Keep it out of client responses.
  configRoot?: string;
  // SF_HANDOFF applies when absent.
  handoff?: HandoffMode;
  // Globs of rule files to omit.
  rulesSkip?: string[];
  guard?: boolean;
  // In a product workspace, MR text cannot describe how the change was made.
  product?: boolean;
  testCommand?: string;
  // Test the change merged into the target if the target moved and the merge succeeds.
  testMerged?: boolean;
  e2eCommand?: string;
  // Host ports reachable from the sandbox.
  e2ePorts?: number[];
  autoQueue?: boolean;
  autoPlanner?: boolean;
  // Fallback when the workflow gives no skills list.
  lastReviewSkill?: string;
  planRevision?: PlanRevisionSettings;
  autoLand?: boolean;
  autoLandUpdate?: boolean;
}

export interface PlanRevisionSettings {
  rounds: number;
  forceMajors: boolean;
}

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

// Runner mode ignores unknown workspace keys, including nested ones. The root and all known
// settings remain strict.
export type RegistryReadMode = 'strict' | { runner: (line: string) => void };

let defaultReadMode: RegistryReadMode = 'strict';

export function setRegistryReadMode(mode: RegistryReadMode): void {
  defaultReadMode = mode;
}

// Quote unusual keys so embedded newlines cannot split the log entry.
function shownKeyName(name: string): string {
  return /^[\w.-]+$/.test(name) ? name : JSON.stringify(name);
}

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
  } catch { // Invalid JSON is reported as registry_invalid.
    throw new FactoryError('registry_invalid', `${REGISTRY_FILE} is not valid JSON.`);
  }
  const parsed = registrySchema.safeParse(data);
  if (parsed.success) {
    return parsed.data;
  }
  if (mode === 'strict') {
    throw registryInvalid(parsed.error.issues);
  }
  // Only log dropped keys once the rest of the registry validates.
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

// Name the checkout role in errors so the host path stays private.
export async function verifyCheckout(path: string, role: string): Promise<string> {
  let real: string;
  try {
    real = await realpath(path);
  } catch { // The checkout could not be resolved. Report workspace_invalid.
    throw new FactoryError('workspace_invalid', `The ${role} does not exist.`);
  }
  if ((await gitToplevel(real)) !== real) {
    throw new FactoryError('workspace_invalid', `The ${role} is not the root of a non-bare Git work tree.`);
  }
  return real;
}

export async function resolveWorkspace(name: string, dir = configDir()): Promise<Workspace> {
  const { workspaces } = await loadRegistry(dir);
  // A valid name such as constructor must resolve only to its own registry entry.
  const entry = WORKSPACE_NAME_PATTERN.test(name) && Object.hasOwn(workspaces, name) ? workspaces[name] : undefined;
  if (entry === undefined) {
    throw new FactoryError('workspace_not_found', `Workspace "${name}" is not registered.`);
  }
  try {
    const checkout = await verifyCheckout(entry.read_checkout, 'checkout');
    return {
      name, readCheckout: checkout, workCheckout: checkout, configRoot: dir, ...(entry.handoff !== undefined ? { handoff: entry.handoff } : {}),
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
