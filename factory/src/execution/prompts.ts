// Implementer prompts and the job's frozen findings checklist.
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

export function markedGroups(items: ReviewItem[]): Array<{ label: string; paths: string[] }> {
  return [
    { label: 'undeclared sensitive path(s)', problem: SENSITIVE_PROBLEM },
    { label: "path(s) outside the Task's scope", problem: SCOPE_PROBLEM },
  ].map(({ label, problem }) => ({ label, paths: items.filter((item) => item.problem === problem).map((item) => item.path) }))
    .filter((group) => group.paths.length > 0);
}

export function imagesChangedNote(names: readonly string[]): string {
  return `The Task's images changed while the job was paused: ${names.join(', ')}.`;
}

const MAX_KEPT_NAMED = 50;

function namedPaths(paths: readonly string[]): string {
  const more = paths.length > MAX_KEPT_NAMED ? `, and ${paths.length - MAX_KEPT_NAMED} more` : '';
  return `${paths.slice(0, MAX_KEPT_NAMED).join(', ')}${more}`;
}

export function changeNote(ticket: string, diff: string | undefined): string {
  const path = `${TASK_DIR}/${ticket}.md`;
  if (diff === undefined) {
    return `The Task file ${path} changed since you were last given it (while the job was paused); the copy in your worktree is the new version. Read it again and act on what changed.`;
  }
  return [`The Task file ${path} changed since you were last given it (while the job was paused); the copy in your worktree is the new version. Act on the change:`, '', '````diff', diff, '````'].join('\n');
}

export function implementCommand(ticket: string, skills: readonly string[], fix?: number): string {
  return `${skills.includes('implement') ? '/implement ' : ''}${TASK_DIR}/${ticket}.md${fix === undefined ? '' : ` Fix ${fix}`}`;
}

export const FINDINGS_INSTRUCTION = 'Before you write the Report, go through these checks, fix what applies to this change, and say in `## Checks` which applied.';

// job-stream.ts uses these tags to hide the checklist from the job stream.
export function findingsBlock(checklist: string): string {
  const checks = checklist.split(/\r?\n/u).map((line) => line.trimEnd()).filter((line) => line.startsWith('- ') && line.length > 2);
  return checks.length === 0 ? '' : ['<recurring_findings>', FINDINGS_INSTRUCTION, ...checks, '</recurring_findings>', ''].join('\n');
}

const FINDINGS_COPY = 'findings.md';

// Start writes a nonempty checklist once so later sessions use the same checks.
export async function writeJobFindings(jobDir: string, block: string): Promise<void> {
  await writeFileAtomic(join(jobDir, FINDINGS_COPY), Buffer.from(block, 'utf8'));
}

// An unreadable checklist is treated as empty so the turn can proceed.
export async function readJobFindings(jobDir: string): Promise<string> {
  return readFile(join(jobDir, FINDINGS_COPY), 'utf8').catch(() => '');
}

// Keep job rules in the system prompt to avoid duplicating them in the command transcript.
export function sessionBlocks(findings: string, notes = ''): string[] {
  return [findings, notes].filter((block) => block !== '').map((block) => block.trimEnd());
}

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

export interface FixPack {
  iteration: number;
  report: string;
  files: Array<Pick<FileChange, 'path' | 'status' | 'from'>>;
}

// job-stream.ts uses the UTF-16 length so a closing tag in the Fix text cannot end it early.
export function fixSectionBlock(n: number, text: string): string {
  return `<fix_section n="${n}" chars="${text.length}">\n${text}\n</fix_section>`;
}

export async function mergeConflictTurn(job: Job): Promise<string | undefined> {
  const recovery = job.landing_recovery;
  if (recovery === undefined || recovery.fix_parent_sha !== null || job.worktree === null) {
    return undefined;
  }
  const files = await unmergedPaths(job.worktree);
  return files.length === 0 ? undefined : mergeConflictPrompt({ ticket: job.ticket, targetRef: `origin/${targetBranch(job)}`, targetCommit: recovery.base_sha, files });
}

// A new session gets the merge conflict prompt if conflicts remain. Otherwise it gets the
// saved Fix if the Task file shows only part of it or leaves it out.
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

export function resumedFixPrompt(command: string, fixBlock: string): string {
  return fixBlock === '' ? command : `${command}\n\n${fixBlock}`;
}

// Keep <changed_files> after <previous_report> so job-stream.ts can strip the pack.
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

const NO_GROUPS: KeptGroups = { merged: [], conflicted: [], notCarried: [] };

// What the first prompt says of the files that a restart carried over, or did not. Empty without any.
// Include every file the restart wrote in kept, including merges and conflicts.
export function carriedFiles(ticket: string, kept: readonly string[], { merged, conflicted, notCarried }: KeptGroups = NO_GROUPS): string {
  const sentences = [
    ...(kept.length > 0 ? [`The files that job had changed or added were copied into this worktree before this turn, uncommitted: ${namedPaths(kept)}. They may predate the current Task file: keep what fits it, change or remove the rest.`] : []),
    ...(merged.length > 0 ? [`The base changed these files too, and both changes were merged: ${namedPaths(merged)}. Check that they fit together.`] : []),
    ...(conflicted.length > 0 ? [`The base and the earlier job changed the same lines of these files: ${namedPaths(conflicted)}. Resolve Git's conflict markers in them first: keep the base's change and fit the earlier job's change to it.`] : []),
    ...(notCarried.length > 0 ? [`These files of the earlier job were not carried over, because the base changed or removed them: ${namedPaths(notCarried)}. Make the change again where the Task still asks for it.`] : []),
  ];
  // job-stream.ts recognizes the opening sentence.
  return sentences.length === 0 ? '' : [`This job restarts an earlier job of ${ticket}.`, ...sentences].join(' ');
}

export function firstPrompt(ticket: string, kept: string[], skills: readonly string[] = ['implement'], findings = '', groups: KeptGroups = NO_GROUPS, notes = ''): string {
  const carried = carriedFiles(ticket, kept, groups);
  return [implementCommand(ticket, skills), ...sessionBlocks(findings, notes), ...(carried === '' ? [] : [carried])].join('\n\n');
}
