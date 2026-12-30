// job-own-steps.js, the steps of a job in one row of its head: the progress strip of a job with an
// Implementer, the row of a workflow without one, the step in place in one sentence, and the jump to an
// entry of a step in the Stream. And the tabs of a job, which a workflow without an Implementer has not,
// with the fold of its steps once it is finished.
'use strict';

// A question asks the user, and so does a step of any kind that has used up its rounds. The user's
// answer to a command without a result says only how that command ended.
const asksYou = ({ kind, capped }: Pick<OwnStepView, 'kind' | 'capped'>): boolean => kind === 'question' || capped === true;
const visitWords = (visits: number): string => (visits < 2 ? '' : `, ${ordinal(visits)} time`);

// Undefined for a job that has no step in place, whose pages keep the words of its state.
function ownStepSentence(job: JobSummary): string | undefined {
  const step = job.own_step;
  if (step === undefined) {
    return undefined;
  }
  const name = wpHuman(step.id);
  const words = job.state === 'paused' ? `Paused at ${name}`
    : job.state === 'waiting_limit' ? `Waiting for limits at ${name}`
    : job.state === 'aborted' ? `Aborted at ${name}`
    : step.state === 'asks' ? (asksYou(step) ? `${name} waits for your answer` : `${name} has no result`)
    : step.state === 'failed' ? judgedStop(job)?.reason ?? `${name} failed`
    : job.state === 'needs_human' ? `Stopped at ${name}`
    : `${name} is running`;
  return `${words}${visitWords(step.visits)}`;
}

function ownStepPosition(job: JobSummary): string | undefined {
  const step = job.own_step;
  return step === undefined ? undefined : `step ${step.number} of ${step.total}`;
}

// What holds a running step while the job stands still.
const HELD_WORDS: Readonly<Partial<Record<JobState, string>>> = { paused: 'paused', waiting_limit: 'waiting for limits', aborted: 'aborted', needs_human: 'stopped' };

// A command can fail with exit code 0, when it did not write its file: the code is no reason then, and
// Reviews says why.
function ownStepNote(step: OwnStepView, held: string | undefined): string {
  const said = step.answer === undefined ? undefined : `you said ${step.answer === 'yes' ? 'Yes' : 'No'}`;
  const notes: Readonly<Record<OwnStepView['state'], string>> = {
    waiting: 'not yet', running: held ?? 'running', asks: asksYou(step) ? 'your answer' : 'no result', passed: said ?? 'done',
    failed: said ?? (step.changes === true ? 'asked for changes' : step.exit_code === undefined || step.exit_code === 0 ? 'failed' : `failed, exit code ${step.exit_code}`), left_out: 'left out',
  };
  return `${notes[step.state]}${visitWords(step.visits)}`;
}

// The condition and the routes say what is still to come, so only a step that waits for its first visit
// shows them.
function ownStepFacts({ kind, condition, edges, state: at, visits }: OwnStepView): string[] {
  if (at !== 'waiting' || visits > 0) {
    return [];
  }
  const [pass, fail] = kind === 'question' ? ['Yes', 'No'] : ['A pass', 'A fail'];
  return [
    ...(condition === undefined ? [] : [`Only when ${wpHuman(condition.id)} ${condition.status === 'pass' ? 'passes' : 'fails'}`]),
    ...edges.map(({ to, back, status, cap }) => `${status === 'pass' ? pass : fail} goes ${back ? 'back ' : ''}to ${wpHuman(to)}${cap === undefined ? '' : `, at most ${counted(cap, 'time')}`}`),
  ];
}

// Empty where the job has no list of steps to count.
const ownStepsDone = ({ steps }: OwnStepsView): string => (steps.length === 0 ? '' : `${steps.filter((step) => step.state === 'passed').length} of ${steps.length} steps done`);

// The cells of one row. Keep the widths in sync with the columns of .job-own-strip in app.css.
const ownStepRoom = (width: number): number => (width >= 1160 ? 7 : width >= 768 ? 5 : 3);
let ownStepsDrawn = 0;

// The steps of the folded row. What is hidden at an end takes one cell. The middle step always
// shows, then the one before it, then up to three after it, as many as fit.
function ownStepWindow({ steps, current }: OwnStepsView, room: number): { from: number; end: number } {
  if (steps.length <= room) {
    return { from: 0, end: steps.length };
  }
  const middle = current ?? Math.max(0, steps.findLastIndex((step) => step.visits > 0));
  const fits = (from: number, end: number): boolean => end - from + (from > 0 ? 1 : 0) + (end < steps.length ? 1 : 0) <= room;
  const from = middle > 0 && fits(middle - 1, middle + 1) ? middle - 1 : middle;
  let end = middle + 1;
  while (end < Math.min(middle + 4, steps.length) && fits(from, end + 1)) {
    end += 1;
  }
  return { from, end };
}

// The step that an entry is about. A stop that a step caused begins with the step's name, and for a
// command without a result that stop can be its only entry.
function ownEntryStep(entry: ShownEntry): string | undefined {
  if (entry.t === 'own_step') {
    return entry.step;
  }
  return entry.t === 'state' && entry.to === 'needs_human' ? /^The step ([a-z][a-z0-9_-]*)[ :]/u.exec(entry.msg ?? '')?.[1] : undefined;
}

const ownEntryId = (k: string): string => `workflow-entry-${k}`;

function openOwnEntry(k: string): void {
  if (ui.job === null) {
    return;
  }
  if (ui.screen !== 'stream') {
    go(ui.job, 'stream');
  }
  const rounds = groupRounds(shownEntries());
  const at = rounds.findIndex((round) => round.id === 'steps');
  if (at >= 0 && !roundOpen(rounds[at]!, at === rounds.length - 1)) {
    roundsAct({ round: 'steps' });
  }
  const entry = $(ownEntryId(k));
  if (entry !== null) {
    endOpening();
    bringToView(entry);
    entry.focus({ preventScroll: true });
  }
}

// Leads to an entry of the Stream. Its address is the job's Stream, for a click that opens a new tab.
function ownJumpLink(job: JobSummary, step: string, text: string, k: string): HTMLElement {
  const link = el('a', 'step-jump', text);
  link.href = `#${keyOf(job).split('/').map(encodeURIComponent).join('/')}`;
  link.dataset.ownJump = step;
  link.addEventListener('click', (event) => {
    if (browserClick(event)) {
      return;
    }
    event.preventDefault();
    openOwnEntry(k);
  });
  return link;
}

function ownStepCell(step: OwnStepView, inPlace: boolean, job: JobSummary, k: string | undefined): HTMLElement {
  const look = step.state === 'failed' ? 'stopped' : inPlace ? 'current' : step.state === 'passed' ? 'done' : step.state === 'left_out' ? 'left-out' : 'waiting';
  const cell = el('li', `step ${look}${inPlace ? ' in-place' : ''}`);
  if (inPlace) {
    cell.setAttribute('aria-current', 'step');
  }
  const name = wpHuman(step.id);
  cell.append(k === undefined ? el('b', '', name) : ownJumpLink(job, step.id, name, k));
  cell.append(el('span', 'wrap', draftCount(step) ?? ownStepNote(step, inPlace ? HELD_WORDS[job.state] : undefined)), ...ownStepFacts(step).map((fact) => el('span', 'wrap fact', fact)));
  return cell;
}

function ownStepStrip(view: OwnStepsView, job: JobSummary): HTMLElement {
  const { steps, current } = view;
  const room = ownStepRoom(window.innerWidth);
  ownStepsDrawn = room;
  const long = steps.length > room;
  const open = long && ui.open.has('own-steps');
  const list = el('ol', 'strip');
  list.id = 'job-own-steps';
  list.setAttribute('aria-label', 'Workflow progress');
  const latest = new Map<string, string>();
  for (const entry of shownEntries()) {
    const id = ownEntryStep(entry);
    if (id !== undefined) {
      latest.set(id, entry.k);
    }
  }
  const { from, end } = open ? { from: 0, end: steps.length } : ownStepWindow(view, room);
  list.append(
    ...(from > 0 ? [el('li', 'step hidden-steps', `${from} earlier`)] : []),
    ...steps.slice(from, end).map((step, index) => ownStepCell(step, from + index === current, job, latest.get(step.id))),
    ...(end < steps.length ? [el('li', 'step hidden-steps', `${steps.length - end} more`)] : []),
  );
  const strip = el('div', 'job-own-strip');
  if (long) {
    const toggle = button('btn small', open ? 'Show fewer steps' : `Show all ${steps.length} steps`, { ownSteps: '' });
    toggle.setAttribute('aria-expanded', String(open));
    toggle.setAttribute('aria-controls', list.id);
    toggle.addEventListener('click', () => {
      if (!ui.open.delete('own-steps')) {
        ui.open.add('own-steps');
      }
      renderHead();
      // renderHead keeps how far the list was scrolled, which means nothing in the other view.
      byId('job-own-steps').scrollTop = 0;
    });
    strip.append(toggle);
  }
  strip.append(list);
  return strip;
}

window.addEventListener('resize', () => {
  if ((shownDetail()?.own_steps?.steps.length ?? 0) > 0 && ownStepRoom(window.innerWidth) !== ownStepsDrawn) {
    renderHead();
  }
});

// The screens of a job

// A verified workflow without an Implementer has no changes and no merge request, so its one screen is the
// Stream. Without the mark, and while the detail is of a run before the one that the Board shows, nothing
// is known of that and the job has its tabs.
function tabless(): boolean {
  const detail = shownDetail();
  return detail?.own_steps?.alone === true && !((shownJob()?.created_at ?? '') > detail.job.created_at);
}
const jobScreen = (key: string, screen: string): string => (ui.job === key && tabless() ? 'stream' : screen);
const tabKeyOff = (key: string): boolean => (key === 'c' || key === 'm') && tabless();
const mrAvailable = (): boolean => shownDetail()?.mr === true;

function jobTabs(job: JobRow): HTMLElement[] {
  if (tabless()) {
    return [];
  }
  const switcher = el('div', 'switch tabs');
  switcher.setAttribute('role', 'tablist');
  switcher.setAttribute('aria-label', 'Ticket screens');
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
  return [switcher];
}

// An old address of a tab was opened before the detail said that the job has none. The Stream takes its
// place in the same entry of the browser's history. A read of the tab that still runs finds another screen.
function leaveTabs(): void {
  if (!tabless() || (ui.screen !== 'changes' && ui.screen !== 'mr')) {
    return;
  }
  const active = document.activeElement;
  const lost = holdsFocus(byId('scrChanges')) || holdsFocus(byId('scrMr')) || (active !== null && isElement(active) && active.closest('.switch.tabs') !== null);
  ui.screen = 'stream';
  byId('scrChanges').replaceChildren();
  byId('scrMr').replaceChildren();
  renderJobScreen();
  setHash(true);
  if (lost) {
    byId('streamwrap').focus({ preventScroll: true });
  }
}

// The displayed index of Changes stays until its replacement arrives.
function refreshTab(): void {
  if (ui.screen === 'changes') {
    if (byId('scrChanges').children.length === 0) {
      renderChanges();
    } else {
      cxIndex();
    }
  } else if (ui.screen === 'mr') {
    showMr();
  }
}

// The history of a finished workflow

const finishedOwn = (): JobDetail | null => {
  const detail = tabless() ? shownDetail() : null;
  return detail?.job.state === 'completed' ? detail : null;
};

// What the rounds of the Stream show of a detail: the steps, the end of their workflow, the words of its
// entries, and the visit whose drafts a question offers, which does not show them itself.
const roundFacts = (detail: JobDetail | null): string =>
  JSON.stringify([detail?.own_steps, detail?.job.own_workflow === undefined, detail?.own_steps !== undefined && detail.job.state === 'completed', detail?.question?.source]);

// Whether the steps of this run are open. Null while the page has seen the run only before its end.
let ownHistory: { run: string; open: boolean | null } | null = null;

// The steps of a finished workflow open folded, because the Result stands above them. They stay as they
// stood for a reader who has read there before the detail came, or who saw the workflow end. stood says
// how the round would stand otherwise. Undefined for every other round.
function historyOpen(round: Round, stood: boolean): boolean | undefined {
  const detail = shownDetail();
  if (round.id !== 'steps' || detail === null || !tabless()) {
    return undefined;
  }
  const run = detail.job.created_at;
  if (finishedOwn() === null) {
    ownHistory = { run, open: null };
    return undefined;
  }
  if (ownHistory?.run === run && ownHistory.open !== null) {
    return ownHistory.open;
  }
  const followed = ownHistory === null ? reading.opened && reading.held === null : ownHistory.run === run;
  const open = stood && followed;
  ownHistory = { run, open };
  return open;
}

// What the reader does with the fold: the head of the round, the button for all rounds, and Show everything,
// which opens the steps when it is turned on and leaves them as they are when it is turned off.
function historyAct({ round, rounds }: DOMStringMap): void {
  const detail = finishedOwn();
  if (detail === null) {
    return;
  }
  const open = ownHistory?.open === true;
  const next = round !== undefined ? (round === 'steps' ? !open : open) : rounds !== undefined ? rounds === 'open' : open || everythingShown();
  ownHistory = { run: detail.job.created_at, open: next };
}

// A finished workflow without a stop has nothing to count above its steps.
const stepStops = (stops: number): string => (stops === 0 && finishedOwn() !== null ? '' : counted(stops, 'stop'));

// Draws the Stream. Reviews of a finished workflow stand in its opened steps and are out of sight while
// these are folded. Without such a group they stand before Rounds in the row above the Stream. The element
// is the same, so what is open in it stays open.
function drawHistory(draw: () => void): void {
  const panel = byId('review-results');
  const rounds = byId('round-causes');
  const active = document.activeElement;
  const inside = active !== null && panel.contains(active);
  draw();
  const group = finishedOwn() === null ? null : byId('stream').querySelector<HTMLElement>('li.round[data-id="steps"]');
  const body = group?.querySelector<HTMLElement>('.rbody') ?? null;
  if (body !== null) {
    body.before(panel);
  } else if (panel.parentElement !== rounds.parentElement) {
    rounds.before(panel);
  }
  panel.classList.toggle('folded', group !== null && body === null);
  if (inside && document.activeElement !== active) {
    (active as HTMLElement).focus({ preventScroll: true });
  }
}

// Progress strip

type StripState = 'done' | 'current' | 'waiting' | 'stopped';
// hint is the full sentence behind a note that says less. A note with wrap takes the lines that it needs.
// link is the address that the name of the step opens.
interface StripStep {
  name: string;
  state: StripState;
  note: string;
  hint?: string;
  wrap?: true;
  link?: string;
}
// These groups use canonical stop codes from src/stops.ts.
const TURN_STOPS: readonly string[] = ['max_turns', 'session_failed', 'usage_limit', 'serve_restarted', 'sandbox_unavailable', 'tool_stalled', 'implementer_question', 'publish_failed', 'unreviewed_change'];
const CLAUDE_STOPS: readonly string[] = ['review_failed'];
const CODEX_STOPS: readonly string[] = ['gate_failed', 'gate_rounds', 'gate_budget'];
const LEDGER_STOPS: readonly string[] = ['escalated', 'review_disputed', 'review_churn', 'iteration_limit'];
const MR_STOPS: readonly string[] = ['mr_failed', 'mr_serve_restarted', 'guard_hit', 'mr_text_missing', 'mr_empty', 'mr_conflict', 'builds_on_not_ready', 'fetch_failed', 'worktree_remove_failed', 'simplify_offered'];
const PUSH_STOPS: readonly string[] = ['mr_push_failed', 'mr_push_protected'];
const UNKNOWN: Omit<StripStep, 'name'> = { state: 'waiting', note: 'not known' };

// Strip punctuation to compare an ISO UTC time with the timestamp prefix of an attempt ID.
const attemptTime = (iso: string): string => iso.replace(/[-:.]/g, '');

// Only Task checks started before the job count toward its Plan step.
function planStep(job: JobRow, detail: JobDetail | null): StripStep {
  const start = attemptTime(String(job.created_at ?? ''));
  const check = (detail?.review_results ?? []).filter((result) => result.step === 'task_check' && result.attempt < start).at(-1);
  const note = detail === null ? 'not known' : check === undefined ? 'not checked' : check.status === 'pass' ? 'checked' : check.status === 'findings' ? `checked: ${counted(check.findings.length, 'finding')}`
    : check.status === 'fail' ? 'check failed' : 'check waited for you';
  return { name: 'Plan', state: 'done', note };
}

function implementStep(job: JobRow): StripStep {
  const round = `round ${shownIteration(job)}`;
  const stopped = (job.state === 'needs_human' && TURN_STOPS.includes(job.stop_code ?? ''))
    || ((job.state === 'paused' || job.state === 'waiting_limit') && job.paused?.from === 'working');
  if (job.state === 'starting' || job.state === 'working') {
    return { name: 'Implement', state: 'current', note: round };
  }
  return stopped ? { name: 'Implement', state: 'stopped', note: `${round}: stopped` } : job.iteration > 0 ? { name: 'Implement', state: 'done', note: `round ${job.iteration}` } : { name: 'Implement', state: 'waiting', note: 'not yet' };
}

type Reviewer = 'review' | 'gate';
const REVIEWERS: Readonly<Record<Reviewer, { handler: 'claude_review' | 'codex_gate'; name: string; subject: string }>> = {
  review: { handler: 'claude_review', name: "Claude's review", subject: "Claude's review" },
  gate: { handler: 'codex_gate', name: 'Codex check', subject: 'The Codex check' },
};
// Null means unknown. Without step facts, assume the gate runs and use the job's Claude setting.
const reviewerRuns = (job: JobRow, detail: JobDetail | null, kind: Reviewer): boolean | null =>
  (detail?.steps_facts !== undefined ? detail.steps_facts.enabled[REVIEWERS[kind].handler] : kind === 'gate' || claudeOn(job));

interface ReviewersNow {
  review: boolean | null;
  gate: boolean | null;
}
// Review facts apply only to the same job and iteration as the row.
function reviewersNow(job: JobRow, detail: JobDetail | null): ReviewersNow {
  const own = detail !== null && keyOf(detail.job) === keyOf(job) && detail.job.iteration === job.iteration ? detail : null;
  const gate = reviewerRuns(job, own, 'gate');
  return { review: reviewerRuns(job, own, 'review'), gate: gate === true && own?.steps_facts?.gate_level === 'none' ? false : gate };
}

const PAST_REVIEWS: readonly string[] = ['preparing_mr', 'ready_for_human_review', 'handed_over', 'pushed'];
// A detail read before reviews finished may be missing a verdict that will arrive.
function passedOver(job: JobRow, detail: JobDetail | null, kind: Reviewer): boolean {
  if (detail === null || !PAST_REVIEWS.includes(job.state) || !PAST_REVIEWS.includes(detail.job.state)) {
    return false;
  }
  const round = iterationOf(detail, job.iteration);
  return round !== null && (round[kind] ?? null) === null;
}

// Null for a reviewer that is switched off, which has no cell.
function reviewerStep(job: JobRow, detail: JobDetail | null, kind: Reviewer): StripStep | null {
  const { name, handler } = REVIEWERS[kind];
  const facts = detail?.steps_facts;
  const runs = reviewerRuns(job, detail, kind);
  if (runs === null) {
    return { name, ...UNKNOWN };
  }
  if (runs === false) {
    return null;
  }
  if (kind === 'gate' && facts?.gate_level === 'none') {
    return { name, state: 'done', note: 'Skipped' };
  }
  const latest = [...(detail?.iterations ?? [])].reverse().find((iteration) => iteration[kind] !== null);
  const record = latest?.[kind] ?? null;
  const verdict = verdictOf(record);
  const items = record !== null && 'items' in record && Array.isArray(record.items) ? record.items : [];
  const note = latest === undefined || verdict === null ? 'not yet'
    : `round ${latest.number}: ${verdict === 'clean' ? 'clean' : verdict === 'failed' ? 'failed' : `${items.filter(isSerious).length || items.length} to fix`}`;
  // Use the progress phase only when the detail lacks step facts.
  const phase = job.progress?.phase;
  const active = facts !== undefined ? facts.active.includes(handler) : job.state === 'awaiting_review' && phase === (kind === 'review' ? 'claude' : 'codex');
  if (active) {
    return { name, state: 'current', note: `round ${job.iteration}` };
  }
  if (passedOver(job, detail, kind)) {
    return { name, state: 'done', note: 'Skipped' };
  }
  const code = job.state === 'needs_human' ? job.stop_code ?? '' : '';
  const own = kind === 'review' ? CLAUDE_STOPS : CODEX_STOPS;
  const ledger = LEDGER_STOPS.includes(code) && verdict === 'fix' && (kind === 'gate' || verdictOf(latest?.gate ?? null) !== 'fix');
  if (own.includes(code) || ledger) {
    return { name, state: 'stopped', note };
  }
  // A clean verdict from an earlier round leaves the new round waiting for review.
  return { name, state: verdict === 'clean' && latest?.number === shownIteration(job) ? 'done' : 'waiting', note };
}

const REVIEWER_KINDS: readonly Reviewer[] = ['review', 'gate'];
// Null covers missing and failed reviews.
function verdictIn(round: IterationRow | undefined, kind: Reviewer): 'clean' | 'fix' | null {
  const verdict = verdictOf(round?.[kind]);
  return verdict === 'clean' || verdict === 'fix' ? verdict : null;
}

// The recorded gate level applies only to the job's latest published iteration.
function noVerdictReason(detail: JobDetail, round: IterationRow, kind: Reviewer): string {
  const { subject } = REVIEWERS[kind];
  if (reviewerRuns(detail.job, detail, kind) === false) {
    return `${subject} is off for this job.`;
  }
  if (kind === 'gate') {
    if (['gate_failed', 'gate_budget'].includes(round.gate_override?.code ?? '')) {
      return 'The change was accepted without a verdict of the Codex check.';
    }
    const level = round.number === detail.job.iteration ? detail.steps_facts?.gate_level : null;
    if (level === 'none') {
      return 'The Codex check was skipped: only documents changed.';
    }
    if (level === 'light') {
      return 'The Codex check was skipped: it had already asked for a fix, and a small change gets one round of it.';
    }
  }
  return `${subject} did not run.`;
}

// Skip only iterations marked as quick fixes. If the review record is missing for the
// resulting iteration, older verdicts cannot stand in for it.
// A request for fixes takes precedence over a clean verdict from the other reviewer.
function reviewsParagraph(detail: JobDetail, testsPassedAt: string | null): HTMLElement {
  const quick = (detail.history ?? []).filter((entry) => entry.event === 'quick_fix').map((entry) => entry.iteration);
  let number = detail.job.iteration;
  while (quick.includes(number)) {
    number -= 1;
  }
  const round = iterationOf(detail, number) ?? undefined;
  const earlier = detail.iterations.filter((iteration) => iteration.number < number).sort((a, b) => a.number - b.number);
  if (REVIEWER_KINDS.some((kind) => verdictIn(round, kind) === 'fix')) {
    return el('p', '', 'The last review of this iteration is not clean: its findings are in the Stream.');
  }
  const clean = REVIEWER_KINDS.filter((kind) => verdictIn(round, kind) === 'clean');
  if (round === undefined || clean.length === 0) {
    const last = earlier.findLast((iteration) => REVIEWER_KINDS.some((kind) => verdictIn(iteration, kind) === 'clean'));
    return el('p', '', `Neither Claude's review nor the Codex check has passed ${last === undefined ? 'this change' : `the change since round ${last.number}`}.`);
  }
  const who = clean.length === 2 ? 'both reviews are' : clean[0] === 'review' ? "Claude's review is" : 'the Codex check is';
  const sentences = [`Nothing needs your attention: ${who} clean${typeof testsPassedAt === 'string' ? ` and the tests passed at ${clock(testsPassedAt)}` : ''}.`];
  const missing = REVIEWER_KINDS.find((kind) => !clean.includes(kind));
  if (missing !== undefined) {
    const latest = earlier.findLast((iteration) => verdictIn(iteration, missing) !== null);
    sentences.push(noVerdictReason(detail, round, missing), ...(latest !== undefined && verdictIn(latest, missing) === 'clean' ? [`${REVIEWERS[missing].subject} was clean in round ${latest.number}.`] : []));
  }
  if (number < detail.job.iteration) {
    sentences.push(`The change since round ${number} is a quick fix, which gets no review.`);
  }
  return el('p', 'calm', sentences.join(' '));
}

// The server sends the progress of Cypress as one sentence, at times with the counts alone. The cell has
// room for the counts with the time left. Without both of them it shows the sentence as it came.
function cypressNote(sentence: string): Pick<StripStep, 'note' | 'hint' | 'wrap'> {
  const count = /\b(\d+) of (\d+) specs\b/.exec(sentence);
  const left = /\babout (\d+) min left\b/.exec(sentence);
  return count === null || left === null ? { note: sentence, wrap: true } : { note: `${count[1]} of ${count[2]}, about ${left[1]} min left`, hint: sentence, wrap: true };
}

// ADR 0006, Quality floor. Tests are required, plus e2e when configured.
// Credit comes from a proved pass or your Accept over a proved failure.
function testsStep(job: JobRow, detail: JobDetail | null): StripStep {
  const facts = detail?.steps_facts;
  const name = 'Tests';
  if (facts === undefined) {
    return { name, state: 'waiting', note: 'after the reviews' };
  }
  const kinds = (['tests', 'e2e'] as const);
  if (kinds.some((kind) => facts.enabled[kind] === null)) {
    return { name, ...UNKNOWN };
  }
  const label = (kind: 'tests' | 'e2e'): string => (kind === 'tests' ? 'tests' : 'e2e');
  if (kinds.some((kind) => facts.checks[kind] === 'running' || facts.active.includes(kind))) {
    const cypress = facts.cypress_progress;
    if (typeof cypress === 'string' && cypress !== '' && (facts.checks.e2e === 'running' || facts.active.includes('e2e'))) {
      return { name, state: 'current', ...cypressNote(cypress) };
    }
    return { name, state: 'current', note: `${kinds.filter((kind) => facts.checks[kind] === 'running' || facts.active.includes(kind)).map(label).join(' and ')} running` };
  }
  if (job.state === 'needs_human' && job.stop_group === 'tests') {
    return { name, state: 'stopped', note: job.stop_code?.endsWith('_unavailable') === true ? 'could not run' : 'failed' };
  }
  // The published round's checks cannot give credit to the next round.
  if (shownIteration(job) !== job.iteration) {
    return { name, state: 'waiting', note: 'after the reviews' };
  }
  const credited = (kind: 'tests' | 'e2e'): boolean => facts.checks[kind] === 'passed' || facts.checks[kind] === 'accepted_failing';
  const required = kinds.filter((kind) => kind === 'tests' || facts.enabled[kind] === true);
  if (required.every(credited)) {
    return { name, state: 'done', note: required.some((kind) => facts.checks[kind] === 'accepted_failing') ? 'accepted by you' : 'passed' };
  }
  const failed = required.find((kind) => facts.checks[kind] === 'failed' || facts.checks[kind] === 'unavailable');
  return { name, state: 'waiting', note: failed !== undefined ? `${label(failed)} ${facts.checks[failed] === 'failed' ? 'failed' : 'could not run'}` : 'after the reviews' };
}

// Null when the text is switched off, which has no cell.
function mrTextStep(job: JobRow, detail: JobDetail | null): StripStep | null {
  const name = 'MR text';
  const facts = detail?.steps_facts;
  if (facts?.enabled.mr_text === false) {
    return null;
  }
  if (facts !== undefined && facts.enabled.mr_text === null) {
    return { name, ...UNKNOWN };
  }
  if (job.state === 'preparing_mr' && (facts?.mr_prompt === true || facts?.active.includes('mr_text') === true)) {
    return { name, state: 'current', note: 'being written' };
  }
  if (job.state === 'needs_human' && MR_STOPS.includes(job.stop_code ?? '')) {
    return { name, state: 'stopped', note: 'stopped' };
  }
  return detail?.mr === true && ['ready_for_human_review', 'handed_over', 'pushed'].includes(job.state) ? { name, state: 'done', note: 'written' } : { name, state: 'waiting', note: 'after the tests' };
}

// An automatic landing can remain held or refused after the queue releases the job.
function lastStep(job: JobRow, detail: JobDetail | null): StripStep {
  const workspace = (state.workspaces ?? []).find((row) => row.name === job.workspace);
  if (workspace?.auto_land === true) {
    const landing = detail?.steps_facts?.landing;
    const name = 'Landing';
    return landing?.outcome === 'held' ? { name, state: 'stopped', note: 'Update held' }
      : landing?.outcome === 'refused' ? { name, state: 'stopped', note: 'Land by hand' }
      : landing?.outcome === 'updated' || (hasMr(job) && job.mr.state === 'merged') ? { name, state: 'done', note: 'landed' }
      : landing?.ownership === 'owned' ? { name, state: 'current', note: 'landing' }
      : { name, state: 'waiting', note: landing?.ownership === 'unresolved' ? 'not known' : 'not yet' };
  }
  const name = 'Merge request';
  if (hasMr(job) && (job.mr.state === 'open' || job.mr.state === 'merged')) {
    return { name, state: 'done', note: `#${job.mr.number} ${job.mr.state}` };
  }
  if (job.state === 'needs_human' && PUSH_STOPS.includes(job.stop_code ?? '')) {
    return { name, state: 'stopped', note: 'push failed' };
  }
  return ['ready_for_human_review', 'handed_over', 'pushed'].includes(job.state)
    ? { name, state: 'current', note: job.state === 'pushed' ? 'pushed, no MR yet' : 'yours to open', link: `#${jobPath(keyOf(job))}/mr` } : { name, state: 'waiting', note: 'not yet' };
}

function stripSteps(job: JobRow, detail: JobDetail | null): StripStep[] {
  return [planStep(job, detail), implementStep(job), reviewerStep(job, detail, 'review'), reviewerStep(job, detail, 'gate'), testsStep(job, detail), mrTextStep(job, detail), lastStep(job, detail)]
    .filter((step) => step !== null);
}

function progressStrip(job: JobRow, detail: JobDetail | null): HTMLElement {
  const strip = el('ol', 'strip');
  strip.setAttribute('aria-label', 'Progress');
  for (const step of stripSteps(job, detail)) {
    const cell = el('li', `step ${step.state}`);
    const name = el('b', '', step.link === undefined ? step.name : '');
    if (step.link !== undefined) {
      const link = el('a', 'step-link', step.name);
      // The ID keeps the focus over a redraw of the head.
      link.id = 'mr-step-link';
      link.setAttribute('href', step.link);
      name.append(link);
    }
    cell.append(name, el('span', step.wrap === true ? 'wrap' : '', step.note));
    cell.setAttribute('title', `${step.name}: ${step.hint ?? step.note} (${step.state})`);
    if (step.state === 'current') {
      cell.setAttribute('aria-current', 'step');
    }
    strip.append(cell);
  }
  return strip;
}
