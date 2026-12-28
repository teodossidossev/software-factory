// archived-results.js, what the steps of an archived run left, on the page that job-delivery.js opens.
// Keep this a classic script so its top-level names are shared with that page and the job page.
'use strict';

const AR_GAPS: Readonly<Record<Exclude<ArchivedStep['state'], 'saved'>, string>> = {
  left_out: 'Left out.', not_run: 'Did not run.', unavailable: 'Result is unavailable.',
};

// The files of the page belong to the archived run alone. A row that a job's Stream left behind, out of
// sight, could name a file of the same visit: it is not taken over, so what it knew does not count here.
function showArchivedFiles(key: string, run: string): void {
  if (stepFiles.job !== key || stepFiles.run !== run) {
    leaveStepFiles();
    stepFiles = newStepFiles(key, run);
  }
}

// When the page is left or shows another run: its reads and players stop, and its rows go. A job page
// that opens has stopped them already, and then the files are that job's.
function leaveArchivedResults({ workspace, ticket, run }: Pick<ArchivedShown, 'workspace' | 'ticket' | 'run'>): void {
  if (stepFiles.job === `${workspace}/${ticket}` && stepFiles.run === run) {
    leaveStepFiles();
  }
  byId('archived-mr').replaceChildren();
}

function archivedStep({ step, state: how, result }: ArchivedStep): HTMLElement {
  if (result === null) {
    const block = el('div', 'block');
    block.dataset.ownStep = step;
    const head = el('div', 'bh', `${wpHuman(step)} `);
    head.append(el('span', 'muted light', AR_GAPS[how]));
    block.append(head);
    return block;
  }
  const { attempt, iteration, findings, left_out: more, status: _status, ...end } = result;
  const block = ownStepBlock({ k: attempt, ts: null, it: iteration, who: 'factory', t: 'own_step', step, attempt, comments: findings.length, to_fix: 0, findings, ...end }, { inArchive: true });
  if (more > 0) {
    block.append(el('div', 'muted fs13', `${more} more ${more === 1 ? 'comment was' : 'comments were'} left out.`));
  }
  return block;
}

function archivedFailure(words: HTMLElement, retry: HTMLButtonElement): HTMLElement {
  const card = el('div', 'card2');
  const act = el('div');
  act.append(retry);
  card.append(words, act);
  return card;
}

// What stands under the page's heading. retry reads this address again.
function archivedResultsBody({ workspace, ticket, created_at: run, steps }: ArchivedResultsView, retry: HTMLButtonElement): HTMLElement {
  showArchivedFiles(`${workspace}/${ticket}`, run);
  const column = el('div', 'stack');
  if (steps === null) {
    column.append(archivedFailure(el('p', 'calm', 'The saved workflow results are unavailable.'), retry));
  } else if (steps.length === 0) {
    column.append(el('p', 'muted calm', 'No workflow steps to show.'));
  } else {
    column.append(...steps.map(archivedStep));
  }
  const grid = el('div', 'grid');
  grid.append(column);
  return grid;
}
