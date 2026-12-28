// A targeted revision can leave a blocker or a major that needs a person's decision. The note of the
// revision then holds what waits, and the text gets no revision and no automatic check. The queue
// row and one question to the coordinator say what to decide.
import type { RunQueue } from './queue.js';
import { plural, type RevisionView } from './queue-plan.js';
import type { QuestionIntent, QueueEntry, RecheckBoundary, RevisionWaits } from './queue-store.js';
import type { RevisionStance } from './plan-revision-settings.js';
import type { RevisionAnswer } from './plan-revision-targeted.js';
import { type CheckRecord, recordMode, recordVerdict } from './task-check.js';
import { capQuestion, type QuestionReason, type RevisionFinding } from './task-check-codex.js';
import type { TicketRef } from './task-file.js';

const ROW_PIECE_CHARS = 80;
const SAVED_ANSWER_CHARS = 300;

// The limits count Unicode code points, the ellipsis included.
function shortened(text: string, limit: number): string {
  const chars = [...text];
  return chars.length <= limit ? text : `${chars.slice(0, limit - 1).join('')}…`;
}

export const savedAnswers = (answers: readonly RevisionAnswer[]): RevisionAnswer[] => answers.map((answer) => (
  { ...answer, reason: shortened(answer.reason, SAVED_ANSWER_CHARS), line: answer.line === null ? null : shortened(answer.line, SAVED_ANSWER_CHARS) }));

// The answers are complete here, so that the question is built before their saved form is cut.
export function waitsOf(ref: TicketRef, findings: readonly RevisionFinding[], answers: readonly RevisionAnswer[], redact: (text: string) => string): RevisionWaits | undefined {
  const all = findings.flatMap((finding, index) => {
    const answer = answers.find((item) => item.finding === index + 1);
    return answer?.result === 'waits' ? [{ ...finding, reason: answer.reason, line: answer.line }] : [];
  });
  const waiting = [...all.filter((item) => item.severity === 'blocker'), ...all.filter((item) => item.severity === 'major')];
  const first = waiting[0];
  if (first === undefined) {
    return undefined;
  }
  const piece = (text: string): string => shortened(redact(text).replace(/\s+/g, ' ').trim(), ROW_PIECE_CHARS);
  const change = first.line === null ? 'a decision is missing' : `the line "${piece(first.line)}" would have to change`;
  const more = waiting.length === 1 ? '' : ` (and ${waiting.length - 1} more)`;
  const question = [
    `${ref.workspace}/${ref.ticket}: ${plural(waiting.length, 'finding')} of the plan check ${waiting.length === 1 ? 'needs' : 'need'} a decision of yours. Change the plan, or start it anyway; an answer alone does not move it.`,
    ...waiting.map((item) => `- [${item.severity}] ${item.where}: ${item.problem} ${item.line === null ? 'A decision is missing.' : `The line "${item.line}" would have to change.`} Why: ${item.reason}`),
  ].join('\n');
  const blockers = waiting.filter((item) => item.severity === 'blocker').length;
  return { blockers, majors: waiting.length - blockers, row: `plan needs you: [${first.severity}] ${piece(first.where)}: ${change}: ${piece(first.reason)}${more}`, question: capQuestion(redact(question)) };
}

export const waitView = (waits: RevisionWaits): RevisionView => ({ state: 'waits', row: waits.row });

// While targeted revisions, revisions or automatic checks are off, no wait counts.
export const waitsAct = (stance: RevisionStance): boolean => stance.acts && stance.policy!.targeted;

export type WaitNote = RecheckBoundary & { waits: RevisionWaits };

// The wait belongs to the queue entry whose own revision state names the text. A ticket that left
// the queue and came back has no such state.
export function namesWait(note: RecheckBoundary | undefined, entry: QueueEntry, textSha: string): note is WaitNote {
  const state = entry.revision ?? null;
  return note?.waits !== undefined && note.reason === 'after_revision' && note.text_sha256 === textSha && entry.force !== true && state !== null && state.apply === null && state.text_sha256 === textSha;
}

// Only a ready full check that started strictly after the note ends the wait of the same text.
export const endsWait = (record: CheckRecord, note: RecheckBoundary): boolean =>
  recordVerdict(record) === 'ready' && recordMode(record.mode) === 'full' && Date.parse(record.started_at) > Date.parse(note.at);

export const waitReason = (note: WaitNote): QuestionReason => ({ kind: 'waits', question: note.waits.question });
export const asksDecision = (intent: Pick<QuestionIntent, 'reason'> | undefined): boolean => intent?.reason === 'waits';
export const askedAbout = (entry: QueueEntry, textSha: string): boolean => entry.revision?.asked_text_sha256 === textSha;

// Never makes a revision state: that would bring the wait of an earlier entry back.
export async function saveAsked(queue: Pick<RunQueue, 'reviseEntry'>, entry: QueueEntry, textSha: string, id: string): Promise<void> {
  if (entry.revision?.text_sha256 !== textSha || askedAbout(entry, textSha)) {
    return;
  }
  await queue.reviseEntry(entry.workspace, entry.ticket, async (current) => {
    const state = current?.revision ?? null;
    if (current !== undefined && state !== null && state.text_sha256 === textSha) {
      current.revision = { ...state, question_id: id, asked_text_sha256: textSha };
    }
  });
}
