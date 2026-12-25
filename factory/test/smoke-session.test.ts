// The skills checks of `sf smoke` (src/smoke-session.ts): the pure functions over written log lines
// and stored results, then the smoke itself with the fake agents in a home folder that has the skills
// installed: both legs pass when their job uses them, and a leg fails when its review runs without
// the method. The home folders of the other live-smoke tests have no skills, so their runs show that
// a machine without them passes.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { LEGS } from '../src/live-smoke.js';
import { implementerSkillProblem, reviewerSkillProblem } from '../src/smoke-session.js';
import { codexLog, codexScript, type Env, FAKE_SKILLS, fakeLog, reviewLog, script } from './support/harness.js';
import { ALL_PASS, CLEAN_TURNS, cleanScripts, onlyChecksDir, smoke, statuses } from './support/live-smoke.js';

const TICKET = 'SMOKE-1';
const COPIES = { implement: 'implement-1', 'code-review': 'code-review-1' };
// The steps' lists of a job, as the classic template gives them.
const STEPS = { implement: ['implement', 'tdd', 'code-review', 'grilling'], fix: ['implement'], mr_text: ['implement'], claude_review: ['code-review'], codex_gate: ['code-review'] };
const NO_RECORD = 'the job has no record of its skills';
const UNPARSED = 'the job\'s record of its skills does not parse';
const NO_IMPLEMENT = 'the Implementer did not use its skill implement';
const REVIEWERS = [['claude_review', 'the Claude review did not use its skill code-review'], ['codex_gate', 'the Codex gate did not use its skill code-review']] as const;
const METHOD = { path: '/s/skills.d/1-1-a/code-review/SKILL.md', sha256: 'ab'.repeat(32) };

const line = (record: Record<string, unknown>): string => JSON.stringify({ ts: 't', iteration: 0, ...record });
const skills = (event: Record<string, unknown> = {}): string => line({ type: 'skills', versions: COPIES, steps: STEPS, ...event });
const prompt = (text: unknown): string => line({ prompt: text, by: 'factory' });
const log = (...lines: string[]): string => `${lines.join('\n')}\n`;
const USED = prompt('/implement .software-factory/SMOKE-1.md\n\nRules from the Software Factory:\n- Do not commit.');
// The first prompt of a job whose prompts carry its rules.
const USED_WITH_RULES = prompt('/implement .software-factory/SMOKE-1.md\n\n<rules>\n</rules>\n\nRules from the Software Factory:\n- Do not commit.');

test('no skills event, or one that does not parse: every check fails, whatever the prompt and the stored result say', () => {
  const all = (events: string): Array<string | undefined> =>
    [implementerSkillProblem(events, TICKET), ...REVIEWERS.map(([role]) => reviewerSkillProblem(events, role, { review_method: METHOD }))];
  for (const events of ['', log(USED), log('{"type":"skills","versions":{', USED), log(line({ type: 'review_message', message: { type: 'skills' } }), USED)]) {
    assert.deepEqual(all(events), [NO_RECORD, NO_RECORD, NO_RECORD], events);
  }
  for (const event of [
    { steps: undefined }, { steps: null }, { steps: [] }, { steps: { ...STEPS, implement: 'implement' } }, { steps: { ...STEPS, codex_gate: [1] } }, { steps: { ...STEPS, claude_review: null } },
    { steps: undefined, roles: { implementer: ['implement'], claude_review: ['code-review'], codex_gate: ['code-review'] } },
    { versions: undefined }, { versions: null }, { versions: ['implement'] }, { versions: 'implement' },
  ]) {
    assert.deepEqual(all(log(skills(event), USED)), [UNPARSED, UNPARSED, UNPARSED], JSON.stringify(event));
  }
});

test('implement listed and copied: only a first prompt that begins with /implement and the Task file passes', () => {
  const check = (...lines: string[]): string | undefined => implementerSkillProblem(log(skills(), ...lines), TICKET);
  assert.equal(check(USED), undefined);
  assert.equal(check(USED_WITH_RULES), undefined);
  assert.equal(check(USED, prompt('Write the MR text.')), undefined);
  assert.equal(check(prompt('.software-factory/SMOKE-1.md\n\nUse /implement .software-factory/SMOKE-1.md')), NO_IMPLEMENT);
  assert.equal(check(prompt('/implement .software-factory/OTHER-1.md')), NO_IMPLEMENT);
  // No prompt at all; one only in a reviewer's record; one that is no text.
  assert.equal(check(), NO_IMPLEMENT);
  assert.equal(check(line({ type: 'review_message', prompt: '/implement .software-factory/SMOKE-1.md' })), NO_IMPLEMENT);
  assert.equal(check(prompt(null), USED), NO_IMPLEMENT);
  // The first prompt counts, not a later one, and a line that does not parse may have been it.
  assert.equal(check(prompt('.software-factory/SMOKE-1.md'), USED), NO_IMPLEMENT);
  assert.equal(check('{"ts":"t","iteration":0,"prompt":".softw', USED), NO_IMPLEMENT);
});

test('implement listed without a copy, not listed, or no list at the step: any prompt passes, and so does a log without one', () => {
  for (const event of [{ versions: {} }, { versions: { 'code-review': 'code-review-1' } }, { steps: { ...STEPS, implement: ['tdd'] } }, { steps: { ...STEPS, implement: [] } }, { steps: { fix: ['implement'] } }, { steps: {} }]) {
    for (const lines of [[prompt('.software-factory/SMOKE-1.md')], []]) {
      assert.equal(implementerSkillProblem(log(skills(event), ...lines), TICKET), undefined, JSON.stringify(event));
    }
  }
});

for (const [role, problem] of REVIEWERS) {
  test(`${role}: with a copied code-review only a review_method with a path and a digest passes; without the copy, or not listed, none passes`, () => {
    const check = (result: { review_method?: unknown }, event: Record<string, unknown> = {}): string | undefined => reviewerSkillProblem(log(skills(event)), role, result);
    assert.equal(check({ review_method: METHOD }), undefined);
    for (const result of [{ review_method: 'none' }, {}, { review_method: {} }, { review_method: null }, { review_method: { path: METHOD.path } }, { review_method: { sha256: METHOD.sha256 } }, { review_method: { path: 1, sha256: 2 } }]) {
      assert.equal(check(result), problem, JSON.stringify(result));
    }
    assert.equal(check({ review_method: 'none' }, { versions: { implement: 'implement-1' } }), undefined);
    assert.equal(check({ review_method: 'none' }, { steps: { ...STEPS, [role]: [] } }), undefined);
    assert.equal(check({ review_method: 'none' }, { steps: { implement: ['implement'] } }), undefined);
  });
}

// Installs implement and code-review in the test's home folder, as the skills tool does: the smoke's
// children get no SF_SKILLS_DIR, so they read them from there.
async function installSkills(env: Env): Promise<void> {
  const names = Object.keys(COPIES);
  for (const name of names) {
    const dir = join(env.home, '.agents', 'skills', name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: The fake ${name} skill\n---\n\n${FAKE_SKILLS[name]}\n`);
  }
  await writeFile(join(env.home, '.agents', '.skill-lock.json'), JSON.stringify({ version: 3, skills: Object.fromEntries(names.map((name) => [name, { skillFolderHash: `${name}-hash` }])) }));
}

test('a run in a home folder with implement and code-review installed: both legs pass, their sessions used both skills', async () => {
  const ran = await smoke('smoke-skills', [], async (env) => {
    await installSkills(env);
    await cleanScripts(env);
  });
  assert.equal(ran.code, 0, ran.stdout + ran.stderr);
  for (const leg of LEGS) {
    assert.deepEqual(statuses(ran, leg), ALL_PASS, ran.stdout);
  }
  // Per leg: the Implementer's turn then the MR text's; the Task check then the Claude review; the gate.
  const turns = await fakeLog(ran.env);
  const reviews = await reviewLog(ran.env);
  const gates = await codexLog(ran.env);
  assert.deepEqual([turns.length, reviews.length, gates.length], [4, 4, 2]);
  for (const turn of [turns[0]!, turns[2]!]) {
    assert.ok(turn.prompt.startsWith('/implement .software-factory/SMOKE-1.md\n'), turn.prompt);
  }
  for (const review of [reviews[1]!, reviews[3]!, ...gates]) {
    assert.ok(review.prompt.includes(`<review_method>\n${FAKE_SKILLS['code-review']}\n</review_method>`), review.prompt);
  }
  await onlyChecksDir(ran.tmp);
});

test('a copied code-review the review cannot read: the Claude review step of each leg fails naming the skill, its Cleanup runs and the next leg still runs', async () => {
  const ran = await smoke('smoke-skills-unused', [], async (env) => {
    await installSkills(env);
    await cleanScripts(env);
    // A folder without SKILL.md is no installed skill and is never copied, so the file goes from the
    // job's copy, after the start recorded it: the Implementer's turn takes it out of the leg's state,
    // from the worktree <dir>/worktrees/smoke/SMOKE-1. Without a copy there rm fails, and so the turn.
    const turn = { ...CLEAN_TURNS[0]!, run: [['rm', '../../../state/skills/code-review/SKILL.md']] };
    // The gate of each leg never ends, so no job gets past the reviews before its leg's Cleanup: there
    // it would take the next leg's turn as its MR text.
    await script(env, [turn, turn]);
    await codexScript(env, [{ waitFile: 'never' }, { waitFile: 'never' }]);
  });
  assert.equal(ran.code, 1, ran.stdout + ran.stderr);
  for (const leg of LEGS) {
    const rows = ran.legs[leg];
    assert.deepEqual([rows.get('Implementer turn')?.status, rows.get('Claude review')?.status, rows.get('Codex gate')?.status, rows.get('Cleanup')?.status], ['PASS', 'FAIL', 'SKIP', 'PASS'], ran.stdout);
    assert.equal(rows.get('Claude review')!.detail, 'the Claude review did not use its skill code-review');
  }
  assert.equal((await fakeLog(ran.env)).length, LEGS.length, 'one turn per leg: no job got to its MR text');
  await onlyChecksDir(ran.tmp);
});
