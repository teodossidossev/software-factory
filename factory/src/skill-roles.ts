// Role defaults for job records without skill lists, and the warning for skill-roles.json.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export const ROLES = ['implementer', 'claude_review', 'codex_gate', 'task_check', 'planner'] as const;
export type Role = (typeof ROLES)[number];
export type RoleSkills = Record<Role, string[]>;

export const DEFAULT_ROLES: Readonly<Record<Role, readonly string[]>> = {
  implementer: ['implement', 'tdd', 'code-review', 'grilling'], claude_review: ['code-review'], codex_gate: ['code-review'], task_check: [], planner: ['grilling', 'prototype'],
};

// A skill name is a single folder name under the snapshot. Reject names that are paths.
export const SKILL_NAME = /^[a-z0-9][a-z0-9._-]*$/;

// Undefined lets a role use its default list. An empty array selects no skills.
export function listOf(value: unknown): string[] | undefined {
  return Array.isArray(value) ? [...new Set(value.filter((name): name is string => typeof name === 'string' && SKILL_NAME.test(name)))] : undefined;
}

export function rolesOf(data: unknown): RoleSkills {
  const roles = (typeof data === 'object' && data !== null ? (data as { roles?: unknown }).roles : undefined) as Record<string, unknown> | undefined;
  const own = (role: Role): unknown => (typeof roles === 'object' && roles !== null && Object.hasOwn(roles, role) ? roles[role] : undefined);
  return Object.fromEntries(ROLES.map((role) => [role, listOf(own(role)) ?? [...DEFAULT_ROLES[role]]])) as RoleSkills;
}

const EARLIER_CHOICE = 'warning: skill-roles.json in the state folder is no longer used, and it holds another choice of skills than the factory\'s own. Skills are chosen in the workflow files; '
  + '"The agents\' skills" in docs/guide/configuration.md says where each role\'s list goes now. Delete the file to end this warning.';

// Warn if the parsed role lists differ from their defaults, including list order.
export async function rolesWarning(stateDir: string): Promise<string | undefined> {
  let data: unknown;
  try {
    data = JSON.parse(await readFile(join(stateDir, 'skill-roles.json'), 'utf8'));
  } catch { // An absent, unreadable or invalid JSON file produces no warning.
    return undefined;
  }
  const roles = rolesOf(data);
  return ROLES.every((role) => JSON.stringify(roles[role]) === JSON.stringify(DEFAULT_ROLES[role])) ? undefined : EARLIER_CHOICE;
}
