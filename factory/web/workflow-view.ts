// workflow-view.js, the dashboard's script right after workflow-planning.js (DASHBOARD_SCRIPTS in
// src/dashboard.ts), built from web/workflow-view.ts into dist/web/: the Workflow page (#workflow),
// beside Goals. "Workspace workflow": a registered workspace's effective workflow (its template
// with the workspace's overlay, api/workflows), with its template ID and schema version; the
// template's planning stages above the job and the Start gate, drawn by workflow-planning.js for the
// selected workspace (its plan check settings in that stage's detail; not in the editor); the job
// drawn by workflow-graph.js; the steps again as buttons in the flow's
// nesting, for the keyboard (Arrow Up and Down, Home and End move the focus and the selection
// between them); the inspector of the step
// selected from either, with Close (and Escape, routing.js) putting the focus back on the step's
// button; the Definition pane's numbered YAML, the selected step's lines marked and, when the
// selection changes or the pane opens, scrolled into view; the explicit transitions and the limits
// as tables. The first registered workspace is chosen on the first open and the choice, with the
// step selected, is kept while the dashboard is open, the page left and opened again included; a
// chosen workspace the server no longer knows (an empty 404) gives way to the first on Retry. Each
// open, change of workspace and Retry reads again, clearing the graph, the inspector and the
// definition until the answer, and an answer to an older read or to a page left is dropped. Where
// the answer says can_edit_overlay, Edit opens the workspace's overlay in the editor
// (workflow-editor.js), which draws its draft's graph, inspector and definition with these same
// functions (wfShown is then the draft's projection). Every string of the answer is set as text. A classic script, loaded in order with defer, sharing the page's globals
// with the others. This file has no import or export on purpose: the compiler keeps it a script,
// so its top-level names stay the page's globals.
'use strict';

// The page's state: the workspace chosen (null until the first answer names one), the registered
// workspaces as last read, the selection read (null while a read runs), a read's error, the read
// under way, the step selected and whether its inspector and the Definition pane are open.
const wf: {
  workspace: string | null;
  workspaces: string[];
  selection: WorkflowViewSelection | null;
  loading: boolean;
  error: string | null;
  load: number;
  step: string | null;
  inspector: boolean;
  definition: boolean;
  canEdit: boolean;
} = { workspace: null, workspaces: [], selection: null, loading: false, error: null, load: 0, step: null, inspector: false, definition: false, canEdit: false };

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
  void loadWorkflowView();
  byId('workflow').querySelector<HTMLElement>('[data-back]')?.focus();
}

// The page left: an answer still under way is dropped.
function leaveWorkflow(): void {
  wf.load += 1;
  wf.loading = false;
  leaveWorkflowEditor();
}

// One read of the chosen workspace (the first registered one before any is chosen); its answer is
// applied only when it is the last read and the page is shown.
async function loadWorkflowView(): Promise<void> {
  wf.load += 1;
  const load = wf.load;
  wf.loading = true;
  wf.selection = null;
  wf.error = null;
  renderWorkflow();
  const path = `api/workflows${wf.workspace === null ? '' : `?workspace=${encodeURIComponent(wf.workspace)}`}`;
  try {
    const data = payload<WorkflowViewPayload>(await getText(path));
    if (load !== wf.load || ui.screen !== 'workflow') {
      return;
    }
    wf.workspaces = data.workspaces;
    wf.selection = data.selection;
    wf.canEdit = data.can_edit_overlay;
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
    wf.error = errorMessage(error);
    // The workspace is not registered (any more): Retry reads the first one.
    if (wf.error.endsWith(': HTTP 404')) {
      wf.workspace = null;
      wf.step = null;
      wf.inspector = false;
    }
  }
  wf.loading = false;
  renderWorkflow();
}

// The workflow drawn: the editor's draft's projection while the editor is open (null while its
// draft is checked or refused), else the selection read when it is valid.
const wfShown = (): WfShown | null => (workflowEditorOpen() ? workflowEditorProjection() : wf.selection !== null && wf.selection.state === 'ok' ? wf.selection : null);

// The steps of a flow in their order, each with the groups around it (outermost first).
function wfSteps(tree: WgTree, around: WorkflowViewGroup[] = []): Array<{ step: WorkflowViewStep; groups: WorkflowViewGroup[] }> {
  const node = tree.node;
  return node.type === 'step' ? [{ step: node, groups: around }] : tree.children.flatMap((child) => wfSteps(child, [...around, node]));
}

function wfFind(shown: WfShown, id: string): { step: WorkflowViewStep; groups: WorkflowViewGroup[] } | undefined {
  const tree = wgTree(shown.nodes);
  return tree === null ? undefined : wfSteps(tree).find((entry) => entry.step.id === id);
}

// A step chosen in the graph or by its button: selected, its inspector opened.
function selectWorkflowStep(id: string, focus = false): void {
  const shown = wfShown();
  if (shown === null || wfFind(shown, id) === undefined) {
    return;
  }
  wf.step = id;
  wf.inspector = true;
  wfSync(true);
  if (focus) {
    wfStepButton(id)?.focus();
  }
}

const wfStepButton = (id: string): HTMLElement | undefined =>
  [...byId('workflow').querySelectorAll<HTMLElement>('[data-wfstep]')].find((node) => node.tagName === 'BUTTON' && node.dataset.wfstep === id);

function workflowInspectorShown(): boolean {
  return ui.screen === 'workflow' && wf.inspector && wf.step !== null && wfShown() !== null;
}

// The inspector closed: the step stays selected and its button has the focus.
function closeWorkflowInspector(): void {
  wf.inspector = false;
  wfSync();
  if (wf.step !== null) {
    wfStepButton(wf.step)?.focus();
  }
}

const wfOff = (value: number | null, format: (n: number) => string = String): string => (value === null ? 'off' : format(value));

// A step's model or effort as declared: its literal, the action's setting, the executor's default
// (declared null without such a setting) or not declared; an undeclared one is left out for a step
// that is not an agent's.
function wfDeclared(value: string | null, from: WorkflowViewSource, agent: boolean): string | null {
  if (from === 'step') {
    return value;
  }
  if (from === 'setting') {
    return 'the action\'s setting';
  }
  if (from === 'default') {
    return 'the executor\'s default';
  }
  return agent ? 'not declared' : null;
}

// The inspector's rows of a step: each field the step has, by name.
function wfInspectorRows(shown: WfShown, step: WorkflowViewStep, groups: WorkflowViewGroup[]): Array<[string, string]> {
  const agent = step.executor_kind === 'agent';
  const rows: Array<[string, string | null]> = [
    ['Step', step.id],
    ['Group', groups.map((group) => `${group.id} (${wgKindText(group)})`).join(' › ')],
    ['Executor', `${step.executor}${step.executor_kind === null ? '' : ` (${step.executor_kind})`}`],
    ['Action', step.action],
    ['Model', wfDeclared(step.model, step.model_from, agent)],
    ['Effort', wfDeclared(step.effort, step.effort_from, agent)],
    ['Condition', step.when ?? 'always'],
    ['Session', step.session === null ? null : step.session === 'fresh' ? 'fresh' : `resumes ${step.session.resume}`],
    ['Escalation', step.escalate === null ? null : step.escalate ? 'escalates' : 'does not escalate'],
    ['Skills', step.skills.length === 0 ? null : step.skills.join(', ')],
    ['Principles', step.principles.length === 0 ? null : step.principles.join(', ')],
    ['Timeout', step.timeout_ms === null ? null : `${step.timeout_ms} ms`],
    ['Budget', step.budget === null ? null : [step.budget.cost_usd === null ? '' : `$${step.budget.cost_usd}`, step.budget.codex_tokens === null ? '' : `${step.budget.codex_tokens} Codex tokens`].filter((part) => part !== '').join(' · ') || 'none'],
    ['Quality floor', step.floor],
    ['Optional', step.optional ? 'yes' : null],
    ['Enabled', step.enabled ? null : 'no: disabled'],
    ['Command', step.command],
    ['Lock', step.command === null ? null : step.lock ?? 'none'],
    ['Ports', step.command === null ? null : step.ports.length === 0 ? 'none' : step.ports.join(', ')],
  ];
  const out = shown.transitions.filter((edge) => edge.from === step.id)
    .map(wgEdgeLine);
  rows.push(['Transitions', out.length === 0 ? null : out.join('; ')]);
  return rows.filter((row): row is [string, string] => row[1] !== null);
}

// The selection drawn where it shows: the graph's mark, the buttons' state, the inspector and the
// Definition pane's marked lines, with scroll their first one scrolled into view while the pane is open.
function wfSync(scroll = false): void {
  const page = byId('workflow');
  const shown = wfShown();
  const svg = page.querySelector('.wg-svg');
  if (svg !== null) {
    wgMark(svg, wf.step);
  }
  for (const node of page.querySelectorAll<HTMLElement>('button[data-wfstep]')) {
    node.setAttribute('aria-pressed', String(node.dataset.wfstep === wf.step));
  }
  const inspector = page.querySelector<HTMLElement>('.wf-inspector');
  const found = shown === null || wf.step === null ? undefined : wfFind(shown, wf.step);
  if (inspector !== null) {
    inspector.hidden = !wf.inspector || found === undefined;
    inspector.replaceChildren();
    if (shown !== null && found !== undefined && wf.inspector) {
      const head = el('div', 'wf-ihead');
      head.append(el('h3', '', found.step.id));
      const close = button('btn small', 'Close', { wf: 'close' });
      close.setAttribute('aria-label', 'Close the inspector');
      close.addEventListener('click', closeWorkflowInspector);
      head.append(close);
      const list = el('dl', 'wf-dl');
      for (const [name, value] of wfInspectorRows(shown, found.step, found.groups)) {
        list.append(el('dt', '', name), el('dd', '', value));
      }
      inspector.append(head, list);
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
  if (scroll && wf.definition) {
    first?.scrollIntoView({ block: 'nearest' });
  }
}

// The steps as buttons in the flow's nesting; the arrows move between them.
function wfOutline(tree: WgTree): HTMLElement {
  const node = tree.node;
  const item = el('li', node.type === 'step' ? 'wf-oi' : 'wf-og');
  if (node.type === 'step') {
    const pick = button('wf-stepbtn', node.id, { wfstep: node.id, wf: `step-${node.id}` });
    pick.setAttribute('aria-pressed', 'false');
    if (!node.enabled) {
      pick.append(el('span', 'muted', ' · disabled'));
    }
    pick.addEventListener('click', () => selectWorkflowStep(node.id));
    item.append(pick);
    return item;
  }
  item.append(el('span', 'wf-glabel', `${node.id} · ${wgKindText(node, true)}`));
  const list = el(node.kind === 'parallel' ? 'ul' : 'ol');
  list.append(...tree.children.map(wfOutline));
  item.append(list);
  return item;
}

function wfOutlineKey(event: KeyboardEvent): void {
  const buttons = [...byId('workflow').querySelectorAll<HTMLElement>('button[data-wfstep]')];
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

// The definition's lines, numbered.
function wfDefinition(shown: WfShown): HTMLElement {
  const pane = el('section', 'wf-def');
  pane.setAttribute('aria-label', 'Definition');
  pane.hidden = !wf.definition;
  pane.append(el('h3', '', 'Definition'), el('p', 'muted fs12', 'Read-only: the fields the page shows, without command bodies, credentials or settings.'));
  const list = el('ol', 'wf-yaml');
  shown.yaml.replace(/\n$/, '').split('\n').forEach((text, index) => {
    const line = el('li');
    line.dataset.line = String(index + 1);
    line.append(el('span', 'ln', String(index + 1)), el('code', '', text));
    list.append(line);
  });
  pane.append(list);
  return pane;
}

function wfTables(shown: WfShown): HTMLElement[] {
  const edges = stSection('Transitions');
  edges.append(shown.transitions.length === 0 ? el('p', 'muted fs13', 'No explicit transitions: the flow runs in its declared order.') : stTable(
    ['Transition', 'From', 'On', 'To', 'Kind', 'Condition', 'Cap'],
    shown.transitions.map((edge) => [edge.id, edge.from, edge.status, edge.to, edge.direction, edge.when ?? '—', edge.cap === null ? '—' : wgCapValue(edge.cap)]),
  ));
  const { limits } = shown;
  const caps = stSection('Limits');
  caps.append(stTable(['Limit', 'Value'], [
    ['Iterations (backward and self traversals)', wfOff(limits.iterations)],
    ['Claude USD', wfOff(limits.cost_usd, (n) => `$${n}`)],
    ['Codex tokens', wfOff(limits.codex_tokens)],
    ['Stalled review rounds', wfOff(limits.stalled_review_rounds)],
    ['Stalled gate rounds', wfOff(limits.stalled_gate_rounds)],
    ['Implementer turns', wfOff(limits.implementer_max_turns)],
    ['Implementer turn-limit continues', wfOff(limits.implementer_turn_limit_continues)],
    ['Review turns', wfOff(limits.review_max_turns)],
    ['Gate tokens', limits.gate_token_budget === null ? 'off' : `${limits.gate_token_budget.tokens_per_block} per ${limits.gate_token_budget.changed_lines_per_block} changed lines`],
  ]));
  return [edges, caps];
}

// A card with its lines and Retry.
function wfRetryCard(...lines: HTMLElement[]): HTMLElement {
  const card = el('div', 'card2');
  const retry = button('btn', 'Retry', { wf: 'retry' });
  retry.addEventListener('click', () => void loadWorkflowView());
  card.append(...lines, retry);
  return card;
}

// A valid workflow's panes: the graph, the inspector, the definition and the steps, then the
// transitions' and the limits' tables.
function wfPanes(shown: WfShown): HTMLElement[] {
  // The server sends the flow's own group first; without it the graph and the step list stay empty.
  const tree = wgTree(shown.nodes);
  const main = el('div', 'wf-main');
  const graph = el('div', 'wf-graph');
  graph.setAttribute('aria-label', 'Graph');
  const outline = el('nav', 'wf-outline');
  outline.setAttribute('aria-label', 'Steps');
  const list = el('ol');
  if (tree !== null) {
    graph.append(wgGraph(tree, shown.transitions, (id) => selectWorkflowStep(id)));
    list.append(...tree.children.map(wfOutline));
  }
  outline.append(list);
  outline.addEventListener('keydown', wfOutlineKey);
  const inspector = el('aside', 'wf-inspector');
  inspector.setAttribute('aria-label', 'Step');
  inspector.hidden = true;
  main.append(graph, inspector, wfDefinition(shown), outline);
  return [main, ...wfTables(shown)];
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
    // The template's planning, read-only and apart from the job's graph, with the selected
    // workspace's plan check settings in the plan check's detail, then the Start gate.
    if (selection.planning !== null) {
      body.append(wpBand(selection.planning, selection.workspace), wpGate());
    }
    body.append(...wfPanes(selection));
  }
  return body;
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
  t1.append(el('span', 'title', 'Workspace workflow'));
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
    wf.workspace = pick.value;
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
    const toggle = button('btn', 'Definition', { wf: 'definition' });
    toggle.setAttribute('aria-pressed', String(wf.definition));
    toggle.addEventListener('click', () => {
      wf.definition = !wf.definition;
      toggle.setAttribute('aria-pressed', String(wf.definition));
      const pane = page.querySelector<HTMLElement>('.wf-def');
      if (pane !== null) {
        pane.hidden = !wf.definition;
      }
      wfSync(wf.definition);
    });
    tools.append(toggle);
  }
  const t2 = el('div', 't2');
  if (editing) {
    t2.append(el('span', '', workflowEditorTitle()));
  } else if (shown !== null) {
    t2.append(el('span', '', `${shown.workspace} · template ${shown.template_id} · schema version ${shown.schema_version} · ${shown.overlay ? 'with the workspace overlay' : 'no workspace overlay'}`));
  }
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
