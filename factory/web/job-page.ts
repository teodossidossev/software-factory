// job-page.js, the job header, detail, action requests, and confirmations.
'use strict';

// A missing element or a mismatched tag throws because the page requires that element.
function byIdAs<K extends keyof HTMLElementTagNameMap>(id: string, tag: K): HTMLElementTagNameMap[K] {
  const node = byId(id);
  if (!isTag(node, tag)) {
    throw new Error(`The page's element #${id} is not a <${tag}>`);
  }
  return node;
}

// Check for dataset by property because tests do not provide the browser's element classes.
const hasDataset = (node: Element): node is HTMLElement => 'dataset' in node;

function keepFocus(container: HTMLElement, work: () => void): void {
  const active = document.activeElement;
  const data: Readonly<DOMStringMap> = active !== null && active !== undefined && container.contains(active) && hasDataset(active) ? active.dataset ?? {} : {};
  const name = ['act', 'goto', 'back', 'tk', 'tktab', 'homenu', 'jobmenu', 'ownSteps', 'ownJump'].find((key) => data[key] !== undefined);
  work();
  if (name !== undefined) {
    const attribute = name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
    const same = [...container.querySelectorAll<HTMLElement>(`[data-${attribute}]`)].find((node) => node.dataset[name] === data[name]);
    // A step can leave the folded row while its link has the focus.
    (same ?? (name === 'ownJump' ? container.querySelector<HTMLElement>('[data-own-steps]') : null))?.focus();
  }
}

const STATE_HEAD: Readonly<Record<JobState, string>> = {
  starting: 'Starting', working: 'Working', running_step: 'Running a workflow step', awaiting_review: 'In review', needs_human: 'Waiting for you', paused: 'Paused', waiting_limit: 'Waiting for limits',
  ready_for_human_review: 'Ready for you', handed_over: 'In your checkout', preparing_mr: 'Writing the MR', pushed: 'Pushed', completed: 'Workflow completed', aborted: 'Aborted', failed: 'Failed',
};

function roundLine(job: JobRow): string {
  const change = [...(shownDetail()?.history ?? [])].reverse().find((entry) => 'to' in entry && entry.to === job.state);
  const since = clock(change?.ts ?? job.updated_at);
  if (outsideRounds(job)) return since === '' ? '' : `Since ${since}`;
  return `Round ${shownIteration(job)}${since === '' ? '' : `, since ${since}`}`;
}

function renderHead(): void {
  renderReviewResults();
  renderRoundCauses();
  // Until the detail of a job arrives, the panel of the job before it would stand there.
  renderLastReview();
  const job = shownJob();
  if (job === null) {
    return;
  }
  byId('job').className = `st-${job.state}`;
  const crumbs = el('nav', 'crumbs');
  crumbs.setAttribute('aria-label', 'Breadcrumb');
  const backButton = button('linkish back', 'Board', { back: '' });
  backButton.setAttribute('title', 'Back to the board (Esc)');
  crumbs.append(backButton, el('span', 'muted', '›'), el('span', '', job.ticket));
  const t1 = el('div', 't1');
  const title = el('span', 'title', titleOf(job));
  title.setAttribute('title', titleOf(job));
  t1.append(el('span', 'key', job.ticket), title);
  if (job.state === 'needs_human' && typeof job.error?.code === 'string') {
    t1.append(el('span', 'tag', job.error.code));
  }
  const switcher = el('div', 'switch tabs');
  switcher.setAttribute('role', 'tablist');
  switcher.setAttribute('aria-label', 'Job screens');
  for (const [screen, text, key] of [['stream', 'Stream', 's'], ['changes', typeof job.files === 'number' ? `Changes ${job.files}` : 'Changes', 'c'], ['mr', 'Merge request', 'm']] as const) {
    const tab = button(ui.screen === screen ? 'on' : '', `${text} `, { goto: screen });
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-selected', String(ui.screen === screen));
    tab.append(el('span', 'kbd', key));
    if (screen === 'mr') {
      tab.setAttribute('title', mrAvailable() ? 'The merge request text' : job.state === 'completed' ? 'This workflow made no merge request' : 'No merge request yet: the text is written at Clean');
    }
    switcher.append(tab);
  }
  const tools = el('div', 'tools');
  tools.append(...jobMenuControls(shownDetail()?.job ?? null));
  const running = RUNNING.includes(job.state);
  const t2 = el('div', 't2');
  const line = el('span', 'sentence');
  // During MR preparation, prefer the detail's label because it can be newer than the board's.
  const followed = shownDetail()?.job;
  const label = job.state === 'preparing_mr' ? (followed?.state === 'preparing_mr' ? followed.preparation_label : undefined) ?? job.preparation_label : undefined;
  // The next step of a workflow can begin without a write of the job, so of two equally new the detail,
  // which has the row of steps too, says the step.
  const newest = followed !== undefined && followed.updated_at >= job.updated_at ? followed : job;
  const named = ownStepSentence(newest);
  line.setAttribute('title', headSentence(named !== undefined ? newest : label === undefined ? job : { ...job, preparation_label: label }, reviewersNow(job, shownDetail())));
  line.append(el('span', 'dot'), el('b', '', named ?? label ?? STATE_HEAD[job.state] ?? job.state));
  t2.append(line, el('span', '', roundLine(job)));
  const [from, to] = [clock(job.progress?.ready_from), clock(job.progress?.ready_to)];
  if (running && from !== '' && to !== '') {
    t2.append(el('span', '', `Ready around ${from === to ? from : `${from}–${to}`}`));
  }
  if (typeof job.cost_usd === 'number') {
    t2.append(el('span', '', costWords(job, running)));
  }
  const end = running ? Date.now() : Date.parse(job.updated_at);
  t2.append(el('span', '', `${dur(end - Date.parse(job.created_at))} since the start`), wsChip(job.workspace));
  t2.append(...dependencyLines(keyOf(job), dependencyGraph(), 'span').lines);
  const ownSteps = shownDetail()?.own_steps;
  const strip = ownSteps !== undefined ? [ownStepStrip(ownSteps, newest)] : outsideRounds(job) ? [] : [progressStrip(job, shownDetail())];
  // The list of steps scrolls in its own frame.
  const scrolled = $('job-own-steps')?.scrollTop ?? 0;
  keepFocus(byId('jhead'), () => byId('jhead').replaceChildren(crumbs, t1, tools, t2, ...strip, switcher));
  const list = $('job-own-steps');
  if (list !== null) {
    list.scrollTop = scrolled;
  }
}

const mrAvailable = (): boolean => shownDetail()?.mr === true;

// A detail that comes late can be of the run before the one that the page or the Board shows already.
const ofOlderRun = ({ job }: JobDetail): boolean => {
  const key = keyOf(job);
  const shown = shownDetail()?.job;
  return [shown !== undefined && keyOf(shown) === key ? shown : null, jobByKey(key)].some((known) => known !== null && job.created_at < known.created_at);
};

function renderDetail(detail: JobDetail): void {
  if (ofOlderRun(detail)) {
    return;
  }
  const before = shownDetail();
  state.detail = detail;
  renderHead();
  // The head of the group "Workflow steps" counts the steps that are done, and the entries of a
  // workflow without an Implementer have words of their own.
  const now = shownDetail();
  if (JSON.stringify(before?.own_steps) !== JSON.stringify(now?.own_steps) || (before?.job.own_workflow === undefined) !== (now?.job.own_workflow === undefined)) {
    renderRounds();
  }
  // Keep the displayed Changes index until its replacement arrives.
  if (ui.screen === 'changes') {
    if (byId('scrChanges').children.length === 0) {
      renderChanges();
    } else {
      cxIndex();
    }
  } else if (ui.screen === 'mr') {
    showMr();
  }
  renderComposer();
  refreshStop();
  renderWorkflowConfirmation(detail);
  openWantedConfirm();
  applyWantedFocus();
}

const reviewFailed = (job: JobRow): boolean => job.stop_code === 'review_failed';
// The server's flag says which stops can be tried again, also while the page blocks actions.
const retryOn = (job: JobRow): boolean => job.availability?.retry === '';

const preparationKnown = (job: JobRow): boolean => job.state === 'preparing_mr' || state.pending.has(pendingId('approve', keyOf(job)));

// The page’s availability is guidance. The server checks the action again.
function availability(action: string, job: JobRow | null): string {
  if (job === null) return 'the job is loading.';
  if (action === 'review-mr') return mrAvailable() ? '' : 'no MR text yet: written at Clean.';
  // Yes and No are one request.
  const sent = action === 'answer-yes' || action === 'answer-no' ? 'answer' : action;
  if (state.pending.has(pendingId(sent, keyOf(job)))) {
    return pendingReason(sent, job.early_step === true);
  }
  const unresolved = state.unresolved.get(keyOf(job));
  // Let Abort through the unknown-outcome hold so the user can stop known MR preparation.
  if (unresolved !== undefined && !(action === 'abort' && preparationKnown(job))) {
    return unresolved.failed
      ? "the last action's outcome is unknown and the current state could not be loaded."
      : "the last action's outcome is unknown; waiting for the current state.";
  }
  const given = job.availability?.[action];
  return typeof given === 'string' ? given : "the job's actions are not known yet.";
}

const pausedTurn = (job: JobRow): boolean => job.availability?.resume === '' && job.paused?.from === 'working';

// An outcome dated before hand-over is shown as an earlier note.
function renderOutcome(outcome: Outcome | null): void {
  const node = byId('action-status');
  if (outcome === null) {
    node.className = 'status';
    node.replaceChildren();
    return;
  }
  // Keep returned links as inert text for copying.
  const text = typeof outcome.link === 'string' ? `${outcome.text} ${outcome.link}` : outcome.text;
  const job = state.detail !== null && keyOf(state.detail.job) === state.key ? state.detail.job : null;
  if (job?.state !== 'handed_over') {
    node.className = `status ${outcome.level}`;
    node.replaceChildren(document.createTextNode(text));
    return;
  }
  const handedAt = Date.parse(job.handover?.at ?? '');
  if (typeof outcome.at === 'string' && Date.parse(outcome.at) < handedAt) {
    node.className = 'status earlier';
    node.replaceChildren(el('span', 'muted', `Earlier, at ${clock(outcome.at)} (before the hand-over): ${text}`), button('btn small', 'Dismiss', { dismiss: '' }));
    return;
  }
  node.className = `status ${outcome.level} dismissable`;
  const close = button('ho-x', '×', { dismiss: '' });
  close.setAttribute('aria-label', 'Dismiss');
  close.setAttribute('title', 'Dismiss');
  node.replaceChildren(el('span', '', text), close);
}

function dismissOutcome(): void {
  if (state.key !== null) {
    state.outcomes.delete(state.key);
  }
  renderOutcome(null);
}

// Timestamp outcomes so they can be placed before or after a hand-over.
function setOutcome(key: string, outcome: Outcome | null): void {
  if (outcome !== null) {
    outcome.at = new Date().toISOString();
  }
  state.outcomes.set(key, outcome);
  if (key === state.key) {
    renderOutcome(outcome);
    renderMrChecks();
  }
}

const actionResult = (result: unknown): ActionResult => (result !== null && typeof result === 'object' ? (result as ActionResult) : {});

// The note of a completed job says what of it stays. Without one nothing is added.
const withNote = (text: string, note: string | undefined): string => (typeof note === 'string' && note.trim() !== '' ? `${text} ${note}` : text);
const RESULTS_STAY = 'Its results stay in Stats, under Jobs.';

// A successful HTTP response can report a failed job action.
function describeOutcome(action: string, result: unknown, earlyStep: boolean): Outcome {
  const data = actionResult(result);
  const detail = data.error ? `${data.error.code}: ${data.error.message}` : '';
  if (action === 'archive' && data.completed === true) {
    return { level: 'ok', text: withNote(`Archived the job's record in ${data.archived ?? 'the state directory'}. ${RESULTS_STAY}`, data.completion_note) };
  }
  if (action === 'archive') {
    return { level: 'ok', text: `Archived: the job left the list (its history is in ${data.archived ?? 'the state directory'}); the branch ${data.branch ?? ''} is untouched.` };
  }
  if (action === 'approve') {
    if (data.state === 'pushed') {
      const text = `Pushed ${data.branch}.${data.title ? ` ${data.title}` : ''}${typeof data.message === 'string' ? ` ${data.message}` : ''}`;
      return typeof data.link === 'string'
        ? { level: 'ok', text: `${text} Merge request:`, link: data.link }
        : { level: 'ok', text: `${text} No merge request link: the origin URL could not be parsed. Open the merge request for branch ${data.branch} by hand.` };
    }
    if (data.state === 'needs_human' || (data.state === 'handed_over' && data.error)) {
      return { level: 'error', text: `Not pushed: the push failed (${detail || 'no details'}). Fix it, then approve again.` };
    }
    return { level: 'warn', text: `Not pushed: the job is ${data.state}${detail ? ` (${detail})` : ''}.` };
  }
  if (action === 'handover') {
    return { level: 'ok', text: `Handed over: ${data.branch} is checked out in your checkout with the job's changes as Local Changes and the commit message prefilled.` };
  }
  if (action === 'takeback') {
    return { level: 'ok', text: `Taken back: your checkout is back where it was; ${data.branch} waits for you to approve (state ${data.state}).` };
  }
  if (action === 'handed-done') {
    return { level: 'ok', text: `Pushed by you: ${data.branch} is on origin${typeof data.commit === 'string' ? ` at ${data.commit.slice(0, 12)}` : ''}; the job is ${data.state}.` };
  }
  if (action === 'merged-archive') {
    return { level: 'ok', text: `Merged and archived: the job left the board (its history is in ${data.archived ?? 'the state directory'}); the branch ${data.branch ?? ''} is untouched.` };
  }
  if (action === 'mr-create') {
    if (data.mr !== null && typeof data.mr === 'object') {
      const pushed = typeof data.link === 'string' ? `Pushed ${data.branch}. ` : '';
      return { level: 'ok', text: `${pushed}Merge request #${data.mr.number} ${data.mr.reused === true ? 'was already open; reused' : 'opened'}:`, link: data.mr.url };
    }
    if (data.state === 'pushed' && data.error) {
      return { level: 'error', text: `Pushed ${data.branch}, but the merge request was not opened (${detail}). Fix it, then create the merge request again.` };
    }
    if (data.state === 'needs_human' || (data.state === 'handed_over' && data.error)) {
      return { level: 'error', text: `Not pushed: the push failed (${detail || 'no details'}). Fix it, then try again.` };
    }
    return { level: 'warn', text: `No merge request: the job is ${data.state}${detail ? ` (${detail})` : ''}.` };
  }
  if (action === 'mr-merge') {
    const commit = typeof data.mr?.merge_commit === 'string' ? ` (merge commit ${data.mr.merge_commit.slice(0, 12)})` : '';
    return { level: 'ok', text: `Merged merge request #${data.mr?.number}${commit}.` };
  }
  if (action === 'mr-status') {
    const text = [mrFoundText(data), data.status !== null && typeof data.status === 'object' ? mrStatusText(data.status) : ''].filter((part) => part !== '').join(' ');
    return text !== '' ? { level: 'ok', text } : { level: 'warn', text: 'The host said nothing of the merge request.' };
  }
  if (action === 'review') {
    return { level: 'ok', text: `The review of iteration ${data.iteration} runs again (state ${data.state}).` };
  }
  if (action === 'last-review-dismiss' && typeof data.dismissed === 'number') {
    return { level: 'ok', text: `Dismissed ${counted(data.dismissed, 'comment')} of the last review.` };
  }
  if (action === 'screenshots-confirm') {
    return { level: 'ok', text: 'Screenshots confirmed: automatic landing may merge this job once nothing else holds it.' };
  }
  if (action === 'retry') {
    return { level: 'ok', text: earlyStep ? 'The workflow step runs again.' : `MR preparation runs again (state ${data.state}).` };
  }
  if (action === 'answer') {
    return { level: 'ok', text: data.state === 'needs_human' ? 'Answered. The workflow waits for you again.' : 'Answered. The workflow goes on.' };
  }
  if (action === 'accept') {
    return { level: 'ok', text: `Accepted over the gate: the factory prepares the MR of iteration ${data.iteration} (state ${data.state}).` };
  }
  if (action === 'settle' && data.id === undefined) {
    // A batch settlement omits the finding ID.
    return { level: 'ok', text: data.state === 'working' ? 'Sent: the Implementer works on the fixes you chose; the findings left are accepted risks.' : `Settled: the findings left are accepted risks (state ${data.state}).` };
  }
  if (action === 'settle') {
    const status = data.status === 'accepted_risk' ? 'accepted as a risk' : data.status === 'user_fix' ? 'to be fixed' : data.status;
    const waiting = Array.isArray(data.waiting) ? data.waiting : [];
    return waiting.length > 0
      ? { level: 'ok', text: `Settled ${data.id}: ${status}. Still to settle: ${waiting.join(', ')}.` }
      : { level: 'ok', text: `Settled ${data.id}: ${status} (state ${data.state}).` };
  }
  if (action === 'pause') {
    if (data.state === 'paused' && data.step === 'workflow_step') {
      return { level: 'ok', text: `Paused during the workflow step: nothing of the job runs; the worktree and the branch ${data.branch} stay. Resume goes on from there.` };
    }
    return data.state === 'paused'
      ? { level: 'ok', text: `Paused${data.step ? ` during the ${data.step}` : ''}: nothing of the job runs; the worktree, the branch ${data.branch} and the session stay.` }
      : { level: 'warn', text: `Not paused: the step had ended as the job stopped; the job is ${data.state}.` };
  }
  if (action === 'resume') {
    if (data.step === 'workflow_step' || data.state === 'running_step') return { level: 'ok', text: 'Resumed the workflow step.' };
    // Paused MR preparation returns no step name. A usage-limit park returns the interrupted step.
    // Both replay with the saved Task copy and report any edits without applying them.
    // Recovery can stop the job again before the reply.
    const paused = data.step === null && !['awaiting_review', 'working'].includes(String(data.state));
    const mrStep = paused ? 'MR preparation' : ({ mr_text: 'the MR text turn', mr_rebase: 'the rebase of MR preparation', move_rebase: 'the move onto the base' } as Record<string, string>)[String(data.step)];
    const changed = data.task_changed !== true ? '' : mrStep !== undefined ? ` The Task file changed while the job was ${paused ? 'paused' : 'parked'}; MR preparation uses the previous copy.` : ' The changed Task file went with it.';
    if (mrStep !== undefined) return data.state === 'working' ? { level: 'ok', text: `Resumed: ${mrStep} went on, and the Implementer works on the Fix saved for it.${changed}` } : ['preparing_mr', 'awaiting_review', 'ready_for_human_review', 'handed_over'].includes(String(data.state)) ? { level: 'ok', text: `Resumed: ${mrStep} ${paused ? 'goes on at the step that was cut off' : 'runs again'}.${changed}` } : { level: 'warn', text: `Resumed, but ${mrStep} stopped again; the job is ${data.state}.${changed}` };
    return data.step === 'turn' || data.state === 'working'
      ? { level: 'ok', text: `Resumed: the Implementer goes on with iteration ${Number(data.iteration) + 1}.${changed}` }
      : { level: 'ok', text: `Resumed: ${data.step ? `the ${data.step} of iteration ${data.iteration} runs again` : `the job awaits review of iteration ${data.iteration}`}.${changed}` };
  }
  if (action === 'restart') {
    const kept = Array.isArray(data.kept) && data.kept.length > 0 ? ` ${data.kept.length === 1 ? '1 file' : `${data.kept.length} files`} of the old worktree ${data.kept.length === 1 ? 'was' : 'were'} copied in.` : '';
    const branch = typeof data.branch_deleted === 'string' ? ` The old branch ${data.branch_deleted} was deleted.` : '';
    return { level: 'ok', text: `Restarted on ${data.branch} from the current Task file (the old job is in ${data.archived}).${branch}${kept}` };
  }
  if (action === 'abort') {
    if (data.error) {
      return { level: 'error', text: `The job ended (${data.state}), but discard failed: ${detail} The discard may be partial: look at the branch ${data.branch} and the worktree by hand before relying on either.` };
    }
    return data.discarded === true
      ? { level: 'ok', text: `Aborted; the branch ${data.branch}, its worktree and its changes were removed.` }
      : { level: 'ok', text: `Aborted; the branch ${data.branch} stays${typeof data.worktree === 'string' ? ` with its worktree ${data.worktree}` : ''}.` };
  }
  return data.queued === true
    ? { level: 'ok', text: `Queued: the message runs after the current turn ends (state ${data.state}); it has not run yet.` }
    : { level: 'ok', text: `Sent: the Implementer is working on it (state ${data.state}).` };
}

const DONE_TEXT: Readonly<Record<string, string>> = {
  say: 'Message sent', quickfix: 'Quick fix sent', approve: 'Pushed', abort: 'Aborted', review: 'The review runs again', accept: 'The MR is being prepared', settle: 'Settled',
  archive: 'Archived', 'mr-create': 'Merge request opened', 'mr-merge': 'Merged', 'mr-status': 'MR status read',
  pause: 'Paused', resume: 'Resumed', restart: 'Restarted', handover: 'Handed over to your checkout', takeback: 'Taken back', 'handed-done': 'Your push is recorded',
  'merged-archive': 'Merged and archived', 'screenshots-confirm': 'Screenshots confirmed',
  'last-review-send': 'Comments sent', 'last-review-dismiss': 'Comments dismissed',
};

function doneText(action: string, result: unknown): string {
  const data = actionResult(result);
  return action === 'archive' && data.completed === true ? withNote(`Archived the job's record. ${RESULTS_STAY}`, data.completion_note) : DONE_TEXT[action] ?? 'Done';
}

// The jobs payload's remote flag identifies which dashboard port served the page.
function jobsOf(text: string): JobRow[] {
  const data = payload<JobsPayload>(text);
  if (typeof data.remote === 'boolean') {
    state.remote = data.remote;
  }
  return data.jobs;
}

// The payload carries up to 72 hours of landings. An omitted list is treated as empty.
function landingsOf(text: string): LandingRow[] {
  const data = payload<JobsPayload>(text);
  return Array.isArray(data.landings) ? data.landings : [];
}

const REMOTE_CONFIRM_TEXT: Readonly<Record<string, string>> = {
  approve: 'it pushes the branch to origin.',
  retry: 'it runs the MR preparation again, and pushes again after a failed push.',
  'mr-create': 'it opens the merge request on the Git host, pushing the branch first when it is not pushed yet.',
  'mr-merge': 'it merges the merge request on the Git host.',
  'screenshots-confirm': 'it lets automatic landing merge this job.',
};

function ticketDialog(): HTMLDialogElement {
  const found = $('remote-confirm');
  if (found !== null) {
    if (!isTag(found, 'dialog')) {
      throw new Error("The page's element #remote-confirm is not a <dialog>");
    }
    return found;
  }
  // Leave .confirm off so the browser controls when the native dialog is visible.
  const dialog = el('dialog');
  dialog.id = 'remote-confirm';
  dialog.hidden = true;
  dialog.setAttribute('aria-labelledby', 'remote-confirm-title');
  dialog.setAttribute('aria-describedby', 'remote-confirm-text');
  const title = el('h4');
  title.id = 'remote-confirm-title';
  const text = el('p');
  text.id = 'remote-confirm-text';
  const input = el('input');
  input.id = 'remote-confirm-input';
  input.type = 'text';
  for (const [name, value] of [['autocomplete', 'off'], ['autocapitalize', 'off'], ['spellcheck', 'false'], ['aria-labelledby', 'remote-confirm-title']] as const) {
    input.setAttribute(name, value);
  }
  const ok = el('button', 'btn btn-primary');
  ok.id = 'remote-confirm-ok';
  ok.type = 'button';
  const cancel = el('button', 'btn', 'Cancel');
  cancel.id = 'remote-confirm-cancel';
  cancel.type = 'button';
  const row = el('div', 'row');
  row.append(ok, cancel);
  dialog.append(title, text, input, row);
  input.addEventListener('input', () => {
    ok.disabled = state.ticketAsk === null || input.value !== state.ticketAsk.ticket;
  });
  dialog.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && event.target === input) {
      event.preventDefault?.();
      event.stopPropagation?.();
      if (!ok.disabled) {
        settleTicketAsk(true);
      }
    } else if (event.key === 'Escape') {
      event.preventDefault?.();
      event.stopPropagation?.();
      settleTicketAsk(false);
    }
  });
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault?.();
    settleTicketAsk(false);
  });
  ok.addEventListener('click', () => settleTicketAsk(true));
  cancel.addEventListener('click', () => settleTicketAsk(false));
  document.body.append(dialog);
  return dialog;
}

// Return false on cancellation or when a ticket dialog is already open.
function askTicket(action: string, ticket: string, earlyStep: boolean): Promise<boolean> {
  if (state.ticketAsk !== null) {
    return Promise.resolve(false);
  }
  const dialog = ticketDialog();
  byId('remote-confirm-title').textContent = `Type ${ticket} to continue`;
  const what = action === 'retry' && earlyStep ? 'it runs the workflow step again.' : REMOTE_CONFIRM_TEXT[action];
  byId('remote-confirm-text').textContent = `${ACTION_LABELS[action]} from another device: ${what}`;
  const input = byIdAs('remote-confirm-input', 'input');
  input.value = '';
  const ok = byIdAs('remote-confirm-ok', 'button');
  ok.textContent = ACTION_LABELS[action] ?? null;
  ok.disabled = true;
  dialog.hidden = false;
  if (typeof dialog.showModal === 'function') {
    dialog.showModal();
  } else {
    dialog.open = true;
  }
  input.focus();
  return new Promise((resolve) => {
    state.ticketAsk = { ticket, resolve };
  });
}

function settleTicketAsk(confirmed: boolean): void {
  const ask = state.ticketAsk;
  if (ask === null) {
    return;
  }
  const typed = byIdAs('remote-confirm-input', 'input').value;
  state.ticketAsk = null;
  const dialog = byIdAs('remote-confirm', 'dialog');
  if (typeof dialog.close === 'function') {
    dialog.close();
  } else {
    dialog.open = false;
  }
  dialog.hidden = true;
  ask.resolve(confirmed && typed === ask.ticket);
}

// The server’s confirmation policy is shared across jobs. Fetch it on demand for board actions.
async function confirmActions(key: string): Promise<string[]> {
  let detail = state.detail;
  if (!Array.isArray(detail?.confirm_actions)) {
    try {
      detail = await withinTime(readDetail(key));
    } catch { // policy read failed or timed out. Protected actions return confirm_required.
      return [];
    }
  }
  return Array.isArray(detail?.confirm_actions) ? detail.confirm_actions : [];
}

// Keep the request and its outcome tied to the job even if the selection changes.
async function run(action: string, key: string, body: Readonly<Record<string, unknown>>): Promise<void> {
  const id = pendingId(action, key);
  if (state.pending.has(id)) {
    return;
  }
  const earlyStep = jobByKey(key)?.early_step === true;
  if (state.remote && (await confirmActions(key)).includes(action)) {
    const ticket = key.slice(key.indexOf('/') + 1);
    if (state.pending.has(id) || !(await askTicket(action, ticket, earlyStep)) || state.pending.has(id)) {
      return;
    }
    body = { ...body, confirm: ticket };
  }
  state.pending.add(id);
  if (!state.unresolved.has(key)) {
    clearDoubt(key);
  }
  const waiting: Outcome = { level: 'pending', text: pendingText(action, earlyStep) };
  setOutcome(key, waiting);
  renderComposer();
  refreshStop();
  renderLastReview();
  renderBoard();
  let outcome: Outcome | undefined;
  let done = '';
  let unknownReason: string | undefined;
  // Capture the run before awaiting MR status so a restart cannot inherit the result.
  const runAt = jobByKey(key)?.created_at ?? '';
  try {
    const result = await post(`api/jobs/${jobPath(key)}/${action}`, body);
    outcome = describeOutcome(action, result, earlyStep);
    done = doneText(action, result);
    if (action === 'mr-status') {
      noteMrRead(key, runAt, actionResult(result));
    }
    // Clear the sent draft only if it matches the message that was sent.
    const words = action === 'answer' ? body.text : MESSAGE_ACTIONS.includes(action) || action === 'resume' ? body.message : undefined;
    if (typeof words === 'string' && state.drafts.get(key) === words) {
      state.drafts.delete(key);
      if (key === state.key) {
        byIdAs('msg', 'textarea').value = '';
      }
    }
    if (key === state.key && (action === 'say' || action === 'settle')) {
      cardSent(String(body.message ?? body.note ?? ''));
    }
  } catch (error) {
    // Clear a failed read’s cached status so it cannot authorize Merge.
    if (action === 'mr-status') {
      state.mrStatus.delete(`${key}@${runAt}`);
    }
    if (error instanceof ActionError) {
      outcome = { level: 'error', text: `${error.code}: ${error.message}` };
    } else {
      unknownReason = errorMessage(error);
    }
  }
  state.pending.delete(id);
  if (unknownReason !== undefined) {
    if (state.outcomes.get(key) === waiting) {
      setOutcome(key, null);
    }
    markUnknown(key, unknownReason);
    return;
  }
  if (outcome === undefined) {
    throw new Error(`The outcome of ${action} was not set`);
  }
  setOutcome(key, outcome);
  if (outcome.level === 'ok' && key === ui.job) {
    toast({ level: 'ok', text: done });
  }
  renderComposer();
  refreshStop();
  renderLastReview();
  renderBoard();
  void refreshDetail(key);
}

async function readDetail(key: string): Promise<JobDetail> {
  return wcRead(getText(`api/jobs/${jobPath(key)}`));
}

// Time out a detail read so it cannot leave action controls waiting indefinitely.
function withinTime<T>(read: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no answer in time')), READ_TIMEOUT_MS);
    read.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

async function refreshDetail(key: string): Promise<void> {
  let detail: JobDetail;
  try {
    detail = await readDetail(key);
  } catch { // detail read failed, so keep the displayed detail
    return;
  }
  if (key === state.key) {
    renderDetail(detail);
  }
}

// Show the unknown outcome alongside other results until an action starts after refresh.
function showDoubt(key: string, text: string): void {
  state.doubts.set(key, text);
  if (key === state.key) {
    byId('action-doubt').textContent = text;
  }
}

function clearDoubt(key: string): void {
  state.doubts.delete(key);
  if (key === state.key) {
    byId('action-doubt').textContent = '';
  }
}

// The action may have run. Read current state to release the hold without resending it.
function markUnknown(key: string, reason: string): void {
  state.unresolved.set(key, { reason, refreshing: false, failed: false });
  void settleUnknown(key);
}

// A state read for an older unknown outcome cannot unlock controls for a newer one.
async function settleUnknown(key: string): Promise<void> {
  const entry = state.unresolved.get(key);
  if (entry === undefined || entry.refreshing) {
    return;
  }
  const lead = `The request failed (${entry.reason}). Its outcome is unknown`;
  entry.refreshing = true;
  entry.failed = false;
  showDoubt(key, `${lead}: the state is being refreshed; check it before choosing a next action.`);
  renderComposer();
  refreshStop();
  renderLastReview();
  renderBoard();
  let detail: JobDetail | undefined;
  let failure: unknown;
  try {
    detail = await withinTime(readDetail(key));
  } catch (error) {
    failure = error;
  }
  entry.refreshing = false;
  if (state.unresolved.get(key) !== entry) {
    return;
  }
  if (failure !== undefined) {
    entry.failed = true;
    showDoubt(key, `${lead} and the current state could not be loaded (${errorMessage(failure)}). The controls stay off until it is: use Refresh state, or wait for the page to reconnect. If sf serve restarted, open the new dashboard URL.`);
    renderComposer();
    refreshStop();
    renderLastReview();
    renderBoard();
    return;
  }
  if (detail === undefined) {
    throw new Error(`The detail of ${key} was not read`);
  }
  state.unresolved.delete(key);
  showDoubt(key, `${lead}: it may have taken effect. The state shown is current; check it and the Stream before choosing a next action.`);
  if (key === state.key) {
    renderDetail(detail);
  } else {
    renderComposer();
  }
  renderBoard();
}

function openConfirm(action: string): void {
  const detail = state.detail;
  const job = detail?.job ?? null;
  if (detail === null || job === null || availability(action, job) !== '' || state.confirm !== null) {
    return;
  }
  const key = keyOf(job);
  // Bind Accept to the offer shown so it cannot accept a replacement offer.
  const offer = action === 'accept' ? cardOffer() : null;
  state.confirm = { action, key, ...(offer === null ? {} : { offer: offer.offer_id }) };
  byId('confirm-title').textContent = offer === null ? `${confirmWord(action, job)} ${key}?` : `Accept the risk on ${key}?`;
  const host = job.mr_host?.host === 'gitlab' ? 'GitLab' : 'GitHub';
  const mrTitle = typeof detail.mr_title === 'string' ? detail.mr_title : '(the MR text\'s first line)';
  // A continued MR uses its existing source branch and keeps its target base.
  const continues = typeof job.continues === 'string' ? job.continues : null;
  const pushed = continues ?? job.branch;
  const onto = continues ?? job.base;
  const texts: Readonly<Record<string, string>> = {
    'mr-create': canApprove(job)
      ? continues !== null
        ? `Pushes branch ${pushed} to origin as Approve does, then reuses the open merge request on ${host} from ${pushed} into ${job.base}.`
        : `Pushes branch ${pushed} to origin as Approve does, then opens a merge request on ${host} from ${pushed} into ${job.base}, titled “${mrTitle}”, with the rest of the MR text as its description.`
      : `Opens a merge request on ${host} from ${pushed} into ${job.base}, titled “${mrTitle}”, with the rest of the MR text as its description. One already open for the branch is reused.`,
    'mr-merge': hasMr(job)
      ? `Merges merge request #${job.mr.number} (${pushed}) into ${job.base} on ${host} through its API, as a merge commit. Nothing is pushed or forced; the host refuses a merge request it cannot merge (conflicts, failing required checks, a draft) and says why.`
      : '',
    approve: job.state === 'handed_over'
      ? `Pushes branch ${pushed} to origin from your checkout: the factory's commit when you did not commit on the branch, else your commits on the job's base. Your uncommitted changes stay in your checkout and are not pushed.`
      : `Pushes branch ${pushed} to origin: the one commit the factory prepared at Clean, rebased onto ${onto}. Nothing is committed or rebased now; a tip edited by hand is refused unless pushed as it is.`,
    abort: `Ends the job on branch ${job.branch}: ${job.early_step === true ? 'its workflow step stops' : 'the Implementer session stops and queued messages are dropped'}. The branch and its worktree stay as they are.`,
    archive: job.state === 'completed'
      ? withNote('Archives the job\'s record and, if the Task file is still in the workspace, the file with its merge request text and pictures.', job.completion_note)
      : `Archives the job: its worktree is removed and ${job.ticket} leaves the board. The branch ${job.branch} and its commits stay.`,
    restart: `Starts ${job.ticket} again from its current Task file, as a new job on a fresh worktree and branch from ${job.base}. Thrown away: ${job.early_step === true ? '' : `the Implementer session${job.state === 'paused' || job.state === 'needs_human' ? ' and its queued messages' : ''}, `}the worktree${typeof job.worktree === 'string' ? ` ${job.worktree}` : ''} with its uncommitted changes (unless kept below) and the branch ${job.branch}, deleted only when it has no commit beyond the base and was never pushed: otherwise nothing is touched and the restart is refused. The job's history is archived as sf reset does.`,
    accept: job.stop_code === 'e2e_failed' || job.stop_code === 'e2e_unavailable'
      ? `Accepts iteration ${job.iteration} without passing e2e specs; the job records it, and so does the merge request's text where it lists the checks.`
      : job.stop_group === 'tests'
      ? `Accepts iteration ${job.iteration} without passing tests (${testsCommand(key)}); the job records it, and so does the merge request's text where it lists the checks.`
      : job.stop_group === 'simplify'
      ? `Skips the simplification: iteration ${job.iteration}, which the reviewers found clean, goes on to MR preparation as it is. The suggestions are listed on the Merge request screen, under the MR text, for a follow-up ticket.`
      : job.stop_group === 'limit'
      ? `Accepts iteration ${job.iteration} at the Fix round limit with its open findings unapplied (listed on the Merge request screen). The factory commits it and rebases it onto ${job.base}, and the branch comes back to you to approve. The override is recorded in the job's history.`
      : !claudeOn(job)
      ? `Accepts iteration ${job.iteration}, which only the Codex gate reviewed, over ${job.error?.code}. The factory commits it and rebases it onto ${job.base}, and the branch comes back to you to approve. ${job.stop_group === 'ledger' ? 'The open findings are recorded as accepted risks for the rest of the job; the override' : 'The override'} is recorded in the job's history.`
      : job.stop_group === 'ledger'
      ? `Accepts iteration ${job.iteration} over the ledger's stop (${job.error?.code}). The factory commits it and rebases it onto ${job.base}, and the branch comes back to you to approve. The open findings are recorded as accepted risks for the rest of the job; the override is recorded in the job's history.`
      : `Overrides the Codex gate (${job.error?.code}): iteration ${job.iteration} goes on as after a clean gate. The factory commits it and rebases it onto ${job.base}, and the branch comes back to you to approve. The override is recorded in the job's history.`,
  };
  byId('confirm-text').textContent = offer !== null
    ? `Continue with ${counted(offer.accept_unapplied, 'unapplied finding')}? The job will continue to tests and prepare the merge request text.` : texts[action] ?? null;
  renderConfirmItems(offer !== null ? null : action === 'accept' && job.stop_group === 'simplify' ? offeredSuggestions(detail)
    : action === 'accept' ? gateLeftovers(detail) : null);
  byIdAs('discard', 'input').checked = false;
  byIdAs('as-is', 'input').checked = false;
  byId('discard-label').hidden = action !== 'abort';
  byIdAs('keep-files', 'input').checked = false;
  byId('keep-files-label').hidden = action !== 'restart';
  byId('as-is-label').hidden = action !== 'approve';
  byId('confirm').hidden = false;
  renderConfirmButton();
  renderComposer();
  refreshStop();
  renderMrChecks();
  placeConfirm();
  byId('confirm-cancel').focus();
}

function renderConfirmItems(leftovers: Leftovers | ReturnType<typeof offeredSuggestions> | null): void {
  byId('confirm-items').hidden = leftovers === null;
  if (leftovers === null) {
    byId('confirm-items-list').replaceChildren();
    return;
  }
  if ('suggestions' in leftovers) {
    byId('confirm-items-title').textContent = `Suggestions of the simplification pass (${leftovers.items.length}):`;
    byId('confirm-items-list').replaceChildren(...leftovers.items.map((item) => {
      const entry = el('li');
      entry.append(el('code', '', item.path), document.createTextNode(`: ${item.what} Why: ${item.why} (about ${item.saves_lines} lines)`));
      return entry;
    }));
    return;
  }
  byId('confirm-items-title').textContent = leftovers.limit === true
    ? (leftovers.items.length === 0 ? 'No open finding is left.' : `Open findings that will not be applied (${leftovers.items.length}):`)
    : leftovers.ledger === true
    ? (leftovers.items.length === 0 ? 'No open finding is left in the ledger.' : `Open findings of the ledger that will not be applied (${leftovers.items.length}):`)
    : leftovers.error !== null
    ? `The gate failed, so no Codex item is known: ${leftovers.error}`
    : !leftovers.ran ? 'Codex did not review this iteration (its token budget was used up before it ran), so what it would ask for is not known.'
      : leftovers.items.length === 0 ? 'The gate left no Codex item on this iteration.' : `Codex items that will not be applied (${leftovers.items.length}):`;
  byId('confirm-items-list').replaceChildren(...leftovers.items.map((item) => itemEntry(item, false)));
}

function renderConfirmButton(): void {
  const confirm = state.confirm;
  if (confirm === null) {
    return;
  }
  const discard = confirm.action === 'abort' && byIdAs('discard', 'input').checked;
  confirmApproval(confirm, confirm.action === 'approve' && byIdAs('as-is', 'input').checked);
  const ok = byId('confirm-ok');
  const job = state.detail?.job;
  const word = job === undefined ? 'Abort' : confirmWord('abort', job);
  ok.textContent = confirm.action === 'mr-create' ? 'Create the merge request'
    : confirm.action === 'mr-merge' ? `Merge #${job?.mr?.number} into ${job?.base}`
    : confirm.action === 'archive' ? ACTION_LABELS[confirm.action]!
    : confirm.action === 'accept' ? (confirm.offer !== undefined ? 'Accept the risk' : job?.stop_group === 'simplify' ? 'Skip and prepare the MR' : 'Accept and prepare the MR')
    : confirm.action === 'restart' ? (byIdAs('keep-files', 'input').checked ? 'Restart, keep the files' : 'Restart')
    : confirm.action === 'approve' ? (byIdAs('as-is', 'input').checked ? 'Approve: push as it is' : 'Approve: push the branch') : discard ? `${word} and discard the branch` : `${word}, keep the worktree`;
  ok.className = confirm.action === 'abort' ? 'btn small danger' : 'btn small primary';
}

const confirmWord = (action: string, job: JobRow): string => (action === 'abort' ? (job.state === 'needs_human' ? 'Abort' : 'Stop') : ACTION_LABELS[action] ?? action);

function closeConfirm(): void {
  state.confirm = null;
  byId('confirm').hidden = true;
  renderConfirmItems(null);
  byIdAs('discard', 'input').checked = false;
  byIdAs('as-is', 'input').checked = false;
  byIdAs('keep-files', 'input').checked = false;
  placeConfirm();
  renderComposer();
  refreshStop();
  renderMrChecks();
}

function submitConfirm(): void {
  const confirm = state.confirm;
  if (confirm === null) {
    return;
  }
  const discard = confirm.action === 'abort' && byIdAs('discard', 'input').checked;
  const asIs = confirm.action === 'approve' && byIdAs('as-is', 'input').checked;
  const keepFiles = confirm.action === 'restart' && byIdAs('keep-files', 'input').checked;
  closeConfirm();
  // The selected job must still match the one the user confirmed.
  if (confirm.key !== state.key) {
    return;
  }
  // The job may have moved on during confirmation. Check the current offer and availability.
  const job = state.detail?.job ?? null;
  const off = job === null || keyOf(job) !== confirm.key ? 'the job is not loaded.'
    : confirm.offer !== undefined && cardOffer()?.offer_id !== confirm.offer ? 'the stop changed while the confirmation was open; choose again.'
      // Push and MR creation use the saved text.
      : (confirm.action === 'approve' || confirm.action === 'mr-create') && mrUnsaved(confirm.key) ? 'the MR text has unsaved changes: save them first.'
        : availability(confirm.action, job);
  if (off !== '') {
    setOutcome(confirm.key, { level: 'warn', text: `Not sent: ${off}` });
    return;
  }
  // Send the run and commit captured in the confirmation. A newer tip needs new approval.
  void run(confirm.action, confirm.key, confirm.action === 'abort' ? { discard } : confirm.action === 'restart' ? { keep_files: keepFiles } : { ...(confirm.approval ?? {}), ...(asIs ? { as_is: true } : {}) });
}

const goOnOffered = (job: JobRow | null): boolean => job !== null && listedActions(job).some((shown) => shown.action === 'goon');

// Only jobs offering Tell it to go on get the default message from an empty draft.
function sendSay(): void {
  const key = state.key;
  const job = state.detail?.job ?? null;
  const text = cardOffer() === null ? byIdAs('msg', 'textarea').value : cardText();
  if (key === null || (text.trim() === '' && !goOnOffered(job)) || availability('say', job) !== '') {
    return;
  }
  void run('say', key, { message: text.trim() === '' ? 'Go on.' : text });
}

function sendQuickFix(): void {
  const key = state.key;
  const text = byIdAs('msg', 'textarea').value;
  if (key === null || text.trim() === '' || availability('quickfix', state.detail?.job ?? null) !== '') {
    return;
  }
  void run('quickfix', key, { message: text });
}

// Merged — archive uses a second click on the same action and job.
const POSTED_AT_ONCE: readonly string[] = ['pause', 'review', 'retry', 'mr-status', 'handover', 'takeback', 'handed-done', 'merged-archive'];

function act(action: string): void {
  const job = state.detail?.job ?? null;
  if (job === null) {
    return;
  }
  const key = keyOf(job);
  if (action === 'say' || action === 'goon') {
    sendSay();
  } else if (action === 'quickfix') {
    sendQuickFix();
  } else if (COMPOSER_ACTS.includes(action)) {
    composerAct(action, job);
  } else if (action === 'review-mr') {
    go(key, 'mr');
  } else if (['abort', 'restart', 'approve', 'accept', 'mr-create', 'mr-merge', 'archive'].includes(action)) {
    // Open the composer for confirmation unless the Merge request screen has its own slot.
    if (ui.screen !== 'stream' && !(ui.screen === 'mr' && MR_CONFIRMS.includes(action) && $('mrConfirmSlot') !== null)) {
      go(key, 'stream');
    }
    openConfirm(action);
  } else if (action === 'resume') {
    const message = byIdAs('msg', 'textarea').value;
    if (availability('resume', job) === '') {
      void run('resume', key, pausedTurn(job) && message.trim() !== '' ? { message } : {});
    }
  } else if (action === 'answer-yes' || action === 'answer-no') {
    // The time names the stop that these buttons were drawn from.
    const text = byIdAs('msg', 'textarea').value;
    if (availability(action, job) === '') {
      void run('answer', key, { answer: action === 'answer-yes' ? 'yes' : 'no', at: job.updated_at, ...(text.trim() === '' ? {} : { text }) });
    }
  } else if (POSTED_AT_ONCE.includes(action) && availability(action, job) === '') {
    armOrRun(action, key);
  }
}

