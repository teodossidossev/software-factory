// step-files.js, the files that a step left: their rows in the Stream, in Review results and in the Result
// of a finished workflow. Each of the three has rows of its own.
// Keep this a classic script so its top-level names are shared with the job page.
'use strict';

// The session and the iteration name the visit that left the file.
interface StepFile {
  attempt: string;
  iteration: number;
  path: string;
  bytes: number;
}
type StepFileView = 'info' | 'preview' | 'download';
type StepFileList = 'stream' | 'results' | 'result';
// What the page knows of a file: what it is, that it is gone, or that its first read failed.
type StepFileAnswer = StepFileInfo | 'gone' | 'failed';
// done gets nothing when the read was dropped before it began.
interface StepFileAsk {
  file: StepFile;
  wanted: () => boolean;
  done: (answer: StepFileAnswer | undefined) => void;
}
interface StepFileRow {
  file: StepFile;
  key: string;
  name: string;
  element: HTMLElement;
  // The line with the path, then Download and the note.
  line: HTMLElement;
  path: HTMLElement;
  download: HTMLButtonElement;
  note: HTMLElement;
  view: HTMLElement;
  player: HTMLAudioElement | null;
  // A check of a control's error, a read of the text and a download each run once at a time.
  busy: Set<'check' | 'text' | 'download'>;
}
// The state of one job and one run of it. A late reply compares its own one with stepFiles, so a new
// one makes every read of the one before count for nothing.
interface StepFilesState {
  job: string | null;
  // Null until the job's detail names its run.
  run: string | null;
  answers: Map<string, StepFileAnswer>;
  // The files whose first read waits or runs.
  asked: Set<string>;
  queue: StepFileAsk[];
  reading: number;
  // Cancels the reads that run when another state takes over, so that they do not run beside its own.
  left: AbortController;
  rows: Record<StepFileList, Map<string, StepFileRow>>;
}

const STEP_FILE_READS = 4;
const STEP_FILE_GONE = 'File is unavailable.';
const STEP_FILE_FAILED = 'Could not read the file.';
// The browser reads the address of a saved file a moment after the click.
const STEP_FILE_URL_MS = 10_000;

const newStepFiles = (job: string | null, run: string | null): StepFilesState =>
  ({ job, run, answers: new Map(), asked: new Set(), queue: [], reading: 0, left: new AbortController(), rows: { stream: new Map(), results: new Map(), result: new Map() } });
let stepFiles = newStepFiles(null, null);
let stepFilesSettling = false;

const stepFileKey = ({ attempt, iteration, path }: StepFile): string => JSON.stringify([attempt, iteration, path]);
const stepFileRowsOf = ({ rows }: StepFilesState): StepFileRow[] => Object.values(rows).flatMap((list) => [...list.values()]);
const stepFileRowsFor = (key: string): StepFileRow[] => stepFileRowsOf(stepFiles).filter((row) => row.key === key);
// Keep the sizes in sync with ownFilesLine of src/own-files.ts.
const stepFileSize = (bytes: number): string => (bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);

function stepFileUrl({ attempt, iteration, path }: StepFile, view: StepFileView): string {
  return `api/jobs/${jobPath(stepFiles.job ?? '')}/step-file?${new URLSearchParams({ run: stepFiles.run ?? '', attempt, iteration: String(iteration), path, view })}`;
}

// Reads

// The answer of 404 or 410 says that the file is gone. Any other failure says nothing about it.
async function readStepFile<T>(file: StepFile, view: StepFileView, read: (response: Response) => Promise<T>): Promise<{ data: T } | 'gone' | 'failed'> {
  try {
    const response = await fetch(stepFileUrl(file, view), { cache: 'no-store', signal: stepFiles.left.signal });
    if (response.status === 404 || response.status === 410) {
      return 'gone';
    }
    return response.ok ? { data: await read(response) } : 'failed';
  } catch { // The connection or the body was cut, the page left the job, or an info answer is not what it should be: the read failed.
    return 'failed';
  }
}

async function stepFileInfoOf(response: Response): Promise<StepFileInfo> {
  const info: unknown = await response.json();
  const kind = (['picture', 'sound', 'text', 'download'] as const).find((name) => name === fieldOf(info, 'kind'));
  if (kind === undefined) {
    throw new Error('The answer does not say what the file is.');
  }
  return { kind, type: String(fieldOf(info, 'type')) };
}

function startStepFileReads(): void {
  const page = stepFiles;
  while (page.reading < STEP_FILE_READS) {
    const ask = page.queue.shift();
    if (ask === undefined) {
      return;
    }
    if (!ask.wanted()) {
      ask.done(undefined);
      continue;
    }
    page.reading += 1;
    void readStepFile(ask.file, 'info', stepFileInfoOf).then((answer) => {
      if (page !== stepFiles) {
        return;
      }
      page.reading -= 1;
      ask.done(typeof answer === 'string' ? answer : answer.data);
      startStepFileReads();
    });
  }
}

// The first read of a file is one for its rows in both lists.
function askStepFile(row: StepFileRow): void {
  const page = stepFiles;
  if (page.run === null || page.asked.has(row.key)) {
    return;
  }
  page.asked.add(row.key);
  page.queue.push({
    file: row.file,
    wanted: () => page.answers.get(row.key) !== 'gone' && stepFileRowsFor(row.key).some(({ element }) => element.isConnected),
    done: (answer) => {
      page.asked.delete(row.key);
      if (answer !== undefined && page.answers.get(row.key) !== 'gone') {
        answerStepFile(row.key, answer);
      }
    },
  });
  settleStepFiles();
}

function answerStepFile(key: string, answer: StepFileAnswer): void {
  stepFiles.answers.set(key, answer);
  stepFileRowsFor(key).forEach(drawStepFile);
}

// After a later read failed: a file that is gone is so in every row, any other failure is that row's.
function noteStepFileFailure(row: StepFileRow, failure: 'gone' | 'failed'): void {
  if (failure === 'gone') {
    answerStepFile(row.key, 'gone');
  } else {
    row.note.textContent = STEP_FILE_FAILED;
  }
}

// A player or a picture that fails does not say why, so ask once more whether the file is there.
function checkStepFile(row: StepFileRow, words: string): void {
  if (row.busy.has('check')) {
    return;
  }
  row.busy.add('check');
  stepFiles.queue.push({
    file: row.file,
    wanted: () => row.element.isConnected,
    done: (answer) => {
      row.busy.delete('check');
      if (answer === undefined || stepFiles.answers.get(row.key) === 'gone') {
        return;
      }
      if (answer === 'gone' || answer === 'failed') {
        noteStepFileFailure(row, answer);
        // Without this the player keeps its error, and Play does nothing.
        row.player?.load();
        return;
      }
      stopStepFile(row);
      row.note.textContent = '';
      row.view.replaceChildren(el('span', 'muted', words));
    },
  });
  startStepFileReads();
}

async function readStepFileText(row: StepFileRow, open: HTMLButtonElement): Promise<void> {
  if (row.busy.has('text')) {
    return;
  }
  const page = stepFiles;
  row.busy.add('text');
  const read = await readStepFile(row.file, 'preview', async (response) => ({ text: await response.text(), cut: response.headers.get('x-sf-truncated') === '1' }));
  row.busy.delete('text');
  if (page !== stepFiles || page.answers.get(row.key) === 'gone') {
    return;
  }
  if (typeof read === 'string') {
    noteStepFileFailure(row, read);
    return;
  }
  row.note.textContent = '';
  const focused = document.activeElement === open;
  const text = el('pre', 'raw', read.data.text);
  text.tabIndex = 0;
  text.setAttribute('aria-label', `Text of ${row.name}`);
  row.view.replaceChildren(text, ...(read.data.cut ? [el('span', 'muted', 'More text was left out.')] : []));
  if (focused) {
    text.focus({ preventScroll: true });
  }
}

async function downloadStepFile(row: StepFileRow): Promise<void> {
  if (row.busy.has('download')) {
    return;
  }
  const page = stepFiles;
  row.busy.add('download');
  const read = await readStepFile(row.file, 'download', (response) => response.blob());
  row.busy.delete('download');
  if (page !== stepFiles) {
    return;
  }
  if (typeof read === 'string') {
    if (page.answers.get(row.key) !== 'gone') {
      noteStepFileFailure(row, read);
    }
    return;
  }
  if (typeof page.answers.get(row.key) === 'object') {
    row.note.textContent = '';
  }
  const link = el('a');
  link.href = URL.createObjectURL(read.data);
  link.download = row.name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), STEP_FILE_URL_MS);
}

// Rows

function stopStepFile(row: StepFileRow): void {
  const { player } = row;
  row.player = null;
  if (player !== null) {
    player.pause();
    // The browser drops what it has loaded only when a player without a source loads again.
    player.removeAttribute('src');
    player.load();
  }
}

function stepFilePicture(row: StepFileRow): HTMLElement {
  const link = el('a', 'step-file-picture');
  link.href = stepFileUrl(row.file, 'preview');
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.setAttribute('aria-label', `Open ${row.name}`);
  const picture = el('img');
  picture.alt = '';
  picture.addEventListener('load', () => {
    picture.dataset.loaded = '';
  });
  picture.addEventListener('error', () => {
    if (row.view.contains(picture)) {
      checkStepFile(row, 'This picture cannot be shown.');
    }
  });
  picture.src = link.href;
  link.append(picture);
  return link;
}

function stepFilePlayer(row: StepFileRow): HTMLElement {
  const player = el('audio');
  player.controls = true;
  player.preload = 'none';
  player.setAttribute('aria-label', `Listen to ${row.name}`);
  player.addEventListener('error', () => {
    if (row.player === player) {
      checkStepFile(row, 'This browser cannot play it.');
    }
  });
  player.src = stepFileUrl(row.file, 'preview');
  row.player = player;
  return player;
}

function stepFileText(row: StepFileRow): HTMLElement {
  const open = button('linkish', 'Read text');
  open.setAttribute('aria-label', `Read text of ${row.name}`);
  open.addEventListener('click', () => void readStepFileText(row, open));
  return open;
}

function stepFileRetry(row: StepFileRow): HTMLElement {
  const again = button('linkish', 'Try again');
  again.setAttribute('aria-label', `Try again to read ${row.name}`);
  again.addEventListener('click', () => askStepFile(row));
  return again;
}

// Draw the row for what the page knows. That ends what is open or plays in it, so it follows an answer
// alone and no redraw of a list.
function drawStepFile(row: StepFileRow): void {
  const answer = stepFiles.answers.get(row.key);
  const focused = row.element.contains(document.activeElement);
  stopStepFile(row);
  row.note.textContent = answer === 'gone' ? STEP_FILE_GONE : answer === 'failed' ? STEP_FILE_FAILED : '';
  const there = answer !== undefined && answer !== 'gone';
  row.line.replaceChildren(row.path, ...(there ? [row.download] : []), row.note);
  const kind = typeof answer === 'object' ? answer.kind : undefined;
  row.view.replaceChildren(...(answer === 'failed' ? [stepFileRetry(row)] : kind === 'picture' ? [stepFilePicture(row)] : kind === 'sound' ? [stepFilePlayer(row)] : kind === 'text' ? [stepFileText(row)] : []));
  if (focused) {
    (there ? row.download : row.element).focus({ preventScroll: true });
  }
}

function newStepFileRow(file: StepFile, key: string): StepFileRow {
  const name = file.path.slice(file.path.lastIndexOf('/') + 1);
  const element = el('div', 'step-file');
  element.dataset.file = file.path;
  // Takes the focus when the control that had it goes.
  element.tabIndex = -1;
  const line = el('div', 'step-file-line');
  const path = el('span', 'step-file-path', `${file.path} (${stepFileSize(file.bytes)})`);
  const download = button('linkish', 'Download');
  download.setAttribute('aria-label', `Download ${name}`);
  const note = el('span', 'step-file-note');
  note.setAttribute('role', 'status');
  const view = el('div', 'step-file-view');
  element.append(line, view);
  const row: StepFileRow = { file, key, name, element, line, path, download, note, view, player: null, busy: new Set() };
  download.addEventListener('click', () => void downloadStepFile(row));
  drawStepFile(row);
  return row;
}

// The row of a file that stands in the list already is the same element, which the redraw puts back
// in the same turn: so a sound plays on and opened text stays open. One that left the list is new.
function stepFileRow(list: StepFileList, file: StepFile): HTMLElement {
  const key = stepFileKey(file);
  const rows = stepFiles.rows[list];
  const standing = rows.get(key);
  let row = standing;
  if (row === undefined || !row.element.isConnected) {
    if (row !== undefined) {
      stopStepFile(row);
    }
    row = newStepFileRow(file, key);
    rows.set(key, row);
  } else {
    keepStepFileFocus(row);
  }
  if (!stepFiles.answers.has(key)) {
    askStepFile(row);
  }
  settleStepFiles();
  return row.element;
}

function stepFileRows(list: StepFileList, attempt: string | undefined, iteration: number | null, files: ReadonlyArray<{ path: string; bytes: number }> | undefined): HTMLElement[] {
  if (files === undefined || files.length === 0 || attempt === undefined || iteration === null) {
    return [];
  }
  const wrap = el('div', 'step-files expected');
  wrap.append(...files.map(({ path, bytes }) => stepFileRow(list, { attempt, iteration, path, bytes })));
  return [wrap];
}

// Moving an element takes its focus away.
function keepStepFileFocus(row: StepFileRow): void {
  const active = document.activeElement;
  if (active !== null && isElement(active) && row.element.contains(active)) {
    void Promise.resolve().then(() => {
      if (active.isConnected && (document.activeElement === null || document.activeElement === document.body)) {
        (active as HTMLElement).focus({ preventScroll: true });
      }
    });
  }
}

// After the redraw: forget the rows that it left out, and start the reads that still have a row. A
// round that folds in the Stream may draw no row at all: then its rows wait here for the next redraw,
// and the browser itself pauses a player that left the page.
function settleStepFiles(): void {
  if (stepFilesSettling) {
    return;
  }
  stepFilesSettling = true;
  void Promise.resolve().then(() => {
    stepFilesSettling = false;
    for (const rows of Object.values(stepFiles.rows)) {
      for (const [key, row] of rows) {
        if (!row.element.isConnected) {
          stopStepFile(row);
          rows.delete(key);
        }
      }
    }
    startStepFileReads();
  });
}

// The job and the run that the page shows

// A late detail of the run before must not bring that run back.
const olderStepFilesRun = (job: string | null, run: string | null): boolean =>
  stepFiles.job === job && stepFiles.run !== null && run !== null && run < stepFiles.run;

// Whether these are another job or run than before. Then nothing of the one before goes on. A row that
// still stands in the Stream belongs to the run before, and its file is gone. Two rows are read again
// instead: one whose session began in the new run, and one from before the page knew any run.
function showStepFilesOf(job: string | null, run: string | null): boolean {
  const before = stepFiles;
  if (before.job === job && before.run === run) {
    return false;
  }
  if (before.job === job && before.run === null) {
    before.run = run;
    stepFileRowsOf(before).forEach(askStepFile);
    return false;
  }
  stepFileRowsOf(before).forEach(stopStepFile);
  stepFiles = newStepFiles(job, run);
  before.left.abort();
  for (const [key, row] of before.rows.stream) {
    if (!row.element.isConnected) {
      continue;
    }
    const started = before.job === job && run !== null && row.file.attempt >= attemptTime(run);
    if (!started && (before.run !== null || before.answers.get(key) === 'gone')) {
      stepFiles.answers.set(key, 'gone');
    }
    row.busy.clear();
    stepFiles.rows.stream.set(key, row);
    drawStepFile(row);
    if (!stepFiles.answers.has(key)) {
      askStepFile(row);
    }
  }
  return true;
}

const leaveStepFiles = (): void => void showStepFilesOf(null, null);
