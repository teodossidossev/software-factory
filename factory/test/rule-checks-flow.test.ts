// End-to-end tests of the workspace's rule checks on each iteration with the real sf
// serve, checks.json in the test's config directory, the fake Claude (the Implementer and the Claude
// review) and the fake Codex: the Report's ## Rule checks and meta.json's rule_checks, a clean round
// that becomes a Fix quoting the rule and the entry closed after it (RD-1), a workspace without an
// entry as before (RD-2), the problems of checks.json named once per job (RD-3), a contest the rule
// finds again (RD-4, RD-7), the norm and agreed_files (RD-5), a delta round (RD-6), and two rules on
// one file (RD-8). Then the marked rules, whose violations go back before the reviews: which of them, the
// one Fix, what it leaves as it was, the step that takes it, and a runner killed before it was sent (an
// own step's Fix that goes first stands in own-step.test.ts). Then, without sf serve: an open rule entry the
// round keeps when the check cannot show its finding gone, and the files a cut Patch leaves unchecked.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { sourceFindings } from '../src/findings-checklist.js';
import { type FileChange, type Job, JobStore } from '../src/jobs.js';
import { type LedgerEntry, ruleKept } from '../src/ledger.js';
import { collectMetrics } from '../src/metrics.js';
import { mrNotes } from '../src/mr-notes.js';
import { type RoundInput, roundOutcome } from '../src/round.js';
import { BUILTIN_MESSAGES, checkIteration, checksFile, type RuleChecks } from '../src/rule-checks.js';
import { normsFile } from '../src/norms.js';
import { writeTask } from '../src/task-file.js';
import { CHECKPOINT_FILE, type WorkflowCheckpointV1 } from '../src/workflow-checkpoint-schema.js';
import type { Step } from '../src/workflow-schema.js';
import { SNAPSHOT_FILE, workflowSnapshotDigest, type WorkflowSnapshotV1 } from '../src/workflow-snapshot.js';
import { fetchRaw } from './support/dashboard-client.js';
import { exists, until } from './support/gate.js';
import { eventsOf, killedAndPickedUp, PARALLEL, PREPARED, startedWith, TIMEOUT } from './support/journal-world.js';
import { command } from './support/own-workflow.js';
import { asked, finished, PREPARED as QUICK_PREPARED, reach, T as QUICK, within } from './support/quick-fix-world.js';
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

// ---------- Marked rules: their violations go back before the reviews ----------

const EARLY_TODO = { ...TODO_RULE, early: true };
const SQL_MESSAGE = 'No SQL file (docs/db.md).';
const EARLY_SQL = { id: 'no-sql', message: SQL_MESSAGE, added_file: '**/*.sql', early: true };
const FIXME_RULE = { id: 'no-fixme', message: 'No FIXME.', added_line: 'FIXME' };
const rules = (...each: unknown[]): unknown => ({ version: 1, workspaces: { app: each } });
const LEAD = "The workspace's checks found this before the reviews.";
const breaks = (rule: string): string => `Breaks the workspace's rule ${rule}.`;
const DIRTY = 'export const a = 1; // TODO\n';
const TIDY = 'export const a = 1;\n';

interface EarlyRun { env: Env; repo: string; jobs: JobStore; served: Awaited<ReturnType<typeof serve>>; ticket: string }
interface EarlySetup {
  checks: unknown;
  turns: unknown[];
  reviews?: unknown[];
  gates?: unknown[];
  // The workspace's workflow file.
  own?: string;
  extra?: Record<string, string>;
  // Runs before sf serve starts.
  before?: (env: Env) => Promise<void>;
}

// A started job; the MR text turn follows the given turns, and reviews holds the outputs of the Claude reviews.
async function early(name: string, ticket: string, { checks, turns, reviews = [CLEAN], gates, own, extra, before }: EarlySetup, work: (run: EarlyRun) => Promise<void>): Promise<void> {
  const { env, repo, jobs } = await setup(name, ticket, checks, { ...(gates === undefined ? {} : { SF_GATE: 'codex', SF_GATE_LEVEL: 'full', SF_CODEX: fakeCodex }), ...extra });
  if (own !== undefined) {
    await mkdir(join(env.config, 'workflows'), { recursive: true, mode: 0o700 });
    await writeFile(join(env.config, 'workflows', 'app.yaml'), `schema_version: 1\nextends: classic\n${own}`);
  }
  await script(env, [...turns, mrTurn(ticket)]);
  await reviewScript(env, reviews.map((output) => ({ output })));
  await codexScript(env, (gates ?? []).map((output) => ({ output })));
  await before?.(env);
  const run: EarlyRun = { env, repo, jobs, served: await serve(env), ticket };
  try {
    await call(run.served, 'start', { workspace: 'app', ticket });
    await work(run);
  } finally {
    await stop(run.served);
  }
}

const jobIn = async ({ jobs, ticket }: EarlyRun): Promise<Job> => (await jobs.read('app', ticket))!;
const readyAt = ({ served, ticket }: EarlyRun, iteration: number): Promise<unknown> => waitFor(served, ticket, 'ready_for_human_review', iteration);
// The iterations that the Claude review read, in their order.
const reviewedIn = async (env: Env): Promise<number[]> => (await reviewLog(env).catch(() => [])).map(({ prompt }) => Number(/^Code review of iteration (\d+) /.exec(prompt)?.[1]));
const rowsIn = async (jobs: JobStore, ticket: string): Promise<string[][]> => (await jobs.readLedger('app', ticket)).map((entry) => [entry.id, entry.reviewer, entry.path, entry.problem, entry.status]);
const savedFix = (jobs: JobStore, ticket: string, n: number): Promise<string | undefined> => jobs.readFix('app', ticket, { kind: 'iteration', n });
// Without the note at an earlier Fix that says where its full text is.
const fixHeadings = async (repo: string, ticket: string): Promise<string[]> => (await taskText(repo, ticket)).split('\n').filter((line) => /^## Fix \d+/.test(line)).map((line) => line.replace(/ \(full text: .*\)$/, ''));
const checkpointIn = async (jobs: JobStore, ticket: string): Promise<WorkflowCheckpointV1> => JSON.parse(await readFile(join(jobs.dir('app', ticket), CHECKPOINT_FILE), 'utf8')) as WorkflowCheckpointV1;
// The visits of the steps that write and of the review round, each with how it ended.
const visitsIn = async (jobs: JobStore, ticket: string): Promise<string[]> => Object.values((await checkpointIn(jobs, ticket)).attempts).filter(({ stepId }) => ['implement', 'fix', 'review_round'].includes(stepId)).map(({ stepId, disposition }) => `${stepId} ${disposition}`);

test('early: a marked rule broken in two lines of version 1 goes back as the Fix "Checks" before any reviewer; version 2 without it is reviewed, the entry closed, ready', () => early('early-lines', 'RE-1', {
  checks: rules(EARLY_TODO),
  turns: [
    { write: { 'a.ts': '1\n2\n// TODO three\n4\n5\n6\n7\n8\n// TODO nine\n' }, text: 'Report of iteration 1' },
    { write: { 'a.ts': '1\n2\n3\n' }, text: '| R1 | fixed | Removed both. |' },
  ],
}, async (run) => {
  await readyAt(run, 2);
  const { env, repo, jobs } = run;
  assert.equal(await savedFix(jobs, 'RE-1', 1), `## Fix 1: Checks\n\n${LEAD}\n\n1. [R1, major] \`a.ts\`: ${breaks('no-todo')} Expected: ${TODO_MESSAGE} Lines 3, 9.${ASK}\n`);
  assert.deepEqual(await fixHeadings(repo, 'RE-1'), ['## Fix 1: Checks']);
  assert.deepEqual(await reviewedIn(env), [2]);
  assert.deepEqual(await rowsIn(jobs, 'RE-1'), [['R1', 'Checks', 'a.ts', breaks('no-todo'), 'fixed']]);
  assert.deepEqual((await jobs.readMeta('app', 'RE-1', 1)).rule_checks?.findings, [{ rule: 'no-todo', message: TODO_MESSAGE, path: 'a.ts', lines: [3, 9], matches: 2, early: true }]);
  // The round that version 1 had reached ended without a reviewer, and version 2 opened the step again.
  assert.deepEqual(await visitsIn(jobs, 'RE-1'), ['implement completed', 'review_round interrupted', 'fix completed', 'review_round completed']);
}));

test('early: answered fixed but still found in version 2: the reviews run on it, the same entry goes back after them, and no second early Fix', () => early('early-stays', 'RE-2', {
  checks: rules(EARLY_TODO), reviews: [CLEAN, CLEAN],
  turns: [
    { write: { 'a.ts': DIRTY }, text: 'Report of iteration 1' },
    { write: { 'README.md': 'hello reader\n' }, text: '| R1 | fixed | Removed. |' },
    { write: { 'a.ts': TIDY }, text: '| R1 | fixed | Removed it now. |' },
  ],
}, async (run) => {
  await readyAt(run, 3);
  const { env, repo, jobs } = run;
  assert.deepEqual(await fixHeadings(repo, 'RE-2'), ['## Fix 1: Checks', '## Fix 2']);
  // The Fix of the reviews names a rule's finding as it does without the mark.
  const second = (await savedFix(jobs, 'RE-2', 2))!;
  assert.ok(second.includes('Review by Claude: ') && second.includes(`[R1, major] \`a.ts\`: ${breaks('no-todo')}`), second);
  assert.deepEqual([await reviewedIn(env), await rowsIn(jobs, 'RE-2')], [[2, 3], [['R1', 'Checks', 'a.ts', breaks('no-todo'), 'fixed']]]);
}));

test('early: a violation that the reviews raised before its rule was marked does not go back early: version 2 is reviewed and keeps the entry\'s ID', () => early('early-known', 'RE-3', {
  checks: rules(TODO_RULE), reviews: [CLEAN, CLEAN, CLEAN],
  turns: [
    { write: { 'a.ts': DIRTY }, text: 'Report of iteration 1' },
    { write: { 'README.md': 'hello reader\n' }, text: 'Report of iteration 2', waitFile: 'go' },
    { write: { 'a.ts': TIDY }, text: '| R1 | fixed | Removed. |' },
  ],
}, async (run) => {
  const { env, repo, jobs } = run;
  await turnsStarted(env, 2);
  await putChecks(env, rules(EARLY_TODO));
  await writeFile(join(env.home, 'go'), '');
  await readyAt(run, 3);
  assert.equal((await jobs.readMeta('app', 'RE-3', 2)).rule_checks?.findings[0]?.early, true);
  assert.deepEqual(await fixHeadings(repo, 'RE-3'), ['## Fix 1', '## Fix 2']);
  assert.ok((await savedFix(jobs, 'RE-3', 2))!.includes('[R1, major] `a.ts`'));
  assert.deepEqual([await reviewedIn(env), await rowsIn(jobs, 'RE-3')], [[1, 2, 3], [['R1', 'claude', 'a.ts', breaks('no-todo'), 'fixed']]]);
}));

test('early: contested with evidence and still there, the reviews run and the job stops on review_disputed, whose card names "Checks"; once the risk is accepted, the rule at this path never goes back early', () => early('early-contested', 'RE-4', {
  checks: rules(EARLY_TODO), reviews: [CLEAN, CLEAN],
  turns: [
    { write: { 'a.ts': DIRTY }, text: 'Report of iteration 1' },
    { text: '| R1 | contested | The TODO is the Task\'s own marker at a.ts:1 |' },
    mrTurn('RE-4'),
    { write: { 'a.ts': `${DIRTY}export const b = 2;\n` }, text: 'Report of iteration 3' },
  ],
}, async (run) => {
  const { env, jobs, served } = run;
  const stopped = await waitFor(served, 'RE-4', 'needs_human', 2);
  assert.equal(stopped.error.code, 'review_disputed');
  assert.match(stopped.error.message, /Claude reopens it: The workspace's rule checks still find it on a\.ts\./);
  assert.deepEqual(await reviewedIn(env), [2]);
  const detail = JSON.parse((await fetchRaw(new URL('api/jobs/app/RE-4', served.dashboard))).body) as { stop_findings: { findings: Array<{ id: string; reviewers: string[] }> } };
  assert.deepEqual(detail.stop_findings.findings.map(({ id, reviewers }) => [id, reviewers]), [['R1', ['Checks']]]);

  const settled = await runCli(env, ['settle', 'app', 'RE-4', 'R1', 'accept', 'The', 'marker', 'stays.']);
  assert.equal(settled.code, 0, settled.stderr);
  await readyAt(run, 2);
  const { fixes } = await jobIn(run);
  const said = await runCli(env, ['say', 'app', 'RE-4', 'Add', 'b.']);
  assert.equal(said.code, 0, said.stdout + said.stderr);
  await readyAt(run, 3);
  assert.equal((await jobs.readMeta('app', 'RE-4', 3)).rule_checks?.findings[0]?.early, true);
  assert.deepEqual([(await jobIn(run)).fixes, await savedFix(jobs, 'RE-4', 3), await reviewedIn(env)], [fixes, undefined, [2, 3]]);
  assert.deepEqual(await rowsIn(jobs, 'RE-4'), [['R1', 'Checks', 'a.ts', breaks('no-todo'), 'accepted_risk']]);
}));

test('early: version 2 repairs the first violation and breaks the same rule in another file: that one goes back before the reviews of version 2 too', () => early('early-another', 'RE-5', {
  checks: rules(EARLY_TODO),
  turns: [
    { write: { 'a.ts': DIRTY }, text: 'Report of iteration 1' },
    { write: { 'a.ts': TIDY, 'b.ts': DIRTY }, text: '| R1 | fixed | Moved it. |' },
    { write: { 'b.ts': TIDY }, text: '| R2 | fixed | Removed. |' },
  ],
}, async (run) => {
  await readyAt(run, 3);
  const { env, repo, jobs } = run;
  assert.deepEqual([await fixHeadings(repo, 'RE-5'), await reviewedIn(env)], [['## Fix 1: Checks', '## Fix 2: Checks'], [3]]);
  const second = (await savedFix(jobs, 'RE-5', 2))!;
  assert.ok(second.includes('[R2, major] `b.ts`') && !second.includes('R1'), second);
  assert.deepEqual((await rowsIn(jobs, 'RE-5')).map(([id, , path, , status]) => [id, path, status]), [['R1', 'a.ts', 'fixed'], ['R2', 'b.ts', 'fixed']]);
}));

test('early: two marked rules and an unmarked one broken in version 1: one Fix with the two marked ones, a new file\'s without lines; the unmarked one comes after the reviews', () => early('early-two', 'RE-6', {
  checks: rules(EARLY_TODO, FIXME_RULE, EARLY_SQL), reviews: [CLEAN, CLEAN],
  turns: [
    { write: { 'a.ts': 'export const a = 1; // TODO FIXME\n', 'db/x.sql': 'select 1;\n' }, text: 'Report of iteration 1' },
    { write: { 'a.ts': 'export const a = 1; // FIXME\n' }, run: [['rm', 'db/x.sql']], text: '| R1 | fixed | Removed. |\n| R2 | fixed | Removed. |' },
    { write: { 'a.ts': TIDY }, text: '| R3 | fixed | Removed. |' },
  ],
}, async (run) => {
  await readyAt(run, 3);
  const { env, repo, jobs } = run;
  assert.equal(await savedFix(jobs, 'RE-6', 1), [
    '## Fix 1: Checks', '', LEAD, '',
    `1. [R1, major] \`a.ts\`: ${breaks('no-todo')} Expected: ${TODO_MESSAGE} Lines 1.${ASK}`, `2. [R2, major] \`db/x.sql\`: ${breaks('no-sql')} Expected: ${SQL_MESSAGE}${ASK}`, '',
  ].join('\n'));
  assert.deepEqual([await fixHeadings(repo, 'RE-6'), await reviewedIn(env)], [['## Fix 1: Checks', '## Fix 2'], [2, 3]]);
  const second = (await savedFix(jobs, 'RE-6', 2))!;
  assert.ok(second.includes(`[R3, major] \`a.ts\`: ${breaks('no-fixme')}`) && !/R1|R2/.test(second), second);
  assert.deepEqual((await rowsIn(jobs, 'RE-6')).map(([id, reviewer, , , status]) => [id, reviewer, status]), [['R1', 'Checks', 'fixed'], ['R2', 'Checks', 'fixed'], ['R3', 'claude', 'fixed']]);
}));

test('early: a marked rule that finds nothing: the reviews run at once', () => early('early-nothing', 'RE-7', { checks: rules(EARLY_TODO), turns: [{ write: { 'a.ts': TIDY }, text: 'Report of iteration 1' }] }, async (run) => {
  await readyAt(run, 1);
  assert.deepEqual([await reviewedIn(run.env), (await jobIn(run)).fixes, await rowsIn(run.jobs, 'RE-7')], [[1], 0, []]);
}));

test('early: in a delta round only the violation inside the judged paths goes back early', () => early('early-delta', 'RE-8', {
  checks: rules({ id: 'never', message: 'Never.', added_line: 'NEVER' }), reviews: [CLEAN, CLEAN],
  turns: [
    { write: { 'a.ts': DIRTY }, text: 'Report of iteration 1' },
    mrTurn('RE-8'),
    { write: { 'b.ts': DIRTY }, text: 'Report of iteration 2' },
    { write: { 'b.ts': TIDY }, text: '| R1 | fixed | Removed. |' },
  ],
}, async (run) => {
  const { env, repo, jobs } = run;
  await readyAt(run, 1);
  await putChecks(env, rules(EARLY_TODO));
  const said = await runCli(env, ['say', 'app', 'RE-8', 'Add', 'b.']);
  assert.equal(said.code, 0, said.stdout + said.stderr);
  await readyAt(run, 3);
  const meta = await jobs.readMeta('app', 'RE-8', 2);
  assert.deepEqual([meta.delta?.from, meta.rule_checks?.findings.map(({ path, early: mark }) => [path, mark])], [1, [['a.ts', true], ['b.ts', true]]]);
  assert.deepEqual([await fixHeadings(repo, 'RE-8'), await reviewedIn(env)], [['## Fix 2: Checks'], [1, 3]]);
  assert.deepEqual((await rowsIn(jobs, 'RE-8')).map(([id, , path, , status]) => [id, path, status]), [['R1', 'b.ts', 'fixed']]);
}));

// A step of the workspace that holds version 1 between its publication and its reviews.
const HOLD = `insert_after:\n  - {after: implement, step: ${command('hold', 'touch "$HOME/held"; until [ -e "$HOME/release" ]; do sleep 0.05; done')}}\n`;
async function heldWith({ env }: EarlyRun, checks: unknown): Promise<void> {
  await until('the step to hold version 1', () => exists(join(env.home, 'held')));
  await putChecks(env, checks);
  await writeFile(join(env.home, 'release'), '');
}

test('early: the saved record decides, not checks.json at the review: a mark removed after the publication still sends the violation back early', () => early('early-unmarked-late', 'RE-9', {
  checks: rules(EARLY_TODO), own: HOLD,
  turns: [{ write: { 'a.ts': DIRTY }, text: 'Report of iteration 1' }, { write: { 'a.ts': TIDY }, text: '| R1 | fixed | Removed. |' }],
}, async (run) => {
  await heldWith(run, rules(TODO_RULE));
  await readyAt(run, 2);
  assert.deepEqual([await fixHeadings(run.repo, 'RE-9'), await reviewedIn(run.env)], [['## Fix 1: Checks'], [2]]);
}));

test('early: a record saved without marks sends nothing back early, although checks.json has the mark at the review: the finding waits for the reviews', () => early('early-marked-late', 'RE-10', {
  checks: rules(TODO_RULE), own: HOLD, reviews: [CLEAN, CLEAN],
  turns: [{ write: { 'a.ts': DIRTY }, text: 'Report of iteration 1' }, { write: { 'a.ts': TIDY }, text: '| R1 | fixed | Removed. |' }],
}, async (run) => {
  await heldWith(run, rules(EARLY_TODO));
  await readyAt(run, 2);
  assert.ok(!('early' in (await run.jobs.readMeta('app', 'RE-10', 1)).rule_checks!.findings[0]!));
  assert.deepEqual([await fixHeadings(run.repo, 'RE-10'), await reviewedIn(run.env)], [['## Fix 1'], [1, 2]]);
}));

test('early: with SF_MAX_ITERATIONS=1 the first Fix of the reviews still follows an early Fix', () => early('early-limit', 'RE-11', {
  checks: rules(EARLY_TODO), reviews: [FIX, CLEAN], extra: { SF_MAX_ITERATIONS: '1' },
  turns: [
    { write: { 'a.ts': DIRTY }, text: 'Report of iteration 1' },
    { write: { 'a.ts': TIDY }, text: '| R1 | fixed | Removed. |' },
    { write: { 'README.md': 'hello reader\n' }, text: '| R2 | fixed | Greets the reader. |' },
  ],
}, async (run) => {
  await readyAt(run, 3);
  assert.deepEqual([await fixHeadings(run.repo, 'RE-11'), await reviewedIn(run.env), (await jobIn(run)).fixes], [['## Fix 1: Checks', '## Fix 2'], [2, 3], 2]);
}));

test('early: the job, its checkpoint and the counts of both reviewers\' findings before and after an early Fix: one more Fix and nothing else of a round, and the next version opens the review step', () => early('early-counts', 'RE-12', {
  checks: rules(EARLY_TODO), reviews: [CLEAN, CLEAN], gates: [FIX, CLEAN],
  turns: [
    { write: { 'a.ts': TIDY }, text: 'Report of iteration 1' },
    { write: { 'README.md': 'hello reader\n', 'a.ts': DIRTY }, text: '| R1 | fixed | Greets the reader. |', waitFile: 'go-2' },
    { write: { 'a.ts': TIDY }, text: '| R2 | fixed | Removed. |', waitFile: 'go-3' },
  ],
}, async (run) => {
  const { env, jobs, repo } = run;
  const counts = async () => ({ codex: (await collectMetrics(jobs)).totals.items, claude_and_codex: await sourceFindings(jobs, 'app', new Date()) });
  const taken = async (turn: number) => {
    await turnsStarted(env, turn);
    await until(`turn ${turn}`, async () => (await jobIn(run)).state === 'working' && (await jobIn(run)).iteration === turn - 1);
    const { fixes, stalled_fixes, least_open, gate_fixes, gate_stalled, gate_tokens, gate_budget_from } = await jobIn(run);
    const { counters, attempts } = await checkpointIn(jobs, 'RE-12');
    return { fixes, round: { stalled_fixes, least_open, gate_fixes, gate_stalled, gate_tokens, gate_budget_from }, edges: counters.edgeUses, rounds: Object.values(attempts).filter(({ stepId, disposition }) => stepId === 'review_round' && disposition === 'completed').length };
  };
  const before = await taken(2);
  // The round of version 1 has left something in the counts.
  assert.ok(before.round.gate_tokens > 0 && before.round.least_open === 1 && Object.keys(before.edges).length > 0, JSON.stringify(before));
  assert.deepEqual((await counts()).codex.open, 1);
  await writeFile(join(env.home, 'go-2'), '');
  const after = await taken(3);
  assert.deepEqual(await fixHeadings(repo, 'RE-12'), ['## Fix 1', '## Fix 2: Checks']);
  assert.deepEqual(after, { ...before, fixes: before.fixes + 1 });
  // R1 is answered fixed with version 2, and the entry of the checks is in neither count, open or fixed.
  const answered = await counts();
  assert.deepEqual([answered.codex.fixed, answered.codex.open, answered.claude_and_codex.map(({ problem }) => problem)], [1, 0, [FIX.items[0]!.problem]]);
  await writeFile(join(env.home, 'go-3'), '');
  await readyAt(run, 3);
  assert.deepEqual(await counts(), answered);
  assert.deepEqual((await rowsIn(jobs, 'RE-12')).map(([id, reviewer, , , status]) => [id, reviewer, status]), [['R1', 'codex', 'fixed'], ['R2', 'Checks', 'fixed']]);
  assert.deepEqual([await reviewedIn(env), (await codexLog(env)).length], [[1, 3], 2]);
  assert.deepEqual((await visitsIn(jobs, 'RE-12')), ['implement completed', 'review_round completed', 'fix completed', 'review_round interrupted', 'fix completed', 'review_round completed']);
}));

// A Fix step that only a review's result opens, so at version 1 it cannot take the early Fix.
const LATE_FIX = 'steps:\n  fix: {session: fresh, when: {result: claude_review, status: findings}}\n';

test('early: a frozen workflow whose Fix step cannot take the Fix, but Implement can: Implement takes it before any reviewer', () => early('early-implement', 'RE-13', {
  checks: rules(EARLY_TODO), own: LATE_FIX,
  turns: [{ write: { 'a.ts': DIRTY }, text: 'Report of iteration 1' }, { write: { 'a.ts': TIDY }, text: '| R1 | fixed | Removed. |' }],
}, async (run) => {
  await readyAt(run, 2);
  assert.deepEqual([await fixHeadings(run.repo, 'RE-13'), await reviewedIn(run.env)], [['## Fix 1: Checks'], [2]]);
  assert.deepEqual(await visitsIn(run.jobs, 'RE-13'), ['implement completed', 'review_round interrupted', 'implement completed', 'review_round completed']);
}));

// A settings file cannot close Implement while a Fix is due: the job could not start. So the frozen workflow
// gets that condition while the first turn waits.
test('early: a frozen workflow without a step that can take the Fix: the reviews run on version 1 and raise the violation', () => early('early-no-step', 'RE-14', {
  checks: rules(EARLY_TODO), own: `${LATE_FIX}  mr_text: {session: fresh}\n`, reviews: [CLEAN, CLEAN],
  turns: [{ write: { 'a.ts': DIRTY }, text: 'Report of iteration 1', startFile: 'writing', waitFile: 'go' }, { write: { 'a.ts': TIDY }, text: '| R1 | fixed | Removed. |' }],
}, async (run) => {
  await until('the first turn', () => exists(join(run.env.home, 'writing')));
  const dir = run.jobs.dir('app', 'RE-14');
  const { payload } = JSON.parse(await readFile(join(dir, SNAPSHOT_FILE), 'utf8')) as { payload: WorkflowSnapshotV1 };
  const implement = payload.workflow.flow.children.find(({ id }) => id === 'implement') as Step;
  implement.when = { fact: 'fix_due', equals: false };
  const digest = workflowSnapshotDigest(payload);
  await writeFile(join(dir, SNAPSHOT_FILE), `${JSON.stringify({ digest, payload }, null, 2)}\n`);
  await writeFile(join(dir, CHECKPOINT_FILE), JSON.stringify({ ...(await checkpointIn(run.jobs, 'RE-14')), snapshot_digest: digest }));
  await writeFile(join(run.env.home, 'go'), '');
  // A step that may be passed by cannot be resumed, so such a workflow ends before the MR text.
  assert.equal((await waitFor(run.served, 'RE-14', 'needs_human', 2)).error.code, 'workflow_setting_unsupported');
  assert.deepEqual([await reviewedIn(run.env), await fixHeadings(run.repo, 'RE-14')], [[1, 2], ['## Fix 1']]);
  assert.deepEqual(await rowsIn(run.jobs, 'RE-14'), [['R1', 'claude', 'a.ts', breaks('no-todo'), 'fixed']]);
}));

// A module that every sf process loads before the factory's code.
async function preloaded(env: Env, name: string, source: string): Promise<void> {
  const path = join(env.home, `${name}.mjs`);
  await writeFile(path, source);
  env.extra = { ...env.extra, NODE_OPTIONS: `--import=${pathToFileURL(path).href}` };
}
const sourceUrl = (path: string): string => JSON.stringify(new URL(`../src/${path}`, import.meta.url).href);

for (const [how, ticket, spoil] of [['damaged', 'RE-15', 'writeFileSync(path, "{ not whole")'], ['gone', 'RE-17', 'unlinkSync(path)']] as const) {
  test(`early: a checkpoint ${how} when the early check asks for a step: the job stops with workflow_recovery_invalid, without an entry, a Fix or a reviewer`, () => early(`early-${how}`, ticket, {
    checks: rules(EARLY_TODO), turns: [{ write: { 'a.ts': DIRTY }, text: 'Report of iteration 1' }],
    before: (env) => preloaded(env, 'spoilt-checkpoint', `import { unlinkSync, writeFileSync } from 'node:fs';
import { WorkflowSteps } from ${sourceUrl('execution/workflow-dispatch-steps.js')};
const path = ${JSON.stringify(join(env.state, 'jobs', 'app', ticket, CHECKPOINT_FILE))};
const { fixAdmission } = WorkflowSteps.prototype;
WorkflowSteps.prototype.fixAdmission = function (job) {
  ${spoil};
  return fixAdmission.call(this, job);
};
`),
  }, async (run) => {
    const { env, jobs, repo, served } = run;
    assert.equal((await waitFor(served, ticket, 'needs_human', 1)).error.code, 'workflow_recovery_invalid');
    assert.equal(await readFile(join(jobs.dir('app', ticket), CHECKPOINT_FILE), 'utf8').catch(() => 'gone'), how === 'gone' ? 'gone' : '{ not whole');
    assert.deepEqual([await rowsIn(jobs, ticket), await savedFix(jobs, ticket, 1), await fixHeadings(repo, ticket), await reviewedIn(env), (await jobIn(run)).fixes], [[], undefined, [], [], 0]);
  }));
}

test('early: with SF_REVIEW=off nothing goes back early; the finding stands in the Report, beside the problems of two wrong marks, whose rules are skipped', () => early('early-off', 'RE-16', {
  checks: rules(EARLY_TODO, { id: 'few', message: 'Few files.', max_files: 1, early: true }, { ...FIXME_RULE, early: 'yes' }), reviews: [], extra: { SF_REVIEW: 'off' },
  turns: [{ write: { 'a.ts': 'export const a = 1; // TODO FIXME\n', 'b.ts': TIDY }, text: 'Report of iteration 1' }],
}, async (run) => {
  const { jobs, repo, served } = run;
  await waitFor(served, 'RE-16', 'awaiting_review', 1);
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  assert.equal(await section(jobs, 'RE-16', 1), [
    '## Rule checks', '', `- \`a.ts\` lines 1: no-todo: ${TODO_MESSAGE}`,
    'Problems of checks.json (each is named once per job; a rule that cannot be parsed is skipped, the others apply):',
    '- workspaces.app[1]: early: only for added_line and added_file (got max_files); skipped', '- workspaces.app[2]: early: not true or false (got "yes"); skipped',
  ].join('\n'));
  assert.deepEqual([(await jobIn(run)).state, await fixHeadings(repo, 'RE-16'), await rowsIn(jobs, 'RE-16')], ['awaiting_review', [], []]);
}));

test('early: a small quick fix gets no review and no early Fix; the finding stands in its Report', async () => {
  const w = await finished('early-quick', 'ready_for_human_review', { turns: [{ write: { 'README.md': 'hello TODO\n' }, text: 'Report of the quick fix' }, QUICK_PREPARED] });
  await within(w, async () => {
    await putChecks(w.env, rules(EARLY_TODO));
    const { fixes } = (await w.jobs.read('app', QUICK))!;
    await asked(w);
    await reach(w, 'ready_for_human_review', 2);
    assert.equal(await section(w.jobs, QUICK, 2), `## Rule checks\n\n- \`README.md\` lines 1: no-todo: ${TODO_MESSAGE}`);
    assert.deepEqual([(await w.jobs.read('app', QUICK))!.fixes, await fixHeadings(w.repo, QUICK), await reviewedIn(w.env), await rowsIn(w.jobs, QUICK)], [fixes, [], [1], []]);
  });
});

// The runner is SIGKILLed between two writes of the early Fix: its entries saved but not its text, both
// saved but its step not entered, its step chosen, and the job at work but its prompt not sent.
const LEDGER_ALONE = 'the entries of the Fix were saved, its text not';
describe('early: a runner killed between the saved Fix and its turn', PARALLEL, () => [LEDGER_ALONE, 'guard:facts', 'guard:staged', 'guard:applied', 'state:awaiting_review>working'].forEach((cut, index) => {
  test(`killed after ${cut}: after the start of sf serve one Fix is sent once, and the reviews begin with version 2`, TIMEOUT, async () => {
    const own = cut === LEDGER_ALONE;
    const { env, jobs, repo, mark, served } = await startedWith(`early-kill-${index}`, own ? 'none' : cut, { test_command: 'echo all tests passed' },
      [{ write: { 'a.ts': DIRTY }, text: 'iteration 1' }, { write: { 'a.ts': TIDY }, text: '| R1 | fixed | Removed. |' }, PREPARED], [{ output: CLEAN }], {}, 0, async (_repo, at) => {
        await putChecks(at, rules(EARLY_TODO));
        await (own ? preloaded(at, 'cut-ledger', `import { existsSync, writeFileSync } from 'node:fs';
import { JobStore } from ${sourceUrl('jobs.js')};
const mark = process.env.SF_TEST_FAULT_MARK;
const { writeFixLedger } = JobStore.prototype;
JobStore.prototype.writeFixLedger = async function (...args) {
  await writeFixLedger.apply(this, args);
  if (!existsSync(mark)) {
    writeFileSync(mark, String(process.pid) + '\\n');
    process.kill(process.pid, 'SIGKILL');
  }
};
`) : undefined);
      });
    await killedAndPickedUp(env, jobs, served, mark, undefined, (job) => job.state === 'ready_for_human_review', 1, async () => {
      assert.equal((await savedFix(jobs, 'K-1', 1)) === undefined, own);
      assert.deepEqual(await reviewedIn(env), []);
    });
    assert.deepEqual([await fixHeadings(repo, 'K-1'), await reviewedIn(env), await rowsIn(jobs, 'K-1')], [['## Fix 1: Checks'], [2], [['R1', 'Checks', 'a.ts', breaks('no-todo'), 'fixed']]]);
    const job = (await jobs.read('app', 'K-1'))!;
    assert.deepEqual([job.iteration, job.fixes], [2, 1]);
    const prompts = (await eventsOf(jobs)).filter((event) => typeof event.prompt === 'string' && event.iteration === 2).map((event) => String(event.prompt));
    assert.equal(prompts.length, 1, prompts.join('\n---\n'));
    assert.match(prompts[0]!, /Fix 1/);
  });
}));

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
