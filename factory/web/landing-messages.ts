// landing-messages.js, what became of a workspace's messages after the merge, in words: a dashboard
// script (DASHBOARD_SCRIPTS in src/dashboard.ts) right after test-entries.js, built from
// web/landing-messages.ts into dist/web/. The words of one result (messageStatusWords), for the archived
// run's Merge request screen and for the Workflow page's history of a message (workflow-landing.js); and on
// that screen (job-delivery.js) the lines of the run's messages, each that went out with its text in a
// closed fold, whether the screen is read again, and its redraw, which leaves the person where they were.
// Every string of the answer is set as text. A classic script, loaded in order with defer, sharing the
// page's globals with the others. This file has no import or export on purpose: the compiler keeps it a
// script, so its top-level names stay the page's globals.
'use strict';

const LM_NOT_READ = 'The record of the messages could not be read: see landing-messages.json in the archived job\'s folder.';
const LM_TRIES: readonly string[] = ['', 'once', 'twice', 'three times'];
const LM_AT_TRY: readonly string[] = ['', '', ', at the second try', ', at the third try'];

// "today at 12:20", or with its date where the browser's day is another one.
function lmWhen(ts: string, now: Date): string {
  const day = localTime(ts).slice(0, 10);
  return `${day === localTime(now.toISOString()).slice(0, 10) ? 'today' : day} at ${clock(ts)}`;
}

// A sentence without its last period, and one with an end of its own as it is.
const lmOpen = (text: string): string => text.trim().replace(/\.$/, '');
const lmEnded = (text: string): string => (/[!?…]$/.test(text) ? text : `${text}.`);

// How a message stands, in the words between its name and the last period: when it was sent, or why it was
// not, with the time of the next try while that is still to come, or, of one that failed for good, with how
// often it was tried.
function messageStatusWords(message: Omit<MessageView, 'text'>, now: Date): string {
  const { status, attempts, attempted_at: at, next_at: next } = message;
  if (status === 'sent') {
    return at === null ? 'sent' : `sent ${lmWhen(at, now)}${LM_AT_TRY[attempts] ?? ''}`;
  }
  const reason = attempts === 0 ? '' : lmOpen(message.reason ?? '');
  const why = `${status === 'pending' ? 'not sent yet' : 'not sent'}${reason === '' ? '' : `: ${reason}`}`;
  const tries = LM_TRIES[attempts] ?? '';
  const then = status === 'failed' ? (tries === '' ? '' : `It was tried ${tries}`) : next !== null && Date.parse(next) > now.getTime() ? `Next try at ${clock(next)}` : '';
  return then === '' ? why : `${lmEnded(why)} ${then}`;
}

// A message's line, and under it the text of one that was sent; its fold stays open where it is in the page
// drawn before. The IDs of a fold and of its summary differ in how they begin, so that no message's ID can
// make one of them another's.
function lmLine(message: MessageView, now: Date): HTMLElement {
  const line = el('div', 'mr-host');
  line.append(el('div', message.status === 'failed' ? 'err-text' : '', lmEnded(`${wpHuman(message.step)}: ${messageStatusWords(message, now)}`)));
  if (message.status === 'sent') {
    const fold = el('details', 'dg-fold');
    fold.id = `arc-message-${message.step}`;
    const before = $(fold.id);
    fold.open = before !== null && isTag(before, 'details') && before.open;
    const summary = el('summary', '', 'The message');
    summary.id = `arc-summary-${message.step}`;
    fold.append(summary, el('div', 'wl-text', message.text));
    line.append(fold);
  }
  return line;
}

// The lines of an archived run's messages: none for a run without any, one that says so for a record that
// could not be read.
function messageLines({ messages }: ArchivedMrView): HTMLElement[] {
  const now = new Date();
  return messages === undefined ? [] : messages === 'broken' ? [el('p', 'err-text calm', LM_NOT_READ)] : messages.map((message) => lmLine(message, now));
}

// The same lines in a card of their own, for a run that has no merge request to stand with.
function messagesCard(view: ArchivedMrView): HTMLElement[] {
  const lines = messageLines(view);
  return lines.length === 0 ? [] : [mrCard('Messages', ...lines)];
}

// Whether something of an archived run is still to come, so that it is read again: the update of the
// install or a message.
const archivePending = (view: ArchivedMrView | null | undefined): boolean => view?.delivery.update_pending === true
  || (Array.isArray(view?.messages) && view.messages.some(({ status }) => status === 'pending'));

// The archived run's page drawn anew, scrolled as it was, with the focus where it was: keepField goes by an
// ID, so each link and button without one gets one by its place.
function redrawArchived(page: HTMLElement, form: HTMLElement): void {
  form.querySelectorAll<HTMLElement>('a, button').forEach((node, index) => {
    node.id = node.id === '' ? `arc-control-${index}` : node.id;
  });
  const scroll = page.querySelector('.form2')?.scrollTop ?? 0;
  keepField(() => page.replaceChildren(form));
  form.scrollTop = scroll;
}
