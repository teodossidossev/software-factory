// engine.js, a dashboard script (DASHBOARD_SCRIPTS in src/dashboard.ts) after setup.js, built from
// web/engine.ts into dist/web/: a workspace's engine in its Edit form of Settings
// (src/workspace-engine.ts), its mode and revision, the preview of the typed tickets as canaries,
// the switch to workflow after the explicit yes on the shown references, and the one-click
// rollback. settings.js shows the Engine… button and the open panel, and each row's mode, read
// again after a switch or a rollback. A classic script, loaded in order with defer, sharing the
// page's globals with the others; no import or export on purpose.
'use strict';

// The open engine panel of a workspace's Edit form in Settings: its workspace, the inspection last read, the
// tickets typed for the preview and the tickets that inspection previewed (null while a newer
// preview is asked for, after it failed, or once the tickets are edited), the number of the last
// preview asked for (an older answer is ignored), the number of ticket edits (an answer asked for
// before the last edit previews nothing), the explicit confirmation of the shown references, its
// status line, and its element (kept across redraws).
interface EnginePanel {
  workspace: string;
  view: WorkspaceEngineView | null;
  tickets: string;
  previewed: string | null;
  request: number;
  edits: number;
  confirmed: boolean;
  status: Outcome | null;
  node: HTMLElement;
}
let enginePanel: EnginePanel | null = null;

// ---------- Each row's mode in Settings ----------

// Each workspace's mode as last read, with the number of its read: an older read's answer is ignored.
const engineModes = new Map<string, { mode: WorkspaceEngineMode | 'loading' | 'error'; read: number }>();
let engineReads = 0;

// The engine's mode of each workspace: GET api/workspaces/<ws>/engine per row (Settings' entry and
// each workspaces event while it shows: settings.js).
function readEngines(): void {
  for (const row of state.workspaces ?? []) {
    readEngine(row.name);
  }
}

// One row's read; the mode known stays shown meanwhile, else "Loading…".
function readEngine(name: string): void {
  engineReads += 1;
  const read = engineReads;
  const known = engineModes.get(name)?.mode;
  engineModes.set(name, { mode: known === undefined || known === 'error' ? 'loading' : known, read });
  renderEngineCells();
  getJson(`api/workspaces/${encodeURIComponent(name)}/engine`).then((view) => {
    const mode = (view as WorkspaceEngineView | null)?.mode;
    return mode === 'classic' || mode === 'workflow' ? mode : 'error';
  }, () => 'error' as const).then((mode) => {
    if (engineModes.get(name)?.read !== read) {
      return;
    }
    engineModes.set(name, { mode, read });
    renderEngineCells();
  });
}

// A workspace's engine in words.
function engineWords(name: string): string {
  const mode = engineModes.get(name)?.mode ?? 'loading';
  return mode === 'loading' ? 'Loading…' : mode === 'error' ? 'Could not read engine. Reopen Settings to retry.' : mode === 'classic' ? 'Classic' : 'Workflow';
}

// Every place Settings shows a row's mode ([data-engine-mode]: its row, its Edit form).
function renderEngineCells(): void {
  for (const cell of document.querySelectorAll<HTMLElement>('#settings [data-engine-mode]')) {
    const name = cell.dataset.engineMode ?? '';
    cell.textContent = engineWords(name);
    cell.classList.toggle('err-text', engineModes.get(name)?.mode === 'error');
  }
}

// ---------- The panel ----------

function openEngine(workspace: string): void {
  enginePanel = {
    workspace, view: null, tickets: '', previewed: null, request: 0, edits: 0, confirmed: false, status: { level: 'pending', text: 'Loading…' }, node: el('div', 'ws-engine'),
  };
  renderEnginePanel();
  renderWorkspaces();
  void loadEngine();
}

function closeEngine(): void {
  enginePanel = null;
  renderWorkspaces();
}

// The typed tickets: words split at spaces and commas.
const engineTickets = (text: string): string[] => text.split(/[\s,]+/u).filter((word) => word !== '');

// GET api/workspaces/<ws>/engine with each typed ticket as canary=<ticket> (the authenticated read,
// its digest kept in the view); the confirmation starts over and the switch is off until this
// preview's answer is shown. An answer to an older request, or to a closed panel, is ignored. An
// answer that comes after the tickets were edited (even back to the same text) shows the engine
// and its lines but previews nothing: no yes and no switch until a new Preview is answered.
async function loadEngine(): Promise<void> {
  const panel = enginePanel;
  if (panel === null) {
    return;
  }
  panel.request += 1;
  const request = panel.request;
  const edits = panel.edits;
  const tickets = panel.tickets;
  panel.previewed = null;
  panel.confirmed = false;
  renderEnginePanel();
  const query = engineTickets(tickets).map((ticket) => `canary=${encodeURIComponent(ticket)}`).join('&');
  let view: WorkspaceEngineView | undefined;
  let status: Outcome | null = null;
  try {
    view = await getJson(`api/workspaces/${encodeURIComponent(panel.workspace)}/engine${query === '' ? '' : `?${query}`}`) as WorkspaceEngineView;
  } catch (error) {
    status = { level: 'error', text: `The engine could not be read: ${errorMessage(error)}` };
  }
  if (panel.request !== request) {
    return;
  }
  if (view !== undefined) {
    panel.view = view;
    panel.previewed = panel.edits === edits ? tickets : null;
  }
  panel.status = status;
  panel.confirmed = false;
  if (enginePanel === panel) {
    renderEnginePanel();
  }
}

// POST api/workspaces/<ws>/engine: the rollback, or the switch with the yes, the shown references
// and the shown preview's digest; one at a time. The panel reads the engine again after the answer
// and keeps the answer's line.
async function switchEngine(body: { mode: 'classic' } | { mode: 'workflow'; yes: true; canaries: string[]; inspection_sha256: string }): Promise<void> {
  const panel = enginePanel;
  if (panel === null || state.setupPending.has('engine')) {
    return;
  }
  state.setupPending.add('engine');
  panel.status = { level: 'pending', text: 'Sending…' };
  renderEnginePanel();
  try {
    const written = await post(`api/workspaces/${encodeURIComponent(panel.workspace)}/engine`, body) as EngineWriteResult;
    panel.status = { level: 'ok', text: written.changed ? `${written.workspace}: ${written.mode} engine, revision ${written.revision}. New claims run it from now on.` : `${written.workspace} runs the classic engine already (revision ${written.revision}); nothing changed.` };
  } catch (error) {
    panel.status = { level: 'error', text: error instanceof ActionError ? `${error.code}: ${error.message}` : `The request failed (${errorMessage(error)}); it may have taken effect.` };
  }
  state.setupPending.delete('engine');
  // The row's mode in Settings, read again (an older read's answer is ignored).
  readEngine(panel.workspace);
  const outcome = panel.status;
  await loadEngine();
  panel.status = outcome;
  renderEnginePanel();
}

// One canary's line: its reference, state, eligibility, the evidence of a review Fix and a failed
// e2e spec, and each attempt's outcome (step#attempt=status).
function canaryLine(canary: EngineCanary): HTMLElement {
  const parts = [
    canary.reference ?? `${canary.ticket}: no job`, ...(canary.state === null ? [] : [canary.state]),
    canary.eligible ? 'eligible' : `not eligible: ${canary.problem ?? ''}`,
    `review Fix: ${canary.review_fix}`, ...(canary.e2e_failure === null ? [] : [`failed e2e: ${canary.e2e_failure}`]),
    canary.outcomes.length === 0 ? 'outcomes: none' : `outcomes: ${canary.outcomes.map(({ step, attempt, status }) => `${step}#${attempt}=${status}`).join(' ')}`,
  ];
  return el('li', canary.eligible ? 'ws-engine-canary' : 'ws-engine-canary hint', parts.join(' · '));
}

// The panel's content from its state: the mode line; on workflow the rollback; on classic the
// tickets, Preview, the canaries, the advisory gaps and, only for the preview of the tickets as
// typed when it has a digest (two or three tickets, all eligible), the yes naming their references
// and Switch to workflow (off until the yes is ticked); editing the tickets takes both away and
// clears the yes. Then the status and Close.
function renderEnginePanel(): void {
  const panel = enginePanel;
  if (panel === null) {
    return;
  }
  const view = panel.view;
  const busy = state.setupPending.has('engine');
  const children: HTMLElement[] = [];
  if (view !== null) {
    const first = view.first_activation === null ? 'never switched to workflow' : `first switched to workflow at revision ${view.first_activation.revision} (${view.first_activation.at})`;
    children.push(el('div', 'ws-engine-mode', `Engine: ${view.mode} · revision ${view.revision} · ${first}`));
  }
  if (view?.mode === 'workflow') {
    const rollback = el('button', 'btn btn-sm', 'Roll back to classic');
    rollback.type = 'button';
    rollback.disabled = busy;
    rollback.addEventListener('click', () => void switchEngine({ mode: 'classic' }));
    children.push(rollback, el('div', 'hint', 'New claims run the classic engine at once; running jobs finish on the workflow engine, or Reset and Start them on classic. A new switch needs fresh canaries and your yes.'));
  } else if (view !== null) {
    const input = el('input', 'ws-engine-tickets');
    input.value = panel.tickets;
    input.placeholder = 'Canary tickets: 2 or 3, started with sf start --workflow-canary';
    // The yes and the switch go with the preview they name: kept in this redraw's list, taken out
    // (not redrawn: the input keeps its focus) once the tickets change. Any edit ends that preview,
    // and one asked for and not yet answered, even when the text is typed back.
    const activation: HTMLElement[] = [];
    input.addEventListener('input', () => {
      panel.tickets = input.value;
      panel.edits += 1;
      panel.previewed = null;
      panel.confirmed = false;
      for (const node of activation) {
        node.remove();
      }
    });
    const preview = el('button', 'btn btn-sm', 'Preview');
    preview.type = 'button';
    preview.disabled = busy;
    preview.addEventListener('click', () => void loadEngine());
    const row = el('div', 'row');
    row.append(input, preview);
    children.push(row);
    if (view.canaries.length > 0) {
      const list = el('ul', 'ws-engine-canaries');
      list.append(...view.canaries.map(canaryLine));
      children.push(list);
    }
    for (const gap of view.gaps) {
      children.push(el('div', 'ws-engine-gap hint', `Advisory: ${gap}`));
    }
    const refs = view.canaries.filter((canary) => canary.eligible && canary.reference !== null).map((canary) => canary.reference!);
    const digest = view.inspection_sha256;
    const current = panel.previewed !== null && panel.previewed === panel.tickets;
    if (current && digest !== null && refs.length === view.canaries.length && refs.length >= 2 && refs.length <= 3) {
      const confirm = el('label', 'ws-engine-confirm');
      const box = el('input');
      box.type = 'checkbox';
      box.checked = panel.confirmed;
      box.addEventListener('change', () => {
        panel.confirmed = box.checked && panel.view === view && panel.previewed === panel.tickets;
        renderEnginePanel();
      });
      confirm.append(box, document.createTextNode(` Yes: switch new claims of ${panel.workspace} to the workflow engine on these runs: ${refs.join(', ')}`));
      const go = el('button', 'btn btn-sm btn-primary', 'Switch to workflow');
      go.type = 'button';
      go.disabled = busy || !panel.confirmed;
      go.addEventListener('click', () => {
        // Only the preview still shown, with its yes: the references and the digest it showed.
        if (panel.confirmed && panel.view === view && panel.previewed === panel.tickets) {
          void switchEngine({ mode: 'workflow', yes: true, canaries: refs, inspection_sha256: digest });
        }
      });
      activation.push(confirm, go);
      children.push(confirm, go);
    }
  }
  const status = el('div', panel.status === null ? 'status' : `status ${panel.status.level}`, panel.status?.text ?? '');
  const close = el('button', 'btn btn-sm', 'Close');
  close.type = 'button';
  close.addEventListener('click', closeEngine);
  children.push(status, close);
  panel.node.replaceChildren(...children);
}
