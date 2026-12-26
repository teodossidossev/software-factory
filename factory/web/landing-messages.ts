// landing-messages.js, post-merge message status and sent text. Render server strings as text.
'use strict';

const LM_NOT_READ = 'The record of the messages could not be read: see landing-messages.json in the archived job\'s folder.';
const LM_TRIES: readonly string[] = ['', 'once', 'twice', 'three times'];
const LM_AT_TRY: readonly string[] = ['', '', ', at the second try', ', at the third try'];

// Compare dates in the browser's local time.
function lmWhen(ts: string, now: Date): string {
  const day = localTime(ts).slice(0, 10);
  return `${day === localTime(now.toISOString()).slice(0, 10) ? 'today' : day} at ${clock(ts)}`;
}

const lmOpen = (text: string): string => text.trim().replace(/\.$/, '');
const lmEnded = (text: string): string => (/[!?…]$/.test(text) ? text : `${text}.`);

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

// Preserve open folds. Use distinct ID prefixes so a fold and a summary cannot share an ID.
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

// Undefined means no message record matches this run or the record is empty.
// 'broken' means the record was unreadable or invalid.
function messageLines({ messages }: ArchivedMrView): HTMLElement[] {
  const now = new Date();
  return messages === undefined ? [] : messages === 'broken' ? [el('p', 'err-text calm', LM_NOT_READ)] : messages.map((message) => lmLine(message, now));
}

function messagesCard(view: ArchivedMrView): HTMLElement[] {
  const lines = messageLines(view);
  return lines.length === 0 ? [] : [mrCard('Messages', ...lines)];
}

const archivePending = (view: ArchivedMrView | null | undefined): boolean => view?.delivery.update_pending === true
  || (Array.isArray(view?.messages) && view.messages.some(({ status }) => status === 'pending'));

// Give controls without IDs an ID by position so keepField can restore focus.
function redrawArchived(page: HTMLElement, form: HTMLElement): void {
  form.querySelectorAll<HTMLElement>('a, button').forEach((node, index) => {
    node.id = node.id === '' ? `arc-control-${index}` : node.id;
  });
  const scroll = page.querySelector('.form2')?.scrollTop ?? 0;
  keepField(() => page.replaceChildren(form));
  form.scrollTop = scroll;
}
