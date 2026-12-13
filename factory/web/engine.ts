// engine.js, a dashboard script (DASHBOARD_SCRIPTS in src/dashboard.ts) after setup.js, built from
// web/engine.ts into dist/web/: a workspace's engine in the Workspaces drawer (src/workspace-engine.ts),
// its mode and revision, the preview of the typed tickets as canaries, the switch to workflow after
// the explicit yes on the shown references, and the one-click rollback. setup.js's renderWorkspaces
// shows the Engine… button and the open panel. A classic script, loaded in order with defer, sharing
// the page's globals with the others; no import or export on purpose.
'use strict';

// The open engine panel of the Workspaces drawer: its workspace, the inspection last read, the
// tickets typed for the preview, the explicit confirmation of the shown references, its status
// line, and its element (kept across redraws).
interface EnginePanel {
  workspace: string;
  view: WorkspaceEngineView | null;
  tickets: string;
  confirmed: boolean;
  status: Outcome | null;
  node: HTMLElement;
}
let enginePanel: EnginePanel | null = null;

function openEngine(workspace: string): void {
  enginePanel = { workspace, view: null, tickets: '', confirmed: false, status: { level: 'pending', text: 'Loading…' }, node: el('div', 'ws-engine') };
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

// GET api/workspaces/<ws>/engine with each typed ticket as canary=<ticket>; the confirmation starts over.
async function loadEngine(): Promise<void> {
  const panel = enginePanel;
  if (panel === null) {
    return;
  }
  const query = engineTickets(panel.tickets).map((ticket) => `canary=${encodeURIComponent(ticket)}`).join('&');
  try {
    panel.view = await getJson(`api/workspaces/${encodeURIComponent(panel.workspace)}/engine${query === '' ? '' : `?${query}`}`) as WorkspaceEngineView;
    panel.status = null;
  } catch (error) {
    panel.status = { level: 'error', text: `The engine could not be read: ${errorMessage(error)}` };
  }
  panel.confirmed = false;
  if (enginePanel === panel) {
    renderEnginePanel();
  }
}

// POST api/workspaces/<ws>/engine: the rollback, or the switch with the yes and the shown references;
// one at a time. The panel reads the engine again after the answer and keeps the answer's line.
async function switchEngine(body: { mode: 'classic' } | { mode: 'workflow'; yes: true; canaries: string[] }): Promise<void> {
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
  const outcome = panel.status;
  await loadEngine();
  panel.status = outcome;
  renderEnginePanel();
}

// One canary's line: its reference, state, eligibility and the evidence of a review Fix and a failed e2e spec.
function canaryLine(canary: EngineCanary): HTMLElement {
  const parts = [
    canary.reference ?? `${canary.ticket}: no job`, ...(canary.state === null ? [] : [canary.state]),
    canary.eligible ? 'eligible' : `not eligible: ${canary.problem ?? ''}`,
    `review Fix: ${canary.review_fix}`, ...(canary.e2e_failure === null ? [] : [`failed e2e: ${canary.e2e_failure}`]),
  ];
  return el('li', canary.eligible ? 'ws-engine-canary' : 'ws-engine-canary hint', parts.join(' · '));
}

// The panel's content from its state: the mode line; on workflow the rollback; on classic the
// tickets, Preview, the canaries, the advisory gaps and, with two or three eligible runs, the yes
// naming their references and Switch to workflow (off until the yes is ticked); the status and Close.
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
    input.addEventListener('input', () => {
      panel.tickets = input.value;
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
    if (refs.length >= 2 && refs.length <= 3) {
      const confirm = el('label', 'ws-engine-confirm');
      const box = el('input');
      box.type = 'checkbox';
      box.checked = panel.confirmed;
      box.addEventListener('change', () => {
        panel.confirmed = box.checked;
        renderEnginePanel();
      });
      confirm.append(box, document.createTextNode(` Yes: switch new claims of ${panel.workspace} to the workflow engine on these runs: ${refs.join(', ')}`));
      const go = el('button', 'btn btn-sm btn-primary', 'Switch to workflow');
      go.type = 'button';
      go.disabled = busy || !panel.confirmed;
      go.addEventListener('click', () => void switchEngine({ mode: 'workflow', yes: true, canaries: refs }));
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
