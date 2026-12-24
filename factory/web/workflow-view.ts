// workflow-view.js, the dashboard's script right after workflow-planning.js (DASHBOARD_SCRIPTS in
// src/dashboard.ts), built from web/workflow-view.ts into dist/web/: the Workflow page (#workflow),
// beside Goals. "How a ticket reaches main": a registered workspace's effective workflow (its
// template with the shared settings and the workspace's overlay, api/workflows) on one rail from the request to the
// hand-over, drawn by workflow-planning.js: the planning, the Start rule and the job. Above it "Who
// does what", whose chips highlight an actor's rows, and Show step IDs; at the top right the
// workspace, Edit and Show YAML. Beside the rail a sticky panel: "Where you act", links to the
// user's own steps, until a step is selected, then that step's details in order: what it does with
// its actor, when it runs, its settings with their current values and sources, a planning stage's
// routes in words or a job step's "By itself", "When it stops for you" and "Your answers"
// (workflow-stops.js), what the workspace overlay may change on it, whether it is the template's or
// an inserted step, and its ID only with Show step IDs. Close (and Escape, routing.js) goes back to "Where you act" and
// puts the focus on the step's name. The YAML pane numbers the read-only definition, the selected
// step's lines marked and, when the selection changes or the pane opens, scrolled into view. The
// arrows, Home and End move the focus and the selection between the steps' names.
//
// The workspace shown is the one chosen on this page, kept in localStorage (WF_WORKSPACE_KEY);
// without a choice the read names none and the server shows its default (software-factory when
// registered, else the first). A kept choice the server no longer knows (an empty 404) is forgotten
// and the default read at once, without an error. Each open, change of workspace and Retry reads
// again, clearing the rail and the panel until the answer, and an answer to an older read or to a
// page left is dropped. Where the answer says can_edit_overlay, Edit opens the workspace's overlay
// in the editor (workflow-editor.js), which draws its validated draft's rail, panel and YAML with
// these same functions (wfShown is then the draft's projection). Every string of the answer is set
// as text. A classic script, loaded in order with defer, sharing the page's globals with the others.
// This file has no import or export on purpose: the compiler keeps it a script, so its top-level
// names stay the page's globals.
'use strict';

const WF_WORKSPACE_KEY = 'sf-workflow-workspace';

// The page's state: the workspace shown (null until an answer names one), the one chosen (asked for
// by name; null: the server's default; undefined until read from the store), the registered
// workspaces as last read, the selection read (null while a read runs), a read's error, the read
// under way, the step selected (its key: a job step's ID, "plan:<id>" for a planning stage),
// whether its details and the YAML pane are open, and Codex's own model and effort of the last
// answer (nulls without them), with which the editor's draft is drawn too.
const wf: {
  workspace: string | null;
  chosen: string | null | undefined;
  workspaces: string[];
  selection: WorkflowViewSelection | null;
  loading: boolean;
  error: string | null;
  load: number;
  step: string | null;
  inspector: boolean;
  yaml: boolean;
  canEdit: boolean;
  codex: WpCodexDefaults;
} = { workspace: null, chosen: undefined, workspaces: [], selection: null, loading: false, error: null, load: 0, step: null, inspector: false, yaml: false, canEdit: false, codex: WP_NO_CODEX };

type WfShown = Extract<WorkflowViewSelection, { state: 'ok' }>;

function openWorkflow(): void {
  if (ui.job !== null) {
    leaveJob();
  }
  if (state.drawer !== null) {
    hideDrawer();
  }
  ui.screen = 'workflow';
  ui.job = null;
  ui.ticket = null;
  ui.pending = false;
  byId('board').hidden = true;
  byId('job').hidden = true;
  byId('ticket').hidden = true;
  leavePages();
  byId('workflow').hidden = false;
  setHash();
  wf.chosen ??= store.get(WF_WORKSPACE_KEY);
  void loadWorkflowView();
  byId('workflow').querySelector<HTMLElement>('[data-back]')?.focus();
}

// The page left: an answer still under way is dropped.
function leaveWorkflow(): void {
  wf.load += 1;
  wf.loading = false;
  leaveWorkflowEditor();
}

// One read of the chosen workspace (the server's default without a choice); its answer is applied
// only when it is the last read and the page is shown. A chosen workspace the server does not know
// is forgotten and the default read instead.
async function loadWorkflowView(): Promise<void> {
  wf.load += 1;
  const load = wf.load;
  wf.loading = true;
  wf.selection = null;
  wf.error = null;
  renderWorkflow();
  const asked = wf.chosen ?? null;
  const path = `api/workflows${asked === null ? '' : `?workspace=${encodeURIComponent(asked)}`}`;
  try {
    const data = payload<WorkflowViewPayload>(await getText(path));
    if (load !== wf.load || ui.screen !== 'workflow') {
      return;
    }
    wf.workspaces = data.workspaces;
    wf.selection = data.selection;
    wf.canEdit = data.can_edit_overlay;
    wf.codex = data.codex_defaults ?? WP_NO_CODEX;
    wf.workspace = data.selection?.workspace ?? null;
    const shown = wfShown();
    if (shown === null || wf.step === null || wfFind(shown, wf.step) === undefined) {
      wf.step = null;
      wf.inspector = false;
    }
  } catch (error) {
    if (load !== wf.load || ui.screen !== 'workflow') {
      return;
    }
    const message = errorMessage(error);
    if (message.endsWith(': HTTP 404') && asked !== null) {
      store.remove(WF_WORKSPACE_KEY);
      wf.chosen = null;
      wf.workspace = null;
      wf.step = null;
      wf.inspector = false;
      void loadWorkflowView();
      return;
    }
    wf.error = message;
  }
  wf.loading = false;
  renderWorkflow();
}

// The workflow drawn: the editor's draft's projection while the editor is open (null while its
// draft is checked or refused), else the selection read when it is valid.
const wfShown = (): WfShown | null => (workflowEditorOpen() ? workflowEditorProjection() : wf.selection !== null && wf.selection.state === 'ok' ? wf.selection : null);

// What a key selects: a planning stage, or a job step with the groups around it (outermost first).
type WfFound = { kind: 'stage'; stage: WorkflowViewPlanningStage } | { kind: 'step'; step: WorkflowViewStep; groups: WorkflowViewGroup[] };

function wfFind(shown: WfShown, key: string): WfFound | undefined {
  if (key.startsWith('plan:')) {
    const stage = shown.planning?.stages.find((item) => `plan:${item.id}` === key && !WP_FOLDED.has(item.id));
    return stage === undefined ? undefined : { kind: 'stage', stage };
  }
  const tree = wpTree(shown.nodes);
  const walk = (node: WpTree, around: WorkflowViewGroup[]): WfFound | undefined => {
    if (node.node.type === 'step') {
      return node.node.id === key ? { kind: 'step', step: node.node, groups: around } : undefined;
    }
    const group = node.node;
    for (const child of node.children) {
      const found = walk(child, [...around, group]);
      if (found !== undefined) {
        return found;
      }
    }
    return undefined;
  };
  return tree === null ? undefined : walk(tree, []);
}

// A step chosen on the rail or in "Where you act": selected, its details opened.
function selectWorkflowStep(key: string, focus = false): void {
  const shown = wfShown();
  if (shown === null || wfFind(shown, key) === undefined) {
    return;
  }
  wf.step = key;
  wf.inspector = true;
  wfSync(true);
  if (focus) {
    wfStepButton(key)?.focus();
  }
}

const wfStepButton = (key: string): HTMLElement | undefined =>
  [...byId('workflow').querySelectorAll<HTMLElement>('button[data-wfstep]')].find((node) => node.dataset.wfstep === key);

function workflowInspectorShown(): boolean {
  return ui.screen === 'workflow' && wf.inspector && wf.step !== null && wfShown() !== null;
}

// The details closed: the panel shows "Where you act", the step stays selected and its name has
// the focus.
function closeWorkflowInspector(): void {
  wf.inspector = false;
  wfSync();
  if (wf.step !== null) {
    wfStepButton(wf.step)?.focus();
  }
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
// null value; format: how a value is said.
function wfSettingText(setting: WorkflowViewSetting, unset: string, format: (value: string | number) => string = String): string {
  const value = setting.value === null ? unset : typeof setting.value === 'boolean' ? (setting.value ? 'yes' : 'no') : format(setting.value);
  return `${value} (${setting.name}${setting.source === null ? '' : `, ${setting.source}`})`;
}

// An action setting's field in words.
const WF_FIELDS: Readonly<Record<string, string>> = {
  max_turns: 'Turn limit', turn_limit_continues: 'Continues after the turn limit', session: 'Fix session', timeout_ms: 'Time limit',
  tokens_per_2000_changed_lines: 'Tokens per 2000 changed lines', joint_stalled_rounds: 'Rounds without progress', lane: 'Test lane',
  merged: 'Tests on the merged change', ports: 'The workspace\'s end-to-end ports', chrome: 'Browser', skill: 'Last review skill', mode: 'Hand-over in this workspace', default_mode: 'Hand-over by default',
};
const WF_FLOORS: Readonly<Record<string, string>> = { tests: 'the tests must pass', e2e: 'the end-to-end specs must pass', review: 'a review must pass', evidence: 'the evidence must be there' };

// A settings file in words, by the source a value names.
const WF_FILES = { shared: 'Shared settings', overlay: 'Workspace overlay' } as const;

// An agent step's model or effort with where it comes from: the step's own literal ("this step", with
// the settings file that set it unless it is the template's), else its action's setting, else what
// decides without them (wpUnsetText).
function wfAgentText(shown: WfShown, step: WorkflowViewStep, field: WpField): string {
  const literal = step[field];
  if (literal !== null) {
    const file = step[`${field}_in`];
    return `${wpFieldWords(field, literal)} (this step${file ? `, ${WF_FILES[file]}` : ''})`;
  }
  const setting = wpBoundSetting(shown, step, field);
  return setting !== undefined && setting.value !== null ? wfSettingText(setting, '', (value) => wpFieldWords(field, String(value)))
    : wpUnsetText(step.executor_handler === 'codex', field, setting?.name ?? null);
}

// A step's skills with where they come from: its own list (the settings file that set it named, as a
// model's), else its role's in Settings; none for a step whose launch uses none. An older projection
// without skills_from names a list alone.
function wfSkillsText(step: WorkflowViewStep): string | null {
  if (step.skills_from == null) {
    return step.skills.length === 0 ? null : step.skills.join(', ');
  }
  const own = `this step${step.skills_in ? `, ${WF_FILES[step.skills_in]}` : ''}`;
  return `${step.skills.join(', ') || 'none'} (${step.skills_from === 'step' ? own : 'Settings → Skills'})`;
}

// A job step's settings, each with its current value and where it comes from: an agent step's model
// and effort first (wfAgentText), then its action's other settings and the rest of what the step
// declares. An older projection without action_settings binds no setting.
function wfStepSettings(shown: WfShown, step: WorkflowViewStep): Array<[string, string]> {
  const rows: Array<[string, string]> = step.executor_kind !== 'agent' ? [] : [['Model', wfAgentText(shown, step, 'model')], ['Effort', wfAgentText(shown, step, 'effort')]];
  for (const { field, setting } of step.action_settings ?? []) {
    const found = wpSetting(shown, setting);
    if (field === 'model' || field === 'effort' || found === undefined || (field === 'timeout_ms' && step.timeout_ms !== null)) {
      continue;
    }
    rows.push([WF_FIELDS[field] ?? wpHuman(field), wfSettingText(found, 'not set', (value) => (field.endsWith('timeout_ms') && typeof value === 'number' ? wfDuration(value) : String(value)))]);
  }
  const named = (id: string): string => {
    const found = wfFind(shown, id);
    return found?.kind === 'step' ? wpStepWords(found.step).name : wpHuman(id);
  };
  const extra: Array<[string, string | null]> = [
    ['Time limit', step.timeout_ms === null ? null : `${wfDuration(step.timeout_ms)} (this step)`],
    ['Session', step.session === null ? null : step.session === 'fresh' ? 'a fresh session' : `resumes ${named(step.session.resume)}'s session`],
    ['Escalation', step.escalate === null ? null : step.escalate ? 'raises its effort when it stalls' : 'does not escalate'],
    ['Skills', wfSkillsText(step)],
    ['Principles', step.principles.length === 0 ? null : step.principles.join(', ')],
    ['Budget', step.budget === null ? null : [step.budget.cost_usd === null ? '' : `$${step.budget.cost_usd}`, step.budget.codex_tokens === null ? '' : `${step.budget.codex_tokens} Codex tokens`].filter((part) => part !== '').join(' · ') || 'none'],
    ['Quality floor', step.floor === null ? null : WF_FLOORS[step.floor] ?? step.floor],
    ['Optional', step.optional ? 'yes: a workspace may turn it off' : null],
    ['Enabled', step.optional ? (step.enabled ? 'on' : 'off in this workspace') : null],
    ['Command', step.command],
    ['Lock', step.command === null ? null : step.lock ?? 'none'],
    ['Ports', step.command === null ? null : step.ports.length === 0 ? 'none' : step.ports.join(', ')],
  ];
  return [...rows, ...extra.filter((row): row is [string, string] => row[1] !== null)];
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
    rows.push(['Story points', 'On the workflow engine, when a plan lacks points: and has no Jira estimate usable on the scale (1, 2, 3, 5, 8, 13), Plan check can propose points or advise a split. Off-scale Jira estimates round up, with split advice above 13. Approved numeric proposals are saved.']);
  }
  const rounds = wpSetting(shown, 'plan_revision.rounds');
  const majors = wpSetting(shown, 'plan_revision.force_majors');
  const revision = shown.planning?.stages.find((item) => item.revision_policy !== null)?.revision_policy;
  if (rounds !== undefined || revision != null) {
    const cap = revision?.rounds.source === 'overlay' || revision?.rounds.source === 'shared' ? `${revision.rounds.value} (planning.plan_revision.rounds, ${WF_FILES[revision.rounds.source]})`
      : rounds === undefined || rounds.value === null ? null : wfSettingText(rounds, '');
    const force = majors !== undefined && majors.value !== null ? wfSettingText(majors, 'no')
      : revision == null ? null : 'no (plan_revision.force_majors, default)';
    rows.push(['Plan revision', revision?.enabled.value === false || cap === null ? 'A Task enters plan revision only when queued; off in this workspace'
      : `A Task enters plan revision only when queued: ${cap}${force === null ? '' : `; majors alone start the job at the cap: ${force}`}`]);
  }
  return rows;
}

// The words of each executor choice of the plan check.
const WP_EXECUTORS: Readonly<Record<string, string>> = {
  claude: 'Claude alone',
  codex: 'Codex alone',
  both: 'Claude and Codex, Claude\'s check leading',
  // The default rule follows codexCheckDue (src/task-check-codex.ts): a Claude Code planner makes
  // Codex due whoever wrote the text; otherwise only a text ChatGPT wrote last is not due.
  default: 'Claude; Codex beside it when SF_TASK_CHECK_CODEX is auto and the ticket\'s planner is Claude Code or the Task\'s text was not last written by ChatGPT (the default rule)',
};

// One policy value with where it comes from: "<value> (Workspace overlay)" or "<value> (Shared
// settings)" for what a settings file states, "<value> (inherited from <setting>)" for a setting set
// in the environment, "<value> (inherited from the default)" otherwise, naming the setting left
// unset. unset: the words of a value left to the executor's own default.
function wpPolicyText(item: WorkflowViewPolicyValue, unset: string, words: (value: string) => string = (value) => value): string {
  const value = item.value === null ? unset : words(item.value);
  if (item.from === 'overlay' || item.from === 'shared') {
    return `${value} (${WF_FILES[item.from]})`;
  }
  if (item.from === 'setting') {
    return item.value === null && item.setting !== null ? `${item.setting} decides; its value is not known here` : `${value} (inherited from ${item.setting ?? 'its setting'})`;
  }
  return `${value} (inherited from the default${item.setting === null ? '' : `: ${item.setting} is not set`})`;
}

// The plan check's settings for the selected workspace, each with its value and where it comes from;
// "Codex beside Claude" only while the default rule decides who checks; Codex's model and effort
// without a value of their own by wpUnsetText.
function wpPolicyRows(policy: WorkflowViewCheckPolicy): Array<[string, string]> {
  const codex = (field: WpField): string => {
    const item = policy.codex[field];
    return item.value === null ? wpUnsetText(true, field, item.setting) : wpPolicyText(item, '', (value) => wpFieldWords(field, value));
  };
  return [
    ['Automatic checks in this workspace', wpPolicyText(policy.enabled, 'on')],
    ['Automatic checks on this machine', wpPolicyText(policy.automatic, 'on')],
    ['Who checks', wpPolicyText(policy.executor, WP_EXECUTORS.default!, (value) => WP_EXECUTORS[value] ?? value)],
    ...(policy.codex_beside === null ? [] : [['Codex beside Claude', wpPolicyText(policy.codex_beside, 'off')] as [string, string]]),
    ['Claude model', wpPolicyText(policy.claude.model, 'Claude Code\'s default model', wpModelName)],
    ['Claude effort', wpPolicyText(policy.claude.effort, 'high')],
    ['Codex model', codex('model')],
    ['Codex effort', codex('effort')],
  ];
}

type WpRevisionValue = WorkflowViewRevisionPolicy[keyof WorkflowViewRevisionPolicy];

// One value of the plan revision's policy with its setting's name and where it comes from: "<value>
// (Workspace overlay: planning.plan_revision.<field>)" for what the overlay states ("Shared settings"
// for the shared file), "<value> (workspaces.json: <name>)", "<value> (inherited from SF_CODEX_MODEL)" for a setting set in the
// environment, else "<value> (default: <why>)". unset: the words of a value left null.
function wpRevisionText(item: WpRevisionValue, field: string, registry: string, unset: string, why: string): string {
  const value = item.value === null ? unset : typeof item.value === 'boolean' ? (item.value ? 'on' : 'off') : String(item.value);
  if (item.source === 'overlay' || item.source === 'shared') {
    return `${value} (${WF_FILES[item.source]}: planning.plan_revision.${field})`;
  }
  if (item.source === 'workspaces.json') {
    return `${value} (workspaces.json: ${registry})`;
  }
  return item.source === 'default' ? `${value} (default: ${why})` : `${value} (inherited from ${item.source})`;
}

// The plan revision's settings for the selected workspace, each with its value, its setting's name
// and where it comes from; Codex's model and effort without a value of their own by wpUnsetText.
function wpRevisionRows(policy: WorkflowViewRevisionPolicy): Array<[string, string]> {
  const codex = (field: WpField, setting: string): string => (policy[field].value === null ? wpUnsetText(true, field, setting) : wpRevisionText(policy[field], field, 'plan_revision', '', ''));
  return [
    ['Revision in this workspace', wpRevisionText(policy.enabled, 'enabled', 'plan_revision', 'off', 'no plan_revision in workspaces.json')],
    ['Rounds', wpRevisionText(policy.rounds, 'rounds', 'plan_revision.rounds', 'not set', 'set planning.plan_revision.rounds here or plan_revision.rounds in workspaces.json')],
    ['Who revises', wpRevisionText(policy.executor, 'executor', 'plan_revision', 'codex', 'Codex, the only one')],
    ['Codex model', codex('model', 'SF_CODEX_MODEL')],
    ['Codex effort', codex('effort', 'SF_CODEX_EFFORT')],
    ['Start anyway with majors left at the cap', wpRevisionText(policy.force_majors, 'force_majors', 'plan_revision.force_majors', 'off', 'plan_revision.force_majors is not set in workspaces.json')],
  ];
}

// The settings the plan check's policy rows already say, left out of its list of settings.
const WF_POLICY_SETTINGS: ReadonlySet<string> = new Set(['SF_TASK_CHECK_AUTO', 'SF_REVIEW_MODEL', 'SF_REVIEW_EFFORT', 'SF_TASK_CHECK_CODEX']);
const WF_STAGE_SETTINGS: Readonly<Record<string, string>> = { 'plan_revision.rounds': 'Rounds', 'plan_revision.force_majors': 'Majors alone start the job at the cap' };

// A planning stage's settings: the plan check's policy for the workspace and its rules, then each
// setting the stage reads with its value and source where the page knows it, else the code that
// reads it; the plan revision's without its policy "off in this workspace"; the plan approval's mode
// and the plan source, each with its source.
function wfStageSettings(shown: WfShown, stage: WorkflowViewPlanningStage): Array<[string, string]> {
  const rows: Array<[string, string]> = stage.policy === null ? [] : [...wpPolicyRows(stage.policy), ...wfCheckRules(stage, shown)];
  if (stage.revision_policy !== null) {
    rows.push(...wpRevisionRows(stage.revision_policy));
  }
  if (stage.approval_mode !== null) {
    rows.push(['Approval mode', wpPolicyText(stage.approval_mode, 'advisory')]);
  }
  if (stage.planning_source !== null) {
    rows.push(['Plan source', wpPolicyText(stage.planning_source, 'planner', (value) => (value === 'jira' ? 'a Jira issue' : 'a planner session'))]);
  }
  for (const setting of stage.settings) {
    if (stage.policy !== null && (WF_POLICY_SETTINGS.has(setting.name) || setting.name.startsWith('check:'))) {
      continue;
    }
    if (stage.revision_policy !== null && Object.hasOwn(WF_STAGE_SETTINGS, setting.name)) {
      continue;
    }
    const found = wpSetting(shown, setting.name);
    const label = WF_STAGE_SETTINGS[setting.name] ?? setting.name;
    rows.push([label, found === undefined ? `read by ${setting.readers.join(', ')}` : setting.name.startsWith('plan_revision.') && found.value === null ? 'off in this workspace' : wfSettingText(found, 'not set')]);
  }
  return rows;
}

const wfLower = (text: string): string => `${text.charAt(0).toLowerCase()}${text.slice(1)}`;

// A list of lines, one item each.
function wfLines(className: string, lines: readonly string[]): HTMLElement {
  const list = el('ul', className);
  list.append(...lines.map((line) => el('li', '', line)));
  return list;
}

// A job step's routes and stops (workflow-stops.js), each part only when it has something: what
// happens by itself, when it stops for the user and the user's answers there, for the step and the
// groups around it.
function wfStepStops(shown: WfShown, step: WorkflowViewStep, groups: readonly WorkflowViewGroup[]): HTMLElement[] {
  const nodes = new Set([step.id, ...groups.map((group) => group.id)]);
  const itself = wpByItself(shown, nodes);
  const reasons = wpStopReasons(shown, nodes);
  const answers = wpYourAnswers(shown, nodes);
  return [
    ...(itself.length === 0 ? [] : [wfPart('By itself', wfLines('wf-routes', itself))]),
    ...(reasons.length === 0 ? [] : [wfPart('When it stops for you', wfLines('wf-reasons', reasons))]),
    ...(answers.length === 0 ? [] : [wfPart('Your answers', wfList(answers, 'wf-dl wf-answers'))]),
  ];
}

// A planning stage's routes in words: its loop and the loops back to it.
function wfStageRoutes(shown: WfShown, stage: WorkflowViewPlanningStage): string[] {
  const stages = shown.planning?.stages ?? [];
  const label = (id: string): string => stages.find((item) => item.id === id)?.label ?? wpHuman(id);
  return stages.filter((item) => item.loop !== null && (item.id === stage.id || item.loop.to === stage.id)).map((item) => {
    const loop = item.loop!;
    return `${item.label}: back to ${label(loop.to)}, ${!loop.enabled || loop.rounds === null ? 'off in this workspace' : `up to ${loop.rounds} round${loop.rounds === 1 ? '' : 's'}`}.`;
  });
}

const WF_OVERLAY_RULE = 'A workspace overlay may change "a step\'s fields, an optional step on or off, a step added after a named one."';

// A titled part of the details.
function wfPart(title: string, ...content: HTMLElement[]): HTMLElement {
  const part = el('section', 'wf-part');
  part.append(el('h4', '', title), ...content);
  return part;
}

function wfList(rows: ReadonlyArray<[string, string]>, className = 'wf-dl'): HTMLElement {
  const list = el('dl', className);
  for (const [name, value] of rows) {
    list.append(el('dt', '', name), el('dd', '', value));
  }
  return list;
}

// The details of what is selected, in order: what it does with its actor, when it runs, its
// settings, a planning stage's routes or a job step's routes and stops (wfStepStops), what the
// overlay may change, its origin and, with Show step IDs, its ID.
function wfDetails(shown: WfShown, found: WfFound): HTMLElement[] {
  const stage = found.kind === 'stage' ? found.stage : null;
  const step = found.kind === 'step' ? found.step : null;
  const groups = found.kind === 'step' ? found.groups : [];
  const inParallel = groups.some((group) => group.kind === 'parallel');
  const words = step === null ? { name: stage!.label, when: stage!.when, does: stage!.does } : wpStepWords(step, inParallel ? '' : 'In sequence');
  const actors = step === null ? wpStageActors(stage!) : [wpStepActor(step)];
  const purpose = el('p', 'wf-purpose');
  for (const actor of actors) {
    purpose.append(el('span', `wp-tag wp-a-${actor.token}`, actor.name), document.createTextNode(' '));
  }
  purpose.append(document.createTextNode(words.does));
  // Without a timing of its own, a step in a parallel group runs at once with its siblings, or, in a
  // sequential branch of one, after the step before it in that branch.
  const branch = inParallel && groups.at(-1)?.kind === 'sequential';
  const when = words.when !== '' ? words.when : branch ? 'in order within its branch, beside the group\'s other branches' : inParallel ? 'at once with the other steps of its group' : 'in sequence';
  const parts: HTMLElement[] = [purpose, el('p', 'wf-when', `Runs ${wfLower(when)}.`)];
  const settings = step === null ? wfStageSettings(shown, stage!) : wfStepSettings(shown, step);
  parts.push(wfPart('Settings', settings.length === 0 ? el('p', 'muted fs12', 'It has no settings of its own.') : wfList(settings)));
  const routes = step === null ? wfStageRoutes(shown, stage!) : [];
  if (routes.length > 0) {
    parts.push(wfPart('Routes', wfLines('wf-routes', routes)));
  }
  if (step !== null) {
    parts.push(...wfStepStops(shown, step, groups));
  }
  const paths = step === null ? stage!.overlay_paths : step.overlay_paths;
  const overlay = paths.length === 0 ? [el('p', 'muted fs12', 'Nothing: the planning is the template\'s.')] : [el('p', 'fs12', WF_OVERLAY_RULE), (() => {
    const list = el('ul', 'wf-paths');
    list.append(...paths.map((path) => {
      const item = el('li');
      item.append(el('code', '', path));
      if (path === 'insert_after[].step' && step !== null) {
        // The ID itself only behind Show step IDs.
        item.append(document.createTextNode(` (the entry whose step.id is ${wp.ids ? step.id : 'this step\'s ID'})`));
      }
      return item;
    }));
    return list;
  })()];
  parts.push(wfPart('What the workspace overlay may change', ...overlay));
  parts.push(el('p', 'wf-origin', step !== null && step.origin === 'inserted' ? 'Inserted step' : 'Template step'));
  if (wp.ids) {
    const id = el('p', 'wf-stepid muted fs12', 'Step ID ');
    id.append(el('code', '', step === null ? stage!.id : step.id));
    parts.push(id);
  }
  return parts;
}

// "Where you act": a link to each of the user's own steps, with when it runs.
function wfWhereYouAct(shown: WfShown): HTMLElement[] {
  const links: Array<{ key: string; name: string; when: string }> = [];
  for (const row of shown.planning === null ? [] : wpPlanningRows(shown.planning)) {
    const stage = shown.planning!.stages.find((item) => item.id === row.id)!;
    if (row.key !== null && (stage.user || row.subs.some((sub) => 'stage' in sub && sub.stage.user))) {
      links.push({ key: row.key, name: row.name, when: row.when });
    }
  }
  for (const row of wpJobRows(shown).rows) {
    const subs = row.subs.flatMap((sub) => ('step' in sub ? [[sub.key, wpStepActor(sub.step), wpStepWords(sub.step).name, wpStepWords(sub.step).when] as const] : []));
    for (const [key, actor, name, when] of row.key !== null ? [[row.key, row.actors[0], row.name, row.when] as const, ...subs] : row.cards.map((card) => [card.key, card.actor, card.name, card.when] as const)) {
      if (actor?.token === 'you') {
        links.push({ key, name, when });
      }
    }
  }
  const lede = el('p', 'fs13', links.length === 0 ? 'Everything runs by itself. Select a step to see what drives it.' : 'Everything else runs by itself. Select a step to see what drives it.');
  const list = el('ul', 'wf-acts');
  for (const link of links) {
    const item = el('li');
    const pick = button('wf-act', link.name, { wfact: link.key });
    pick.addEventListener('click', () => selectWorkflowStep(link.key, true));
    item.append(pick);
    if (link.when !== '') {
      item.append(el('span', 'muted', ` ${link.when}`));
    }
    list.append(item);
  }
  return [el('h3', '', 'Where you act'), lede, list];
}

// The selection drawn where it shows: the names' pressed state, the actor's highlight, the IDs, the
// panel and the YAML pane's marked lines, with scroll their first one scrolled into view while the
// pane is open.
function wfSync(scroll = false): void {
  const page = byId('workflow');
  const shown = wfShown();
  for (const node of page.querySelectorAll<HTMLElement>('button[data-wfstep]')) {
    node.setAttribute('aria-pressed', String(node.dataset.wfstep === wf.step));
  }
  for (const node of page.querySelectorAll<HTMLElement>('[data-actors]')) {
    node.classList.toggle('wp-dim', wp.actor !== null && !(node.dataset.actors ?? '').split(' ').includes(wp.actor));
  }
  for (const node of page.querySelectorAll<HTMLElement>('button[data-wfactor]')) {
    node.setAttribute('aria-pressed', String(node.dataset.wfactor === wp.actor));
  }
  for (const node of page.querySelectorAll<HTMLElement>('.wp-id')) {
    node.hidden = !wp.ids;
  }
  const inspector = page.querySelector<HTMLElement>('.wf-inspector');
  const found = shown === null || wf.step === null ? undefined : wfFind(shown, wf.step);
  if (inspector !== null && shown !== null) {
    inspector.replaceChildren();
    if (wf.inspector && found !== undefined) {
      const head = el('div', 'wf-ihead');
      head.append(el('h3', '', found.kind === 'stage' ? found.stage.label : wpStepWords(found.step).name));
      const close = button('btn small', 'Close', { wf: 'close' });
      close.setAttribute('aria-label', 'Close the details');
      close.addEventListener('click', closeWorkflowInspector);
      head.append(close);
      inspector.setAttribute('aria-label', 'Step details');
      inspector.append(head, ...wfDetails(shown, found));
    } else {
      inspector.setAttribute('aria-label', 'Where you act');
      inspector.append(...wfWhereYouAct(shown));
    }
  }
  const range = shown !== null && wf.step !== null && Object.hasOwn(shown.lines, wf.step) ? shown.lines[wf.step] : undefined;
  let first: HTMLElement | undefined;
  for (const line of page.querySelectorAll<HTMLElement>('.wf-yaml li')) {
    const number = Number(line.dataset.line);
    const marked = range !== undefined && number >= range.start && number <= range.end;
    line.classList.toggle('hl', marked);
    if (marked && first === undefined) {
      first = line;
    }
  }
  if (scroll && wf.yaml) {
    first?.scrollIntoView({ block: 'nearest' });
  }
}

// The arrows, Home and End move the focus and the selection between the steps' names.
function wfKey(event: KeyboardEvent): void {
  const buttons = [...byId('workflow').querySelectorAll<HTMLElement>('.wp-railcard button[data-wfstep]')];
  const at = buttons.findIndex((node) => node === document.activeElement);
  const to = event.key === 'ArrowDown' ? at + 1 : event.key === 'ArrowUp' ? at - 1 : event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : null;
  if (to === null || at < 0 || event.altKey || event.ctrlKey || event.metaKey) {
    return;
  }
  const next = buttons[Math.max(0, Math.min(buttons.length - 1, to))];
  event.preventDefault();
  if (next?.dataset.wfstep !== undefined) {
    selectWorkflowStep(next.dataset.wfstep, true);
  }
}

// A line of the YAML with its key marked: the indent and list dash, the key, the rest.
function wfYamlLine(text: string): HTMLElement {
  const code = el('code');
  const match = /^(\s*(?:- )?)([A-Za-z_][A-Za-z0-9_.-]*)(:)(.*)$/.exec(text);
  if (match === null) {
    code.textContent = text;
    return code;
  }
  code.append(document.createTextNode(match[1]!), el('span', 'wf-yk', match[2]), document.createTextNode(`${match[3]}${match[4]}`));
  return code;
}

// The YAML pane, headed and labelled "Show YAML" as its toggle is: the definition's lines, numbered.
function wfYaml(shown: WfShown): HTMLElement {
  const pane = el('section', 'wf-def');
  pane.setAttribute('aria-label', 'Show YAML');
  pane.hidden = !wf.yaml;
  const files = [...(shown.shared ? ['the shared settings'] : []), ...(shown.overlay ? ['the workspace overlay'] : [])];
  pane.append(el('h3', '', 'Show YAML'), el('p', 'muted fs12', `Read-only: template ${shown.template_id}, schema version ${shown.schema_version}, ${files.length === 0 ? 'no workspace overlay' : `with ${files.join(' and ')}`}; without command bodies, credentials or settings' values.`));
  const list = el('ol', 'wf-yaml');
  shown.yaml.replace(/\n$/, '').split('\n').forEach((text, index) => {
    const line = el('li');
    line.dataset.line = String(index + 1);
    line.append(el('span', 'ln', String(index + 1)), wfYamlLine(text));
    list.append(line);
  });
  pane.append(list);
  return pane;
}

// "Who does what": a chip per actor, highlighting its rows; Show step IDs at the right.
function wfWho(shown: WfShown): HTMLElement {
  const bar = el('div', 'wf-who');
  bar.append(el('span', 'wf-wholabel', 'Who does what'));
  for (const actor of wpActorsOf(shown)) {
    const chip = button(`wp-chip wp-a-${actor.token}`, actor.name, { wfactor: actor.token, wf: `actor-${actor.token}` });
    chip.setAttribute('aria-pressed', String(wp.actor === actor.token));
    chip.addEventListener('click', () => {
      wp.actor = wp.actor === actor.token ? null : actor.token;
      wfSync();
    });
    bar.append(chip);
  }
  const toggle = el('label', 'wp-toggle');
  const box = el('input');
  box.type = 'checkbox';
  box.checked = wp.ids;
  box.dataset.wf = 'ids';
  box.addEventListener('change', () => {
    wp.ids = box.checked;
    wfSync();
  });
  toggle.append(box, document.createTextNode(' Show step IDs'));
  bar.append(toggle);
  return bar;
}

// A card with its lines and Retry.
function wfRetryCard(...lines: HTMLElement[]): HTMLElement {
  const card = el('div', 'card2');
  const retry = button('btn', 'Retry', { wf: 'retry' });
  retry.addEventListener('click', () => void loadWorkflowView());
  card.append(...lines, retry);
  return card;
}

// A valid workflow's panes: "Who does what", then the rail (the Planning band and the Start rule
// when there is planning, the job) with the YAML pane under it, beside the sticky panel.
function wfPanes(shown: WfShown): HTMLElement[] {
  const main = el('div', 'wf-main');
  const left = el('div', 'wf-left');
  const rail = wpRail(shown, (key) => selectWorkflowStep(key));
  rail.addEventListener('keydown', wfKey);
  left.append(rail, wfYaml(shown));
  const inspector = el('aside', 'wf-inspector');
  inspector.setAttribute('aria-label', 'Where you act');
  main.append(left, inspector);
  return [wfWho(shown), main];
}

function wfBody(): HTMLElement {
  const body = el('div', 'st-body wf-body');
  const selection = wf.selection;
  if (workflowEditorOpen()) {
    body.append(workflowEditorBody());
  } else if (wf.loading) {
    body.append(el('p', 'muted fs13', 'Loading the workflow…'));
  } else if (wf.error !== null) {
    body.append(wfRetryCard(el('p', 'err-text fs13', `The workflow could not be read (${wf.error}).`)));
  } else if (selection === null) {
    const card = el('div', 'card2');
    card.append(el('p', 'fs13', 'No workspace is registered: add one under Workspaces.'));
    body.append(card);
  } else if (selection.state === 'invalid') {
    const { diagnostic } = selection;
    const at = diagnostic.file === null ? '' : `${diagnostic.file}${diagnostic.line === null ? '' : `:${diagnostic.line}${diagnostic.column === null ? '' : `:${diagnostic.column}`}`}`;
    body.append(wfRetryCard(
      el('p', 'err-text fs13', diagnostic.message),
      el('p', 'muted fs12', `${at === '' ? '' : `First problem at ${at}. `}${diagnostic.problems} problem${diagnostic.problems === 1 ? '' : 's'}.`),
    ));
  } else {
    body.append(...wfPanes(selection));
  }
  return body;
}

// The one-line lede under the title.
function wfLede(): string {
  const where = wf.workspace === null ? '' : ` in ${wf.workspace}`;
  return `From your request to a merge${where}. You act at the request, the grilling and the plan approval; after Start only when the factory asks.`;
}

function renderWorkflow(): void {
  if (ui.screen !== 'workflow') {
    return;
  }
  const page = byId('workflow');
  const backButton = button('btn back', '← Board ', { back: '', wf: 'back' });
  backButton.append(el('span', 'kbd', 'Esc'));
  backButton.setAttribute('title', 'Back to the board (Esc)');
  const t1 = el('div', 't1');
  t1.append(el('h2', 'title', 'How a ticket reaches main'));
  const pick = el('select', 'dg-pick');
  pick.setAttribute('aria-label', 'Workspace');
  pick.dataset.wf = 'workspace';
  const names = [...new Set([...wf.workspaces, ...(wf.workspace === null ? [] : [wf.workspace])])];
  for (const name of names) {
    const option = el('option', '', name);
    option.value = name;
    pick.append(option);
  }
  pick.value = wf.workspace ?? '';
  pick.disabled = names.length === 0;
  pick.addEventListener('change', () => {
    wf.chosen = pick.value;
    wf.workspace = pick.value;
    store.set(WF_WORKSPACE_KEY, pick.value);
    wf.step = null;
    wf.inspector = false;
    // An open editor follows the choice: the draft of the workspace left stays in memory.
    switchWorkflowEditor(pick.value);
    void loadWorkflowView();
  });
  const tools = el('div', 'tools');
  tools.append(pick);
  const shown = wfShown();
  const editing = workflowEditorOpen();
  // Edit: the editor's routes answer here and a registered workspace is chosen, its workflow valid
  // or not.
  if (!editing && wf.canEdit && !wf.loading && wf.error === null && wf.selection !== null) {
    const edit = button('btn', 'Edit', { wf: 'edit' });
    edit.setAttribute('title', `Edit workflows/${wf.selection.workspace}.yaml, the workspace's overlay`);
    const name = wf.selection.workspace;
    edit.addEventListener('click', () => openWorkflowEditor(name));
    tools.append(edit);
  }
  if (shown !== null || editing) {
    const toggle = button('btn', 'Show YAML', { wf: 'yaml' });
    toggle.setAttribute('aria-pressed', String(wf.yaml));
    toggle.addEventListener('click', () => {
      wf.yaml = !wf.yaml;
      toggle.setAttribute('aria-pressed', String(wf.yaml));
      const pane = page.querySelector<HTMLElement>('.wf-def');
      if (pane !== null) {
        pane.hidden = !wf.yaml;
      }
      wfSync(wf.yaml);
    });
    tools.append(toggle);
  }
  const t2 = el('div', 't2');
  t2.append(el('span', '', editing ? workflowEditorTitle() : wfLede()));
  const head = el('header', 'jhead');
  head.append(backButton, t1, tools, t2);
  // The focus stays on the control it was on.
  const active = document.activeElement;
  const focused = active !== null && page.contains(active) && hasDataset(active) ? active.dataset?.wf : undefined;
  const wrap = el('div', 'form2');
  wrap.append(wfBody());
  page.replaceChildren(head, wrap);
  wfSync();
  if (focused !== undefined) {
    [...page.querySelectorAll<HTMLElement>('[data-wf]')].find((node) => node.dataset.wf === focused)?.focus();
  }
}
