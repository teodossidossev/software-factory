// End-to-end tests of the workspace's rule checks on each iteration with the real sf
// serve, checks.json in the test's config directory, the fake Claude (the Implementer and the Claude
// review) and the fake Codex: the Report's ## Rule checks and meta.json's rule_checks, a clean round
// that becomes a Fix quoting the rule and the entry closed after it (RD-1), a workspace without an
// entry as before (RD-2), the problems of checks.json named once per job (RD-3), a contest the rule
// finds again (RD-4, RD-7), the norm and agreed_files (RD-5), a delta round (RD-6), and two rules on
// one file (RD-8). Then, without sf serve: an open rule entry the round keeps when the check cannot
// show its finding gone, and the files a cut Patch leaves unchecked.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { type FileChange, JobStore } from '../src/jobs.js';
import { type LedgerEntry, ruleKept } from '../src/ledger.js';
import { mrNotes } from '../src/mr-notes.js';
import { type RoundInput, roundOutcome } from '../src/round.js';
import { BUILTIN_MESSAGES, checkIteration, checksFile, type RuleChecks } from '../src/rule-checks.js';
import { normsFile } from '../src/norms.js';
import { writeTask } from '../src/task-file.js';
import { call, codexLog, codexScript, type Env, fakeCodex, newEnv, newRepo, reviewLog, reviewScript, runCli, script, serve, stop, turnsStarted, waitFor, wholeFlow } from './support/harness.js';

wholeFlow();

const CLEAN = { verdict: 'clean', summary: 'Looks right.', items: [], accepted_sensitive: [] };
const FIX = { verdict: 'fix', summary: 'One thing.', items: [{ path: 'README.md', problem: 'It greets the world.', expected: 'It greets the reader.', severity: 'major' }], accepted_sensitive: [] };
const TODO_MESSAGE = 'No TODO in code (AGENTS.md, Comments).';
const TODO_RULE = { id: 'no-todo', message: TODO_MESSAGE, added_line: 'TODO' };
const MD_RULE = { id: 'md-scope', builtin: 'markdown_outside_scope' };
const ASK = ' Change it so the rule holds, or contest a finding the rule should not cover (the user settles it).';
// D-8's bullet in the Handbook's review rules, its first line.
const BULLET = "- The Report's `## Rule checks` lists what the workspace's rule checks found: facts the factory";
const GONE = "The workspace's rule checks no longer find it.";

function mrText(ticket: string): string {
  return [
    `feat(${ticket}): Change the code`, '',
    '## What', 'x', '## Why', 'The ticket asks for it.', '## How', 'x', '## Why the change', 'x', '## Special things to note', '- None.',
    '## Change outline', 'x', '## Testing', 'x', '## Screenshots', 'N/A', '## Checklist', '- [x] Branch name', '',
  ].join('\n');
}
const mrTurn = (ticket: string): Record<string, unknown> => ({ write: { [`.software-factory/${ticket}.mr.md`]: mrText(ticket) }, text: 'prepared' });

async function putChecks(env: Env, checks: unknown): Promise<void> {
  await writeFile(checksFile(env.config), typeof checks === 'string' ? checks : JSON.stringify(checks));
}

// A Task of workspace app, with more front matter lines when given.
async function putTask(env: Env, repo: string, ticket: string, extra = ''): Promise<void> {
  const text = `---\nticket: ${ticket}\ntitle: Change the code\nbase: main\n${extra}---\n\n# ${ticket}: Change the code\n\nChange the code.\n`;
  await writeTask({ name: 'app', readCheckout: repo, workCheckout: repo }, ticket, text, new JobStore(env.state));
}

async function setup(name: string, ticket: string, checks: unknown, extra: Record<string, string> = {}): Promise<{ env: Env; repo: string; jobs: JobStore }> {
  const env = await newEnv(name, { SF_REVIEW: 'on', ...extra });
  const repo = await newRepo(env, `${name}-repo`, false);
  await putTask(env, repo, ticket);
  if (checks !== undefined) {
    await putChecks(env, checks);
  }
  return { env, repo, jobs: new JobStore(env.state) };
}

const report = async (jobs: JobStore, ticket: string, iteration: number): Promise<string> => (await jobs.readIteration('app', ticket, iteration)).report;
// The Report's ## Rule checks section, or undefined.
async function section(jobs: JobStore, ticket: string, iteration: number): Promise<string | undefined> {
  const text = await report(jobs, ticket, iteration);
  const start = text.indexOf('\n## Rule checks\n');
  if (start < 0) {
    return undefined;
  }
  const end = text.indexOf('\n## ', start + 1);
  return text.slice(start + 1, end < 0 ? undefined : end).trimEnd();
}
const taskText = (repo: string, ticket: string): Promise<string> => readFile(join(repo, '.software-factory', `${ticket}.md`), 'utf8');
const ledgerRows = async (jobs: JobStore, ticket: string): Promise<string[][]> => (await jobs.readLedger('app', ticket)).map((entry) => [entry.id, entry.path, entry.problem, entry.status, entry.response]);

async function rd1(name: string, ticket: string, answer: string, response: (note: string) => string): Promise<void> {
  const { env, repo, jobs } = await setup(name, ticket, { version: 1, workspaces: { app: [TODO_RULE, MD_RULE] } }, { SF_GATE: 'codex', SF_GATE_LEVEL: 'full', SF_CODEX: fakeCodex });
  await script(env, [
    { write: { 'a.ts': 'export const a = 1; // TODO\n', 'notes.md': 'notes\n' }, text: 'Report of iteration 1' },
    { write: { 'a.ts': 'export const a = 1;\n' }, run: [['rm', 'notes.md']], text: answer },
    mrTurn(ticket),
  ]);
  await reviewScript(env, [{ output: CLEAN }, { output: CLEAN }]);
  await codexScript(env, [{ output: CLEAN }, { output: CLEAN }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket });
    await waitFor(served, ticket, 'ready_for_human_review', 2);
    // Iteration 1: the findings in the Report after ## Changed files, and in meta.json.
    const first = await report(jobs, ticket, 1);
    assert.ok(first.indexOf('## Changed files') < first.indexOf('## Rule checks'), first);
    assert.equal(await section(jobs, ticket, 1), ['## Rule checks', '', `- \`a.ts\` lines 1: no-todo: ${TODO_MESSAGE}`, `- \`notes.md\`: md-scope: ${BUILTIN_MESSAGES.markdown_outside_scope}`].join('\n'));
    assert.deepEqual((await jobs.readMeta('app', ticket, 1)).rule_checks, {
      findings: [
        { rule: 'no-todo', message: TODO_MESSAGE, path: 'a.ts', lines: [1], matches: 1 },
        { rule: 'md-scope', message: BUILTIN_MESSAGES.markdown_outside_scope, path: 'notes.md', lines: [] },
      ],
      more: 0, unchecked: 0, problems: [],
    });
    // Both reviewers were clean: the round became Fix 1, each item quoting the rule.
    const task = await taskText(repo, ticket);
    assert.ok(task.includes(`[R1, major] \`a.ts\`: Breaks the workspace's rule no-todo. Expected: ${TODO_MESSAGE} Lines 1.${ASK} (raised by Claude and Codex)`), task);
    assert.ok(task.includes(`[R2, major] \`notes.md\`: Breaks the workspace's rule md-scope. Expected: ${BUILTIN_MESSAGES.markdown_outside_scope}${ASK} (raised by Claude and Codex)`), task);
    // Both review prompts hold D-8's bullet and the Report's section.
    for (const prompt of [(await reviewLog(env))[0]!.prompt, (await codexLog(env))[0]!.prompt]) {
      assert.ok(prompt.includes(BULLET), prompt);
      assert.ok(prompt.includes(`## Rule checks\n\n- \`a.ts\` lines 1: no-todo: ${TODO_MESSAGE}`), prompt);
    }
    // Iteration 2: no finding; the entries closed.
    assert.equal(await section(jobs, ticket, 2), '## Rule checks\n\nNo finding.');
    assert.deepEqual((await jobs.readMeta('app', ticket, 2)).rule_checks, { findings: [], more: 0, unchecked: 0, problems: [] });
    assert.deepEqual(await ledgerRows(jobs, ticket), [
      ['R1', 'a.ts', "Breaks the workspace's rule no-todo.", 'fixed', response('Removed the TODO.')],
      ['R2', 'notes.md', "Breaks the workspace's rule md-scope.", 'fixed', response('Removed the notes.')],
    ]);
  } finally {
    await stop(served);
  }
}

test('RD-1: a rule\'s finding is in the Report and meta.json, and the clean round becomes a Fix quoting the rule; the next iteration without it reaches ready, the entry closed (answered fixed)', async () => {
  await rd1('rules-fixed', 'RC-1', '## Fix 1 items\n| R1 | fixed | Removed the TODO. |\n| R2 | fixed | Removed the notes. |', (note) => note);
});

test('RD-1: a rule\'s finding is in the Report and meta.json, and the clean round becomes a Fix quoting the rule; the next iteration without it reaches ready, the entry closed (left unanswered)', async () => {
  await rd1('rules-unanswered', 'RC-2', 'Report of iteration 2', () => GONE);
});

test('RD-2: a workspace without an entry: no section, no rule_checks, ready as today', async () => {
  // Another workspace's rules and problems are not app's.
  const { env, jobs } = await setup('rules-none', 'RC-3', { version: 1, workspaces: { web: [TODO_RULE, { id: 'Bad' }], other: [] } });
  await script(env, [{ write: { 'a.ts': 'export const a = 1; // TODO\n' }, text: 'Report of iteration 1' }, mrTurn('RC-3')]);
  await reviewScript(env, [{ output: CLEAN }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'RC-3' });
    await waitFor(served, 'RC-3', 'ready_for_human_review', 1);
    assert.ok(!(await report(jobs, 'RC-3', 1)).includes('## Rule checks'));
    assert.equal('rule_checks' in (await jobs.readMeta('app', 'RC-3', 1)), false);
    assert.deepEqual(await jobs.readLedger('app', 'RC-3'), []);
  } finally {
    await stop(served);
  }
});

test('RD-3: a rule that cannot be parsed is named in the Report of iteration 1, not of iteration 2; the other rules apply', async () => {
  const { env, jobs } = await setup('rules-bad-rule', 'RC-4', { version: 1, workspaces: { app: [TODO_RULE, { id: 'bad', message: 'Never.', max_files: 0 }] } });
  await script(env, [
    { write: { 'a.ts': 'export const a = 1; // TODO\n' }, text: 'Report of iteration 1' },
    { write: { 'a.ts': 'export const a = 1;\n' }, text: '| R1 | fixed | Removed. |' },
    mrTurn('RC-4'),
  ]);
  await reviewScript(env, [{ output: CLEAN }, { output: CLEAN }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'RC-4' });
    await waitFor(served, 'RC-4', 'ready_for_human_review', 2);
    const problem = 'workspaces.app[1]: max_files: not an integer from 1 to 100000 (got 0); skipped';
    assert.equal(await section(jobs, 'RC-4', 1), [
      '## Rule checks', '', `- \`a.ts\` lines 1: no-todo: ${TODO_MESSAGE}`,
      'Problems of checks.json (each is named once per job; a rule that cannot be parsed is skipped, the others apply):', `- ${problem}`,
    ].join('\n'));
    assert.equal(await section(jobs, 'RC-4', 2), '## Rule checks\n\nNo finding.');
    // The record holds the problem in both iterations: named or not.
    assert.deepEqual((await jobs.readMeta('app', 'RC-4', 2)).rule_checks?.problems, [problem]);
  } finally {
    await stop(served);
  }
});

test('RD-3: a checks.json that is not JSON is named once: a section without "No finding." in iteration 1, none in iteration 2', async () => {
  const { env, jobs } = await setup('rules-not-json', 'RC-5', '{ not json');
  await script(env, [
    { write: { 'a.ts': 'export const a = 1; // TODO\n' }, text: 'Report of iteration 1' },
    { write: { 'README.md': 'hello reader\n' }, text: '| R1 | fixed | Greets the reader. |' },
    mrTurn('RC-5'),
  ]);
  await reviewScript(env, [{ output: FIX }, { output: CLEAN }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'RC-5' });
    await waitFor(served, 'RC-5', 'ready_for_human_review', 2);
    const first = (await section(jobs, 'RC-5', 1))!;
    assert.match(first, /^## Rule checks\n\nProblems of checks\.json \(each is named once per job; [^\n]*\):\n- checks\.json is not JSON: [^\n]*; no rules$/);
    assert.equal(await section(jobs, 'RC-5', 2), undefined);
    const meta = await jobs.readMeta('app', 'RC-5', 2);
    assert.deepEqual([meta.rule_checks?.findings, meta.rule_checks?.problems.length], [[], 1]);
    // The reviewers' own item only: the problem is no fix item.
    assert.deepEqual((await jobs.readLedger('app', 'RC-5')).map((entry) => entry.path), ['README.md']);
  } finally {
    await stop(served);
  }
});

test('RD-3: a changed checks.json that keeps one old problem and adds a new one names only the new one', async () => {
  const { env, jobs } = await setup('rules-changed', 'RC-6', { version: 2, workspaces: { app: [TODO_RULE] } });
  await script(env, [
    { write: { 'a.ts': 'export const a = 1;\n' }, text: 'Report of iteration 1' },
    // Iteration 2 waits until the test has changed checks.json.
    { write: { 'README.md': 'hello reader\n' }, text: '| R1 | fixed | Greets the reader. |', waitFile: 'go' },
    mrTurn('RC-6'),
  ]);
  await reviewScript(env, [{ output: FIX }, { output: CLEAN }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'RC-6' });
    await turnsStarted(env, 2);
    await putChecks(env, { version: 2, extra: true, workspaces: { app: [TODO_RULE] } });
    await writeFile(join(env.home, 'go'), '');
    await waitFor(served, 'RC-6', 'ready_for_human_review', 2);
    const old = 'version: not 1 (got 2); the file is read as version 1';
    const added = 'extra: unknown key, ignored';
    const named = (problems: string[]): string => `Problems of checks.json (each is named once per job; a rule that cannot be parsed is skipped, the others apply):\n${problems.map((problem) => `- ${problem}`).join('\n')}`;
    assert.equal(await section(jobs, 'RC-6', 1), `## Rule checks\n\nNo finding.\n${named([old])}`);
    assert.equal(await section(jobs, 'RC-6', 2), `## Rule checks\n\nNo finding.\n${named([added])}`);
    assert.deepEqual((await jobs.readMeta('app', 'RC-6', 2)).rule_checks?.problems, [old, added]);
  } finally {
    await stop(served);
  }
});

// A contested rule finding the rule finds again: the review_disputed stop of RD-4 and RD-7.
async function disputed(name: string, ticket: string, after: unknown[]): Promise<{ env: Env; repo: string; jobs: JobStore; served: Awaited<ReturnType<typeof serve>> }> {
  const { env, repo, jobs } = await setup(name, ticket, { version: 1, workspaces: { app: [TODO_RULE] } });
  await script(env, [
    { write: { 'a.ts': 'export const a = 1; // TODO\n' }, text: 'Report of iteration 1' },
    { text: '| R1 | contested | The TODO is the Task\'s own marker at a.ts:1 |' },
    ...after,
  ]);
  await reviewScript(env, [{ output: CLEAN }, { output: CLEAN }]);
  const served = await serve(env);
  await call(served, 'start', { workspace: 'app', ticket });
  const stopped = await waitFor(served, ticket, 'needs_human', 2);
  assert.equal(stopped.error.code, 'review_disputed');
  assert.match(stopped.error.message, /The Implementer contests it: The TODO is the Task's own marker at a\.ts:1 Evidence: a\.ts:1\./);
  assert.match(stopped.error.message, /Claude reopens it: The workspace's rule checks still find it on a\.ts\./);
  return { env, repo, jobs, served };
}

test('RD-4: a contested rule finding the rule finds again stops on review_disputed; Accept risk of it, the only finding, goes on to ready with no new review', async () => {
  const { env, jobs, served } = await disputed('rules-dispute', 'RC-7', [mrTurn('RC-7')]);
  try {
    const settled = await runCli(env, ['settle', 'app', 'RC-7', 'R1', 'accept', 'The', 'marker', 'stays.']);
    assert.equal(settled.code, 0, settled.stderr);
    await waitFor(served, 'RC-7', 'ready_for_human_review', 2);
    // No review runs again: the last round's checks, which found a.ts, stay as they were.
    assert.equal((await reviewLog(env)).length, 2);
    assert.deepEqual((await ledgerRows(jobs, 'RC-7')).map((row) => row.slice(0, 4)), [['R1', 'a.ts', "Breaks the workspace's rule no-todo.", 'accepted_risk']]);
    assert.equal((await jobs.readMeta('app', 'RC-7', 2)).rule_checks?.findings.length, 1);
  } finally {
    await stop(served);
  }
});

test('RD-7: sf accept over review_disputed with a standing rule finding prepares the MR; the disputed rule entry is listed as unapplied and settled as an accepted risk', async () => {
  const { env, jobs, served } = await disputed('rules-accept', 'RC-8', [mrTurn('RC-8')]);
  try {
    const accepted = await runCli(env, ['accept', 'app', 'RC-8']);
    assert.equal(accepted.code, 0, accepted.stderr);
    await waitFor(served, 'RC-8', 'ready_for_human_review', 2);
    const override = await jobs.readGateOverride('app', 'RC-8', 2);
    assert.equal(override?.code, 'review_disputed');
    assert.deepEqual(Array.isArray(override?.unapplied) && override.unapplied.map((item) => [item.id, item.path, item.problem]), [['R1', 'a.ts', "Breaks the workspace's rule no-todo."]]);
    const notes = await mrNotes(jobs, (await jobs.read('app', 'RC-8'))!);
    assert.ok(notes.includes("R1 [major, accepted risk] `a.ts`: Breaks the workspace's rule no-todo. — Accepted over review_disputed in iteration 2."), notes);
  } finally {
    await stop(served);
  }
});

test('RD-5: changed_files_over_norm: an item at . over the norm; none with agreed_files at or above the count', async () => {
  const { env, repo, jobs } = await setup('rules-norm', 'RC-9', { version: 1, workspaces: { app: [{ id: 'size', builtin: 'changed_files_over_norm' }] } });
  await writeFile(normsFile(env.config), JSON.stringify({ version: 1, slice: { change_max_files: 2 } }));
  await putTask(env, repo, 'RC-10', 'agreed_files: 3\n');
  const three = { 'a.txt': 'a\n', 'b.txt': 'b\n', 'c.txt': 'c\n' };
  await script(env, [
    { write: three, text: 'Report of iteration 1' },
    { run: [['rm', 'c.txt']], text: '| R1 | fixed | Two files now. |' },
    mrTurn('RC-9'),
    { write: three, text: 'Report of iteration 1' },
    mrTurn('RC-10'),
  ]);
  await reviewScript(env, [{ output: CLEAN }, { output: CLEAN }, { output: CLEAN }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'RC-9' });
    await waitFor(served, 'RC-9', 'ready_for_human_review', 2);
    assert.equal(await section(jobs, 'RC-9', 1), `## Rule checks\n\n- \`.\` 3 changed files, more than 2: size: ${BUILTIN_MESSAGES.changed_files_over_norm}`);
    assert.ok((await taskText(repo, 'RC-9')).includes(`[R1, major] \`.\`: Breaks the workspace's rule size. Expected: ${BUILTIN_MESSAGES.changed_files_over_norm} 3 changed files, more than 2.${ASK}`));
    assert.deepEqual((await ledgerRows(jobs, 'RC-9')).map((row) => row.slice(0, 4)), [['R1', '.', "Breaks the workspace's rule size.", 'fixed']]);

    await call(served, 'start', { workspace: 'app', ticket: 'RC-10' });
    await waitFor(served, 'RC-10', 'ready_for_human_review', 1);
    assert.equal(await section(jobs, 'RC-10', 1), '## Rule checks\n\nNo finding.');
    assert.deepEqual(await jobs.readLedger('app', 'RC-10'), []);
  } finally {
    await stop(served);
  }
});

test('RD-6: in a delta round a finding on a path outside the delta gives no item; one at . does', async () => {
  const { env, repo, jobs } = await setup('rules-delta', 'RC-11', { version: 1, workspaces: { app: [{ id: 'never', message: 'Never.', added_line: 'NEVER' }] } });
  await script(env, [
    { write: { 'a.ts': 'export const a = 1; // TODO\n' }, text: 'Report of iteration 1' },
    mrTurn('RC-11'),
    { write: { 'b.ts': 'export const b = 2;\n' }, text: 'Report of iteration 2' },
    { write: { 'a.ts': 'export const a = 1;\n' }, run: [['rm', 'b.ts']], text: '| R1 | fixed | One file again. |' },
    mrTurn('RC-11'),
  ]);
  await reviewScript(env, [{ output: CLEAN }, { output: CLEAN }, { output: CLEAN }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'RC-11' });
    await waitFor(served, 'RC-11', 'ready_for_human_review', 1);
    assert.equal(await section(jobs, 'RC-11', 1), '## Rule checks\n\nNo finding.');
    // New rules after the clean round: the TODO of a.ts (outside the next delta), and at most one file.
    await putChecks(env, { version: 1, workspaces: { app: [TODO_RULE, { id: 'one-file', message: 'One file at most.', max_files: 1 }] } });
    const said = await runCli(env, ['say', 'app', 'RC-11', 'Add', 'b.']);
    assert.equal(said.code, 0, said.stdout + said.stderr);
    await waitFor(served, 'RC-11', 'ready_for_human_review', 3);
    assert.deepEqual((await jobs.readMeta('app', 'RC-11', 2)).delta?.from, 1);
    assert.equal(await section(jobs, 'RC-11', 2), [
      '## Rule checks', '', `- \`a.ts\` lines 1: no-todo: ${TODO_MESSAGE}`, '- `.` 2 changed files, more than 1: one-file: One file at most.',
    ].join('\n'));
    // The Fix of the delta round has the item at . only.
    const task = await taskText(repo, 'RC-11');
    assert.ok(task.includes("[R1, major] `.`: Breaks the workspace's rule one-file."), task);
    assert.ok(!task.includes('rule no-todo'), task);
    assert.deepEqual((await ledgerRows(jobs, 'RC-11')).map((row) => row.slice(0, 4)), [['R1', '.', "Breaks the workspace's rule one-file.", 'fixed']]);
  } finally {
    await stop(served);
  }
});

test('RD-8: two rules on one file are two entries: an Accept risk of one leaves the other raised', async () => {
  const fixme = { id: 'no-fixme', message: 'No FIXME.', added_line: 'FIXME' };
  const { env, repo, jobs } = await setup('rules-two', 'RC-12', { version: 1, workspaces: { app: [TODO_RULE, fixme] } });
  await script(env, [
    { write: { 'a.ts': 'export const a = 1; // TODO FIXME\n' }, text: 'Report of iteration 1' },
    // R1 contested with evidence, R2 left unanswered.
    { text: '| R1 | contested | The TODO is the Task\'s own marker at a.ts:1 |' },
    { write: { 'a.ts': 'export const a = 1; // TODO\n' }, text: '| R2 | fixed | Removed the FIXME. |' },
    mrTurn('RC-12'),
  ]);
  await reviewScript(env, [{ output: CLEAN }, { output: CLEAN }, { output: CLEAN }, { output: CLEAN }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'RC-12' });
    assert.equal((await waitFor(served, 'RC-12', 'needs_human', 2)).error.code, 'review_disputed');
    assert.deepEqual((await ledgerRows(jobs, 'RC-12')).map((row) => row.slice(0, 4)), [
      ['R1', 'a.ts', "Breaks the workspace's rule no-todo.", 'contested'], ['R2', 'a.ts', "Breaks the workspace's rule no-fixme.", 'open'],
    ]);
    const settled = await runCli(env, ['settle', 'app', 'RC-12', 'R1', 'accept']);
    assert.equal(settled.code, 0, settled.stderr);
    await waitFor(served, 'RC-12', 'ready_for_human_review', 3);
    // The review ran again: Fix 2 carries R2 only.
    const fix2 = (await taskText(repo, 'RC-12')).split('## Fix 2')[1]!;
    assert.ok(fix2.includes("[R2, major] `a.ts`: Breaks the workspace's rule no-fixme.") && !fix2.includes('R1'), fix2);
    assert.deepEqual((await ledgerRows(jobs, 'RC-12')).map((row) => row.slice(0, 4)), [
      ['R1', 'a.ts', "Breaks the workspace's rule no-todo.", 'accepted_risk'], ['R2', 'a.ts', "Breaks the workspace's rule no-fixme.", 'fixed'],
    ]);
  } finally {
    await stop(served);
  }
});

// A clean round over an open (unanswered) rule entry of a.ts, the reviewers' places as the round
// has them; ruleChecks is the iteration's record.
function cleanRound(place: RoundInput['place'], ruleChecks: RuleChecks | undefined): RoundInput {
  const clean = { verdict: 'clean' as const, summary: 'Fine.', items: [], accepted_sensitive: [] };
  const open: LedgerEntry = {
    id: 'R1', iteration: 1, reviewer: 'claude', severity: 'major', path: 'a.ts', problem: "Breaks the workspace's rule no-todo.", expected: 'x', status: 'open',
    response: '', evidence: '', reopened: 0, asked: 1, caused_by: '', dispute: null, settled: null,
  };
  return {
    place, ledger: [open], iteration: 2, ruleChecks,
    claude: place === 'only' ? undefined : { record: { reviewer: 'claude', ...clean, cost_usd: 0, started_at: 'x', ended_at: 'x' }, extra: [] },
    gate: place === 'only' || place === 'joint' ? { record: { reviewer: 'codex', ...clean, tokens: { input: 1, cached_input: 0, output: 1 }, started_at: 'x', ended_at: 'x' }, extra: [] } : undefined,
    gateFixes: 0, gateStalled: 0, least: undefined, gateTokens: 0, maxRounds: 2, maxTokens: 1000, lines: undefined,
  };
}

test('an open rule entry is closed only when the iteration\'s check shows its finding gone: no record, a problem of checks.json, findings past the limit, a cut Patch or a finding outside a delta round keep it open', () => {
  const none = { findings: [], more: 0, unchecked: 0, problems: [] };
  const still = { ...none, findings: [{ rule: 'no-todo', message: 'x', path: 'a.ts', lines: [1], matches: 1 }] };
  for (const place of ['joint', 'off', 'only'] as const) {
    const after = (checks: RuleChecks | undefined): string[] => {
      const outcome = roundOutcome(cleanRound(place, checks));
      assert.equal(outcome.kind, 'clean', place);
      const [entry] = (outcome as { ledger: LedgerEntry[] }).ledger;
      return [entry!.status, entry!.response];
    };
    // Not checked (the Task file or meta.json could not be read), or not wholly: the entry stays open, and the round is clean.
    assert.deepEqual(after(undefined), ['open', ''], place);
    assert.deepEqual(after({ ...none, more: 3 }), ['open', ''], place);
    assert.deepEqual(after({ ...none, unchecked: 1 }), ['open', ''], place);
    // A problem of checks.json (not JSON, a rule that cannot be parsed): the entry's rule may not have run.
    assert.deepEqual(after({ ...none, problems: ['checks.json is not JSON: x; no rules'] }), ['open', ''], place);
    // Checked, the finding still there (a delta round raised no item for it): open.
    assert.deepEqual(after(still), ['open', ''], place);
    // Checked wholly, the finding gone: closed with D-5's response.
    assert.deepEqual(after(none), ['fixed', GONE], place);
  }
  assert.deepEqual([...ruleKept(still, cleanRound('off', still).ledger)], ["Breaks the workspace's rule no-todo.\na.ts"]);
});

test('a cut Patch: the files after the cut and the file cut inside are counted unchecked from the whole change\'s added lines; counts that cannot be read count every file not deleted without added lines in the cut Patch, and the one it ends in', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sf-rule-cut-'));
  try {
    await mkdir(join(dir, '.software-factory'));
    await writeFile(join(dir, '.software-factory', 'RC-20.md'), '---\nticket: RC-20\ntitle: Change the code\nbase: main\n---\n\n# RC-20: Change the code\n\nChange the code.\n');
    await writeFile(checksFile(dir), JSON.stringify({ version: 1, workspaces: { app: [TODO_RULE] } }));
    const header = (path: string): string => `diff --git a/${path} b/${path}\nindex 1111111..2222222 100644\n--- a/${path}\n+++ b/${path}\n`;
    // a.ts whole; b.ts cut after its first added line (3 in the change); c.ts (2 added lines) and d.ts (a mode change) after the cut.
    const patch = Buffer.from(`${header('a.ts')}@@ -1 +1 @@\n-x\n+// TODO a\n${header('b.ts')}@@ -1,3 +1,3 @@\n+// TODO b\n`);
    const change = (path: string, additions: number, status: FileChange['status'] = 'modified'): FileChange => ({ path, status, sensitive: 'no', scope: 'none', additions, deletions: 0 });
    const files = [change('a.ts', 1), change('b.ts', 1), change('c.ts', 0), change('d.ts', 0), change('e.ts', 0, 'deleted')];
    const asked: string[][] = [];
    const whole = { 'a.ts': 1, 'b.ts': 3, 'c.ts': 2, 'd.ts': 0 } as Record<string, number>;
    const base = { workspace: { name: 'app', readCheckout: dir, workCheckout: dir }, ticket: 'RC-20', configDir: dir, files, patch, previous: undefined };
    const counted = await checkIteration({ ...base, truncated: true, counts: async (paths) => (asked.push(paths), paths.map((path) => ({ path, added: whole[path] ?? 0 }))) });
    assert.deepEqual(asked, [['a.ts', 'b.ts', 'c.ts', 'd.ts']]);
    assert.equal(counted.checks?.unchecked, 2);
    assert.deepEqual(counted.checks?.findings.map((finding) => finding.path), ['a.ts', 'b.ts']);
    assert.ok(counted.section?.endsWith('\n2 files with added lines were not checked: the Patch was cut.'), counted.section);
    // Counts that cannot be read: c.ts and d.ts (no added line in the cut Patch) and b.ts (the Patch ends in it) are counted.
    const failed = await checkIteration({ ...base, truncated: true, counts: () => Promise.reject(new Error('git diff failed')) });
    assert.equal(failed.checks?.unchecked, 3);
    // A whole Patch reads no counts.
    const wholePatch = await checkIteration({ ...base, truncated: false, counts: () => assert.fail('counts read for a whole Patch') });
    assert.equal(wholePatch.checks?.unchecked, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
