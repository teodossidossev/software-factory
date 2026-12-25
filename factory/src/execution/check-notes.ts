// The open notes of the Task check, as a job gets them: the <task_check_notes> block of the findings
// the check of exactly the job's Task text left open, made once at the launch (src/execution/start.ts)
// and stored in the job's directory. The Implementer's first prompt carries the block, and both
// reviewers read the stored copy in every round. It only helps: no error here stops or delays a job.
import { constants } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from '../atomic.js';
import type { Job, JobStore } from '../jobs.js';
import { plural } from '../queue-plan.js';
import { Redactor } from '../redact.js';
import type { Workspace } from '../registry.js';
import { oneLine, SEVERITIES } from '../review.js';
import { factoryTokens } from '../secrets.js';
import { type CheckFinding, CheckStore, currentCheckSha256 } from '../task-check.js';
import { revisionFindings } from '../task-check-codex.js';
import { recordVerdict } from '../task-check-output.js';

// The most characters the note lines of a block take, joined with their line breaks.
export const MAX_CHECK_NOTES_CHARS = 12_000;

// The first line of the block.
export const CHECK_NOTES_INSTRUCTION = "The check of this Task file left these notes open, and the Task file was not changed for them before this job started. Follow a note when it is right for the files you see; a decision of the Task file wins over a note. In the Report's `## Done`, name by its number every note you did not follow, each with one reason.";

// The job's copy of its block, in its directory.
const CHECK_NOTES_COPY = 'check-notes.md';

// A finding as the block's note n, on one line. Every "</task_check_notes" in it, in any case, is
// written "<\/task_check_notes", so a note cannot close the block early.
function noteLine(finding: CheckFinding, n: number): string {
  const expected = finding.expected.trim() === '' ? '' : ` Expected: ${finding.expected}`;
  return oneLine(`[N-${n}, ${finding.severity}] ${finding.where}: ${finding.problem}${expected}`).replace(/<\/(task_check_notes)/giu, '<\\/$1');
}

// The <task_check_notes> block of the findings: the blockers, then the majors, then the nits, each
// group in the order given, numbered on. The first note that does not fit in MAX_CHECK_NOTES_CHARS
// ends the list, and a last line counts it and those after it by severity. '' without findings.
export function checkNotesBlock(findings: readonly CheckFinding[]): string {
  if (findings.length === 0) {
    return '';
  }
  const ordered = SEVERITIES.flatMap((severity) => findings.filter((finding) => finding.severity === severity));
  const lines = ordered.map((finding, index) => noteLine(finding, index + 1));
  let shown = 0;
  while (shown < lines.length && lines.slice(0, shown + 1).join('\n').length <= MAX_CHECK_NOTES_CHARS) {
    shown += 1;
  }
  const left = ordered.slice(shown);
  const counts = SEVERITIES.map((severity) => ({ severity, count: left.filter((finding) => finding.severity === severity).length })).filter(({ count }) => count > 0);
  return [
    '<task_check_notes>',
    CHECK_NOTES_INSTRUCTION,
    ...lines.slice(0, shown),
    ...(left.length === 0 ? [] : [`(${plural(left.length, 'more note')} ${left.length === 1 ? 'is' : 'are'} left out here: ${counts.map(({ severity, count }) => plural(count, severity)).join(', ')}.)`]),
    '</task_check_notes>',
    '',
  ].join('\n');
}

// The block of a job that starts on the Task text task, stored as the job's check-notes.md: the
// findings of the check that counts for exactly this text (the record the run queue goes by),
// redacted as a reviewer's output. '' with nothing stored without such a check, with a failed one
// and with one that found nothing. Never throws: an error is one line on stderr and gives ''.
export async function storeCheckNotes(jobs: JobStore, stateDir: string, workspace: Workspace, job: Job, task: string): Promise<string> {
  try {
    const checks = new CheckStore(stateDir);
    const sha256 = await currentCheckSha256(workspace, job.ticket, task);
    // The store's read of a pipe would wait for a writer, and the launch with it.
    const file = await stat(checks.path(workspace.name, job.ticket, sha256)).catch(() => undefined);
    if (file !== undefined && !file.isFile()) {
      throw new Error("the check's record is not a regular file.");
    }
    const record = await checks.read(workspace.name, job.ticket, sha256);
    if (record === undefined || recordVerdict(record) === 'failed') {
      return '';
    }
    const redactor = new Redactor({ cwd: job.worktree ?? workspace.workCheckout, secrets: await factoryTokens({ stateDir }) });
    const block = checkNotesBlock(redactor.output({ findings: revisionFindings(record) }).findings);
    if (block !== '') {
      await writeFileAtomic(join(jobs.dir(job.workspace, job.ticket), CHECK_NOTES_COPY), Buffer.from(block, 'utf8'));
    }
    return block;
  } catch (error) {
    console.error(`warning: ${job.workspace}/${job.ticket}: the Task check's notes could not be given to the job: ${oneLine(error instanceof Error ? error.message : String(error))}`);
    return '';
  }
}

// The job's block as stored at its launch; '' in a job directory without check-notes.md, or when it
// is not a regular file or cannot be read. Opened without waiting: a pipe's open would wait for a writer.
export async function readCheckNotes(jobDir: string): Promise<string> {
  const handle = await open(join(jobDir, CHECK_NOTES_COPY), constants.O_RDONLY | constants.O_NONBLOCK).catch(() => undefined);
  try {
    return (await handle?.stat())?.isFile() === true ? await handle!.readFile('utf8') : '';
  } catch { // a read that failed: no notes
    return '';
  } finally {
    await handle?.close();
  }
}
