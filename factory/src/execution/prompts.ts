// The text the job lifecycle gives the Implementer: the first prompt of a job, the prompt of a fix
// round in a new session, the notes of a changed Task file or its images, and the groups of the
// factory's marked paths; and the job's copy of the workspace's findings checklist block.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from '../atomic.js';
import { targetBranch } from '../continues.js';
import type { FileChange, Job, JobStore } from '../jobs.js';
import { SCOPE_PROBLEM, SENSITIVE_PROBLEM } from '../ledger.js';
import { unmergedPaths } from '../mr.js';
import { mergeConflictPrompt } from '../prompts.js';
import type { ReviewItem } from '../review.js';
import { TASK_DIR } from '../task-file.js';
import type { KeptGroups } from './kept-files.js';

// The paths of the factory's fix items (src/review.ts, unacceptedItems) by kind, each with its
// label: the undeclared sensitive paths, then the paths outside the Task's scope.
export function markedGroups(items: ReviewItem[]): Array<{ label: string; paths: string[] }> {
  return [
    { label: 'undeclared sensitive path(s)', problem: SENSITIVE_PROBLEM },
    { label: "path(s) outside the Task's scope", problem: SCOPE_PROBLEM },
  ].map(({ label, problem }) => ({ label, paths: items.filter((item) => item.problem === problem).map((item) => item.path) }))
    .filter((group) => group.paths.length > 0);
}

// The line of a Resume's prompt when the Task's images changed while the job was paused.
export function imagesChangedNote(names: readonly string[]): string {
  return `The Task's images changed while the job was paused: ${names.join(', ')}.`;
}

// How many kept files each list of the first prompt names.
const MAX_KEPT_NAMED = 50;

function namedPaths(paths: readonly string[]): string {
  const more = paths.length > MAX_KEPT_NAMED ? `, and ${paths.length - MAX_KEPT_NAMED} more` : '';
  return `${paths.slice(0, MAX_KEPT_NAMED).join(', ')}${more}`;
}

// What the Implementer is told of a Task file that changed since it was last given it (on
// Resume, or the next Fix section or sf say after a review round resumed): its diff, or, when none
// could be made, to read it again.
export function changeNote(ticket: string, diff: string | undefined): string {
  const path = `${TASK_DIR}/${ticket}.md`;
  if (diff === undefined) {
    return `The Task file ${path} changed since you were last given it (while the job was paused); the copy in your worktree is the new version. Read it again and act on what changed.`;
  }
  return [`The Task file ${path} changed since you were last given it (while the job was paused); the copy in your worktree is the new version. Act on the change:`, '', '````diff', diff, '````'].join('\n');
}

// The Implementer's command (fix: of a Fix section): /implement of the Task file when its skills (those
// of the turn's step, turnSkills in src/skills.ts) hold implement; else the Task file's path alone.
export function implementCommand(ticket: string, skills: readonly string[], fix?: number): string {
  return `${skills.includes('implement') ? '/implement ' : ''}${TASK_DIR}/${ticket}.md${fix === undefined ? '' : ` Fix ${fix}`}`;
}

// The first line of the <recurring_findings> block.
export const FINDINGS_INSTRUCTION = 'Before you write the Report, go through these checks, fix what applies to this change, and say in `## Checks` which applied.';

// The <recurring_findings> block of a workspace's findings checklist (src/findings-checklist.ts):
// the instruction line, then the file's checks (its "- " lines; the generated comment left out);
// '' when the file holds no check. The Implementer alone is given it, in every prompt that opens a
// session; src/job-stream.ts cuts it.
export function findingsBlock(checklist: string): string {
  const checks = checklist.split(/\r?\n/u).map((line) => line.trimEnd()).filter((line) => line.startsWith('- ') && line.length > 2);
  return checks.length === 0 ? '' : ['<recurring_findings>', FINDINGS_INSTRUCTION, ...checks, '</recurring_findings>', ''].join('\n');
}

// The job's copy of its block, in its directory.
const FINDINGS_COPY = 'findings.md';

// Writes the job's findings.md, once at Start (src/execution/start.ts) when the block is not ''.
export async function writeJobFindings(jobDir: string, block: string): Promise<void> {
  await writeFileAtomic(join(jobDir, FINDINGS_COPY), Buffer.from(block, 'utf8'));
}

// The job's <recurring_findings> block; '' in a job directory without findings.md. The checklist
// only helps, so a findings.md that cannot be read gives '' too and never stops a turn.
export async function readJobFindings(jobDir: string): Promise<string> {
  return readFile(join(jobDir, FINDINGS_COPY), 'utf8').catch(() => '');
}

// The job's blocks of a prompt that opens a session, each without its trailing newline: its
// <recurring_findings> block, then, before the first iteration only, its <task_check_notes> block
// (notes, src/execution/check-notes.ts); each one '' is left out. The job's <rules> block is in no
// message of the Implementer's but is the session's system prompt (src/execution/implementer-adapter.ts): Claude Code
// writes what follows a command's name into the session twice.
export function sessionBlocks(findings: string, notes = ''): string[] {
  return [findings, notes].filter((block) => block !== '').map((block) => block.trimEnd());
}

// The line of a changed file in a fresh fix round's <changed_files>: added A, modified M, deleted D,
// renamed "R <from> -> <path>".
export function changedFileLine(change: Pick<FileChange, 'path' | 'status' | 'from'>): string {
  switch (change.status) {
    case 'added':
      return `A ${change.path}`;
    case 'modified':
      return `M ${change.path}`;
    case 'deleted':
      return `D ${change.path}`;
    case 'renamed':
      return `R ${change.from ?? change.path} -> ${change.path}`;
  }
}

// What a fresh fix round's session is given of the previous iteration: its number, its Report and
// its file list (meta.json's files).
export interface FixPack {
  iteration: number;
  report: string;
  files: Array<Pick<FileChange, 'path' | 'status' | 'from'>>;
}

// The Fix a Task file shows cut or leaves out (src/fix-history.ts), for the Implementer's prompt:
// its exact saved text between <fix_section n="N" chars="C"> and </fix_section>, each on a line of
// its own; C counts the text's UTF-16 code units, so a reader cuts the frame by length.
export function fixSectionBlock(n: number, text: string): string {
  return `<fix_section n="${n}" chars="${text.length}">\n${text}\n</fix_section>`;
}

// The prompt of the merge conflict turn the job is in (src/execution/auto-land-recovery.ts), with the
// files its worktree still has unmerged; undefined in any other turn, and once nothing is unmerged.
export async function mergeConflictTurn(job: Job): Promise<string | undefined> {
  const recovery = job.landing_recovery;
  if (recovery === undefined || recovery.fix_parent_sha !== null || job.worktree === null) {
    return undefined;
  }
  const files = await unmergedPaths(job.worktree);
  return files.length === 0 ? undefined : mergeConflictPrompt({ ticket: job.ticket, targetRef: `origin/${targetBranch(job)}`, targetCommit: recovery.base_sha, files });
}

// What a prompt that opens a new Implementer session gives of the work under way (a Resume, sf say): the
// merge conflict turn's prompt (mergeConflictTurn), else the <fix_section> block of the saved Fix of the
// job's current iteration, applied with the Task file showing it cut or not at all (last_applied_fix);
// undefined when the job has a session to resume, or neither.
export async function pendingFixBlock(jobs: JobStore, job: Job): Promise<string | undefined> {
  const conflict = job.session_id === null ? await mergeConflictTurn(job) : undefined;
  if (conflict !== undefined) {
    return conflict;
  }
  const applied = job.last_applied_fix;
  if (job.session_id !== null || applied === undefined || applied.n !== job.iteration || applied.visibility === 'full') {
    return undefined;
  }
  const fix = await jobs.readFix(job.workspace, job.ticket, { kind: 'iteration', n: applied.n });
  return fix === undefined ? undefined : fixSectionBlock(applied.n, fix);
}

// The prompt of a fix round that resumes the Implementer's session, before a change note and
// factoryPrompt: the fix command, then a blank line and the Fix's block when there is one.
export function resumedFixPrompt(command: string, fixBlock: string): string {
  return fixBlock === '' ? command : `${command}\n\n${fixBlock}`;
}

// The prompt of a fix round that starts a new Implementer session (fix_session fresh), before
// factoryPrompt: the fix command (implementCommand … Fix N) first, then the Fix's <fix_section>
// block (fixSectionBlock) when the Task file shows the Fix cut or not at all, then the job's
// <recurring_findings> block when it has one, as in a first prompt; then <previous_report> with
// the previous iteration's Report, then <changed_files> with its files against the base commit, one
// "<status> <path>" line each and how to read them. No diff text. base: the job's base commit, null
// when it has none.
export function freshFixPrompt(command: string, pack: FixPack, base: string | null, findings = '', fixBlock = ''): string {
  const commit = base ?? 'the commit your branch started from';
  return [
    command,
    ...(fixBlock === '' ? [] : ['', fixBlock]),
    ...sessionBlocks(findings).flatMap((block) => ['', block]),
    '',
    `<previous_report iteration="${pack.iteration}">`,
    pack.report.trimEnd() || '(The previous iteration has no Report.)',
    '</previous_report>',
    '',
    '<changed_files>',
    `This fix round starts a new session. The files your change holds against the base commit ${commit}, as of iteration ${pack.iteration}: for A read the file; for M and D read \`git diff ${commit} -- <path>\`; for R read \`git diff ${commit} -- <from> <path>\`; all in the worktree.`,
    ...(pack.files.length > 0 ? pack.files.map(changedFileLine) : ['(none)']),
    '</changed_files>',
  ].join('\n');
}

// The first prompt of a job: its command (implementCommand), then the job's <recurring_findings> and
// <task_check_notes> (notes) blocks when it has them; after sf restart --keep-files, with the files
// kept from the previous job (kept: every one the restart wrote) and those the base had changed too
// (groups).
export function firstPrompt(ticket: string, kept: string[], skills: readonly string[] = ['implement'], findings = '', groups: KeptGroups = { merged: [], conflicted: [], notCarried: [] }, notes = ''): string {
  const command = [implementCommand(ticket, skills), ...sessionBlocks(findings, notes).flatMap((block) => ['', block])].join('\n');
  const { merged, conflicted, notCarried } = groups;
  const sentences = [
    ...(kept.length > 0 ? [`The files that job had changed or added were copied into this worktree before this turn, uncommitted: ${namedPaths(kept)}. They may predate the current Task file: keep what fits it, change or remove the rest.`] : []),
    ...(merged.length > 0 ? [`The base changed these files too, and both changes were merged: ${namedPaths(merged)}. Check that they fit together.`] : []),
    ...(conflicted.length > 0 ? [`The base and the earlier job changed the same lines of these files: ${namedPaths(conflicted)}. Resolve Git's conflict markers in them first: keep the base's change and fit the earlier job's change to it.`] : []),
    ...(notCarried.length > 0 ? [`These files of the earlier job were not carried over, because the base changed or removed them: ${namedPaths(notCarried)}. Make the change again where the Task still asks for it.`] : []),
  ];
  // The opening is what src/job-stream.ts knows the paragraph by.
  return sentences.length === 0 ? command : [command, '', [`This job restarts an earlier job of ${ticket}.`, ...sentences].join(' ')].join('\n');
}
