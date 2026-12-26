// continues names the source branch of an open merge request. base stays its target.
// Preparation rebases onto the continued branch, and delivery pushes there without force.
import { FactoryError } from './errors.js';
import type { Forge } from './forge.js';
import type { Job } from './jobs.js';
import { PROTECTED_BRANCHES, validBranchName } from './mr.js';

// Check Task content without running Git.
function plainBranchName(name: string): boolean {
  return /^[A-Za-z0-9._/-]+$/.test(name) && !/^[-/]/.test(name) && !/(\/|\.|\.lock)$/.test(name) && !name.includes('..') && !name.includes('//');
}

export function validContinues(name: string, base: string): void {
  if (name === base) {
    throw new FactoryError('invalid_content', '"continues" must differ from "base".');
  }
  if (PROTECTED_BRANCHES.includes(name)) {
    throw new FactoryError('invalid_content', `"continues" must not be a protected branch (${name}).`);
  }
  if (!plainBranchName(name)) {
    throw new FactoryError('invalid_content', '"continues" must be a valid branch name.');
  }
}

export function taskContinues(fields: Map<string, string>): string | null {
  return fields.get('continues') ?? null;
}

export function taskStartBranch(fields: Map<string, string> | undefined): string {
  return fields?.get('continues') ?? fields?.get('base') ?? '';
}

export async function startBranch(checkout: string, base: string, continues: string | null): Promise<string> {
  if (continues === null) {
    return base;
  }
  if (!(await validBranchName(checkout, continues))) {
    throw new FactoryError('base_not_found', `The continued branch "${continues}" is not a valid branch name.`);
  }
  return continues;
}

export function targetBranch(job: Pick<Job, 'base' | 'continues'>): string {
  return job.continues ?? job.base;
}

export function pushedBranch(job: Pick<Job, 'branch' | 'continues'>): string {
  return job.continues ?? job.branch;
}

// Check before push so a continuing job delivers to an open merge request in the same project.
export async function checkContinuesOpen(job: Pick<Job, 'ticket' | 'base' | 'continues'>, forge: () => Promise<Pick<Forge, 'findOpen'>>): Promise<void> {
  if (job.continues === null) {
    return;
  }
  if ((await (await forge()).findOpen(job.continues, job.base)).length === 0) {
    throw new FactoryError('continues_no_open_mr', `${job.ticket} continues ${job.continues}, but no merge request from ${job.continues} into ${job.base} is open in this project: nothing was pushed.`);
  }
}
