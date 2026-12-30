// workflow-view.js, the settings of a workspace's default workflow, or the shared ones. The page shows the
// effective workflow in Steps, Compare workspaces and YAML and has the name of what it holds. It belongs
// to the list Workflows (workflows.ts), where its first crumb leads.
// Steps and YAML share one draft per workspace (workflow-editor.ts).
// Insert server strings as text so the browser cannot interpret them as HTML.
'use strict';

const WF_WORKSPACE_KEY = 'sf-workflow-workspace';

const wf: {
  workspace: string | null;
  chosen: string | null | undefined; // Undefined until read, null for the server default.
  visiting: string | null; // An address overrides the saved choice.
  linked: string | null; // The step named in the address, independent of selection.
  compared: { step: string; top: number | null } | null; // The step at whose rows the address opens the comparison, and where the page was scrolled for it.
  before: string | null; // Last workspace shown outside the shared settings.
  workspaces: string[];
  selection: WorkflowViewSelection | null;
  loading: boolean;
  error: string | null;
  load: number;
  step: string | null;
  inspector: boolean;
  view: 'steps' | 'compare' | 'yaml';
  canEdit: boolean;
  codex: WpCodexDefaults;
  form: NonNullable<WorkflowViewPayload['form']> | null;
  addresses: NonNullable<WorkflowViewPayload['addresses']>;
  lastMessages: WorkflowViewPayload['last_messages'];
  wanted: string | null; // Step to open on load or after a draft check.
  stale: 'due' | 'reading' | null; // Another entry's save may have changed a file this entry uses.
  follow: number;
  off: WfFocus | null; // Restore focus when the control is available again.
} = {
  workspace: null, chosen: undefined, visiting: null, linked: null, compared: null, before: null, workspaces: [], selection: null, loading: false, error: null, load: 0, step: null, inspector: false, view: 'steps', canEdit: false, codex: WP_NO_CODEX,
  form: null, addresses: {}, lastMessages: undefined, wanted: null, stale: null, follow: 0, off: null,
};

type WfShown = Extract<WorkflowViewSelection, { state: 'ok' }>;

const wfAsked = (): string | null => wf.visiting ?? wf.chosen ?? null;

const WF_SHARED_NAME = 'Shared settings';
// What the settings of a workspace are called, on their page and in a link to them. id is the workflow
// that is saved as its default, undefined while that is not known.
const wfSettingsName = (workspace: string, id: string | undefined): string =>
  (workspace === WP_ALL ? WF_SHARED_NAME : `${id === undefined ? 'Default workflow' : workflowName({ id })} in ${workspace}`);
// The page's selection is the saved one, also beside a draft. It can still be that of another workspace.
function wfDefaultOf(workspace: string): string | undefined {
  const { selection } = wf;
  return selection?.state !== 'ok' || selection.workspace !== workspace ? undefined
    : selection.own_file === undefined ? selection.template_id : yamlOwnId(selection.own_file);
}
// The page's name, in its head, the bar and the browser's tab.
function wfPageName(): string {
  const workspace = wfAsked() ?? wf.workspace;
  return workspace === null ? 'Workflow settings' : wfSettingsName(workspace, wfDefaultOf(workspace));
}

// An address replaces the current history entry and leaves the saved workspace choice alone.
function openWorkflow(step: string | null = null, visiting: string | null = null, view: typeof wf.view = 'steps', address = false, linked: string | null = null): void {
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
  wf.chosen ??= store.get(WF_WORKSPACE_KEY);
  const before = wfAsked();
  wf.visiting = visiting;
  wf.linked = linked;
  wf.compared = view === 'compare' && step !== null ? { step, top: null } : null;
  wf.view = view;
  cwOpening();
  setHash(address);
  if (wfAsked() !== before) {
    wf.workspace = wfAsked();
    wf.step = null;
    wf.inspector = false;
  }
  ed.workspace = wf.workspace;
  yamlOpening();
  wf.wanted = step;
  void loadWorkflowView();
  focusHeading('workflow');
}

// The heading holds the focus for a control that is not there yet or is gone.
const wfHeading = (): HTMLElement | null => byId('workflow').querySelector<HTMLElement>('[data-wf="title"]');

// Replace #workflow/<step> or #workflow/<workspace>:<step> with the query form. With ?view=compare
// behind it, the address opens the comparison at that step's rows; its query form names no step.
// Reserve plan: for planning stages. The server validates workspace names.
function routeWorkflowStep(hash: string): boolean {
  if (hash === `workflow/${WP_ALL}`) {
    openWorkflow(null, WP_ALL, 'steps', true);
    return true;
  }
  const found = /^workflow\/(?:(_shared|(?!plan:)[a-z0-9][a-z0-9-]*):)?((?:plan:|after_job:)?[a-z][a-z0-9_-]*)(\?view=compare)?$/.exec(hash);
  if (found === null) {
    return false;
  }
  openWorkflow(found[2]!, found[1] ?? null, found[3] === undefined ? 'steps' : 'compare', true);
  return true;
}

function wfChoose(workspace: string, step: string | null = null): void {
  wfLeaveEntry();
  wf.chosen = workspace;
  wf.visiting = null;
  wf.linked = null;
  store.set(WF_WORKSPACE_KEY, workspace);
  setHash();
  wfTurn(workspace, step);
}

// Switching entries cancels the form choice in progress. Drafts stay in memory.
function wfTurn(workspace: string | null, step: string | null = null): void {
  wf.workspace = workspace;
  wf.step = null;
  wf.inspector = false;
  wf.wanted = step;
  edLeave(workspace);
  cwOpening();
  yamlOpening();
  void loadWorkflowView();
}

function leaveWorkflow(): void {
  wf.load += 1;
  wf.loading = false;
  cwOpening();
  edLeave(null);
}

const wfPath = (workspace: string | null): string => `api/workflows${workspace === null ? '' : `?workspace=${encodeURIComponent(workspace)}`}`;

function wfUsable(selection: unknown): selection is WorkflowViewSelection {
  const part = (name: string): unknown => fieldOf(selection, name);
  if (part('state') === 'invalid') {
    const [message, file, line] = ['message', 'file', 'line'].map((name) => fieldOf(part('diagnostic'), name));
    return typeof message === 'string' && (file === null || typeof file === 'string') && (line === null || typeof line === 'number');
  }
  const records = (value: unknown): boolean => Array.isArray(value) && value.every(isRecord);
  const choices = part('choices') === undefined ? {} : part('choices');
  return part('state') === 'ok' && ['nodes', 'transitions', 'settings'].every((name) => records(part(name))) && isRecord(part('limits')) && isRecord(part('lines')) && typeof part('yaml') === 'string'
    && (part('planning') === null || records(fieldOf(part('planning'), 'stages')))
    && (part('landing') === undefined || ['stages', 'messages'].every((name) => records(fieldOf(part('landing'), name)))) && isRecord(choices) && Object.values(choices).every((choice) => isRecord(fieldOf(choice, 'below')));
}

// Reject an unusable answer before it can replace the workspace on the page.
function wfAnswer(text: string, asked: string | null): WorkflowViewPayload {
  const data = payload<WorkflowViewPayload>(text);
  const selection: unknown = fieldOf(data, 'selection');
  if (asked !== null && fieldOf(selection, 'workspace') !== asked) {
    throw new Error(`the answer is not one for ${cwName(asked)}`);
  }
  const offers = ['models', 'efforts'].flatMap((name) => ['claude', 'codex'].map((agent) => fieldOf(fieldOf(data.form, name), agent)));
  if (!Array.isArray(data.workspaces) || (selection !== null && (typeof fieldOf(selection, 'workspace') !== 'string' || !wfUsable(selection))) || (data.form !== undefined && !offers.every(Array.isArray))) {
    throw new Error('the answer is not a workflow');
  }
  if (cwShows()) {
    // Test the saved projection on its own. A draft might hide a broken comparison column.
    cwView(data, data.selection);
  }
  return data;
}

const wfPassed = (projection: unknown, workspace: string): projection is WfShown => fieldOf(projection, 'state') === 'ok' && fieldOf(projection, 'workspace') === workspace && wfUsable(projection);

function wfCheck(answer: unknown, workspace: string, data = cwShows() ? cwData(workspace) : null): WorkflowOverlayPreview {
  const projection = fieldOf(answer, 'projection');
  const passed = fieldOf(answer, 'valid') === true && wfPassed(projection, workspace) && Array.isArray(fieldOf(answer, 'places'));
  if (!passed && (fieldOf(answer, 'valid') !== false || typeof fieldOf(fieldOf(answer, 'diagnostic'), 'message') !== 'string')) {
    throw new Error(`the answer is not a check for ${cwName(workspace)}`);
  }
  if (passed && data !== null) {
    cwView(data, projection);
  }
  return answer as WorkflowOverlayPreview;
}

// If the workspace has a comparison column, check that it renders before marking the draft saved.
function wfSaved(answer: unknown, workspace: string): WorkflowOverlaySaved {
  const projection = fieldOf(answer, 'projection');
  if (typeof fieldOf(answer, 'sha256') !== 'string' || !wfPassed(projection, workspace)) {
    throw new Error(`it is not one to a Save of ${cwName(workspace)}`);
  }
  const data = cwData(workspace);
  if (data !== null) {
    cwView(data, projection);
  }
  return answer as WorkflowOverlaySaved;
}

// Only a successful check names its workspace.
function wfSource(text: string, workspace: string): WorkflowOverlaySource {
  const found = payload<WorkflowOverlaySource>(text);
  if (found.check !== null) {
    wfCheck(found.check, workspace);
  }
  return found;
}

// Update the saved values used to show changes only for drafts that predate this read.
function wfTake(data: WorkflowViewPayload, drafts: ReadonlySet<EdDraft>): void {
  wf.workspaces = data.workspaces;
  wf.selection = data.selection;
  wf.canEdit = data.can_edit_overlay;
  wf.codex = data.codex_defaults ?? WP_NO_CODEX;
  wf.form = data.form ?? null;
  wf.addresses = data.addresses ?? {};
  wf.lastMessages = data.last_messages;
  wf.workspace = data.selection?.workspace ?? null;
  if (!wpAll()) {
    wf.before = wf.workspace;
  }
  edPageRead(wf.selection, drafts);
  cwTaken();
}

// Ignore stale reads. On a 404, forget the saved choice or drop the address, then retry.
// A quiet read keeps the view while a form choice or comparison reload is in progress.
async function loadWorkflowView(quiet = false): Promise<void> {
  wf.load += 1;
  const load = wf.load;
  let next: ReturnType<typeof edShow> = null;
  const drafts = new Set(ed.drafts.values());
  const { wanted } = wf;
  wf.loading = true;
  wf.stale = null;
  wf.error = null;
  if (!quiet) {
    fmStop();
    wf.selection = null;
    renderWorkflow();
  }
  // A quiet read keeps the displayed workspace even when the server chose it.
  const asked = wfAsked() ?? (quiet ? wf.workspace : null);
  try {
    const data = wfAnswer(await edAnswer(getText(wfPath(asked))), asked);
    if (load !== wf.load || ui.screen !== 'workflow') {
      return;
    }
    wfTake(data, drafts);
    next = edShow(wf.workspace);
    // Keep the inspector's step requested if a new file read or draft check may bring it back.
    const checking = next === 'check' || (next === 'read' && (!quiet || edDraft() === undefined));
    if (checking && wf.inspector) {
      wf.wanted ??= wf.step;
    }
    wfArrive(checking);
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
      if (wf.visiting === null) {
        store.remove(WF_WORKSPACE_KEY);
        wf.chosen = null;
      } else {
        wf.wanted = null;
        wf.linked = null;
        wf.compared = null;
      }
      wf.visiting = null;
      wf.workspace = null;
      wf.step = null;
      wf.inspector = false;
      setHash(true);
      void loadWorkflowView();
      return;
    }
    wf.selection = null;
    wf.error = message;
    cwRead();
    // Drop the queued save because it was checked against files that may have changed.
    ed.queued = null;
  }
  wf.loading = false;
  if (quiet) {
    // Keep the comparison reload's focus request until it can return to the open cell.
    const returning = fm.returning && cwShows();
    fmStop();
    fm.returning = returning;
    fmDraw();
  } else {
    renderWorkflow();
    wfRevealCompared();
  }
  if (wanted !== null) {
    wfReveal(wanted);
  }
  if (next === 'read') {
    void edLoad(quiet && edDraft() !== undefined);
  } else if (next === 'check') {
    void edCheck();
  }
  fmReturn();
  edFlush();
  void edFollow();
}

// A pending check can supply a missing step. Keep the request until the check settles it.
// Return the step key only if its details just opened.
function wfArrive(pending = false): string | null {
  const { wanted } = wf;
  if (wanted === null) {
    return null;
  }
  const shown = wfShown();
  const found = shown !== null && wfFind(shown, wanted) !== undefined;
  const opened = found && !(wf.inspector && wf.step === wanted);
  wf.step = found ? wanted : null;
  wf.inspector = found;
  wf.wanted = pending ? wanted : null;
  return opened ? wanted : null;
}

// YAML can show the last passing draft while the current text is unchecked or invalid.
function wfShown(): WfShown | null {
  if (wf.selection === null) {
    return null;
  }
  const draft = fmHeld();
  return draft?.check?.valid === true ? draft.check.projection : (edOpen() ? draft?.seen : null) ?? (wf.selection.state === 'ok' ? wf.selection : null);
}

// The groups enclose the step from outermost to innermost. Plan-reading steps have none.
type WfFound = { kind: 'stage'; stage: WorkflowViewPlanningStage } | { kind: 'step'; step: WorkflowViewStep; groups: WorkflowViewGroup[] }
  | { kind: 'message'; message: WlMessage };

function wfFind(shown: WfShown, key: string): WfFound | undefined {
  const landing = wlFind(shown, key);
  if (landing !== undefined) {
    return landing;
  }
  if (key.startsWith('plan:')) {
    const stage = shown.planning?.stages.find((item) => `plan:${item.id}` === key && !WP_FOLDED.has(item.id));
    return stage === undefined ? undefined : { kind: 'stage', stage };
  }
  const reads = shown.planning?.steps?.find((step) => step.id === key);
  if (reads !== undefined) {
    return { kind: 'step', step: reads, groups: [] };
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

function selectWorkflowStep(key: string, focus = false): void {
  const shown = wfShown();
  if (shown === null || wfFind(shown, key) === undefined) {
    return;
  }
  if (key !== wf.step) {
    fm.note = null;
  }
  wsClose();
  fm.from = null;
  wf.wanted = null;
  wf.step = key;
  wf.inspector = true;
  wfSync(true);
  if (focus) {
    wfStepButton(key)?.focus();
  }
}

const wfStepButton = (key: string): HTMLElement | undefined =>
  [...byId('workflow').querySelectorAll<HTMLElement>('button[data-wfstep]')].find((node) => node.dataset.wfstep === key);

const wfRow = (key: string): HTMLElement | null | undefined => wfStepButton(key)?.closest<HTMLElement>('[data-wfrow]');

// The Implement that this reader stands before, or undefined for any other step. More readers can stand
// between the two.
function wfImplementAfter(shown: WfShown, key: string): string | undefined {
  const steps = shown.nodes.filter((node) => node.type === 'step');
  const at = steps.findIndex((step) => step.id === key);
  return steps[at]?.before_implement === true ? steps.slice(at).find((step) => step.before_implement !== true)?.id : undefined;
}

// Reveal the whole row for an after-job stage or message, and for a reader before Implement, so its text
// is visible. Reveal Implement's row before the reader's, so that the order shows and the reader stays
// visible if both won't fit.
// Reveal the last marked YAML line first so the first line stays visible if the range won't fit.
function wfReveal(key: string): void {
  const shown = wfShown();
  const implement = shown === null ? undefined : wfImplementAfter(shown, key);
  const node = implement !== undefined || (shown !== null && wlFind(shown, key) !== undefined) ? wfRow(key) : wfStepButton(key);
  const lines = edOpen() ? [] : [...byId('workflow').querySelectorAll<HTMLElement>('.wf-yaml li.hl')];
  for (const item of [implement === undefined ? null : wfRow(implement), node, lines.at(-1), lines[0]]) {
    item?.scrollIntoView({ block: 'nearest' });
  }
}

// A column that arrives can put rows above those of the step that the address named, so they are brought
// into view after each one, the last row first as above. That ends with the last column, and before it
// when the user scrolls or opens a value.
function wfRevealCompared(): void {
  const { compared } = wf;
  const list = byId('workflow').querySelector('.form2');
  if (compared === null || list === null || cw.columns.size === 0) {
    return;
  }
  const taken = cw.open !== null || (compared.top !== null && Math.abs(list.scrollTop - compared.top) > 1);
  if (!taken) {
    const rows = [...list.querySelectorAll<HTMLElement>('.cw-table tbody tr')].filter((row) => yamlKey(row.dataset.at) === compared.step);
    for (const row of [rows.at(-1), rows[0]]) {
      row?.scrollIntoView({ block: 'nearest' });
    }
    compared.top = list.scrollTop;
  }
  if (taken || [...cw.columns.values()].every((column) => column.state === 'read' || column.state === 'failed')) {
    wf.compared = null;
  }
}

function workflowInspectorShown(): boolean {
  return cwShows() ? cw.open !== null
    : ui.screen === 'workflow' && wf.view === 'steps' && ((wf.inspector && wf.step !== null) || ws.place !== null) && wfShown() !== null;
}

// Escape in the YAML editor panel returns focus to the textarea and leaves the panel open.
function workflowEscape(target: HTMLElement | null): boolean {
  if (ui.screen !== 'workflow' || target === null || target.closest('.wf-inspector') === null) {
    return false;
  }
  if (edOpen() && yamlMounted()) {
    yamlFocus();
    return true;
  }
  if (!workflowInspectorShown()) {
    return false;
  }
  const from = fm.from?.key === wf.step ? `rail:${fm.from.at}` : null;
  closeWorkflowInspector();
  [...byId('workflow').querySelectorAll<HTMLElement>('.wp-value')].find((node) => node.dataset.wf === from)?.focus();
  return true;
}

// The keyboard shortcut can queue a save while the draft is being checked.
function workflowSave(): void {
  const bar = byId('workflow').querySelector<HTMLElement>('.fm-bar');
  if (bar === null) {
    return;
  }
  if (bar.contains(document.activeElement)) {
    fmSave();
  } else {
    void edSave();
  }
}

function closeWorkflowInspector(): void {
  if (wsCancel() || cwClose()) {
    return;
  }
  wf.wanted = null;
  wf.inspector = false;
  wfSync();
  if (wf.step !== null) {
    wfStepButton(wf.step)?.focus();
  }
}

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
  const inspector = wsPanel(shown, page.querySelector<HTMLElement>('.wf-inspector'));
  const found = shown === null || wf.step === null ? undefined : wfFind(shown, wf.step);
  if (inspector !== null && edOpen()) {
    inspector.replaceChildren();
    yamlPanel(inspector, shown, found);
  } else if (inspector !== null && cwShows() && (cw.open === null || !wf.inspector || found === undefined)) {
    inspector.replaceChildren();
    cwHint(inspector);
  } else if (inspector !== null && shown !== null) {
    inspector.replaceChildren();
    if (wf.inspector && found !== undefined) {
      const head = wfHead(found);
      if (wf.view !== 'yaml') {
        const close = button('btn small', 'Close', { wf: 'close' });
        close.setAttribute('aria-label', 'Close the details');
        close.addEventListener('click', closeWorkflowInspector);
        head.append(close);
      }
      inspector.setAttribute('aria-label', 'Step details');
      inspector.append(head, ...wfDetails(shown, found));
    } else {
      inspector.setAttribute('aria-label', WF_CHOOSE);
      inspector.append(...fmNoteApart(shown, null), ...wfChooseStep(shown));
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
  if (scroll && wf.view === 'yaml') {
    first?.scrollIntoView({ block: 'nearest' });
  }
}

// choose selects the step and moves the focus to its button on the rail.
function wfKey(event: KeyboardEvent, rail: HTMLElement, choose: (key: string) => void): void {
  const buttons = [...rail.querySelectorAll<HTMLElement>('button[data-wfstep]')];
  const at = buttons.findIndex((node) => node === document.activeElement);
  const to = event.key === 'ArrowDown' ? at + 1 : event.key === 'ArrowUp' ? at - 1 : event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : null;
  if (to === null || at < 0 || event.altKey || event.ctrlKey || event.metaKey) {
    return;
  }
  const next = buttons[Math.max(0, Math.min(buttons.length - 1, to))];
  event.preventDefault();
  if (next?.dataset.wfstep !== undefined) {
    choose(next.dataset.wfstep);
  }
}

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

function wfRetryCard(lines: readonly HTMLElement[], retry = (): void => void loadWorkflowView()): HTMLElement {
  const card = el('div', 'card2');
  const again = button('btn', 'Retry', { wf: 'retry' });
  again.addEventListener('click', () => retry());
  card.append(...lines, again);
  return card;
}

function wfPanes(shown: WfShown): HTMLElement[] {
  const main = el('div', 'wf-main');
  const rail = wpRail(shown, (key, at) => (at === undefined ? selectWorkflowStep(key) : fmGo(key, at)));
  rail.addEventListener('keydown', (event) => wfKey(event, rail, (key) => selectWorkflowStep(key, true)));
  const inspector = el('aside', 'wf-inspector');
  inspector.setAttribute('aria-label', WF_CHOOSE);
  main.append(rail, inspector);
  return [wfWho(shown), main];
}

function wfBody(): HTMLElement {
  const body = el('div', 'st-body wf-body');
  const selection = wf.selection;
  const shown = wfShown();
  if (cwShows() && cw.columns.size > 0 && wf.workspace !== null) {
    body.append(cwBody());
  } else if (wf.loading && selection === null) {
    body.append(el('p', 'muted fs13', 'Loading the workflow…'));
  } else if (wf.error !== null) {
    body.append(wfRetryCard([el('p', 'err-text fs13', `The workflow could not be read (${wf.error}).`)]));
  } else if (selection === null) {
    const card = el('div', 'card2');
    card.append(el('p', 'fs13', 'No workspace is registered: add one under Workspaces.'));
    body.append(card);
  } else if (edOpen()) {
    body.append(...yamlBody());
  } else if (shown !== null) {
    body.append(...(wf.view === 'yaml' ? [yamlReadOnly(shown)] : wfPanes(shown)));
  } else if (selection.state === 'invalid') {
    body.append(wfInvalidCard(selection.diagnostic));
  }
  return body;
}

function wfLede(): string {
  if (wf.view === 'yaml') {
    return yamlLede();
  }
  if (wf.view === 'compare') {
    return `The values of all workspaces side by side. Choose one to ${wf.canEdit ? 'change it' : 'see where it comes from'}.`;
  }
  if (wpAll()) {
    return 'The shared settings: these values hold for every workspace that does not set its own.';
  }
  const purpose = wfShown()?.description?.trimEnd() ?? `From your request to a merge${wf.workspace === null ? '' : ` in ${wf.workspace}`}`;
  return `${purpose}${/[.!?…]$/.test(purpose) ? '' : '.'}`;
}

type WfFocus = { by: 'wf' | 'wfstep' | 'wfact'; name: string; caret: Parameters<HTMLInputElement['setSelectionRange']> | null };
function wfFocus(): WfFocus | null {
  const active = document.activeElement;
  if (active === null || active === document.body || !document.body.contains(active)) {
    return wf.off;
  }
  if (!byId('workflow').contains(active) || !hasDataset(active)) {
    return null;
  }
  for (const by of ['wf', 'wfstep', 'wfact'] as const) {
    const name = active.dataset?.[by];
    if (name !== undefined) {
      const caret = fmIsField(active) && active.selectionStart !== null ? [active.selectionStart, active.selectionEnd, active.selectionDirection ?? undefined] as WfFocus['caret'] : null;
      return { by, name, caret };
    }
  }
  return null;
}

// A disabled control or a hidden Add a step button can regain focus on a later redraw.
// Keep focus where the user moved it in the meantime.
function wfRefocus(focused: WfFocus): void {
  const { by, name, caret } = focused;
  const node = [...byId('workflow').querySelectorAll<HTMLElement>(`[data-${by}]`)].find((item) => item.dataset[by] === name);
  if (node === undefined ? name.startsWith('step:add:') || name.startsWith('step:add-before:') : 'disabled' in node && node.disabled === true) {
    wf.off = focused;
    return;
  }
  node?.focus();
  if (caret !== null && node !== undefined && fmIsField(node)) {
    node.setSelectionRange(...caret);
  }
}

// The way to a new workflow that starts from the workspace's default when that comes with the factory.
function wfStartFrom(): HTMLElement[] {
  const { workspace, selection, view } = wf;
  if (workspace === null || wpAll() || view === 'compare' || selection?.state !== 'ok' || selection.own_file !== undefined) {
    return [];
  }
  const link = wfsLink('btn linkbtn', 'New workflow from this', workspace, 'new', selection.template_id, wfLeaveEntry);
  link.dataset.wf = 'start';
  return [link];
}

function renderWorkflow(): void {
  if (ui.screen !== 'workflow') {
    return;
  }
  // The address leads to the step's rows only until another view shows.
  if (!cwShows()) {
    wf.compared = null;
  }
  const page = byId('workflow');
  const name = wfPageName();
  setAttr(page, 'aria-label', name);
  // A read or a Save can change the name that the bar and the browser's tab have.
  renderPlace();
  renderTitle();
  const crumbs = el('nav', 'crumbs');
  crumbs.setAttribute('aria-label', 'Breadcrumb');
  const list = button('linkish back', 'Workflows', { wf: 'list' });
  list.addEventListener('click', () => openWorkflows());
  crumbs.append(list, el('span', 'muted', '›'), el('span', '', name));
  const t1 = el('div', 't1');
  const title = el('h2', 'title', name);
  title.setAttribute('tabindex', '-1');
  title.dataset.wf = 'title';
  t1.append(title);
  const pick = el('select', 'dg-pick');
  pick.setAttribute('aria-label', 'Workspace');
  pick.dataset.wf = 'workspace';
  const names = [...new Set([...(wf.workspaces.length === 0 ? [] : [WP_ALL]), ...wf.workspaces, ...(wf.workspace === null ? [] : [wf.workspace])])];
  for (const name of names) {
    const option = el('option', '', wpEntryName(name));
    option.value = name;
    pick.append(option);
  }
  pick.value = wf.workspace ?? '';
  pick.disabled = names.length === 0;
  pick.addEventListener('change', () => wfChoose(pick.value));
  const tools = el('div', 'tools');
  tools.append(...(wf.view === 'compare' ? [] : [pick]));
  if (wf.workspace !== null) {
    const views = el('div', 'seg2');
    views.setAttribute('role', 'group');
    views.setAttribute('aria-label', 'View');
    for (const [view, text] of [['steps', 'Steps'], ...(cwOffered() ? [['compare', 'Compare workspaces'] as const] : []), ['yaml', 'YAML']] as const) {
      const turn = button(wf.view === view ? 'on' : '', text, { wf: view });
      turn.setAttribute('aria-pressed', String(wf.view === view));
      turn.addEventListener('click', () => wfShow(view));
      views.append(turn);
    }
    tools.append(views, ...wfStartFrom());
  }
  const t2 = el('div', 't2');
  const lede = el('span', '', wfLede());
  t2.append(lede);
  const head = el('header', 'jhead');
  head.append(crumbs, t1, tools, t2);
  const focused = wfFocus();
  if (edOpen() && yamlMounted() && edDraft() !== undefined && wf.selection !== null) {
    page.querySelector('.jhead')?.replaceWith(head);
    page.querySelector('.fm-bar')?.remove();
    page.append(...fmBar());
  } else {
    const wrap = el('div', 'form2');
    wrap.append(wfBody());
    page.replaceChildren(head, wrap, ...fmBar());
  }
  if (edOpen()) {
    yamlFill();
  }
  wfSync();
  wf.off = null;
  if (focused !== null) {
    wfRefocus(focused);
  }
}
