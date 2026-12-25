// The agent roles and the skills each has by default: what a job started before its skills event
// recorded its steps' lists runs with (src/skills.ts's jobSkills). A step's skills are chosen in the
// workflow files (src/workflow.ts). An earlier factory kept the user's choice by role in
// <state dir>/skill-roles.json ({ "version": 1, "roles": { <role>: [<skill name>, ...] } }): nothing
// uses that file now, and sf serve only says so where it holds another choice (rolesWarning). Only names
// of SKILL_NAME's form are read: a skill's name is a folder name of the snapshot, never a path.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

// The roles: the Implementer, the Claude review, the Codex gate, the Task check, and the planner
// (ChatGPT or Claude Code).
export const ROLES = ['implementer', 'claude_review', 'codex_gate', 'task_check', 'planner'] as const;
export type Role = (typeof ROLES)[number];
export type RoleSkills = Record<Role, string[]>;

// Each role's set without a choice: the Implementer has implement, tdd, code-review and grilling,
// both reviewers follow code-review, the Task check has none, the planner grills, then prototypes. The
// classic template holds the same lists.
export const DEFAULT_ROLES: Readonly<Record<Role, readonly string[]>> = {
  implementer: ['implement', 'tdd', 'code-review', 'grilling'], claude_review: ['code-review'], codex_gate: ['code-review'], task_check: [], planner: ['grilling', 'prototype'],
};

// An installed skill's folder name, as the skills tool writes it.
export const SKILL_NAME = /^[a-z0-9][a-z0-9._-]*$/;

// A list from a parsed value: the names of SKILL_NAME's form, once each, in order; undefined when the
// value is not a list (a role then has its default).
export function listOf(value: unknown): string[] | undefined {
  return Array.isArray(value) ? [...new Set(value.filter((name): name is string => typeof name === 'string' && SKILL_NAME.test(name)))] : undefined;
}

// The roles' lists from a parsed file or event (anything): each role's own list, else its default.
export function rolesOf(data: unknown): RoleSkills {
  const roles = (typeof data === 'object' && data !== null ? (data as { roles?: unknown }).roles : undefined) as Record<string, unknown> | undefined;
  const own = (role: Role): unknown => (typeof roles === 'object' && roles !== null && Object.hasOwn(roles, role) ? roles[role] : undefined);
  return Object.fromEntries(ROLES.map((role) => [role, listOf(own(role)) ?? [...DEFAULT_ROLES[role]]])) as RoleSkills;
}

const EARLIER_CHOICE = 'warning: skill-roles.json in the state folder is no longer used, and it holds another choice of skills than the factory\'s own. Skills are chosen in the workflow files; '
  + '"The agents\' skills" in docs/guide/configuration.md says where each role\'s list goes now. Delete the file to end this warning.';

// sf serve's line at its start where skill-roles.json holds another choice than DEFAULT_ROLES, another
// order too; undefined without the file and for one that is not JSON. The file is never changed.
export async function rolesWarning(stateDir: string): Promise<string | undefined> {
  let data: unknown;
  try {
    data = JSON.parse(await readFile(join(stateDir, 'skill-roles.json'), 'utf8'));
  } catch { // no file, or one that cannot be read or is not JSON: it holds no choice to tell of
    return undefined;
  }
  const roles = rolesOf(data);
  return ROLES.every((role) => JSON.stringify(roles[role]) === JSON.stringify(DEFAULT_ROLES[role])) ? undefined : EARLIER_CHOICE;
}
