// workflow-view.js, the dashboard's script right after workflow-settings.js (DASHBOARD_SCRIPTS in
// src/dashboard.ts), built from web/workflow-view.ts into dist/web/: the Workflow page (#workflow),
// beside Goals. "How a ticket reaches main": a registered workspace's effective workflow (its
// template with the shared settings and the workspace's overlay, api/workflows) on one rail from the
// request to the hand-over, drawn by workflow-planning.js: the planning, the Start rule and the job; or,
// as the first entry of the workspaces' list, what all of them share (WP_ALL: the template with the
// shared settings alone, whose file then takes the overlay's place below). Above it "Who does what",
// whose chips highlight an actor's rows, and Show step IDs; at the top right the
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
// these same functions (wfShown is then the draft's projection), and the rows of a model and an
// effort have the form's controls (workflow-form.js), whose unsaved draft the steps show the same
// way, with a bar under them. A click on a value of the rail leads to its row in the details. The
// address of one step (#workflow/<step>, routing.js) opens the page with its details, and
// #workflow/_shared[:<step>] on the shared settings, which is not remembered as a choice. Every string
// of the answer is set as text. A classic script, loaded in order with defer, sharing the page's
// globals with the others. This file has no import or export on purpose: the compiler keeps it a
// script, so its top-level names stay the page's globals.
'use strict';

const WF_WORKSPACE_KEY = 'sf-workflow-workspace';

// The page's state: the workspace shown (null until an answer names one), the one chosen (asked for
// by name; null: the server's default; undefined until read from the store), the one an address named,
// shown in its place until another is chosen or the page is opened again (null: none), the workspace
// shown last while all are (null: none yet), the registered workspaces as last read, the selection read (null while a read runs), a read's error, the read
// under way, the step selected (its key: a job step's ID, "plan:<id>" for a planning stage),
// whether its details and the YAML pane are open, Codex's own model and effort of the last answer
// (nulls without them), what its form offers (null without one) and its engine (null without a
// workspace and from an older server), with which a draft is drawn too where that answer was about
// the draft's workspace (known: the one it was about, null before the first), and the step whose
// details are to open (its key: an address's, or the open one when the page is read with an unsaved
// draft) until the projection that decides came (wfArrive), whether a Save of another entry changed a
// file that the one shown goes by since its read began (due: to be read again; reading: that is under
// way; null: no), and the number of the last read made for that (edFollow).
const wf: {
  workspace: string | null;
  chosen: string | null | undefined;
  visiting: string | null;
  before: string | null;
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
  form: NonNullable<WorkflowViewPayload['form']> | null;
  engine: NonNullable<WorkflowViewPayload['engine']> | null;
  known: string | null;
  wanted: string | null;
  stale: 'due' | 'reading' | null;
  follow: number;
} = {
  workspace: null, chosen: undefined, visiting: null, before: null, workspaces: [], selection: null, loading: false, error: null, load: 0, step: null, inspector: false, yaml: false, canEdit: false, codex: WP_NO_CODEX,
  form: null, engine: null, known: null, wanted: null, stale: null, follow: 0,
};

type WfShown = Extract<WorkflowViewSelection, { state: 'ok' }>;

// The entry the page asks for: an address's, else the one chosen (null: the server's default).
const wfAsked = (): string | null => wf.visiting ?? wf.chosen ?? null;

// The page opened, with a step of an address (its key) that step's details once it is read; visiting:
// the entry an address names. Where that changes the entry shown, nothing of the one before stays.
function openWorkflow(step: string | null = null, visiting: string | null = null): void {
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
  const before = wfAsked();
  wf.visiting = visiting;
  if (wfAsked() !== before) {
    wf.workspace = wfAsked();
    wf.step = null;
    wf.inspector = false;
  }
  wf.wanted = step;
  void loadWorkflowView();
  byId('workflow').querySelector<HTMLElement>('[data-back]')?.focus();
}

// #workflow/<step>, a job step's ID (ID_PATTERN in src/workflow-schema.ts) or plan:<id>: the page
// with that step's details; #workflow/_shared:<step> with them in what all workspaces share, and
// #workflow/_shared with nothing selected there. #workflow in the same history entry. Whether the hash
// is such an address.
function routeWorkflowStep(hash: string): boolean {
  const found = /^workflow\/(?:(_shared)(?::|$))?((?:plan:)?[a-z][a-z0-9_-]*)?$/.exec(hash);
  if (found === null || (found[2] === undefined && hash !== `workflow/${WP_ALL}`)) {
    return false;
  }
  history.replaceState(history.state, '', '#workflow');
  openWorkflow(found[2] ?? null, found[1] ?? null);
  return true;
}

// Another entry of the list chosen, in the list or by the details' pair, and remembered; step: the key
// of the step to open there. A choice of the form under way is dropped. An open editor follows: the
// draft of the entry left stays in memory.
function wfChoose(workspace: string, step: string | null = null): void {
  wf.chosen = workspace;
  wf.visiting = null;
  wf.workspace = workspace;
  store.set(WF_WORKSPACE_KEY, workspace);
  wf.step = null;
  wf.inspector = false;
  wf.wanted = step;
  fmDrop();
  switchWorkflowEditor(workspace);
  void loadWorkflowView();
}

// The page left: an answer still under way is dropped.
function leaveWorkflow(): void {
  wf.load += 1;
  wf.loading = false;
  leaveWorkflowEditor();
}

const wfPath = (workspace: string | null): string => `api/workflows${workspace === null ? '' : `?workspace=${encodeURIComponent(workspace)}`}`;

// The page's answer taken over, also as what the drafts there were when its read began compare with.
function wfTake(data: WorkflowViewPayload, drafts: ReadonlySet<EdDraft>): void {
  wf.workspaces = data.workspaces;
  wf.selection = data.selection;
  wf.canEdit = data.can_edit_overlay;
  wf.codex = data.codex_defaults ?? WP_NO_CODEX;
  wf.form = data.form ?? null;
  wf.engine = data.form?.engine ?? data.engine ?? null;
  wf.workspace = data.selection?.workspace ?? null;
  wf.known = wf.workspace;
  if (!wpAll()) {
    wf.before = wf.workspace;
  }
  edPageRead(wf.selection, drafts);
}

// One read of the chosen workspace (the server's default without a choice); its answer is applied
// only when it is the last read and the page is shown. A read without an answer within ED_WAIT_MS
// failed as any other: the page says so with Retry, and nothing reads again by itself. A chosen workspace the server does not know
// is forgotten and the default read instead; an address's that it does not know, and the chosen one
// read. A choice of the form under way is dropped (fmStop); while
// the editor is closed the steps then take over the workspace's draft, whose check decides which
// steps there are (edCheck). quiet: for the choice under way itself, which goes on until the answer;
// until then the page stays as it is drawn. After it what a Save of another entry changed meanwhile is
// read (edFollow).
async function loadWorkflowView(quiet = false): Promise<void> {
  wf.load += 1;
  const load = wf.load;
  let pending = false;
  const drafts = new Set(ed.drafts.values());
  const { wanted } = wf;
  wf.loading = true;
  if (!ed.open) {
    // With the editor open this read is not all: its draft is checked again too (edFollow).
    wf.stale = null;
  }
  wf.error = null;
  if (!quiet) {
    fmStop();
    wf.selection = null;
    renderWorkflow();
  }
  const asked = wfAsked();
  try {
    const data = payload<WorkflowViewPayload>(await edAnswer(getText(wfPath(asked))));
    if (load !== wf.load || ui.screen !== 'workflow') {
      return;
    }
    wfTake(data, drafts);
    if (!ed.open) {
      pending = edShowSteps(wf.workspace);
    }
    // The open editor's draft may be under check too: the step that is open waits for that as well.
    const checking = pending || (ed.open && edDraft()?.check === null);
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
      }
      wf.visiting = null;
      wf.workspace = null;
      wf.step = null;
      wf.inspector = false;
      void loadWorkflowView();
      return;
    }
    wf.selection = null;
    wf.error = message;
  }
  wf.loading = false;
  if (quiet) {
    fmStop();
    // Scrolled as it was; the editor, when it was opened meanwhile, draws itself.
    edRefresh();
  } else {
    renderWorkflow();
  }
  if (wanted !== null) {
    wfStepButton(wanted)?.scrollIntoView({ block: 'nearest' });
  }
  fmReturn();
  if (pending) {
    void edCheck();
  }
  void edFollow();
}

// The step that is wanted selected with its details open, or nothing selected where the workflow
// drawn lacks it. pending: a draft's check is still to say which steps there are, so the step stays
// wanted, until the person chooses another one or closes the details. The step when it was not open
// before, else null.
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

// The workflow drawn: the editor's draft's projection while the editor is open (null while its
// draft is checked or refused, or the page's read of its workspace is still to come); in the steps,
// none before the page's read, then the unsaved draft's while it passes its checks, else the
// selection read when it is valid.
function wfShown(): WfShown | null {
  if (workflowEditorOpen()) {
    return workflowEditorProjection();
  }
  if (wf.selection === null) {
    return null;
  }
  const check = fmDraft()?.check;
  return check?.valid === true ? check.projection : wf.selection.state === 'ok' ? wf.selection : null;
}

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
  if (key !== wf.step) {
    fm.note = null;
  }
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

function workflowInspectorShown(): boolean {
  return ui.screen === 'workflow' && wf.inspector && wf.step !== null && wfShown() !== null;
}

// The details closed: the panel shows "Where you act", the step stays selected and its name has
// the focus.
function closeWorkflowInspector(): void {
  wf.wanted = null;
  wf.inspector = false;
  wfSync();
  if (wf.step !== null) {
    wfStepButton(wf.step)?.focus();
  }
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
    return `${item.label}: back to ${label(loop.to)}, ${wpNoRounds(loop) ?? `up to ${loop.rounds} round${loop.rounds === 1 ? '' : 's'}`}.`;
  });
}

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
  parts.push(wfPart(
    'Settings', ...wpPair(shown, found, settings), ...fmNoteApart(shown, wf.step), ...(step === null ? [] : wpEngineNote()),
    settings.length === 0 ? el('p', 'muted fs12', 'It has no settings of its own.') : fmRows(shown, found, settings),
  ));
  const routes = step === null ? wfStageRoutes(shown, stage!) : [];
  if (routes.length > 0) {
    parts.push(wfPart('Routes', wfLines('wf-routes', routes)));
  }
  if (step !== null) {
    parts.push(...wfStepStops(shown, step, groups));
  }
  const paths = step === null ? stage!.overlay_paths : step.overlay_paths;
  const overlay = paths.length === 0 ? [el('p', 'muted fs12', 'Nothing: the planning is the template\'s.')] : [el('p', 'fs12', `${wpAll() ? 'The shared settings' : 'A workspace overlay'} may change "a step's fields, an optional step on or off, a step added after a named one."`), (() => {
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
  parts.push(wfPart(`What the ${wpAll() ? 'shared settings' : 'workspace overlay'} may change`, ...overlay));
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
  for (const row of wpPlanningRows(shown)) {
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
      inspector.append(...fmNoteApart(shown, null), ...wfWhereYouAct(shown));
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
  pane.append(el('h3', '', 'Show YAML'), el('p', 'muted fs12', `Read-only: template ${shown.template_id}, schema version ${shown.schema_version}, ${files.length === 0 ? `no ${wpAll() ? 'shared settings' : 'workspace overlay'}` : `with ${files.join(' and ')}`}; without command bodies, credentials or settings' values.`));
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
  const rail = wpRail(shown, (key, at) => (at === undefined ? selectWorkflowStep(key) : fmGo(key, at)));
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
  const shown = wfShown();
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
  } else if (shown !== null) {
    // The draft's too, over a file that is not valid.
    body.append(...wfPanes(shown));
  } else if (selection.state === 'invalid') {
    const { diagnostic } = selection;
    const at = diagnostic.file === null ? '' : `${diagnostic.file}${diagnostic.line === null ? '' : `:${diagnostic.line}${diagnostic.column === null ? '' : `:${diagnostic.column}`}`}`;
    body.append(wfRetryCard(
      el('p', 'err-text fs13', diagnostic.message),
      el('p', 'muted fs12', `${at === '' ? '' : `First problem at ${at}. `}${diagnostic.problems} problem${diagnostic.problems === 1 ? '' : 's'}.`),
    ));
  }
  return body;
}

// The one-line lede under the title.
function wfLede(): string {
  if (wpAll()) {
    return 'The shared settings: these values hold for every workspace that does not set its own.';
  }
  const where = wf.workspace === null ? '' : ` in ${wf.workspace}`;
  return `From your request to a merge${where}. You act at the request, the grilling and the plan approval; after Start only when the factory asks.`;
}

// The control of the page that has the focus, by what names it: data-wf, a step's name or a link of
// "Where you act"; null: none of them.
type WfFocus = { by: 'wf' | 'wfstep' | 'wfact'; name: string };
function wfFocus(): WfFocus | null {
  const active = document.activeElement;
  if (active === null || !byId('workflow').contains(active) || !hasDataset(active)) {
    return null;
  }
  for (const by of ['wf', 'wfstep', 'wfact'] as const) {
    const name = active.dataset?.[by];
    if (name !== undefined) {
      return { by, name };
    }
  }
  return null;
}

// The focus on that control again, once the page was drawn anew; none where it is gone.
function wfRefocus({ by, name }: WfFocus): void {
  [...byId('workflow').querySelectorAll<HTMLElement>(`[data-${by}]`)].find((node) => node.dataset[by] === name)?.focus();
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
  tools.append(pick);
  const shown = wfShown();
  const editing = workflowEditorOpen();
  // Edit: the editor's routes answer here and a registered workspace is chosen, its workflow valid
  // or not.
  if (!editing && wf.canEdit && !wf.loading && wf.error === null && wf.selection !== null) {
    const edit = button('btn', 'Edit', { wf: 'edit' });
    edit.setAttribute('title', `Edit ${ED_TARGET.file(wf.selection.workspace)}, ${wpAll() ? 'the settings of all workspaces' : 'the workspace\'s overlay'}`);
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
  const focused = wfFocus();
  const wrap = el('div', 'form2');
  wrap.append(wfBody());
  page.replaceChildren(head, wrap, ...fmBar());
  wfSync();
  if (focused !== null) {
    wfRefocus(focused);
  }
}
