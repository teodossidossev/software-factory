// push-approval.js, bind dashboard pushes to the run and full commit ID shown for approval.
// The server refuses missing or stale approvals with push_approval_required.
'use strict';

// Use the server's push_commit for the branch tip on an as-is push
// or the resolved source commit on a handed-over push.
function pushedCommit(job: JobRow, asIs: boolean): string | null {
  if (!asIs && job.state !== 'handed_over') {
    return typeof job.prepared_commit === 'string' ? job.prepared_commit : null;
  }
  const resolved = MR.get(keyOf(job))?.view?.push_commit;
  return typeof resolved === 'string' ? resolved : null;
}

function shownPush(key: string, asIs = false): { run: string; commit: string } | null {
  const shown = state.detail?.job !== undefined && keyOf(state.detail.job) === key ? state.detail.job : jobByKey(key);
  const commit = shown === null ? null : pushedCommit(shown, asIs);
  return shown === null || commit === null ? null : { run: shown.created_at, commit };
}

function commitTag(commit: string): HTMLElement {
  const tag = el('code', 'approved-commit mono', commit.slice(0, 12));
  tag.setAttribute('title', commit);
  return tag;
}

function approvedCommitTag(key: string, asIs = false): HTMLElement[] {
  const shown = shownPush(key, asIs);
  return shown === null ? [] : [commitTag(shown.commit)];
}

// Capture the run and commit when drawing the confirmation so Submit sends exactly what it shows.
function confirmApproval(confirm: NonNullable<typeof state.confirm>, asIs: boolean): void {
  const pushes = confirm.action === 'approve' || confirm.action === 'mr-create';
  confirm.approval = pushes ? shownPush(confirm.key, asIs) : null;
  const line = !pushes ? [] : confirm.approval !== null ? [el('span', 'muted', ' Approves commit '), commitTag(confirm.approval.commit)]
    : [el('span', 'muted', ' The page does not know the commit this push sends: approve it with sf approve --commit <its full OID>.')];
  byId('confirm-commit').replaceChildren(...line);
}

// Save and Reset can change the prepared commit. Refresh before showing approval.
// If the read fails, the server rejects an approval for a stale commit.
async function refreshShownJob(key: string): Promise<void> {
  const detail = await readDetail(key).catch(() => undefined);
  if (detail !== undefined && key === state.key) {
    state.detail = detail;
    renderHead();
    renderComposer();
  }
}
