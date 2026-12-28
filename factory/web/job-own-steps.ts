// job-own-steps.js, the steps of a workflow without an Implementer: the row above the Stream, the step
// in place in one sentence, and the jump to a step's latest entry in the Stream.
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
// Review results says why.
function ownStepNote(step: OwnStepView, held: string | undefined): string {
  const said = step.answer === undefined ? undefined : `you said ${step.answer === 'yes' ? 'Yes' : 'No'}`;
  const notes: Readonly<Record<OwnStepView['state'], string>> = {
    waiting: 'not yet', running: held ?? 'running', asks: asksYou(step) ? 'your answer' : 'no result', passed: said ?? 'done',
    failed: said ?? (step.changes === true ? 'asked for changes' : step.exit_code === undefined || step.exit_code === 0 ? 'failed' : `failed, exit code ${step.exit_code}`), left_out: 'left out',
  };
  return `${notes[step.state]}${visitWords(step.visits)}`;
}

function ownStepFacts({ kind, condition, edges }: OwnStepView): string[] {
  const [pass, fail] = kind === 'question' ? ['Yes', 'No'] : ['A pass', 'A fail'];
  return [
    ...(condition === undefined ? [] : [`Only when ${wpHuman(condition.id)} ${condition.status === 'pass' ? 'passes' : 'fails'}`]),
    ...edges.map(({ to, back, status, cap }) => `${status === 'pass' ? pass : fail} goes ${back ? 'back ' : ''}to ${wpHuman(to)}${cap === undefined ? '' : `, at most ${counted(cap, 'time')}`}`),
  ];
}

const ownStepsDone = ({ steps }: OwnStepsView): string => `${steps.filter((step) => step.state === 'passed').length} of ${steps.length} steps done`;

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
  entry?.scrollIntoView?.({ block: 'nearest' });
  entry?.focus({ preventScroll: true });
}

function ownStepCell(step: OwnStepView, inPlace: boolean, job: JobSummary, k: string | undefined): HTMLElement {
  const look = step.state === 'failed' ? 'stopped' : inPlace ? 'current' : step.state === 'passed' ? 'done' : step.state === 'left_out' ? 'left-out' : 'waiting';
  const cell = el('li', `step ${look}${inPlace ? ' in-place' : ''}`);
  if (inPlace) {
    cell.setAttribute('aria-current', 'step');
  }
  const name = wpHuman(step.id);
  if (k === undefined) {
    cell.append(el('b', '', name));
  } else {
    // Its address is the job's Stream, for a click that opens a new tab.
    const link = el('a', 'step-jump', name);
    link.href = `#${keyOf(job).split('/').map(encodeURIComponent).join('/')}`;
    link.dataset.ownJump = step.id;
    link.addEventListener('click', (event) => {
      if (browserClick(event)) {
        return;
      }
      event.preventDefault();
      openOwnEntry(k);
    });
    cell.append(link);
  }
  cell.append(el('span', 'wrap', ownStepNote(step, inPlace ? HELD_WORDS[job.state] : undefined)), ...ownStepFacts(step).map((fact) => el('span', 'wrap fact', fact)));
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
  if (shownDetail()?.own_steps !== undefined && ownStepRoom(window.innerWidth) !== ownStepsDrawn) {
    renderHead();
  }
});
