// The agent roles' default skills (src/skill-roles.ts), which the classic template's lists are, the
// reading of an older skills event's roles, and sf serve's line on an earlier choice by role.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_ROLES, ROLES, rolesOf, rolesWarning } from '../src/skill-roles.js';
import { stepLists } from '../src/skills.js';
import { buildWorkflow } from '../src/workflow.js';

const state = (name: string): Promise<string> => mkdtemp(join(tmpdir(), `sf-skill-roles-${name}-`));
const WARNING = 'warning: skill-roles.json in the state folder is no longer used, and it holds another choice of skills than the factory\'s own. Skills are chosen in the workflow files; '
  + '"The agents\' skills" in docs/guide/configuration.md says where each role\'s list goes now. Delete the file to end this warning.';

test('the classic template holds the default roles\' lists at their places, and none where a role had none', async () => {
  assert.deepEqual(ROLES, ['implementer', 'claude_review', 'codex_gate', 'task_check', 'planner']);
  assert.deepEqual({ ...DEFAULT_ROLES }, { implementer: ['implement', 'tdd', 'code-review', 'grilling'], claude_review: ['code-review'], codex_gate: ['code-review'], task_check: [], planner: ['grilling', 'prototype'] });
  const { workflow } = buildWorkflow('classic', await readFile(fileURLToPath(new URL('../../workflows/classic.yaml', import.meta.url)), 'utf8'));
  const { implementer, claude_review, codex_gate, planner } = DEFAULT_ROLES;
  assert.deepEqual(stepLists(workflow), { implement: implementer, fix: implementer, mr_text: implementer, claude_review, codex_gate });
  const listed = workflow.planning!.stages.filter((stage) => stage.skills !== undefined || stage.claude !== undefined || stage.codex !== undefined);
  assert.deepEqual(listed.map(({ id, skills }) => [id, skills]), [['planner_session', planner]]);
});

test('rolesOf: a role\'s own list, [] for none, its default when missing or not a list; only names of a skill folder\'s form, once each', () => {
  assert.deepEqual(rolesOf({ roles: { implementer: ['tdd', 'tdd', '../x', 'a/b', '..', 'Up', 7, 'gone'], codex_gate: [], task_check: 'grilling', unknown: ['tdd'] } }), {
    implementer: ['tdd', 'gone'], claude_review: ['code-review'], codex_gate: [], task_check: [], planner: ['grilling', 'prototype'],
  });
  assert.deepEqual(rolesOf(undefined), { ...DEFAULT_ROLES });
  assert.deepEqual(rolesOf({ roles: null }), rolesOf(undefined));
});

test('rolesWarning: one line where skill-roles.json holds another choice, another order too; none for the factory\'s own lists, no file, or one that is not JSON; the file stays as it is', async () => {
  const dir = await state('warning');
  const file = join(dir, 'skill-roles.json');
  assert.equal(await rolesWarning(dir), undefined);
  const { implementer } = DEFAULT_ROLES;
  for (const [text, expected] of [
    [JSON.stringify({ version: 1, roles: DEFAULT_ROLES }), undefined],
    // A role that the file leaves out had its default.
    [JSON.stringify({ version: 1, roles: { implementer } }), undefined],
    ['{}', undefined],
    ['{ not json', undefined],
    [JSON.stringify({ version: 1, roles: { implementer: [...implementer].reverse() } }), WARNING],
    [JSON.stringify({ version: 1, roles: { ...DEFAULT_ROLES, claude_review: [] } }), WARNING],
    [JSON.stringify({ version: 1, roles: { task_check: ['tdd'] } }), WARNING],
  ] as const) {
    await writeFile(file, text);
    assert.equal(await rolesWarning(dir), expected, text);
    assert.equal(await readFile(file, 'utf8'), text);
  }
  // A folder in its place cannot be read: no line, and nothing fails.
  const odd = await state('folder');
  await mkdir(join(odd, 'skill-roles.json'));
  assert.equal(await rolesWarning(odd), undefined);
});
