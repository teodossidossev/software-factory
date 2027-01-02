// Stores the coordinator's status, questions and chat link in coordinator.json.
// sf serve is the writer. It serializes updates and replaces the file atomically.
// Answered receipts keep ticket and timing data for Stats without retaining question text.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from './atomic.js';
import type { Answer, Command, Flags, Result } from './commands.js';
import { stateDir as serveStateDir } from './config.js';
import { FactoryError } from './errors.js';
import { localTime } from './local-time.js';
import { loadRegistry, WORKSPACE_NAME_DESCRIPTION, WORKSPACE_NAME_PATTERN } from './registry.js';
import { TICKET_DESCRIPTION, TICKET_PATTERN } from './task-file.js';

export const MAX_STATUS_CHARS = 2000;
export const MAX_QUESTION_CHARS = 1000;
export const MAX_QUESTIONS = 10;

// A ticket question has both workspace and ticket.
export interface CoordinatorQuestion {
  id: string;
  text: string;
  at: string;
  workspace?: string;
  ticket?: string;
}

// General questions have null attribution. An invalid question time becomes a null asked_at.
export interface AnsweredQuestion {
  id: string;
  workspace: string | null;
  ticket: string | null;
  asked_at: string | null;
  answered_at: string;
}

export interface QuestionAbout {
  workspace: string;
  ticket: string;
  configDir?: string;
}

export interface CoordinatorState {
  version: 1;
  status: { text: string; at: string } | null;
  questions: CoordinatorQuestion[];
  answered_questions: AnsweredQuestion[];
  link: string | null;
  next_question: number;
  // ISO time of the request. Null when absent or answered.
  status_requested_at: string | null;
}

export const STATUS_REQUEST_MS = 2 * 60 * 1000;

export const coordinatorFile = (stateDir: string): string => join(stateDir, 'coordinator.json');

// Keep question numbers safely representable. Allow the counter one past the last ID
// so it stays exhausted on reload.
const QUESTION_ID = /^q([1-9]\d{0,14})$/;
export const MAX_QUESTION_NUMBER = 999_999_999_999_999;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isString = (value: unknown): value is string => typeof value === 'string';

export function chatLink(text: string): string | undefined {
  let url: URL;
  try {
    url = new URL(text);
  } catch { // Invalid URLs are ignored.
    return undefined;
  }
  const ok = url.protocol === 'https:' && url.hostname === 'claude.ai' && url.port === '' && url.username === '' && url.password === '';
  return ok ? url.href : undefined;
}

function aboutOf(entry: Record<string, unknown>): { workspace: string; ticket: string } | undefined {
  const { workspace, ticket } = entry;
  return isString(workspace) && WORKSPACE_NAME_PATTERN.test(workspace) && isString(ticket) && TICKET_PATTERN.test(ticket) ? { workspace, ticket } : undefined;
}
const isTime = (value: unknown): value is string => isString(value) && Number.isFinite(Date.parse(value));

export function stateOf(data: unknown): CoordinatorState {
  const file = isRecord(data) ? data : {};
  const status = isRecord(file.status) && isString(file.status.text) && isString(file.status.at) ? { text: file.status.text, at: file.status.at } : null;
  // Receipts have no size limit. Avoid spreading them into arguments or scanning them per entry.
  let highest = 0;
  const seen = (ids: Set<string>, id: string): boolean => {
    if (ids.has(id)) {
      return true;
    }
    ids.add(id);
    highest = Math.max(highest, Number(QUESTION_ID.exec(id)![1]));
    return false;
  };
  const questions: CoordinatorQuestion[] = [];
  const openIds = new Set<string>();
  for (const entry of Array.isArray(file.questions) ? file.questions : []) {
    if (isRecord(entry) && isString(entry.id) && QUESTION_ID.test(entry.id) && isString(entry.text) && isString(entry.at) && !seen(openIds, entry.id)) {
      questions.push({ id: entry.id, text: entry.text, at: entry.at, ...aboutOf(entry) });
    }
  }
  const answered: AnsweredQuestion[] = [];
  const answeredIds = new Set<string>();
  for (const entry of Array.isArray(file.answered_questions) ? file.answered_questions : []) {
    const about = isRecord(entry) ? (entry.workspace === null && entry.ticket === null ? { workspace: null, ticket: null } : aboutOf(entry)) : undefined;
    if (isRecord(entry) && about !== undefined && isString(entry.id) && QUESTION_ID.test(entry.id) && (entry.asked_at === null || isTime(entry.asked_at)) && isTime(entry.answered_at) && !seen(answeredIds, entry.id)) {
      answered.push({ id: entry.id, ...about, asked_at: entry.asked_at, answered_at: entry.answered_at });
    }
  }
  const link = isString(file.link) ? chatLink(file.link) ?? null : null;
  // Keep the next ID above every open or answered question so reloading cannot reuse one.
  const after = highest + 1;
  const given = file.next_question;
  const next = typeof given === 'number' && Number.isInteger(given) && given >= after && given <= MAX_QUESTION_NUMBER + 1 ? given : after;
  const requested = file.status_requested_at;
  const statusRequestedAt = isString(requested) && Number.isFinite(Date.parse(requested)) ? requested : null;
  return { version: 1, status, questions, answered_questions: answered, link, next_question: next, status_requested_at: statusRequestedAt };
}

export function requestOpen(state: CoordinatorState, now: Date): boolean {
  return state.status_requested_at !== null && now.getTime() - Date.parse(state.status_requested_at) < STATUS_REQUEST_MS;
}

export async function readCoordinator(stateDir: string): Promise<CoordinatorState> {
  let text: string;
  try {
    text = await readFile(coordinatorFile(stateDir), 'utf8');
  } catch { // Missing or unreadable state reads as empty.
    return stateOf(undefined);
  }
  try {
    return stateOf(JSON.parse(text));
  } catch { // Invalid JSON reads as empty and logs a warning.
    console.error(`warning: ${coordinatorFile(stateDir)} is not JSON; the coordinator's state reads as empty`);
    return stateOf(undefined);
  }
}

// Queue the read with the write to prevent lost updates. Rejections leave the queue usable.
let writes: Promise<unknown> = Promise.resolve();
function update<T>(stateDir: string, change: (state: CoordinatorState) => { state: CoordinatorState; result: T }): Promise<T> {
  const done = writes.then(async () => {
    const read = await readCoordinator(stateDir);
    const { state, result } = change(read);
    if (state !== read) {
      await writeFileAtomic(coordinatorFile(stateDir), Buffer.from(`${JSON.stringify(state, null, 2)}\n`));
    }
    return result;
  });
  writes = done.catch(() => undefined);
  return done;
}

// The limit counts Unicode code points.
function checkedText(text: string, max: number, what: string): string {
  const trimmed = text.trim();
  if (trimmed === '') {
    throw new FactoryError('bad_request', `The ${what} is empty.`);
  }
  if ([...trimmed].length > max) {
    throw new FactoryError('too_long', `The ${what} has ${[...trimmed].length} characters; at most ${max}.`);
  }
  return trimmed;
}

// A status clears requests up to its timestamp. Clearing status leaves requests open.
export async function setStatus(stateDir: string, text: string | null, now = new Date()): Promise<CoordinatorState> {
  const status = text === null ? null : { text: checkedText(text, MAX_STATUS_CHARS, 'status'), at: now.toISOString() };
  return update(stateDir, (state) => {
    const requested = state.status_requested_at;
    const answered = status !== null && requested !== null && Date.parse(requested) <= now.getTime();
    const next = { ...state, status, status_requested_at: answered ? null : requested };
    return { state: next, result: next };
  });
}

interface RequestWait {
  wake(requestedAt: string): void;
  end(error: FactoryError): void;
}
const requestWaits = new Map<string, Set<RequestWait>>();

export async function requestStatus(stateDir: string, now = new Date()): Promise<{ requested_at: string; opened: boolean }> {
  const result = await update(stateDir, (state) => {
    if (requestOpen(state, now)) {
      return { state, result: { requested_at: state.status_requested_at!, opened: false } };
    }
    const requestedAt = now.toISOString();
    return { state: { ...state, status_requested_at: requestedAt }, result: { requested_at: requestedAt, opened: true } };
  });
  // Wake waiters only after saving the request so a woken coordinator can read it back.
  if (result.opened) {
    for (const wait of requestWaits.get(stateDir) ?? []) {
      wait.wake(result.requested_at);
    }
  }
  return result;
}

// Split longer waits because Node treats delays above this limit as 1 ms.
const MAX_TIMER_MS = 2 ** 31 - 1;

// Register before reading the file so a request arriving during the read wakes the waiter.
// Use 0 for an immediate check, null for no timeout.
export function waitRequest(stateDir: string, timeoutMs: number | null, now: () => Date = () => new Date()): Promise<{ requested_at: string | null }> {
  return new Promise((resolve, reject) => {
    const waits = requestWaits.get(stateDir) ?? new Set<RequestWait>();
    requestWaits.set(stateDir, waits);
    let timer: NodeJS.Timeout | undefined;
    let done = false;
    const finish = (): boolean => {
      if (done) {
        return false;
      }
      done = true;
      clearTimeout(timer);
      waits.delete(wait);
      if (waits.size === 0 && requestWaits.get(stateDir) === waits) {
        requestWaits.delete(stateDir);
      }
      return true;
    };
    const wait: RequestWait = {
      wake: (requestedAt) => void (finish() && resolve({ requested_at: requestedAt })),
      end: (error) => void (finish() && reject(error)),
    };
    waits.add(wait);
    // Count timer intervals. Ignore wall-clock changes.
    const arm = (left: number): void => {
      const part = Math.min(left, MAX_TIMER_MS);
      timer = setTimeout(() => (left - part > 0 ? arm(left - part) : void (finish() && resolve({ requested_at: null }))), part);
    };
    readCoordinator(stateDir).then((state) => {
      if (requestOpen(state, now())) {
        wait.wake(state.status_requested_at!);
      } else if (timeoutMs === 0) {
        void (finish() && resolve({ requested_at: null }));
      } else if (timeoutMs !== null && !done) {
        arm(timeoutMs);
      }
    }, (error: unknown) => void (finish() && reject(error)));
  });
}

// Reject pending waits so open connections cannot hold server shutdown.
export function endRequestWaits(): void {
  const error = new FactoryError('serve_stopping', 'sf serve is stopping; run sf coordinator wait-request again when it answers.');
  for (const waits of [...requestWaits.values()]) {
    for (const wait of [...waits]) {
      wait.end(error);
    }
  }
}

// A question can refer to a ticket before its Task file exists.
async function checkedAbout({ workspace, ticket, configDir: dir }: QuestionAbout): Promise<{ workspace: string; ticket: string }> {
  if (!WORKSPACE_NAME_PATTERN.test(workspace)) {
    throw new FactoryError('invalid_name', `workspace name must be ${WORKSPACE_NAME_DESCRIPTION}.`);
  }
  if (!TICKET_PATTERN.test(ticket)) {
    throw new FactoryError('invalid_ticket', `ticket must be ${TICKET_DESCRIPTION}.`);
  }
  if (!Object.hasOwn((await loadRegistry(dir)).workspaces, workspace)) {
    throw new FactoryError('workspace_not_found', `Workspace "${workspace}" is not registered.`);
  }
  return { workspace, ticket };
}

export async function askQuestion(stateDir: string, text: string, now = new Date(), about?: QuestionAbout): Promise<{ id: string; state: CoordinatorState }> {
  const question = checkedText(text, MAX_QUESTION_CHARS, 'question');
  const attribution = about === undefined ? {} : await checkedAbout(about);
  return update(stateDir, (state) => {
    if (state.questions.length >= MAX_QUESTIONS) {
      throw new FactoryError('too_many_questions', `${MAX_QUESTIONS} questions are open already; mark one answered first (sf coordinator answered <id>).`);
    }
    if (state.next_question > MAX_QUESTION_NUMBER) {
      throw new FactoryError('ids_exhausted', `The question ids are used up (q${MAX_QUESTION_NUMBER} was the last); remove ${coordinatorFile(stateDir)} to start again at q1.`);
    }
    const id = `q${state.next_question}`;
    const next = { ...state, questions: [...state.questions, { id, text: question, at: now.toISOString(), ...attribution }], next_question: state.next_question + 1 };
    return { state: next, result: { id, state: next } };
  });
}

// Remove the question and save its receipt in one write so a crash cannot lose the receipt.
export function answerQuestion(stateDir: string, id: string, now = new Date()): Promise<CoordinatorState> {
  return update(stateDir, (state) => {
    const question = state.questions.find((entry) => entry.id === id);
    if (question === undefined) {
      throw new FactoryError('unknown_question', `There is no open question "${id}"${state.questions.length > 0 ? `; open: ${state.questions.map((entry) => entry.id).join(', ')}` : ''}.`);
    }
    const receipt: AnsweredQuestion = { id, workspace: question.workspace ?? null, ticket: question.ticket ?? null, asked_at: isTime(question.at) ? question.at : null, answered_at: now.toISOString() };
    const next = {
      ...state, questions: state.questions.filter((entry) => entry.id !== id),
      answered_questions: [...state.answered_questions.filter((entry) => entry.id !== id), receipt],
    };
    return { state: next, result: next };
  });
}

export async function setLink(stateDir: string, text: string | null): Promise<CoordinatorState> {
  const link = text === null ? null : chatLink(text);
  if (link === undefined) {
    throw new FactoryError('bad_link', 'The link must be an https://claude.ai/ URL without user or password.');
  }
  return update(stateDir, (state) => {
    const next = { ...state, link };
    return { state: next, result: next };
  });
}

function textOrClear(words: readonly string[], flags: Flags, what: string): string | null {
  if ((flags.clear === true) === (words.length > 0)) {
    throw new FactoryError('bad_request', `coordinator ${what} needs the ${what} or --clear, one of them.`);
  }
  return flags.clear === true ? null : words.join(' ');
}

export const COORDINATOR_COMMANDS = {
  coordinator: {
    name: 'coordinator', args: [], openWhileUpdating: true,
    description: 'The coordinator\'s state (GET api/coordinator; the dashboard\'s Board reads it): its status, the open questions with their ids, the chat\'s link',
    run: () => readCoordinator(serveStateDir()),
  },
  coordinatorStatus: {
    name: 'coordinator status', args: ['[text...]'], flags: ['--clear'],
    description: `What the coordinator does now, with its time; while it is at most 2 hours old the dashboard's Board counts the coordinator as connected and leaves the stops of an auto_land workspace to it: at most ${MAX_STATUS_CHARS} characters, several lines in one quoted argument (lines starting with "- " are a list; put -- before a text that starts with "-"); --clear removes it`,
    run: (_s, words, flags) => setStatus(serveStateDir(), textOrClear(words, flags, 'status')),
  },
  coordinatorAsk: {
    name: 'coordinator ask', args: ['<text...>'], flags: ['--workspace <workspace>', '--ticket <ticket>'],
    description: `Put a question that waits for the user's answer in the coordinator's state (at most ${MAX_QUESTION_CHARS} characters, ${MAX_QUESTIONS} open; put -- before a text that starts with "-"); prints its id (q1, q2, ...); --workspace and --ticket, together: the ticket it is about (a registered workspace; the Task file may come later), counted in Stats once answered`,
    run: (_s, words, { workspace, ticket }) => {
      if ((typeof workspace === 'string') !== (typeof ticket === 'string')) {
        throw new FactoryError('bad_request', 'coordinator ask takes --workspace and --ticket together, or neither.');
      }
      return askQuestion(serveStateDir(), words.join(' '), new Date(), typeof workspace === 'string' && typeof ticket === 'string' ? { workspace, ticket } : undefined);
    },
  },
  coordinatorAnswered: {
    name: 'coordinator answered', args: ['<id>'],
    description: 'Take an answered question off the open ones; a receipt without its text stays (its ticket, when it was asked and answered) for Stats',
    run: (_s, [id = '']) => answerQuestion(serveStateDir(), id),
  },
  coordinatorLink: {
    name: 'coordinator link', args: ['[url]'], flags: ['--clear'],
    description: 'The chat\'s link, kept in the coordinator\'s state: an https://claude.ai/ URL only; --clear removes it',
    run: (_s, words, flags) => setLink(serveStateDir(), textOrClear(words, flags, 'link')),
  },
  // Loaded on demand: coordinator-news.ts needs the Board's readers, which need the command table. No page
  // shows what it remembers, so ipc-handlers.ts exempts it from coordinator change events.
  coordinatorNews: {
    name: 'coordinator news', args: [], flags: ['--look', '--all'], openWhileUpdating: true,
    description: 'What is new for the coordinator in all workspaces, each piece told once, the oldest first: landings, jobs that stand still, plans that need somebody, failed starts from the queue, tickets that wait for the coordinator\'s text; "nothing new" without any. --look remembers nothing as told; --all prints everything that holds now, told or not, and remembers it as told',
    refuse: (_args, { look, all }) => (look === true && all === true ? 'coordinator news takes --look or --all, not both.' : undefined),
    run: async (serve, _words, { look, all }) => (await import('./coordinator-news.js')).coordinatorNews(serve, serveStateDir(), all === true ? 'all' : look === true ? 'look' : 'new'),
  },
  // This read-only wait stays exempt from coordinator change events in ipc-handlers.ts.
  coordinatorWaitRequest: {
    name: 'coordinator wait-request', args: [], flags: ['--timeout N'],
    description: 'Wait until a status is asked for (POST api/coordinator/request; unanswered for 2 minutes, the dashboard\'s Board counts the coordinator as disconnected) and print the request\'s time; a request open already answers at once; --timeout N gives up after N seconds (exit 3). For a background task of the coordinator\'s session',
    run: (_s, _words, { timeout }) => waitRequest(serveStateDir(), typeof timeout === 'string' ? Number(timeout) * 1000 : null),
  },
} satisfies Record<string, Command>;

export function coordinatorLines(state: CoordinatorState): string[] {
  const when = (at: string): string => localTime(at) ?? at;
  const [statusFirst = '', ...statusMore] = state.status === null ? [] : state.status.text.split('\n');
  return [
    `status: ${state.status === null ? 'none' : `${statusFirst.trimEnd()}  (${when(state.status.at)})`}`,
    ...statusMore.map((line) => `        ${line}`.trimEnd()),
    state.questions.length === 0 ? 'questions: none' : 'questions:',
    ...state.questions.flatMap((question) => {
      const [first = '', ...more] = question.text.split('\n');
      return [`  ${question.id}  ${when(question.at)}  ${first}`, ...more.map((line) => `      ${line}`.trimEnd())];
    }),
    `link: ${state.link ?? 'none'}`,
  ];
}

const stateAnswer = (result: Result): Answer => ({ lines: coordinatorLines(result as unknown as CoordinatorState), failed: false });
function waitAnswer(result: Result): Answer {
  const at = result.requested_at;
  return typeof at === 'string'
    ? { lines: [`status requested at ${localTime(at) ?? at}`], failed: false }
    : { lines: ['no status request before the timeout'], failed: true, exitCode: 3 };
}
export const COORDINATOR_ANSWERS: ReadonlyArray<[Command, (result: Result) => Answer]> = [
  [COORDINATOR_COMMANDS.coordinator, stateAnswer],
  [COORDINATOR_COMMANDS.coordinatorStatus, stateAnswer],
  [COORDINATOR_COMMANDS.coordinatorAsk, (result) => ({ lines: [String(result.id)], failed: false })],
  [COORDINATOR_COMMANDS.coordinatorAnswered, stateAnswer],
  [COORDINATOR_COMMANDS.coordinatorLink, stateAnswer],
  [COORDINATOR_COMMANDS.coordinatorNews, (result) => ({ lines: result.lines as string[], failed: false })],
  [COORDINATOR_COMMANDS.coordinatorWaitRequest, waitAnswer],
];
