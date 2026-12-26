// workflow-settings.js, the dashboard's script right before workflow-details.js (DASHBOARD_SCRIPTS in
// src/dashboard.ts), built from web/workflow-settings.ts into dist/web/: the settings of the Workflow
// page's steps in words. First the rail's settings line: the model and the effort of an enabled
// agent step, of each agent of the plan check and of the plan revision, each as a button that leads
// to its row in the details where the projection's choices have it, else as text, and other facts
// as text. Then the rows of the details: every setting of a step or a planning stage with its value
// and, in plain words, who set it ("set for this workspace", "from the shared settings", "set for
// all workspaces", "set for the whole factory", "the factory's own", "as the plan check"), and the sentence under a value
// that takes a protection away or that nothing uses (wpMeaning). Also the words of the settings all
// workspaces share, where the page shows those (wpAll): who gets a value (wpReach), and the two
// buttons that lead from one workspace to all and back (wpPair). A step's limits, and who reviews and
// how closely, are those the workspace's next job gets, for all workspaces those of one whose own file
// sets none. The controls in the rows and the words after a rail button's value are workflow-form.js's. Every string of the answer is set
// as text. A classic script, loaded in order with defer, sharing the page's globals with the others.
// This file has no import or export on purpose: the compiler keeps it a script, so its top-level
// names stay the page's globals.
'use strict';

// A fact of a row's settings line: its label and its value in words; at: the value's place in the
// file that the page changes where a click leads to its row in the details, null for plain text; own
// and mark: whether one workspace's own file sets such a value, and the words after it (fmMark).
interface WpFact { label: string; value: string; at: string | null; own: boolean; mark: string }
type WpLine = WpFact[];
const wpPlain = (label: string, value: string): WpFact => ({ label, value, at: null, own: false, mark: '' });

const WP_FIELDS: readonly WpField[] = ['model', 'effort'];

// The settings all workspaces share where the page has a workspace's name (SHARED_FILE in
// src/workflow-source.ts; no workspace can have it), and whether the page shows them.
const WP_ALL = '_shared';
const wpAll = (): boolean => wf.workspace === WP_ALL;
// An entry of the page's list in words, with a mark while it is not shown and has unsaved changes.
function wpEntryName(workspace: string): string {
  const draft = workspace === wf.workspace ? undefined : ed.drafts.get(workspace);
  return `${workspace === WP_ALL ? 'All workspaces' : workspace}${draft !== undefined && edDirty(draft) ? ' · not saved' : ''}`;
}
// The words of a column of the comparison: draws while the page has that column's workspace and answer,
// which is all that the words read of it, and then puts the page's own back, also when draw throws. draw
// waits for nothing, so nobody else sees the page meanwhile.
function wpWithWorkspace<T>(data: WorkflowViewPayload, draw: () => T): T {
  const { workspace, selection, form, canEdit, codex } = wf;
  try {
    Object.assign(wf, { workspace: data.selection?.workspace ?? null, selection: data.selection, form: data.form ?? null, canEdit: data.can_edit_overlay, codex: data.codex_defaults ?? WP_NO_CODEX } satisfies Partial<typeof wf>);
    return draw();
  } finally {
    Object.assign(wf, { workspace, selection, form, canEdit, codex });
  }
}
// Words about the one workspace shown; for all of them without "in this workspace".
const wpHere = (words: string): string => (wpAll() ? words : `${words} in this workspace`);
// A value that workspaces.json decides, for all workspaces at once: not one, but each workspace's own.
const WP_EACH_OWN = 'each workspace\'s own';
const wpEachOwn = (value: unknown, from: string | null): boolean => value === null && from === 'workspaces.json';
// Why a planning loop shows no number of rounds: it is off, as in a workspace without any, or, for all
// workspaces, each has its own; null: it has a number.
const wpNoRounds = ({ enabled, rounds }: NonNullable<WorkflowViewPlanningStage['loop']>): string | null => (enabled && rounds !== null ? null
  : enabled && wpAll() ? `${WP_EACH_OWN} rounds` : wpHere('off'));

// Whether a value's place is one of a step that reads the plan.
const wpOfPlan = (shown: WfShown, at: string): boolean => (shown.planning?.steps ?? []).some(({ id }) => at.startsWith(`steps.${id}.`));

const wpNames = (names: readonly string[]): string => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

// Who gets a value that is set for all workspaces, by its place: each registered workspace named once, in
// the first of these groups that it fits: its file cannot be read, its file leaves the shared one out,
// its file states the value, and all others, which take it. By the answer about the text shown where a check or a Save gave it (a draft may have values the saved file
// lacks, or mend a file that is not valid), else by the page's read. null where one workspace is shown,
// and for a page that does not know.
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

// The other entry of the pair under the details' "Change it for": all workspaces, or from there the
// workspace that was shown before (null: none that is still registered).
const wpOther = (): string | null => (!wpAll() ? WP_ALL : wf.before !== null && wf.workspaces.includes(wf.before) ? wf.before : null);
const wpPairName = (workspace: string): string => `${workspace === WP_ALL ? '' : 'Only '}${wpEntryName(workspace)}`;

// The names of the list and of the pair said again where they stand: a Save of an entry that is not
// shown ended, so its unsaved changes may be gone.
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

// The pair above the settings of a step or a stage of which one row at least has a control: the
// workspace alone or all of them, the entry shown pressed; the other leads to the same step there in
// the view that shows (wfChoose), while the focus waits on Back (fmReturn), or, where the workspaces are
// compared, to the cell of its column in the same row, off without one. A sentence in its place for a
// step that only the workspace's own file adds.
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
    // fm-back: its label wraps, a long name too, where .seg2 would cut it off.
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

// The other values of the form: a step, the plan check or the plan revision on or off, who checks a
// plan, the revision's rounds, and what becomes of what a step of the workspace's own finds, which has
// words of its own at a step that reads the plan.
type WpChosen = 'enabled' | 'executor' | 'rounds' | 'findings' | 'plan_findings';
// What holds, of the kind the workspace's file holds (null: nothing gives a value), and where it comes
// from (task_check: the plan check's Claude has it).
interface WpItem { value: string | number | boolean | null; from: WorkflowViewPolicyValue['from'] | 'workspaces.json' | 'task_check'; setting: string | null }
// A value of a step, the plan check or the plan revision: its row's name in the details, whether
// Codex takes it (a model or an effort), and what holds with where that comes from (a setting's value
// that the environment does not give is the factory's own, as in the server's choices).
interface WpValue { label: string; field: WpField | WpChosen; codex: boolean; item: WpItem }

const wpSetting = (shown: WfShown, name: string): WorkflowViewSetting | undefined => shown.settings.find((setting) => setting.name === name);

// The setting a step's launch takes its model or effort from where no file states it; undefined without
// one the page knows. Where an older projection does not have it in this place, it is the one the step's
// action binds, and without action_settings none.
function wpLaunchSetting(shown: WfShown, step: WorkflowViewStep, field: WpField): WorkflowViewSetting | undefined {
  const taken = step.launch_settings === null ? null : step.launch_settings?.[field];
  const name = taken === undefined ? (step.action_settings ?? []).find((entry) => entry.field === field)?.setting : taken;
  return name == null ? undefined : wpSetting(shown, name);
}

// A step's model or effort: the plan check's where the projection says so, else its literal, else its
// launch's setting.
function wpStepValue(shown: WfShown, step: WorkflowViewStep, field: WpField): WpValue {
  const literal = step[field];
  const taken = wpLaunchSetting(shown, step, field);
  const value = typeof taken?.value === 'string' ? taken.value : null;
  const item: WpItem = step[`${field}_from`] === 'task_check' ? { value: step[field], from: 'task_check', setting: null } : literal !== null ? { value: literal, from: step[`${field}_in`] ?? 'default', setting: null }
    : { value, from: taken?.source === 'environment' ? 'setting' : 'default', setting: taken?.name ?? null };
  return { label: field === 'model' ? 'Model' : 'Effort', field, codex: step.executor_handler === 'codex', item };
}

const wpChosen = (label: string, field: WpChosen, value: WpItem['value'], from: WpItem['from']): WpValue => ({ label, field, codex: false, item: { value, from, setting: null } });

// Whether a step runs, by its file's word, else at a Simplify step by its setting's.
function wpStepSwitch({ enabled, enabled_in: file, enabled_setting: setting }: WorkflowViewStep): WpValue {
  const chosen = wpChosen('Enabled', 'enabled', enabled, file ?? 'default');
  return file != null || setting == null ? chosen : { ...chosen, item: { value: enabled, from: setting.source === 'environment' ? 'setting' : 'default', setting: setting.name } };
}

// What becomes of what a step finds by which Claude reads the plan or the change; null at every other
// step and in an older projection.
const wpStepFindings = (step: WorkflowViewStep): WpValue | null => (step.findings == null ? null
  : wpChosen('What it finds', wpReadsPlan(step) ? 'plan_findings' : 'findings', step.findings, step.findings_in ?? 'default'));

// Where a value of the plan revision comes from; its policy says a setting by its name.
const wpRevisionFrom = (source: WorkflowViewRevisionSource): WpItem['from'] => (source === 'SF_CODEX_MODEL' || source === 'SF_CODEX_EFFORT' ? 'setting' : source);

// The other values of a planning stage by their places: whether the plan check runs by itself and who
// checks (null: the default rule), whether the plan revision runs and its rounds (null: nobody set
// them); none elsewhere. The rail has no button for these.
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

// The models and efforts of a planning stage by their places in the workspace's file: the plan
// check's for each agent, the plan revision's; none elsewhere.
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

// A value's words without its origin; one that nothing gives: Codex's own value or the agent's
// default, the default rule of who checks, no rounds.
function wpValueWords(codex: boolean, field: WpValue['field'], value: WpItem['value']): string {
  if (field === 'executor') {
    return value === null ? 'the default rule' : WP_CHECKERS[String(value)] ?? String(value);
  }
  if (field === 'findings' || field === 'plan_findings') {
    return value === 'comments' ? 'stays as comments' : field === 'findings' ? 'goes to a fix' : 'fixed before the start';
  }
  if (field === 'enabled' || field === 'rounds') {
    return value === null ? 'not set' : typeof value === 'boolean' ? (value ? 'on' : 'off') : String(value);
  }
  const known = value ?? (codex ? wf.codex[field].value : null);
  return known === null ? wpAgentDefault(codex) : wpFieldWords(field, String(known));
}

// The same for a value as it holds, by where it comes from too: each workspace's own (wpEachOwn).
const wpItemWords = (codex: boolean, field: WpValue['field'], { value, from }: Pick<WpItem, 'value' | 'from'>): string => (wpEachOwn(value, from) ? WP_EACH_OWN : wpValueWords(codex, field, value));

// The words of a value's button: what becomes of findings begins there with a capital letter.
function wpPickWords(field: WpValue['field'], value: string | number | boolean): string {
  const words = wpValueWords(false, field, value);
  return typeof value === 'boolean' ? (value ? 'On' : 'Off') : field === 'findings' || field === 'plan_findings' ? `${words.charAt(0).toUpperCase()}${words.slice(1)}` : words;
}

function wpFactOf(shown: WfShown, at: string, { label, field, codex, item }: WpValue): WpFact {
  const plain = wpPlain(label, wpValueWords(codex, field, item.value));
  return shown.choices !== undefined && Object.hasOwn(shown.choices, at) ? { ...plain, at, ...fmMark(shown, at) } : plain;
}

// The plan check's line: the model and the effort of each agent that checks; under the default rule
// also when Codex joins (the template's Codex fact); automatic checks off in their place.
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

// A planning stage's settings line: the plan check's, the plan revision's Codex model and effort
// unless it is off, the queue's "Waits for", none elsewhere.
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

// A step's settings line: an enabled agent step's model and effort; none elsewhere.
const wpStepLine = (shown: WfShown, step: WorkflowViewStep): WpLine => (
  step.executor_kind !== 'agent' || !step.enabled ? [] : WP_FIELDS.map((field) => wpFactOf(shown, `steps.${step.id}.${field}`, wpStepValue(shown, step, field))));

// The settings line of the step selected by key and named name: "<label> <b>value</b>" for each
// fact, a value with a place as the button that leads to its row; nothing for an empty line.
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

// A time in milliseconds in words: whole hours, minutes or seconds where it is one, else ms.
function wfDuration(ms: number): string {
  for (const [unit, size] of [['h', 3_600_000], ['min', 60_000], ['s', 1000]] as const) {
    if (ms >= size && ms % size === 0) {
      return `${ms / size} ${unit}`;
    }
  }
  return `${ms} ms`;
}

// A setting's value and where it comes from: "<value> (<name>, <source>)"; unset: the words of a
// null value, but of each workspace's own (wpEachOwn); format: how a value is said.
function wfSettingText(setting: WorkflowViewSetting, unset: string, format: (value: string | number) => string = String): string {
  const value = wpEachOwn(setting.value, setting.source) ? WP_EACH_OWN : setting.value === null ? unset : typeof setting.value === 'boolean' ? (setting.value ? 'yes' : 'no') : format(setting.value);
  return `${value} (${setting.name}${setting.source === null ? '' : `, ${setting.source}`})`;
}

// An action setting's field in words; for all workspaces at once, those of WF_FIELDS_ALL in its place.
const WF_FIELDS_ALL: Readonly<Record<string, string>> = { ports: 'End-to-end ports', mode: 'Hand-over' };
const WF_FIELDS: Readonly<Record<string, string>> = {
  max_turns: 'Turn limit', turn_limit_continues: 'Continues after the turn limit', session: 'Fix session', timeout_ms: 'Time limit',
  tokens_per_2000_changed_lines: 'Tokens per 2000 changed lines', joint_stalled_rounds: 'Rounds without progress', lane: 'Test lane',
  merged: 'Tests on the merged change', ports: 'The workspace\'s end-to-end ports', chrome: 'Browser', skill: 'Last review skill', mode: 'Hand-over in this workspace', default_mode: 'Hand-over by default',
};
const WF_FLOORS: Readonly<Record<string, string>> = { tests: 'the tests must pass', e2e: 'the end-to-end specs must pass', review: 'a review must pass', evidence: 'the evidence must be there' };

// Who set a value, in words: a settings file by the source a value names, the factory's environment,
// nobody (the template's own value too), or the plan check at a step that reads the plan.
const wfFileWords = (file: 'shared' | 'overlay'): string => (wpAll() ? 'set for all workspaces' : file === 'shared' ? 'from the shared settings' : 'set for this workspace');
const WF_FACTORY_SET = 'set for the whole factory';
const WF_FACTORY_OWN = 'the factory\'s own';
const WP_AS_CHECK = 'as the plan check';

// A setting's value, in the words given, with who set it: the factory's environment or nobody, by the
// setting's name; the setting alone where its source is not known.
const wfTakenText = (setting: WorkflowViewSetting, words: string): string => (setting.source === 'environment' ? `${words} · ${WF_FACTORY_SET} (${setting.name})`
  : setting.source === 'default' ? `${words} · ${WF_FACTORY_OWN} (${setting.name} is not set)` : wfSettingText(setting, '', () => words));

// Whether a step runs, with who set it: a settings file, else at a Simplify step its setting, else the
// factory; an older projection does not say who, or knows no setting.
function wfEnabledText({ enabled, enabled_in: file, enabled_setting: setting }: WorkflowViewStep): string {
  const words = enabled ? 'on' : 'off';
  if (file === undefined) {
    return words;
  }
  return file === null && setting != null ? wfTakenText(setting, words) : `${words} · ${file === null ? WF_FACTORY_OWN : wfFileWords(file)}`;
}

// What a template step that is off no longer does for a change, by its action's handler.
const WP_OFF: Readonly<Record<string, string>> = {
  claude_review: 'Codex alone reviews every change. A Task that asks for the Claude review does not start.',
  codex_gate: 'Claude alone reviews every change. A Task that asks for the Codex gate does not start.',
  last_review: 'Nobody reads the finished change once more before the commit.',
  design_review: 'A Task that claims a redesign or a nontrivial change does not start without a waiver.',
};

// The same for the step's switch; and that a last review that is on has no
// skill: an empty list of its own, or none and no skill set for the workspace (a workflow that does not
// name that setting leaves it unknown). First, that a step by which Claude reads the
// change is on and does not run; one that reads the plan does run then.
function wpStepMeaning(shown: WfShown, step: WorkflowViewStep): string | null {
  const handler = step.action_handler;
  if (handler === 'skill') {
    return !wpReadsPlan(step) && step.enabled && wf.form?.own_step === 'reviews_off' ? 'It does not run while the reviews are off (SF_REVIEW=off).' : null;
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

// What the value at a place means where it takes a protection away or where nothing uses it, for its
// row in the details; null: nothing to say.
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
    // A step that reads the plan runs with these of Claude's, whoever checks.
    const inherited = agent === 'claude' && (shown.planning?.steps ?? []).some((step) => step.enabled
      && (field === 'max_turns' || ((field === 'model' || field === 'effort') && step[`${field}_from`] === 'task_check')));
    return field === 'executor' || inherited || checking.includes(agent) ? null : `Not used: only ${WP_AGENTS[checking[0]!]!.name} checks.`;
  }
  const checks = shown.planning?.stages.find((stage) => stage.policy !== null)?.policy;
  return field === 'enabled' && revision?.enabled.value === true && (checks?.enabled.value === 'off' || checks?.automatic.value === 'off')
    ? 'It does not run while the automatic plan checks are off.' : null;
}

// The file that adds a step; null for the template's and in an older projection, which does not say it.
const wpAddedIn = (shown: WfShown, { origin, added_in: file }: WorkflowViewStep): string | null => (
  origin !== 'inserted' || file == null ? null : ED_TARGET.file(file === 'shared' ? WP_ALL : shown.workspace));

// Why an added step has no switch and what gives it one, in the file that adds it; null for a step that
// has one, or that no file is known to add.
function wpNoSwitch(shown: WfShown, step: WorkflowViewStep): string | null {
  const file = step.optional ? null : wpAddedIn(shown, step);
  return file === null ? null : `It has no switch. For one, add the line "optional: true" to this step in ${file}.`;
}

// An agent step's model or effort with who set it: the plan check's where the projection says so, else
// the step's own literal (the settings file that set it, else the template), else its launch's setting,
// else what decides without them (wpUnsetText).
function wfAgentText(shown: WfShown, step: WorkflowViewStep, field: WpField): string {
  if (step[`${field}_from`] === 'task_check') {
    return `${wpValueWords(false, field, step[field])} · ${WP_AS_CHECK}`;
  }
  const literal = step[field];
  if (literal !== null) {
    const file = step[`${field}_in`];
    return `${wpFieldWords(field, literal)} · ${file ? wfFileWords(file) : WF_FACTORY_OWN}`;
  }
  const setting = wpLaunchSetting(shown, step, field);
  if (setting === undefined || setting.value === null) {
    return wpUnsetText(step.executor_handler === 'codex', field, setting?.name ?? null);
  }
  return wfTakenText(setting, wpFieldWords(field, String(setting.value)));
}

// The skills of a step or of an agent of a planning stage with who set the list, as a model's; null for
// one without a list. An older projection without skills_from names a list alone.
function wfSkillsText(of: Pick<WorkflowViewStep, 'skills' | 'skills_from' | 'skills_in'>): string | null {
  if (of.skills_from == null) {
    return of.skills.length === 0 ? null : of.skills.join(', ');
  }
  return `${of.skills.join(', ') || 'none'} · ${of.skills_in ? wfFileWords(of.skills_in) : WF_FACTORY_OWN}`;
}

// A row of the details: its name, its text and, where the workspace's file can set the value, its place
// there ("steps.implement.effort"), by which the form knows the value it has a control or a sentence
// for, and the YAML view marks the row of its cursor's line. The place alone says which value a row is: an action's setting has none, and may be named like one of the step's rows.
type WfSettingRow = [name: string, text: string, at?: string | undefined];

// The limits the next job gets (job_limits), of the workspace or, for all of them, of one whose own file
// sets none, by their names; an older projection has none, or leaves out those it does not know.
type WpLimits = Partial<NonNullable<WfShown['job_limits']>>;
type WpLimitName = keyof WpLimits;
type WpLimit = NonNullable<WpLimits[WpLimitName]>;

// The limits a step's session takes, by its action's handler, in the order of their rows; Fix has those
// of a quick fix too, whose turn runs as that step. The design review is not among them: its session
// takes the factory's setting, which its action's row says.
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
// The words of the limits whose number alone does not say what it is; 0 minutes: no command is watched.
const WP_LIMIT_WORDS: Readonly<Partial<Record<WpLimitName, (value: number) => string>>> = {
  quick_fix_max_lines: wpAtMost, quick_fix_max_files: wpAtMost,
  tool_stall_minutes: (minutes) => (minutes === 0 ? 'not watched' : `ended after ${wpCount(minutes)} ${minutes === 1 ? 'minute' : 'minutes'} with no process running`),
};

// A limit with who set it, in the words of wpPolicyText.
function wpLimitText(name: WpLimitName, { value, from, setting }: WpLimit): string {
  const text = typeof value === 'number' ? (WP_LIMIT_WORDS[name] ?? wpCount)(value) : `${wpCount(value.tokens_per_block)} tokens for every started ${wpCount(value.changed_lines_per_block)} changed lines`;
  return wpPolicyText({ value: text, from, setting }, '');
}

// The rows of an action's settings but for the model and the effort, with the limits of the step's
// session (WP_LIMITS) in them, each once: a limit stands where the action binds its setting, one whose
// setting the action does not bind after the last of those it binds, else at the end. No other row has
// the setting of a limit or the name of one of these, and none, at any step, has a setting of the
// reviews: wpReviewRows says what holds at the steps that go by it. An older projection without job_limits, and a
// step whose session takes none, have the settings alone (one that reads the plan has the plan check's
// turns, which that stage says); a limit an older one does not know has no row.
function wpActionRows(shown: WfShown, step: WorkflowViewStep): WfSettingRow[] {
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
  if (limits === undefined || handler === null || wpReadsPlan(step) || !Object.hasOwn(WP_LIMITS, handler)) {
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

// Who reviews the next job and how closely (job_reviews), by the values' names; an older projection has
// none.
type WpReviews = Partial<NonNullable<WfShown['job_reviews']>>;
type WpReviewName = keyof WpReviews;

// Those a step goes by, by its action's handler, in the order of their rows: the gate and the hand-over
// both go by the sensitive paths.
const WP_REVIEWS: Readonly<Record<string, readonly WpReviewName[]>> = {
  claude_review: ['claude_review'], codex_gate: ['gate_level', 'gate_full_paths', 'sensitive_paths'], handover: ['sensitive_paths'],
};
const WP_REVIEW_NAMES: Readonly<Record<WpReviewName, string>> = {
  claude_review: 'Which Tasks', gate_level: 'When it runs in full', gate_full_paths: 'More paths that make it full', sensitive_paths: 'More sensitive paths',
};
// The words of the two that are no list, by their values.
const WP_REVIEW_WORDS: Readonly<Record<string, string>> = {
  ticket: 'only a Task that asks for it (review: claude)', always: 'every Task but one that asks for Codex alone (review: codex)', every: 'every Task, because the Codex gate is off',
  auto: 'by the risk of the change, and always where it reviews alone', full: 'always',
};

// One of them with who set it, in the words of wpPolicyText; not where the gate is off, as the word that
// somebody set does not count then.
function wpReviewText({ value, from, setting }: NonNullable<WpReviews[WpReviewName]>): string {
  const words = typeof value === 'string' ? WP_REVIEW_WORDS[value] ?? value : value.join(', ') || 'none';
  return value === 'every' ? words : wpPolicyText({ value: words, from, setting }, '');
}

// The rows of a step that reviews or hands over, without a place in a file, as the page has no control
// for them. A Claude review that the workflow turns off has none: the sentence under Enabled says what
// holds. A value the projection does not have has no row.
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

// A step's settings, the job's or one that reads the plan, each with its current value and where it comes from: an agent step's model
// and effort first (wfAgentText), then its action's other settings with the limits of its session
// (wpActionRows), the rest of what the step declares, and last who reviews and how closely (wpReviewRows). An older projection without action_settings
// binds no setting.
function wfStepSettings(shown: WfShown, step: WorkflowViewStep): WfSettingRow[] {
  const at = (field: string): string => `steps.${step.id}.${field}`;
  const agent: WfSettingRow[] = step.executor_kind !== 'agent' ? [] : [['Model', wfAgentText(shown, step, 'model'), at('model')], ['Effort', wfAgentText(shown, step, 'effort'), at('effort')]];
  const named = (id: string): string => {
    const found = wfFind(shown, id);
    return found?.kind === 'step' ? wpStepWords(found.step).name : wpHuman(id);
  };
  const findings = wpStepFindings(step);
  const extra: Array<WfSettingRow | [name: string, text: null, at?: string]> = [
    ['Time limit', step.timeout_ms === null ? null : `${wfDuration(step.timeout_ms)} (this step)`, at('timeout_ms')],
    ['Session', step.session === null ? null : step.session === 'fresh' ? 'a fresh session' : `resumes ${named(step.session.resume)}'s session`, at('session')],
    ['Escalation', step.escalate === null ? null : step.escalate ? 'raises its effort when it stalls' : 'does not escalate', at('escalate')],
    ['Skills', wfSkillsText(step), at('skills')],
    [findings?.label ?? '', findings === null ? null : `${wpItemWords(false, findings.field, findings.item)} · ${step.findings_in ? wfFileWords(step.findings_in) : WF_FACTORY_OWN}`, at('findings')],
    ['Principles', step.principles.length === 0 ? null : step.principles.join(', '), at('principles')],
    ['Budget', step.budget === null ? null : [step.budget.cost_usd === null ? '' : `$${step.budget.cost_usd}`, step.budget.codex_tokens === null ? '' : `${step.budget.codex_tokens} Codex tokens`].filter((part) => part !== '').join(' · ') || 'none', at('budget')],
    ['Quality floor', step.floor === null ? null : WF_FLOORS[step.floor] ?? step.floor, at('floor')],
    ['Optional', step.optional ? 'yes: a workspace may turn it off' : null, at('optional')],
    ['Enabled', step.optional || step.origin === 'inserted' ? wfEnabledText(step) : null, at('enabled')],
    ['Command', step.command, at('command')],
    ['Lock', step.command === null ? null : step.lock ?? 'none', at('lock')],
    ['Ports', step.command === null ? null : step.ports.length === 0 ? 'none' : step.ports.join(', '), at('ports')],
  ];
  return [...agent, ...wpActionRows(shown, step), ...extra.filter((row): row is WfSettingRow => row[1] !== null), ...wpReviewRows(shown, step)];
}

// The skills of a planning stage's agents, a row for each one with a list: the plan check's checkers',
// the plan revision's Codex's, the planner's; and ChatGPT's where they differ from the planner's in the
// planning copy, a row without a place, since the workspace's file cannot change it (for all workspaces
// the two are one list, in the planner's row). None on an older projection.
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

// The plan check's rules: when a check is needed and the story points.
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
  // A setting that the workflow does not name is each workspace's own all the same where the policy says so.
  const registered = (name: string, value: WpRevisionValue | undefined): WorkflowViewSetting | undefined => wpSetting(shown, name)
    ?? (value !== undefined && wpEachOwn(value.value, value.source) ? { name, value: null, source: 'workspaces.json' } : undefined);
  const known = (setting: WorkflowViewSetting | undefined): string | null => (setting === undefined || (setting.value === null && !wpEachOwn(setting.value, setting.source)) ? null : wfSettingText(setting, ''));
  const rounds = registered('plan_revision.rounds', revision?.rounds);
  if (rounds !== undefined || revision != null) {
    const cap = revision?.rounds.source === 'overlay' || revision?.rounds.source === 'shared' ? `${revision.rounds.value} (${wfFileWords(revision.rounds.source)})` : known(rounds);
    const force = known(registered('plan_revision.force_majors', revision?.force_majors)) ?? (revision == null ? null : 'no (plan_revision.force_majors, default)');
    rows.push(['Plan revision', revision?.enabled.value === false || cap === null ? `A Task enters plan revision only when queued; ${wpHere('off')}`
      : `A Task enters plan revision only when queued: ${cap}${force === null ? '' : `; majors alone start the job at the cap: ${force}`}`]);
  }
  return rows;
}

// Who checks a plan, as the buttons and the bar say it.
const WP_CHECKERS: Readonly<Record<string, string>> = { claude: 'Claude alone', codex: 'Codex alone', both: 'Claude and Codex' };
// The words of each executor choice of the plan check in its row.
const WP_EXECUTORS: Readonly<Record<string, string>> = {
  ...WP_CHECKERS,
  both: `${WP_CHECKERS.both}, Claude's check leading`,
  // The default rule follows codexCheckDue (src/task-check-codex.ts): a Claude Code planner makes
  // Codex due whoever wrote the text; otherwise only a text ChatGPT wrote last is not due.
  default: 'Claude; Codex beside it when SF_TASK_CHECK_CODEX is auto and the ticket\'s planner is Claude Code or the Task\'s text was not last written by ChatGPT (the default rule)',
};

// One policy value with who set it: "<value> · set for this workspace" or "<value> · from the shared
// settings" for what a settings file states, "<value> · set for the whole factory (<setting>)" for a
// setting set in the environment, "<value> · the factory's own" otherwise, naming the setting left
// unset. unset: the words of a value left to the executor's own default.
function wpPolicyText(item: WorkflowViewPolicyValue, unset: string, words: (value: string) => string = (value) => value): string {
  const value = item.value === null ? unset : words(item.value);
  if (item.from === 'overlay' || item.from === 'shared') {
    return `${value} · ${wfFileWords(item.from)}`;
  }
  if (item.from === 'setting') {
    return item.value === null && item.setting !== null ? `${item.setting} decides; its value is not known here` : `${value} · ${WF_FACTORY_SET}${item.setting === null ? '' : ` (${item.setting})`}`;
  }
  return `${value} · ${WF_FACTORY_OWN}${item.setting === null ? '' : ` (${item.setting} is not set)`}`;
}

// The plan check's settings for the selected workspace, each with its value and where it comes from;
// "Codex beside Claude" only while the default rule decides who checks; a model and an effort
// without a value of their own by wpUnsetText. Claude's turns bring their own place in the workspace's
// file, as they are none of the values of the rail and the form (wpStageValues, wpStageChosen); the budget
// of rule files has none, since it counts for a Start whoever checks. An older answer has neither.
function wpPolicyRows(policy: WorkflowViewCheckPolicy): WfSettingRow[] {
  const { claude: { max_turns: turns }, rules_max_bytes: budget } = policy;
  const agent = (codex: boolean, field: WpField): string => {
    const item = policy[codex ? 'codex' : 'claude'][field];
    return item.value === null && item.from === 'default' ? wpUnsetText(codex, field, item.setting) : wpPolicyText(item, '', (value) => wpFieldWords(field, value));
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

// One value of the plan revision's policy with who set it: "<value> · set for this workspace" for what
// the workspace's file states (wfFileWords has the words for the shared one), "<value>
// (workspaces.json: <name>)", "<value> · set for the whole factory (SF_CODEX_MODEL)" for a setting set in the
// environment, else "<value> · the factory's own (<why>)". unset: the words of a value left null, but
// of each workspace's own (wpEachOwn).
function wpRevisionText(item: WpRevisionValue, registry: string, unset: string, why: string): string {
  const value = wpEachOwn(item.value, item.source) ? WP_EACH_OWN : item.value === null ? unset : typeof item.value === 'boolean' ? (item.value ? 'on' : 'off') : String(item.value);
  if (item.source === 'overlay' || item.source === 'shared') {
    return `${value} · ${wfFileWords(item.source)}`;
  }
  if (item.source === 'workspaces.json') {
    return `${value} (workspaces.json: ${registry})`;
  }
  return item.source === 'default' ? `${value} · ${WF_FACTORY_OWN} (${why})` : `${value} · ${WF_FACTORY_SET} (${item.source})`;
}

// The plan revision's settings for the selected workspace, each with its value and who set it, the
// rounds nobody set with where to set them; Codex's model and effort without a value of their own by
// wpUnsetText.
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

// The settings the plan check's policy rows already say, left out of its list of settings.
const WF_POLICY_SETTINGS: ReadonlySet<string> = new Set(['SF_TASK_CHECK_AUTO', 'SF_REVIEW_MODEL', 'SF_REVIEW_EFFORT', 'SF_TASK_CHECK_CODEX']);
// The settings that the plan revision's policy rows already say, left out of its list too.
const WF_REVISION_SETTINGS: ReadonlySet<string> = new Set(['plan_revision.rounds', 'plan_revision.force_majors']);
// The names of a stage's settings in words.
const WF_STAGE_SETTINGS: Readonly<Record<string, string>> = { 'plan_revision.rounds': 'Rounds', 'plan_revision.force_majors': 'Majors alone start the job at the cap', auto_land: 'The factory merges by itself', test_command: 'Check command' };

// The settings of a stage, of the planning or after the job: the policy of the plan check or the plan revision for the workspace, the
// skills of the stage's agents and the check's rules, then each
// setting the stage reads with its value and source where the page knows it, else the code that
// reads it; the plan revision's without its policy "off in this workspace"; the plan approval's mode
// and the plan source, each with its source.
function wfStageSettings(shown: WfShown, stage: WorkflowViewPlanningStage): WfSettingRow[] {
  // A policy's rows have the names of its values, each once; a row may bring its place itself.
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
    // The row of Claude's turns says it, but for an older answer, which has no such row.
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
