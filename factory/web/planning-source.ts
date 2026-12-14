// planning-source.js, a dashboard script (DASHBOARD_SCRIPTS in src/dashboard.ts) right after
// planner.js, built from web/planning-source.ts into dist/web/: where a plan comes from. In New
// ticket, a workspace whose plan source is a Jira issue (its row's planning_source) shows Fill as a
// read-only preview of the issue and Create saves the issue as the Task (setup.js submitTicket sends
// planning_source); a workspace whose workflow does not load says why and plans with a planner
// session. On the planned ticket page, a Task with a saved Jira source shows its Jira source card
// with Refresh instead of the Planning conversation (planner.js tkConversation). A classic script,
// loaded in order with defer, sharing the page's globals with the others. This file has no import
// or export on purpose: the compiler keeps it a script, so its top-level names stay the page's globals.
'use strict';

// ---------- New ticket ----------

// The New ticket form's workspace row, or undefined while none is chosen.
function ticketFormRow(): WorkspaceRow | undefined {
  const name = byIdAs('ticket-workspace', 'select').value;
  return (state.workspaces ?? []).find((row) => row.name === name);
}

// Whether the form's workspace takes its plans from a Jira issue.
const ticketFormJira = (): boolean => ticketFormRow()?.planning_source === 'jira';

// The form as its workspace's source wants it: for a Jira workspace the title and the request are
// the issue's preview (read-only, filled by Fill) and Create & plan is hidden; the line under the
// workspace and key says where the plan comes from, or why the workspace's workflow does not load.
function renderTicketSource(): void {
  const row = ticketFormRow();
  const jira = row?.planning_source === 'jira';
  const title = byIdAs('ticket-title', 'input');
  const request = byIdAs('ticket-request', 'textarea');
  if (title.readOnly !== jira) {
    title.readOnly = jira;
    request.readOnly = jira;
    title.value = '';
    request.value = '';
  }
  byIdAs('ticket-plan', 'button').hidden = jira;
  // The request's label and hint speak of a planner conversation: a Jira workspace's say what the preview is.
  sourceText(request.parentElement?.querySelector<HTMLElement>('label'), 'The issue, as Fill read it', jira);
  sourceText(request.parentElement?.querySelector<HTMLElement>('.hint'), 'A preview only: Create reads the issue again and saves that copy as the Task file. Your own notes go into the Task file on its page.', jira);
  let note = document.getElementById('ticket-source');
  if (note === null) {
    note = el('p', 'hint');
    note.id = 'ticket-source';
    byId('ticket-form').querySelector('.field-row')?.after(note);
  }
  const text = row === undefined ? '' : row.planning_problem !== null
    ? `This workspace's workflow does not load, so New ticket plans with a planner session: ${row.planning_problem}`
    : jira ? 'This workspace takes its plans from Jira: Fill shows the issue, and Create saves it as the Task file. Refresh on the ticket\'s page reads it again.' : '';
  note.textContent = text;
  note.hidden = text === '';
}

// A text of the form for its source: a Jira workspace's text, else the page's own (kept in
// data-planner the first time); nothing without the node.
function sourceText(node: HTMLElement | null | undefined, jiraText: string, jira: boolean): void {
  if (node === null || node === undefined) {
    return;
  }
  node.dataset.planner ??= node.textContent ?? '';
  node.textContent = jira ? jiraText : node.dataset.planner;
}

// Fill in a Jira workspace: the issue's title and request as a preview, replacing the fields.
function previewJiraFill(result: unknown): void {
  const title = fieldOf(result, 'title');
  const request = fieldOf(result, 'request');
  byIdAs('ticket-title', 'input').value = typeof title === 'string' ? title : '';
  byIdAs('ticket-request', 'textarea').value = typeof request === 'string' ? request : '';
}

// What the form's Create says once the Jira plan is saved.
const jiraCreated = (data: unknown): Outcome => ({ level: 'ok', text: `Saved ${fieldOf(data, 'path')} in ${fieldOf(data, 'workspace')} (base ${fieldOf(data, 'base')}) from the Jira issue. Next: read it, check it and approve it on its page.` });

// ---------- The planned ticket page ----------

// The Jira source card: the saved source, Refresh and what it does.
function tkSourceCard(key: string, source: string, s: TicketEditor): HTMLElement {
  const refreshing = state.setupPending.has(`refresh:${key}`);
  const refresh = button('btn small', refreshing ? 'Refreshing…' : 'Refresh', { tk: 'refresh' });
  refresh.disabled = refreshing || s.conflict;
  refresh.setAttribute('title', 'Read the Jira issue again and save what changed');
  // The link on a line of its own, wrapped anywhere (md), Refresh under it.
  const link = el('div', 'md');
  link.append(tabLink('fs13 mono', source, source));
  const row = el('div', 'row');
  row.append(refresh);
  return tkCard('Jira source', 'The plan is a copy of this Jira issue. Refresh reads it again: a change is a new revision, so its check and approval start over. Your notes outside the copied part and the images stay.', link, row);
}

// Refresh: the issue read again over the version the editor started from. Unchanged says so; a
// change reads the page again, and the editor's state when the refreshed file arrives decides
// (loadTicket, by refreshSha, whichever read brings it): clean, the editor follows it; with unsaved
// edits, also ones typed while it was read, they stay with the version they started from, Preview
// shows the refreshed file and Save is off until Reload.
async function tkRefresh(key: string): Promise<void> {
  const s = tkState(key);
  const id = `refresh:${key}`;
  if (state.setupPending.has(id)) {
    return;
  }
  state.setupPending.add(id);
  renderTicket();
  let outcome: Outcome;
  try {
    const result = await post(`api/tickets/${jobPath(key)}/import`, { refresh: true, sha256: s.sha256 });
    if (fieldOf(result, 'changed') !== true) {
      outcome = { level: 'ok', text: 'The Jira issue has not changed: the Task file stays as it is.' };
    } else {
      const saved = fieldOf(result, 'sha256');
      s.refreshSha = typeof saved === 'string' ? saved : null;
      await loadTicket(key, false);
      outcome = s.refreshed === null
        ? { level: 'ok', text: 'Refreshed from Jira: a new revision, to be checked and approved again.' }
        : { level: 'error', text: 'Refreshed from Jira, and your unsaved edits are kept but start from the old version: copy them, then Reload.' };
    }
  } catch (error) {
    if (error instanceof ActionError && error.code === 'task_changed') {
      s.conflict = true;
    }
    outcome = { level: 'error', text: error instanceof ActionError ? `${error.code}: ${error.message}` : `The refresh failed (${errorMessage(error)}). Reload the page to see the file as it is.` };
  }
  state.setupPending.delete(id);
  toast(outcome);
  renderTicket();
}

// The file card's line while a refreshed file waits behind unsaved edits.
function tkRefreshedNotice(): HTMLElement {
  const line = el('div', 'notline bad');
  line.append(el('span', 'err-text fs13', 'The Jira issue was refreshed: Preview shows the refreshed Task file, and Save is off until you Reload. Copy your edits from Edit first: Reload replaces them. '),
    button('btn small', 'Reload', { tk: 'reload' }));
  return line;
}
