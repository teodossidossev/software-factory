// workflow-file.js, the page of one workflow of the list at #workflows?ws=<workspace>&id=<id>: its steps
// with the details of the selected one, and its file as it is saved. The page changes nothing; with
// mode=edit the same section holds the editor of an own file (workflow-file-editor.ts), and with
// mode=new and mode=import the setup and the editor of a new one (workflow-file-start.ts). The
// workspace's default has the page Workflow settings instead (workflow-view.ts).
// It draws with that page's helpers, which read the globals of the settings: wpWithWorkspace lends them
// this page's values while they draw. What the page keeps stands in wff alone.
'use strict';

// data: 'gone' when the workspace has no such workflow. step: null until the rail was drawn once.
// reads numbers the reads, so that a reply is dropped once another read began or the page was left.
// mode: 'read' shows the workflow. In the others the section holds the editor, which keeps what it shows
// in wfe. 'new' and 'import' have no ID, and from is the workflow of the factory that 'new' starts with.
type WffMode = 'read' | 'edit' | 'new' | 'import';
const wff: { workspace: string; id: string; view: 'steps' | 'yaml'; mode: WffMode; from: string; data: WorkflowFilePayload | 'reading' | 'failed' | 'gone'; step: string | null; reads: number } = {
  workspace: '', id: '', view: 'steps', mode: 'read', from: '', data: 'reading', step: null, reads: 0,
};

const workflowFileName = (): string => (wff.mode === 'new' ? 'New workflow' : wff.mode === 'import' ? 'Import workflow' : `${wff.mode === 'edit' ? 'Edit ' : ''}${workflowName(wff)}`);
const wffPage = (): HTMLElement => byId('workflow-file');

function workflowFileHash(): string {
  const { workspace, id, mode, from } = wff;
  if (mode === 'new' || mode === 'import') {
    return wfsHash(workspace, mode, from);
  }
  return mode === 'edit' ? wfeHash(workspace, id) : `workflows?${new URLSearchParams({ ws: workspace, id, ...(wff.view === 'yaml' ? { view: 'yaml' } : {}) }).toString()}`;
}

// The query of #workflows, which opens the list, one workflow of it, that one's editor or the setup of
// a new one. The page writes its address in its own form into the same history entry.
function readWorkflowsQuery(query: string): void {
  const params = new URLSearchParams(query);
  const workspace = params.get('ws') ?? '';
  const view = params.get('view') === 'yaml' ? 'yaml' : 'steps';
  const asked = params.get('mode');
  const mode: WffMode = asked === 'edit' || asked === 'new' || asked === 'import' ? asked : 'read';
  const id = mode === 'new' || mode === 'import' ? '' : params.get('id') ?? '';
  const from = mode === 'new' ? params.get('from') ?? '' : '';
  ui.pending = false;
  if (workspace !== '' && (id !== '' || mode === 'new' || mode === 'import')) {
    if (ui.screen !== 'workflow-file' || workspace !== wff.workspace || id !== wff.id || mode !== wff.mode || from !== wff.from) {
      openWorkflowFile(workspace, id, view, mode, from);
      return;
    }
    if (mode === 'read') {
      wffShow(view);
    }
  } else if (ui.screen !== 'workflows') {
    openWorkflows(true);
    return;
  }
  setHash(true);
}

function openWorkflowFile(workspace: string, id: string, view: typeof wff.view, mode: WffMode = 'read', from = ''): void {
  if (ui.job !== null) {
    leaveJob();
  }
  if (state.drawer !== null) {
    hideDrawer();
  }
  ui.screen = 'workflow-file';
  ui.job = null;
  ui.ticket = null;
  ui.pending = false;
  byId('board').hidden = true;
  byId('job').hidden = true;
  byId('ticket').hidden = true;
  leavePages();
  Object.assign(wff, { workspace, id, view, mode, from, step: null } satisfies Partial<typeof wff>);
  wffPage().hidden = false;
  if (mode === 'read') {
    void readWorkflowFile();
  } else {
    wfeOpen();
  }
  setHash(true);
  focusHeading('workflow-file');
  wfeEnter();
}

// A reply under way is dropped.
function leaveWorkflowFile(): void {
  wff.reads += 1;
  wfeLeave(wff.mode !== 'read');
  wff.mode = 'read';
}

async function readWorkflowFile(): Promise<void> {
  wff.reads += 1;
  const { reads, workspace, id } = wff;
  wff.data = 'reading';
  drawWorkflowFile();
  let data: WorkflowFilePayload | 'default' | 'failed' | 'gone';
  try {
    data = wffAnswer(await edAnswer(getJson(`api/workflow?${new URLSearchParams({ workspace, id }).toString()}`)), workspace, id);
  } catch (error) { // A fetch or JSON error, or no answer in time: the page says so and offers Retry.
    data = errorMessage(error).endsWith(': HTTP 404') ? 'gone' : 'failed';
  }
  if (reads !== wff.reads || ui.screen !== 'workflow-file') {
    return;
  }
  if (data === 'default') {
    openWorkflow(null, workspace, 'steps', true);
    return;
  }
  wff.data = data;
  if (wffRefused() !== null && wff.view === 'steps') {
    wff.view = 'yaml';
    setHash(true);
  }
  drawWorkflowFile();
  wfeReturned();
}

// An answer for another workflow, or one that cannot be drawn, is no answer.
function wffAnswer(answer: unknown, workspace: string, id: string): WorkflowFilePayload | 'default' | 'failed' {
  if (fieldOf(answer, 'default') === true) {
    return 'default';
  }
  const [selection, text] = [fieldOf(answer, 'selection'), fieldOf(answer, 'saved_text')];
  const usable = wfUsable(selection) && fieldOf(selection, 'workspace') === workspace && fieldOf(answer, 'id') === id && Array.isArray(fieldOf(answer, 'workspaces'))
    && ['description', 'file'].every((name) => typeof fieldOf(answer, name) === 'string') && (text === null || typeof text === 'string');
  return usable ? answer as WorkflowFilePayload : 'failed';
}

// Why the workflow cannot be used. Its steps cannot be shown then.
function wffRefused(): WorkflowViewDiagnostic | null {
  const selection = typeof wff.data === 'object' ? wff.data.selection : null;
  return selection?.state === 'invalid' ? selection.diagnostic : null;
}

// pressed: the button was clicked and not an entry of the history opened. The button keeps the focus.
function wffShow(view: typeof wff.view, pressed = false): void {
  const next = wffRefused() === null ? view : 'yaml';
  if (next === wff.view) {
    return;
  }
  wff.view = next;
  if (pressed) {
    setHash();
  }
  drawWorkflowFile();
  if (pressed) {
    wffPage().querySelector<HTMLElement>(`[data-wff="${view}"]`)?.focus({ preventScroll: true });
  }
}

// Lends the workflow to the helpers without what would let them change it. A value says where it comes
// from only where the file holds differences. Any other page gives each value alone.
function wffDraw<T>(data: WorkflowFilePayload, ids: boolean, draw: (shown: WfShown | null) => T): T {
  const { selection, codex_defaults: codex } = data;
  let shown: WfShown | null = null;
  if (selection?.state === 'ok') {
    const { choices: _choices, ...alone } = selection;
    shown = alone;
  }
  return wpWithWorkspace({ workspaces: data.workspaces, selection: shown ?? selection, can_edit_overlay: false, ...(codex === undefined ? {} : { codex_defaults: codex }) }, () => draw(shown), { ids, sources: shown?.differences === true });
}

function wffSelect(key: string, focus = false): void {
  wff.step = key;
  for (const node of wffPage().querySelectorAll<HTMLElement>('button[data-wfstep]')) {
    const here = node.dataset.wfstep === key;
    node.setAttribute('aria-pressed', String(here));
    if (here && focus) {
      node.focus();
    }
  }
  const { data } = wff;
  const inspector = wffPage().querySelector<HTMLElement>('.wf-inspector');
  if (typeof data !== 'object' || inspector === null) {
    return;
  }
  inspector.replaceChildren(...wffDraw(data, true, (shown) => {
    const found = shown === null ? undefined : wfFind(shown, key);
    if (shown === null || found === undefined) {
      return [];
    }
    const head = el('div', 'wf-ihead');
    head.append(el('h3', '', wfName(found)));
    return [head, ...wfDetails(shown, found, wffSelect)];
  }));
}

function wffSteps(data: WorkflowFilePayload): HTMLElement[] {
  const rail = wffDraw(data, false, (shown) => (shown === null ? null : wpRail(shown, (key) => wffSelect(key))));
  if (rail === null) {
    return [];
  }
  rail.addEventListener('keydown', (event) => wfKey(event, rail, (key) => wffSelect(key, true)));
  const inspector = el('aside', 'wf-inspector');
  inspector.setAttribute('aria-label', 'Step details');
  const main = el('div', 'wf-main');
  main.append(rail, inspector);
  return [main];
}

// The line is marked only where the diagnostic names this file: it can name the settings instead.
function wffText(data: WorkflowFilePayload): HTMLElement[] {
  const refused = wffRefused();
  const reason = refused === null ? [] : [wffDraw(data, false, () => wfInvalidCard(refused, () => void readWorkflowFile()))];
  if (data.saved_text === null) {
    return [...reason, el('p', 'err-text fs13', 'The workflow file could not be read.')];
  }
  const pane = el('section', 'wf-def');
  pane.setAttribute('aria-label', 'The saved workflow file');
  const text = yamlList('wf-yaml', data.saved_text);
  if (refused !== null && refused.line !== null && refused.file === data.file) {
    text.querySelector(`li[data-line="${refused.line}"]`)?.classList.add('hl');
  }
  pane.append(el('p', 'muted fs12', 'The saved workflow file.'), text);
  return [...reason, pane];
}

function wffBody(): HTMLElement[] {
  const { data } = wff;
  if (data === 'reading') {
    return [el('p', 'muted fs13', 'Reading the workflow…')];
  }
  if (data === 'gone') {
    return [el('p', 'fs13', 'This workflow could not be found.')];
  }
  if (data === 'failed') {
    return [wfRetryCard([el('p', 'err-text fs13', 'The workflow could not be read.')], () => void readWorkflowFile())];
  }
  return wff.view === 'yaml' ? wffText(data) : wffSteps(data);
}

// The head of the page and of the editor. tools stand beside the title.
function wffHead(description: string, tools: readonly HTMLElement[]): HTMLElement {
  const name = workflowFileName();
  const crumbs = el('nav', 'crumbs');
  crumbs.setAttribute('aria-label', 'Breadcrumb');
  const list = button('linkish back', 'Workflows', { wff: 'list' });
  list.addEventListener('click', () => openWorkflows());
  crumbs.append(list, el('span', 'muted', '›'), el('span', '', name));
  const t1 = el('div', 't1');
  const title = el('h2', 'title', name);
  title.setAttribute('tabindex', '-1');
  t1.append(title);
  const t2 = el('div', 't2');
  t2.append(el('span', '', wff.workspace), ...(description === '' ? [] : [el('span', '', description)]));
  const head = el('header', 'jhead');
  head.append(crumbs, t1);
  if (tools.length > 0) {
    const row = el('div', 'tools');
    row.append(...tools);
    head.append(row);
  }
  head.append(t2);
  return head;
}

// Steps and YAML, and the way to the editor for an own file whose text is there. A workflow that comes
// with the factory has no digest at all in the answer, and a new workflow can start from it.
function wffTools({ saved_text: text, saved_sha256: sha256 }: WorkflowFilePayload): HTMLElement[] {
  const { workspace, id, view } = wff;
  const views = el('div', 'seg2');
  views.setAttribute('role', 'group');
  views.setAttribute('aria-label', 'View');
  for (const [each, text] of [['steps', 'Steps'], ['yaml', 'YAML']] as const) {
    const turn = button(view === each ? 'on' : '', text, { wff: each });
    turn.setAttribute('aria-pressed', String(view === each));
    turn.disabled = each === 'steps' && wffRefused() !== null;
    turn.addEventListener('click', () => wffShow(each, true));
    views.append(turn);
  }
  if (sha256 === undefined) {
    const start = wfsLink('btn linkbtn', 'New workflow from this', workspace, 'new', id);
    start.dataset.wff = 'start';
    return [views, start];
  }
  if (text === null || sha256 === null) {
    return [views];
  }
  const edit = wfeLink('btn linkbtn', 'Edit');
  edit.dataset.wff = 'edit';
  wfeAim(edit, workspace, id);
  return [views, edit];
}

// A button or a link of the tools that had the focus keeps it when it is still there. Else the first crumb
// takes the focus that was on the page.
function drawWorkflowFile(): void {
  const page = wffPage();
  const active = document.activeElement;
  const held = active !== null && page.contains(active) && hasDataset(active) ? active.dataset : null;
  page.setAttribute('aria-label', workflowFileName());
  const body = el('div', 'st-body wf-body');
  body.append(...wffBody());
  const wrap = el('div', 'form2');
  wrap.append(body);
  page.replaceChildren(typeof wff.data === 'object' ? wffHead(wff.data.description, wffTools(wff.data)) : wffHead('', []), wrap);
  const steps = [...page.querySelectorAll<HTMLElement>('button[data-wfstep]')].map((node) => node.dataset.wfstep!);
  const step = steps.find((key) => key === wff.step) ?? steps[0];
  if (step !== undefined) {
    wffSelect(step);
  }
  page.querySelector('.wf-yaml li.hl')?.scrollIntoView({ block: 'nearest' });
  if (held !== null) {
    const same = [...page.querySelectorAll<HTMLElement>('button, a[data-wff]')].find(({ dataset }) => dataset.wff === held.wff && dataset.wf === held.wf && dataset.wfstep === held.wfstep);
    (same ?? page.querySelector<HTMLElement>('.crumbs .back'))?.focus({ preventScroll: true });
  }
}
