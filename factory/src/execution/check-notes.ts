// Freeze the Task check notes at launch so the run has a stable copy.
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

// Only note lines and their separators count toward this limit.
export const MAX_CHECK_NOTES_CHARS = 12_000;

export const CHECK_NOTES_INSTRUCTION = "The check of this Task file left these notes open, and the Task file was not changed for them before this job started. Follow a note when it is right for the files you see; a decision of the Task file wins over a note. In the Report's `## Done`, name by its number every note you did not follow, each with one reason.";

const CHECK_NOTES_COPY = 'check-notes.md';

// Escape closing tags in findings so they cannot end the block early.
function noteLine(finding: CheckFinding, n: number): string {
  const expected = finding.expected.trim() === '' ? '' : ` Expected: ${finding.expected}`;
  return oneLine(`[N-${n}, ${finding.severity}] ${finding.where}: ${finding.problem}${expected}`).replace(/<\/(task_check_notes)/giu, '<\\/$1');
}

// Stop at the first note that does not fit so a shorter note cannot displace an earlier one.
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

// Match the check to the Task text, its attachments and its builds_on chain.
// No usable findings or any lookup or write error yields an empty string and no new copy.
export async function storeCheckNotes(jobs: JobStore, stateDir: string, workspace: Workspace, job: Job, task: string): Promise<string> {
  try {
    const checks = new CheckStore(stateDir);
    const sha256 = await currentCheckSha256(workspace, job.ticket, task);
    // Reading a pipe through CheckStore would block the launch until a writer opens it.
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

// Open without blocking so a pipe at this path cannot hold up the reader.
export async function readCheckNotes(jobDir: string): Promise<string> {
  const handle = await open(join(jobDir, CHECK_NOTES_COPY), constants.O_RDONLY | constants.O_NONBLOCK).catch(() => undefined);
  try {
    return (await handle?.stat())?.isFile() === true ? await handle!.readFile('utf8') : '';
  } catch { // An unreadable copy gives no notes.
    return '';
  } finally {
    await handle?.close();
  }
}
