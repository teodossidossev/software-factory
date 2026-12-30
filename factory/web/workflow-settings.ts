// workflow-settings.js, workflow settings on the rail and in the inspector.
// An inspector row’s YAML path links it to the form and the editor cursor.
'use strict';

// A null path renders a fact as plain text.
interface WpFact { label: string; value: string; at: string | null; own: boolean; mark: string }
type WpLine = WpFact[];
const wpPlain = (label: string, value: string): WpFact => ({ label, value, at: null, own: false, mark: '' });

const WP_FIELDS: readonly WpField[] = ['model', 'effort'];

// Matches SHARED_FILE on the server. This key is reserved for shared settings.
const WP_ALL = '_shared';
const wpAll = (): boolean => wf.workspace === WP_ALL;
function wpMarked(workspace: string, name: string): string {
  const draft = workspace === wf.workspace ? undefined : ed.drafts.get(workspace);
  return `${name}${draft !== undefined && edDirty(draft) ? ' · not saved' : ''}`;
}
// An entry of the picker names the settings that it opens.
const wpEntryName = (workspace: string): string => wpMarked(workspace, workspace === WP_ALL ? WF_SHARED_NAME : workspace);
// Whether a value says where it comes from. Only the page of a complete workflow leaves that out.
const wpSay = { sources: true };
const wpSourced = (value: string, source: string): string => (wpSay.sources ? `${value}${source}` : value);

// Keep draw synchronous so other work cannot see the column’s workspace in the page globals.
// Restore the page globals and the two switches even if drawing throws.
function wpWithWorkspace<T>(data: WorkflowViewPayload, draw: () => T, { ids = wp.ids, sources = wpSay.sources }: { ids?: boolean; sources?: boolean } = {}): T {
  const { workspace, selection, form, canEdit, codex } = wf;
  const before = { ids: wp.ids, sources: wpSay.sources };
  try {
    Object.assign(wf, { workspace: data.selection?.workspace ?? null, selection: data.selection, form: data.form ?? null, canEdit: data.can_edit_overlay, codex: data.codex_defaults ?? WP_NO_CODEX } satisfies Partial<typeof wf>);
    wp.ids = ids;
    wpSay.sources = sources;
    return draw();
  } finally {
    Object.assign(wf, { workspace, selection, form, canEdit, codex });
    wp.ids = before.ids;
    wpSay.sources = before.sources;
  }
}
const wpHere = (words: string): string => (wpAll() ? words : `${words} in this workspace`);
// In the shared view, a null registry value means each workspace supplies its own.
const WP_EACH_OWN = 'each workspace\'s own';
const wpEachOwn = (value: unknown, from: string | null): boolean => value === null && from === 'workspaces.json';
// Return null when the loop should show a round count.
const wpNoRounds = ({ enabled, rounds }: NonNullable<WorkflowViewPlanningStage['loop']>): string | null => (enabled && rounds !== null ? null
  : enabled && wpAll() ? `${WP_EACH_OWN} rounds` : wpHere('off'));

const wpOfPlan = (shown: WfShown, at: string): boolean => (shown.planning?.steps ?? []).some(({ id }) => at.startsWith(`steps.${id}.`));

const wpNames = (names: readonly string[]): string => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

// Use the displayed projection's list of affected workspaces. A draft can change that list.
// Fall back to the page's form for the saved shared settings.
function wpReach(shown: WfShown, at: string): string | null {
  const reach = shown.reach ?? wf.form?.reach;
  if (!wpAll() || reach === undefined) {
    return null;
  }
  const groupOf = ({ reads, own }: (typeof reach)[number]): string => (reads === null ? 'broken' : !reads ? 'apart' : own.includes(at) ? 'own' : 'takes');
  const inGroup = (group: string): string[] => reach.filter((entry) => groupOf(entry) === group).map((entry) => entry.workspace);
  const sentence = (group: string, one: string, several: string): string[] => {
    const names = inGroup(group);
    return names.length === 0 ? [] : [`${wpNames(names)} ${names.length === 1 ? one : several}`];
  };
  const takes = inGroup('takes');
  const broken = inGroup('broken');
  return [
    takes.length === 0 ? 'Changes no workspace.' : `Changes ${takes.length} of ${reach.length} workspace${reach.length === 1 ? '' : 's'}: ${takes.join(', ')}.`,
    ...sentence('own', 'has its own value.', 'have their own value.'),
    ...sentence('apart', 'does not read the shared settings.', 'do not read the shared settings.'),
    ...(broken.length === 0 ? [] : [`The file${broken.length === 1 ? '' : 's'} of ${wpNames(broken)} cannot be read.`]),
  ].join(' ');
}

const wpOther = (): string | null => (!wpAll() ? WP_ALL : wf.before !== null && wf.workspaces.includes(wf.before) ? wf.before : null);
// The choice says where a change applies, so for the shared settings it names the workspaces.
const wpPairName = (workspace: string): string => wpMarked(workspace, workspace === WP_ALL ? 'All workspaces' : `Only ${workspace}`);

// A save can finish in the background, so refresh unsaved markers for other workspaces too.
function wpUnsaved(): void {
  const page = byId('workflow');
  for (const option of page.querySelectorAll<HTMLOptionElement>('[data-wf="workspace"] option')) {
    option.textContent = wpEntryName(option.value);
  }
  const pick = page.querySelector<HTMLElement>('[data-wf="pair:other"]');
  const other = wpOther();
  if (pick !== null && other !== null) {
    pick.textContent = wpPairName(other);
  }
}

function wpPair(shown: WfShown, found: WfFound, rows: readonly WfSettingRow[]): HTMLElement[] {
  if (wf.workspace === null || !rows.some(([, , at]) => at !== undefined && fmChoosable(shown, at))) {
    return [];
  }
  if (!wpAll() && found.kind === 'step' && found.step.origin === 'inserted' && found.step.added_in === 'overlay') {
    return [el('p', 'muted fm-note', `Only ${wf.workspace} has this step.`)];
  }
  const other = wpOther();
  if (other === null) {
    return [];
  }
  const box = el('div', 'fm');
  const group = el('div', 'seg2');
  group.setAttribute('role', 'group');
  group.setAttribute('aria-label', 'Change it for');
  for (const workspace of wpAll() ? [other, WP_ALL] : [wf.workspace, WP_ALL]) {
    const here = workspace !== other;
    // Use fm-back so the segmented control can wrap long workspace names instead of clipping them.
    const pick = button(`fm-back${here ? ' on' : ''}`, wpPairName(workspace), { wf: here ? 'pair:here' : 'pair:other' });
    pick.setAttribute('aria-pressed', String(here));
    if (!here && wf.view === 'compare') {
      const to = cw.open === null ? null : { workspace, at: cw.open.at };
      pick.disabled = to === null || !cwHas(to);
      pick.addEventListener('click', () => to !== null && cwPick(to));
    } else if (!here) {
      pick.addEventListener('click', () => {
        wfChoose(workspace, wf.step);
        fmWaitOnBack();
      });
    }
    group.append(pick);
  }
  box.append(el('p', 'muted fs12', 'Change it for'), group);
  return [box];
}

type WpChosen = 'enabled' | 'executor' | 'rounds' | 'findings' | 'plan_findings' | 'early_findings';
interface WpItem { value: string | number | boolean | null; from: WorkflowViewFrom | 'workspaces.json' | 'task_check'; setting: string | null }
interface WpValue { label: string; field: WpField | WpChosen; codex: boolean; item: WpItem }

const wpSetting = (shown: WfShown, name: string): WorkflowViewSetting | undefined => shown.settings.find((setting) => setting.name === name);

// Use action_settings as a fallback only for an omitted launch binding.
// An explicit null means the launch uses no setting for this field.
function wpLaunchSetting(shown: WfShown, step: WorkflowViewStep, field: WpField): WorkflowViewSetting | undefined {
  const taken = step.launch_settings === null ? null : step.launch_settings?.[field];
  const name = taken === undefined ? (step.action_settings ?? []).find((entry) => entry.field === field)?.setting : taken;
  return name == null ? undefined : wpSetting(shown, name);
}

function wpStepValue(shown: WfShown, step: WorkflowViewStep, field: WpField): WpValue {
  const literal = step[field];
  const taken = wpLaunchSetting(shown, step, field);
  const value = typeof taken?.value === 'string' ? taken.value : null;
  const item: WpItem = step[`${field}_from`] === 'task_check' ? { value: step[field], from: 'task_check', setting: null } : literal !== null ? { value: literal, from: step[`${field}_in`] ?? 'default', setting: null }
    : { value, from: taken?.source === 'environment' ? 'setting' : 'default', setting: taken?.name ?? null };
  return { label: field === 'model' ? 'Model' : 'Effort', field, codex: step.executor_handler === 'codex', item };
}

const wpChosen = (label: string, field: WpChosen, value: WpItem['value'], from: WpItem['from']): WpValue => ({ label, field, codex: false, item: { value, from, setting: null } });

function wpStepSwitch({ enabled, enabled_in: file, enabled_setting: setting }: WorkflowViewStep): WpValue {
  const chosen = wpChosen('Enabled', 'enabled', enabled, file ?? 'default');
  return file != null || setting == null ? chosen : { ...chosen, item: { value: enabled, from: setting.source === 'environment' ? 'setting' : 'default', setting: setting.name } };
}

const wpStepFindings = (step: WorkflowViewStep): WpValue | null => (step.findings == null ? null
  : wpChosen('What it finds', wpReadsPlan(step) ? 'plan_findings' : step.before_implement === true ? 'early_findings' : 'findings', step.findings, step.findings_in ?? 'default'));

const wpRevisionFrom = (source: WorkflowViewRevisionSource): WpItem['from'] => (source === 'SF_CODEX_MODEL' || source === 'SF_CODEX_EFFORT' ? 'setting' : source);

function wpStageChosen(stage: WorkflowViewPlanningStage): Array<[string, WpValue]> {
  const { policy, revision_policy: revision } = stage;
  const values = [
    ...(policy === null ? [] : [
      wpChosen(wpHere('Automatic checks'), 'enabled', policy.enabled.value === 'on', policy.enabled.from),
      wpChosen('Who checks', 'executor', policy.executor.value === 'default' ? null : policy.executor.value, policy.executor.from),
    ]),
    ...(revision === null ? [] : [
      wpChosen(wpHere('Revision'), 'enabled', revision.enabled.value, wpRevisionFrom(revision.enabled.source)),
      wpChosen('Rounds', 'rounds', revision.rounds.value, wpRevisionFrom(revision.rounds.source)),
    ]),
  ];
  return values.map((value) => [`planning.${stage.id}.${value.field}`, value]);
}

function wpStageValues(stage: WorkflowViewPlanningStage): Array<[string, WpValue]> {
  const { policy, revision_policy: revision } = stage;
  if (policy !== null) {
    return (['claude', 'codex'] as const).flatMap((agent) => WP_FIELDS.map((field): [string, WpValue] => [
      `planning.${stage.id}.${agent}.${field}`, { label: `${agent === 'codex' ? 'Codex' : 'Claude'} ${field}`, field, codex: agent === 'codex', item: policy[agent][field] },
    ]));
  }
  return revision === null ? [] : WP_FIELDS.map((field): [string, WpValue] => {
    const { value, source } = revision[field];
    const from = wpRevisionFrom(source);
    return [`planning.${stage.id}.${field}`, { label: `Codex ${field}`, field, codex: true, item: { value, from, setting: from === 'setting' ? source : null } }];
  });
}

function wpValueWords(codex: boolean, field: WpValue['field'], value: WpItem['value']): string {
  if (field === 'executor') {
    return value === null ? 'the default rule' : WP_CHECKERS[String(value)] ?? String(value);
  }
  if (field === 'early_findings') {
    return value === 'fail' ? 'a comment asking for a change stops the job' : 'goes to the first prompt';
  }
  if (field === 'findings' || field === 'plan_findings') {
    return value === 'comments' ? 'stays as comments' : value === 'fail' ? 'a comment asking for a change fails the step' : field === 'findings' ? 'goes to a fix' : 'fixed before the start';
  }
  if (field === 'enabled' || field === 'rounds') {
    return value === null ? 'not set' : typeof value === 'boolean' ? (value ? 'on' : 'off') : String(value);
  }
  const known = value ?? (codex ? wf.codex[field].value : null);
  return known === null ? wpAgentDefault(codex) : wpFieldWords(field, String(known));
}

const wpItemWords = (codex: boolean, field: WpValue['field'], { value, from }: Pick<WpItem, 'value' | 'from'>): string => (wpEachOwn(value, from) ? WP_EACH_OWN : wpValueWords(codex, field, value));

function wpPickWords(field: WpValue['field'], value: string | number | boolean): string {
  const words = wpValueWords(false, field, value);
  return typeof value === 'boolean' ? (value ? 'On' : 'Off') : field === 'findings' || field === 'plan_findings' || field === 'early_findings' ? `${words.charAt(0).toUpperCase()}${words.slice(1)}` : words;
}

function wpFactOf(shown: WfShown, at: string, { label, field, codex, item }: WpValue): WpFact {
  const plain = wpPlain(label, wpValueWords(codex, field, item.value));
  return shown.choices !== undefined && Object.hasOwn(shown.choices, at) ? { ...plain, at, ...fmMark(shown, at) } : plain;
}

function wpCheckLine(shown: WfShown, stage: WorkflowViewPlanningStage): WpLine {
  const policy = stage.policy!;
  if (policy.enabled.value === 'off') {
    return [wpPlain('Automatic checks', wpHere('off'))];
  }
  const agents = wpPolicyAgents(policy);
  const line = wpStageValues(stage).filter(([, value]) => agents.includes(value.codex ? 'codex' : 'claude')).map(([at, value]) => wpFactOf(shown, at, value));
  const fact = stage.facts.find((item) => item.label === 'Codex');
  const always = policy.executor.value === 'codex' || policy.executor.value === 'both';
  return agents.includes('codex') && !always && fact !== undefined ? [...line, wpPlain('Codex', fact.value)] : line;
}

function wpStageLine(shown: WfShown, stage: WorkflowViewPlanningStage): WpLine {
  if (stage.policy !== null) {
    return wpCheckLine(shown, stage);
  }
  if (stage.revision_policy !== null) {
    return stage.revision_policy.enabled.value !== false ? wpStageValues(stage).map(([at, value]) => wpFactOf(shown, at, value)) : [];
  }
  const waits = stage.id === 'queue' ? stage.facts.find((fact) => fact.label === 'Waits for') : undefined;
  return waits === undefined ? [] : [wpPlain('Waits for', waits.value)];
}

const wpStepLine = (shown: WfShown, step: WorkflowViewStep): WpLine => (
  step.executor_kind !== 'agent' || !step.enabled ? [] : WP_FIELDS.map((field) => wpFactOf(shown, `steps.${step.id}.${field}`, wpStepValue(shown, step, field))));

function wpLineNodes(line: WpLine, key: string, name: string, onSelect: WpSelect): HTMLElement[] {
  if (line.length === 0) {
    return [];
  }
  const facts = el('div', 'wp-facts');
  for (const { label, value, at, own, mark } of line) {
    if (at === null) {
      const item = el('span', 'wp-fact', `${label} `);
      item.append(el('b', '', value));
      facts.append(item);
      continue;
    }
    const pick = button(`wp-value${own ? ' wp-here' : ''}`, `${label} `, { wf: `rail:${at}` });
    pick.append(el('b', '', value));
    if (mark !== '') {
      pick.append(el('span', 'wp-mark', ` ${mark}`));
    }
    pick.setAttribute('aria-label', `${name}: ${pick.textContent}`);
    pick.addEventListener('click', () => onSelect(key, at));
    facts.append(pick);
  }
  return [facts];
}

function wfDuration(ms: number): string {
  for (const [unit, size] of [['h', 3_600_000], ['min', 60_000], ['s', 1000]] as const) {
    if (ms >= size && ms % size === 0) {
      return `${ms / size} ${unit}`;
    }
  }
  return `${ms} ms`;
}

function wfSettingText(setting: WorkflowViewSetting, unset: string, format: (value: string | number) => string = String): string {
  const value = wpEachOwn(setting.value, setting.source) ? WP_EACH_OWN : setting.value === null ? unset : typeof setting.value === 'boolean' ? (setting.value ? 'yes' : 'no') : format(setting.value);
  return wpSourced(value, ` (${setting.name}${setting.source === null ? '' : `, ${setting.source}`})`);
}

const WF_FIELDS_ALL: Readonly<Record<string, string>> = { ports: 'End-to-end ports', mode: 'Hand-over' };
const WF_FIELDS: Readonly<Record<string, string>> = {
  max_turns: 'Turn limit', turn_limit_continues: 'Continues after the turn limit', session: 'Fix session', timeout_ms: 'Time limit',
  tokens_per_2000_changed_lines: 'Tokens per 2000 changed lines', joint_stalled_rounds: 'Rounds without progress', lane: 'Test lane',
  merged: 'Tests on the merged change', ports: 'The workspace\'s end-to-end ports', chrome: 'Browser', skill: 'Last review skill', mode: 'Hand-over in this workspace', default_mode: 'Hand-over by default',
};
const WF_FLOORS: Readonly<Record<string, string>> = { tests: 'the tests must pass', e2e: 'the end-to-end specs must pass', review: 'a review must pass', evidence: 'the evidence must be there' };

// The projection that is drawn has the ID of the own file under the settings.
function wfFileWords(file: WorkflowViewFile): string {
  if (file === 'own') {
    return 'set in this file';
  }
  if (file === 'base') {
    const id = wf.selection?.state === 'ok' ? wf.selection.base_id : undefined;
    return `from ${id === undefined ? 'the workflow under the settings' : workflowName({ id })}`;
  }
  return wpAll() ? 'set for all workspaces' : file === 'shared' ? 'from the shared settings' : 'set for this workspace';
}
const WF_FACTORY_SET = 'set for the whole factory';
const WF_FACTORY_OWN = 'the factory\'s own';
const WP_AS_CHECK = 'as the plan check';
// The factory never sets fail, so a fail that no settings file sets stands in the workflow's own file.
const wfFindingsSource = ({ findings, findings_in: file }: WorkflowViewStep): string => (file ? wfFileWords(file) : findings === 'fail' ? 'from the workflow\'s own file' : WF_FACTORY_OWN);

const wfTakenText = (setting: WorkflowViewSetting, words: string): string => (setting.source === 'environment' ? wpSourced(words, ` · ${WF_FACTORY_SET} (${setting.name})`)
  : setting.source === 'default' ? wpSourced(words, ` · ${WF_FACTORY_OWN} (${setting.name} is not set)`) : wfSettingText(setting, '', () => words));

// An omitted enabled_in leaves the source unknown. Null allows a setting or factory default.
function wfEnabledText({ enabled, enabled_in: file, enabled_setting: setting }: WorkflowViewStep): string {
  const words = enabled ? 'on' : 'off';
  if (file === undefined) {
    return words;
  }
  return file === null && setting != null ? wfTakenText(setting, words) : wpSourced(words, ` · ${file === null ? WF_FACTORY_OWN : wfFileWords(file)}`);
}

const WP_OFF: Readonly<Record<string, string>> = {
  claude_review: 'Codex alone reviews every change. A Task that asks for the Claude review does not start.',
  codex_gate: 'Claude alone reviews every change. A Task that asks for the Codex gate does not start.',
  last_review: 'Nobody reads the finished change once more before the commit.',
  design_review: 'A Task that claims a redesign or a nontrivial change does not start without a waiver.',
};

const wpImplements = (shown: WfShown): boolean => shown.nodes.some((node) => node.type === 'step' && node.enabled && node.action_handler === 'implement');

// An empty step skill list overrides the workspace’s last-review skill.
// If the projection omits that setting, the fallback skill is unknown.
// The steps before Implement and those of a workflow without an Implementer run with the reviews off too.
// A draft can change which workflow is shown, so that is asked of the projection and not of the page's
// form.
function wpStepMeaning(shown: WfShown, step: WorkflowViewStep): string | null {
  const handler = step.action_handler;
  if (handler === 'skill') {
    return !wpReadsPlan(step) && step.before_implement !== true && step.enabled && wpImplements(shown) && wf.form?.own_step === 'reviews_off' ? 'It does not run while the reviews are off (SF_REVIEW=off).' : null;
  }
  if (step.origin === 'inserted' || handler === null) {
    return null;
  }
  if (!step.enabled) {
    return Object.hasOwn(WP_OFF, handler) ? WP_OFF[handler]! : null;
  }
  const bare = step.skills_from === 'step' ? step.skills.length === 0 : wpSetting(shown, 'last_review_skill')?.value === 'not set';
  return handler === 'last_review' && bare ? 'It does not run: no skill is set for it.' : null;
}

function wpMeaning(shown: WfShown, found: WfFound, at: string): string | null {
  const field = at.slice(at.lastIndexOf('.') + 1);
  if (found.kind !== 'stage') {
    return found.kind === 'step' && field === 'enabled' ? wpStepMeaning(shown, found.step) : null;
  }
  const { policy, revision_policy: revision } = found.stage;
  if (policy !== null) {
    if (field === 'enabled') {
      return policy.enabled.value !== 'off' ? null : 'No plan is checked unless somebody asks for it, and none is revised. Where plans start by themselves, a new one starts unchecked.';
    }
    const checking = wpPolicyAgents(policy);
    const agent = at.split('.')[2]!;
    // Enabled Claude steps that read the plan can use Claude’s settings even when only Codex checks.
    const inherited = agent === 'claude' && (shown.planning?.steps ?? []).some((step) => step.enabled && step.executor_handler === 'claude'
      && (field === 'max_turns' || ((field === 'model' || field === 'effort') && step[`${field}_from`] === 'task_check')));
    return field === 'executor' || inherited || checking.includes(agent) ? null : `Not used: only ${WP_AGENTS[checking[0]!]!.name} checks.`;
  }
  const checks = shown.planning?.stages.find((stage) => stage.policy !== null)?.policy;
  return field === 'enabled' && revision?.enabled.value === true && (checks?.enabled.value === 'off' || checks?.automatic.value === 'off')
    ? 'It does not run while the automatic plan checks are off.' : null;
}

const wpAddedIn = (shown: WfShown, { origin, added_in: file }: WorkflowViewStep): string | null => (
  origin !== 'inserted' || file == null ? null : ED_TARGET.file(file === 'shared' ? WP_ALL : shown.workspace));

function wpNoSwitch(shown: WfShown, step: WorkflowViewStep): string | null {
  const file = step.optional ? null : wpAddedIn(shown, step);
  return file === null ? null : `It has no switch. For one, add the line "optional: true" to this step in ${file}.`;
}

// What an agent takes by itself. A Codex step says all of it on every page, also the setting that is
// not set: its value is read from Codex's own files, which neither the workflow's file nor the
// settings name.
const wpUnset = (codex: boolean, field: WpField, setting: string | null): string => wpUnsetText(codex, field, codex || wpSay.sources ? setting : null);

function wfAgentText(shown: WfShown, step: WorkflowViewStep, field: WpField): string {
  if (step[`${field}_from`] === 'task_check') {
    return wpSourced(wpValueWords(false, field, step[field]), ` · ${WP_AS_CHECK}`);
  }
  const literal = step[field];
  if (literal !== null) {
    const file = step[`${field}_in`];
    return wpSourced(wpFieldWords(field, literal), ` · ${file ? wfFileWords(file) : WF_FACTORY_OWN}`);
  }
  const setting = wpLaunchSetting(shown, step, field);
  if (setting === undefined || setting.value === null) {
    return wpUnset(step.executor_handler === 'codex', field, setting?.name ?? null);
  }
  return wfTakenText(setting, wpFieldWords(field, String(setting.value)));
}

// A declared empty skill list is shown as “none”. An empty list without a source has no row.
function wfSkillsText(of: Pick<WorkflowViewStep, 'skills' | 'skills_from' | 'skills_in'>): string | null {
  if (of.skills_from == null) {
    return of.skills.length === 0 ? null : of.skills.join(', ');
  }
  return wpSourced(of.skills.join(', ') || 'none', ` · ${of.skills_in ? wfFileWords(of.skills_in) : WF_FACTORY_OWN}`);
}

// Identify form rows by YAML path because action settings can have the same label.
type WfSettingRow = [name: string, text: string, at?: string | undefined];

type WpLimits = Partial<NonNullable<WfShown['job_limits']>>;
type WpLimitName = keyof WpLimits;
type WpLimit = NonNullable<WpLimits[WpLimitName]>;

// Quick fixes run in the Fix step. Design review has its own action setting for turns.
const WP_TURNS: readonly WpLimitName[] = ['implementer_max_turns', 'implementer_turn_limit_continues'];
const WP_LIMITS: Readonly<Record<string, readonly WpLimitName[]>> = {
  implement: [...WP_TURNS, 'tool_stall_minutes'], mr_text: [...WP_TURNS, 'tool_stall_minutes'],
  fix: [...WP_TURNS, 'stalled_review_rounds', 'tool_stall_minutes', 'quick_fix_max_lines', 'quick_fix_max_files'],
  claude_review: ['review_max_turns'], simplify: ['review_max_turns'], last_review: ['review_max_turns'], skill: ['review_max_turns'],
  codex_gate: ['gate_token_budget', 'stalled_gate_rounds'],
};
const WP_LIMIT_NAMES: Readonly<Record<WpLimitName, string>> = {
  implementer_max_turns: 'Turn limit', implementer_turn_limit_continues: 'Continues after the turn limit', review_max_turns: 'Turn limit',
  stalled_review_rounds: 'Rounds without progress', stalled_gate_rounds: 'Rounds without progress', gate_token_budget: 'Token budget',
  quick_fix_max_lines: 'Quick fix without a review, changed lines', quick_fix_max_files: 'Quick fix without a review, files', tool_stall_minutes: 'Hung command',
};
const wpCount = (value: number): string => value.toLocaleString('en-US');
const wpAtMost = (value: number): string => `at most ${wpCount(value)}`;
const WP_LIMIT_WORDS: Readonly<Partial<Record<WpLimitName, (value: number) => string>>> = {
  quick_fix_max_lines: wpAtMost, quick_fix_max_files: wpAtMost,
  tool_stall_minutes: (minutes) => (minutes === 0 ? 'not watched' : `ended after ${wpCount(minutes)} ${minutes === 1 ? 'minute' : 'minutes'} with no process running`),
};

function wpLimitText(name: WpLimitName, { value, from, setting }: WpLimit): string {
  const text = typeof value === 'number' ? (WP_LIMIT_WORDS[name] ?? wpCount)(value) : `${wpCount(value.tokens_per_block)} tokens for every started ${wpCount(value.changed_lines_per_block)} changed lines`;
  return wpPolicyText({ value: text, from, setting }, '');
}

// Replace action settings with their effective session limits where possible to avoid duplicates.
// Steps beside the plan check use the plan check’s turns instead of job limits. The turn limit of a
// step with skills is Claude's: Codex has none.
function wpActionRows(shown: WfShown, step: WorkflowViewStep): WfSettingRow[] {
  // Show the effective review policy in place of its raw action settings.
  const reviews = Object.values(shown.job_reviews ?? {}).map((review) => review.setting);
  const bound = (step.action_settings ?? []).flatMap(({ field, setting }): Array<{ setting: string; row: WfSettingRow }> => {
    const found = wpSetting(shown, setting);
    if (field === 'model' || field === 'effort' || found === undefined || reviews.includes(setting) || (field === 'timeout_ms' && step.timeout_ms !== null)) {
      return [];
    }
    const name = (wpAll() ? WF_FIELDS_ALL[field] : undefined) ?? WF_FIELDS[field] ?? wpHuman(field);
    return [{ setting, row: [name, wfSettingText(found, 'not set', (value) => (field.endsWith('timeout_ms') && typeof value === 'number' ? wfDuration(value) : String(value)))] }];
  });
  const limits: WpLimits | undefined = shown.job_limits;
  const handler = step.action_handler;
  const codexReads = handler === 'skill' && step.executor_handler === 'codex';
  if (limits === undefined || handler === null || wpReadsPlan(step) || codexReads || !Object.hasOwn(WP_LIMITS, handler)) {
    return bound.map(({ row }) => row);
  }
  const taken = WP_LIMITS[handler]!.flatMap((name) => {
    const limit = limits[name];
    return limit === undefined ? [] : [{ place: bound.findIndex(({ setting }) => setting === limit.setting), setting: limit.setting, row: [WP_LIMIT_NAMES[name], wpLimitText(name, limit)] as WfSettingRow }];
  });
  const rowsAt = (place: number): WfSettingRow[] => taken.filter((limit) => limit.place === place).map(({ row }) => row);
  const last = bound.findLastIndex(({ setting }) => taken.some((limit) => limit.setting === setting));
  const stays = ({ setting, row }: (typeof bound)[number]): boolean => Object.values(limits).every((limit) => limit.setting !== setting) && taken.every((limit) => limit.row[0] !== row[0]);
  const rows = bound.flatMap((entry, index) => [...rowsAt(index), ...(stays(entry) ? [entry.row] : []), ...(index === last ? rowsAt(-1) : [])]);
  return last === -1 ? [...rows, ...rowsAt(-1)] : rows;
}

type WpReviews = Partial<NonNullable<WfShown['job_reviews']>>;
type WpReviewName = keyof WpReviews;

const WP_REVIEWS: Readonly<Record<string, readonly WpReviewName[]>> = {
  claude_review: ['claude_review'], codex_gate: ['gate_level', 'gate_full_paths', 'sensitive_paths'], handover: ['sensitive_paths'],
};
const WP_REVIEW_NAMES: Readonly<Record<WpReviewName, string>> = {
  claude_review: 'Which Tasks', gate_level: 'When it runs in full', gate_full_paths: 'More paths that make it full', sensitive_paths: 'More sensitive paths',
};
const WP_REVIEW_WORDS: Readonly<Record<string, string>> = {
  ticket: 'only a Task that asks for it (review: claude)', always: 'every Task but one that asks for Codex alone (review: codex)', every: 'every Task, because the Codex gate is off',
  auto: 'by the risk of the change, and always where it reviews alone', full: 'always',
};

// Omit the source for “every” because turning off the Codex gate overrides the review setting.
function wpReviewText({ value, from, setting }: NonNullable<WpReviews[WpReviewName]>): string {
  const words = typeof value === 'string' ? WP_REVIEW_WORDS[value] ?? value : value.join(', ') || 'none';
  return value === 'every' ? words : wpPolicyText({ value: words, from, setting }, '');
}

function wpReviewRows(shown: WfShown, step: WorkflowViewStep): WfSettingRow[] {
  const reviews: WpReviews = shown.job_reviews ?? {};
  const handler = step.action_handler;
  if (handler === null || !Object.hasOwn(WP_REVIEWS, handler) || (handler === 'claude_review' && !step.enabled)) {
    return [];
  }
  return WP_REVIEWS[handler]!.flatMap((name): WfSettingRow[] => {
    const review = reviews[name];
    return review === undefined ? [] : [[WP_REVIEW_NAMES[name], wpReviewText(review)]];
  });
}

function wfStepSettings(shown: WfShown, step: WorkflowViewStep): WfSettingRow[] {
  const at = (field: string): string => `steps.${step.id}.${field}`;
  const agent: WfSettingRow[] = step.executor_kind !== 'agent' ? [] : [['Model', wfAgentText(shown, step, 'model'), at('model')], ['Effort', wfAgentText(shown, step, 'effort'), at('effort')]];
  const named = (id: string): string => {
    const found = wfFind(shown, id);
    return found?.kind === 'step' ? wpStepWords(found.step).name : wpHuman(id);
  };
  const findings = wpStepFindings(step);
  // What a workspace may do with an optional step is no source, so only the settings say it.
  const extra: Array<WfSettingRow | [name: string, text: null, at?: string]> = [
    ['Time limit', step.timeout_ms !== null ? wpSourced(wfDuration(step.timeout_ms), ' (this step)') : step.action_handler === 'run' ? wpSourced('10 min', ` · ${WF_FACTORY_OWN}`) : null, at('timeout_ms')],
    ['Session', step.session === null ? null : step.session === 'fresh' ? 'a fresh session' : `resumes ${named(step.session.resume)}'s session`, at('session')],
    ['Escalation', step.escalate === null ? null : step.escalate ? 'raises its effort when it stalls' : 'does not escalate', at('escalate')],
    ['Skills', wfSkillsText(step), at('skills')],
    [findings?.label ?? '', findings === null ? null : wpSourced(wpItemWords(false, findings.field, findings.item), ` · ${wfFindingsSource(step)}`), at('findings')],
    ['Principles', step.principles.length === 0 ? null : step.principles.join(', '), at('principles')],
    ['Budget', step.budget === null ? null : [step.budget.cost_usd === null ? '' : `$${step.budget.cost_usd}`, step.budget.codex_tokens === null ? '' : `${step.budget.codex_tokens} Codex tokens`].filter((part) => part !== '').join(' · ') || 'none', at('budget')],
    ['Quality floor', step.floor === null ? null : WF_FLOORS[step.floor] ?? step.floor, at('floor')],
    ['Optional', !step.optional ? null : shown.differences === true ? 'yes' : wpSourced('yes', ': a workspace may turn it off'), at('optional')],
    ['Enabled', step.optional || step.origin === 'inserted' ? wfEnabledText(step) : null, at('enabled')],
    ['Command', step.command, at('command')],
    ['Lock', step.command === null ? null : step.lock ?? 'none', at('lock')],
    ['Ports', step.command === null ? null : step.ports.length === 0 ? 'none' : step.ports.join(', '), at('ports')],
  ];
  return [...agent, ...wpActionRows(shown, step), ...extra.filter((row): row is WfSettingRow => row[1] !== null), ...wpReviewRows(shown, step)];
}

// ChatGPT’s skill list has no YAML path because ChatGPT skips the workspace’s file.
function wfStageSkills(stage: WorkflowViewPlanningStage): WfSettingRow[] {
  return (stage.skills ?? []).flatMap((of): WfSettingRow[] => {
    const text = wfSkillsText(of);
    if (text === null) {
      return [];
    }
    if (of.agent === 'chatgpt') {
      return [['ChatGPT\'s skills', `${text} (ChatGPT does not read a workspace's file)`]];
    }
    const agent = of.agent === 'codex' ? 'Codex' : 'Claude';
    return [[stage.policy === null && stage.revision_policy === null ? 'Skills' : `${agent} skills`, text, `planning.${stage.id}${stage.policy === null ? '' : `.${of.agent}`}.skills`]];
  });
}

function wfCheckRules(stage: WorkflowViewPlanningStage, shown: WfShown): Array<[string, string]> {
  const needed = stage.facts.find((fact) => fact.label === 'Needed');
  const small = stage.facts.find((fact) => fact.label.startsWith('Otherwise not needed'));
  const rows: Array<[string, string]> = [];
  if (needed !== undefined) {
    rows.push(['Check needed', `${needed.value}${small === undefined ? '' : `; ${small.label.charAt(0).toLowerCase()}${small.label.slice(1)}: ${small.value}`}`]);
  }
  if (shown.planning?.stages.some((item) => item.id === 'points' && item.within === stage.id) === true) {
    rows.push(['Story points', 'When a plan lacks points and has no Jira estimate usable on the scale (1, 2, 3, 5, 8, 13), Plan check can propose points or advise a split. Off-scale Jira estimates round up, with split advice above 13. Approved numeric proposals are saved.']);
  }
  const revision = shown.planning?.stages.find((item) => item.revision_policy !== null)?.revision_policy;
  // The shared policy can defer to each workspace even when the workflow omits the setting.
  const registered = (name: string, value: WpRevisionValue | undefined): WorkflowViewSetting | undefined => wpSetting(shown, name)
    ?? (value !== undefined && wpEachOwn(value.value, value.source) ? { name, value: null, source: 'workspaces.json' } : undefined);
  const known = (setting: WorkflowViewSetting | undefined): string | null => (setting === undefined || (setting.value === null && !wpEachOwn(setting.value, setting.source)) ? null : wfSettingText(setting, ''));
  const rounds = registered('plan_revision.rounds', revision?.rounds);
  if (rounds !== undefined || revision != null) {
    const cap = revision?.rounds.source === 'overlay' || revision?.rounds.source === 'shared' ? wpSourced(String(revision.rounds.value), ` (${wfFileWords(revision.rounds.source)})`) : known(rounds);
    const force = known(registered('plan_revision.force_majors', revision?.force_majors)) ?? (revision == null ? null : wpSourced('no', ' (plan_revision.force_majors, default)'));
    rows.push(['Plan revision', revision?.enabled.value === false || cap === null ? `A Task enters plan revision only when queued; ${wpHere('off')}`
      : `A Task enters plan revision only when queued: ${cap}${force === null ? '' : `; majors alone start the job at the cap: ${force}`}`]);
  }
  return rows;
}

const WP_CHECKERS: Readonly<Record<string, string>> = { claude: 'Claude alone', codex: 'Codex alone', both: 'Claude and Codex' };
const WP_EXECUTORS: Readonly<Record<string, string>> = {
  ...WP_CHECKERS,
  both: `${WP_CHECKERS.both}, Claude's check leading`,
  // See codexCheckDue. With auto, a Claude Code planner makes Codex due for any author.
  // Other planners skip Codex only if ChatGPT last wrote the matching Task text.
  default: 'Claude; Codex beside it when SF_TASK_CHECK_CODEX is auto and the ticket\'s planner is Claude Code or the Task\'s text was not last written by ChatGPT (the default rule)',
};

type WpPolicyItem = Pick<WorkflowViewPolicyValue, 'value' | 'setting'> & { from: WorkflowViewFrom };
function wpPolicyText(item: WpPolicyItem, unset: string, words: (value: string) => string = (value) => value): string {
  const value = item.value === null ? unset : words(item.value);
  if (item.from !== 'setting' && item.from !== 'default') {
    return wpSourced(value, ` · ${wfFileWords(item.from)}`);
  }
  if (item.from === 'setting') {
    return item.value === null && item.setting !== null ? `${item.setting} decides; its value is not known here` : wpSourced(value, ` · ${WF_FACTORY_SET}${item.setting === null ? '' : ` (${item.setting})`}`);
  }
  return wpSourced(value, ` · ${WF_FACTORY_OWN}${item.setting === null ? '' : ` (${item.setting} is not set)`}`);
}

// Claude’s turn limit needs its own YAML path for the cursor because it has no form choice.
// The rules budget applies to plan check and Start, so it has no stage YAML path.
function wpPolicyRows(policy: WorkflowViewCheckPolicy): WfSettingRow[] {
  const { claude: { max_turns: turns }, rules_max_bytes: budget } = policy;
  const agent = (codex: boolean, field: WpField): string => {
    const item = policy[codex ? 'codex' : 'claude'][field];
    return item.value === null && item.from === 'default' ? wpUnset(codex, field, item.setting) : wpPolicyText(item, '', (value) => wpFieldWords(field, value));
  };
  return [
    [wpHere('Automatic checks'), wpPolicyText(policy.enabled, 'on')],
    ['Automatic checks on this machine', wpPolicyText(policy.automatic, 'on')],
    ['Who checks', wpPolicyText(policy.executor, WP_EXECUTORS.default!, (value) => WP_EXECUTORS[value] ?? value)],
    ...(policy.codex_beside === null ? [] : [['Codex beside Claude', wpPolicyText(policy.codex_beside, 'off')] as WfSettingRow]),
    ['Claude model', agent(false, 'model')],
    ['Claude effort', agent(false, 'effort')],
    ...(turns === undefined ? [] : [['Claude turn limit', wpPolicyText(turns, ''), 'planning.task_check.claude.max_turns'] as WfSettingRow]),
    ['Codex model', agent(true, 'model')],
    ['Codex effort', agent(true, 'effort')],
    ...(budget === undefined ? [] : [['Rules budget (plan check and Start)', wpPolicyText(budget, '', (value) => `${Number(value).toLocaleString('en-US')} bytes`)] as WfSettingRow]),
  ];
}

type WpRevisionValue = WorkflowViewRevisionPolicy[keyof WorkflowViewRevisionPolicy];

function wpRevisionText(item: WpRevisionValue, registry: string, unset: string, why: string): string {
  const value = wpEachOwn(item.value, item.source) ? WP_EACH_OWN : item.value === null ? unset : typeof item.value === 'boolean' ? (item.value ? 'on' : 'off') : String(item.value);
  if (item.source === 'overlay' || item.source === 'shared') {
    return wpSourced(value, ` · ${wfFileWords(item.source)}`);
  }
  if (item.source === 'workspaces.json') {
    return wpSourced(value, ` (workspaces.json: ${registry})`);
  }
  return wpSourced(value, item.source === 'default' ? ` · ${WF_FACTORY_OWN} (${why})` : ` · ${WF_FACTORY_SET} (${item.source})`);
}

function wpRevisionRows(policy: WorkflowViewRevisionPolicy): WfSettingRow[] {
  const codex = (field: WpField, setting: string): string => (policy[field].value === null ? wpUnsetText(true, field, setting) : wpRevisionText(policy[field], 'plan_revision', '', ''));
  return [
    [wpHere('Revision'), wpRevisionText(policy.enabled, 'plan_revision', 'off', 'no plan_revision in workspaces.json')],
    ['Rounds', policy.rounds.value === null && !wpEachOwn(policy.rounds.value, policy.rounds.source) ? 'not set (default: set planning.plan_revision.rounds here or plan_revision.rounds in workspaces.json)' : wpRevisionText(policy.rounds, 'plan_revision.rounds', '', '')],
    ['Who revises', wpRevisionText(policy.executor, 'plan_revision', 'codex', 'Codex, the only one'), 'planning.plan_revision.executor'],
    ['Codex model', codex('model', 'SF_CODEX_MODEL')],
    ['Codex effort', codex('effort', 'SF_CODEX_EFFORT')],
    ['Start anyway with majors left at the cap', wpRevisionText(policy.force_majors, 'plan_revision.force_majors', 'off', 'plan_revision.force_majors is not set in workspaces.json')],
  ];
}

// Skip settings that the plan-check policy rows already display.
const WF_POLICY_SETTINGS: ReadonlySet<string> = new Set(['SF_TASK_CHECK_AUTO', 'SF_REVIEW_MODEL', 'SF_REVIEW_EFFORT', 'SF_TASK_CHECK_CODEX']);
// Skip settings that the revision policy rows already display.
const WF_REVISION_SETTINGS: ReadonlySet<string> = new Set(['plan_revision.rounds', 'plan_revision.force_majors']);
const WF_STAGE_SETTINGS: Readonly<Record<string, string>> = { 'plan_revision.rounds': 'Rounds', 'plan_revision.force_majors': 'Majors alone start the job at the cap', auto_land: 'The factory merges by itself', test_command: 'Check command' };

function wfStageSettings(shown: WfShown, stage: WorkflowViewPlanningStage): WfSettingRow[] {
  const places = new Map([...wpStageChosen(stage), ...wpStageValues(stage)].map(([at, { label }]) => [label, at]));
  const placed = (policy: readonly WfSettingRow[]): WfSettingRow[] => policy.map(([name, text, at]) => [name, text, at ?? places.get(name)]);
  const rows: WfSettingRow[] = [
    ...(stage.policy === null ? [] : placed(wpPolicyRows(stage.policy))), ...(stage.revision_policy === null ? [] : placed(wpRevisionRows(stage.revision_policy))),
    ...wfStageSkills(stage), ...(stage.policy === null ? [] : wfCheckRules(stage, shown)),
  ];
  if (stage.approval_mode !== null) {
    rows.push(['Approval mode', wpPolicyText(stage.approval_mode, 'advisory'), 'planning.approval.mode']);
  }
  if (stage.planning_source !== null) {
    rows.push(['Plan source', wpPolicyText(stage.planning_source, 'planner', (value) => (value === 'jira' ? 'a Jira issue' : 'a planner session')), 'planning.request.planning_source']);
  }
  for (const setting of stage.settings) {
    if (stage.policy !== null && (WF_POLICY_SETTINGS.has(setting.name) || setting.name.startsWith('check:'))) {
      continue;
    }
    // Keep the setting row when an older projection omits the policy’s turn limit.
    if (setting.name === 'SF_TASK_CHECK_MAX_TURNS' && stage.policy?.claude.max_turns !== undefined) {
      continue;
    }
    if (stage.revision_policy !== null && WF_REVISION_SETTINGS.has(setting.name)) {
      continue;
    }
    const found = wpSetting(shown, setting.name);
    const label = WF_STAGE_SETTINGS[setting.name] ?? setting.name;
    rows.push([label, found === undefined ? `read by ${setting.readers.join(', ')}` : setting.name.startsWith('plan_revision.') && found.value === null && !wpEachOwn(found.value, found.source) ? wpHere('off') : wfSettingText(found, 'not set')]);
  }
  return rows;
}
