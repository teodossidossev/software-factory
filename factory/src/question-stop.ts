// If there are no paths to commit and the Report asks a question, stop for the user's answer.
// This lets the MR step stop before it would report missing MR text.
import { reportSections } from './explain.js';
import { questionResult, recordImplementerResult, resultRefOf } from './implementer-results.js';
import type { Job, JobStore } from './jobs.js';
import { commitPaths } from './mr.js';
import { resultGapLine } from './review-result-store.js';
import { attemptId } from './review-results.js';

export const IMPLEMENTER_QUESTION = 'implementer_question';
export const MAX_QUESTION_CHARS = 400;

export function openQuestions(report: string | undefined): string | undefined {
  const questions = reportSections(report).open_questions.replace(/\s+/g, ' ').trim();
  return questions === '' || /^none\.?$/i.test(questions) ? undefined : questions;
}

// Keep the ellipsis inside the limit and avoid splitting a surrogate pair.
export function questionMessage(questions: string): string {
  if (questions.length <= MAX_QUESTION_CHARS) {
    return `The Implementer changed nothing and asks: ${questions}`;
  }
  let end = MAX_QUESTION_CHARS - 1;
  const code = questions.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    end -= 1;
  }
  return `The Implementer changed nothing and asks: ${questions.slice(0, end)}…`;
}

export async function implementerQuestion(jobs: JobStore, job: Job, cwd: string): Promise<{ code: typeof IMPLEMENTER_QUESTION; message: string } | undefined> {
  if (job.base_commit === null) {
    return undefined;
  }
  const report = await jobs.readIteration(job.workspace, job.ticket, job.iteration).then(({ report: text }) => text, () => undefined);
  const questions = openQuestions(report);
  if (questions === undefined || (await commitPaths(cwd, job.base_commit)).length > 0) {
    return undefined;
  }
  return { code: IMPLEMENTER_QUESTION, message: questionMessage(questions) };
}

// Pass the saved job after the stop so its updated_at identifies the question attempt.
// A missing or unreadable turn reference in the iteration metadata leaves source_result null.
// The logger must not throw.
export async function recordQuestion(jobs: JobStore, job: Job, log: (line: string) => void = (line) => console.error(line)): Promise<void> {
  try {
    const meta = await jobs.readMeta(job.workspace, job.ticket, job.iteration).catch(() => undefined);
    const source = resultRefOf(meta?.implementer_result) ?? null;
    await recordImplementerResult(jobs.dir(job.workspace, job.ticket), questionResult(attemptId(job.updated_at), job.iteration, job.updated_at, source));
  } catch { // Recording failed. Log the gap and keep the stop.
    log(resultGapLine(job, 'implementer'));
  }
}
