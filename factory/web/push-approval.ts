// push-approval.js, a dashboard script (DASHBOARD_SCRIPTS in src/dashboard.ts) right after job-delivery.js,
// built from web/push-approval.ts into dist/web/: the approval a push of the dashboard carries (Open merge
// request, Push branch only, Push it as it is, a handed-over branch's push): the job's run (its created_at) and the full OID of the commit the push sends,
// shown beside its button on the Merge request screen (job-delivery.js mrActionBlock) and in its
// confirmation, which captures them when it opens and sends exactly those (job-page.js submitConfirm). A
// plain push sends the prepared commit; a push as it is and a handed-over branch's push send the commit the
// server resolved for them (the MR view's push_commit: the branch's tip, or the handed-over source). Where
// the page does not know that commit it shows none and sends none: the factory then refuses the push
// (push_approval_required) and sf approve --commit <full OID> approves it from the terminal.
'use strict';

// The commit a push of the job sends, as the page knows it; null when it does not.
function pushedCommit(job: JobRow, asIs: boolean): string | null {
  if (!asIs && job.state !== 'handed_over') {
    return typeof job.prepared_commit === 'string' ? job.prepared_commit : null;
  }
  const resolved = MR.get(keyOf(job))?.view?.push_commit;
  return typeof resolved === 'string' ? resolved : null;
}

// The push the page shows for a job (the open job, else the board's row): its run and the commit it sends.
function shownPush(key: string, asIs = false): { run: string; commit: string } | null {
  const shown = state.detail?.job !== undefined && keyOf(state.detail.job) === key ? state.detail.job : jobByKey(key);
  const commit = shown === null ? null : pushedCommit(shown, asIs);
  return shown === null || commit === null ? null : { run: shown.created_at, commit };
}

// A commit as the page shows it: its first 12 hex digits in monospace, the full OID as its title.
function commitTag(commit: string): HTMLElement {
  const tag = el('code', 'approved-commit mono', commit.slice(0, 12));
  tag.setAttribute('title', commit);
  return tag;
}

// The commit a push approves, beside its button; none when the page does not know it.
function approvedCommitTag(key: string, asIs = false): HTMLElement[] {
  const shown = shownPush(key, asIs);
  return shown === null ? [] : [commitTag(shown.commit)];
}

// A push's confirmation (job-page.js renderConfirmButton, when it opens and when Push it as it is is ticked):
// the run and commit it approves captured, and shown after its text; without them, how to approve the push
// instead. Any other confirmation captures and shows none.
function confirmApproval(confirm: NonNullable<typeof state.confirm>, asIs: boolean): void {
  const pushes = confirm.action === 'approve' || confirm.action === 'mr-create';
  confirm.approval = pushes ? shownPush(confirm.key, asIs) : null;
  const line = !pushes ? [] : confirm.approval !== null ? [el('span', 'muted', ' Approves commit '), commitTag(confirm.approval.commit)]
    : [el('span', 'muted', ' The page does not know the commit this push sends: approve it with sf approve --commit <its full OID>.')];
  byId('confirm-commit').replaceChildren(...line);
}

// After a save or a reset rewrote the prepared commit, the job (its run and commit) is read again before a push goes; a job
// that cannot be read keeps the commit shown before, whose push the factory refuses (push_approval_required).
async function refreshShownJob(key: string): Promise<void> {
  const detail = await readDetail(key).catch(() => undefined);
  if (detail !== undefined && key === state.key) {
    state.detail = detail;
    renderHead();
    renderComposer();
  }
}
