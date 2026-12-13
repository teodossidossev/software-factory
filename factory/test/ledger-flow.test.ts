// End-to-end tests of the findings ledger (SF-052) with the real sf serve, the fake Claude (its
// --json-schema runs are the Claude reviews) and the fake Codex: the Fix section's ids and
// ledger.json, an escalation that stops the job before the review and sf settle that resumes it
// (the review again, or a Fix with the user's decision), an item that reopens an accepted risk
// (dropped), a gate that disputes a contest and Accept on review_disputed, churn by both reviewers
// and Accept on review_churn (refused without a clean Claude review), the findings not fixed in the
// Merge request screen's notes and not in the MR text, sf reset; a clean verdict of the reviewer that
// decides the round settles the open entries, a clean Claude verdict beside the gate's fix in a joint
// round does not.
import assert from 'node:assert/strict';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { JobStore } from '../src/jobs.js';
import { mrNotes } from '../src/mr-notes.js';
import { saveRegistry } from '../src/registry.js';
import { FINDINGS_HEADING, NITS_HEADING } from '../src/rules.js';
import { call, codexLog, codexScript, fakeCodex, git, newEnv, newRepo, putTask, reviewLog, reviewScript, runCli, script, serve, stop, waitFor } from './support/harness.js';

const ITEM = { path: 'README.md', problem: 'It greets the world.', expected: 'It greets the reader.', severity: 'major' };
const FIX = { verdict: 'fix', summary: 'The greeting is wrong.', items: [ITEM], accepted_sensitive: [] };
const CLEAN = { verdict: 'clean', summary: 'Looks right.', items: [], accepted_sensitive: [] };

function mrText(header: string): string {
  return [
    header, '',
    '## What', 'x', '## Why', 'The ticket asks for it.', '## How', 'x', '## Why the change', 'x', '## Special things to note', '- None.',
    '## Change outline', 'x', '## Testing', 'x', '## Screenshots', 'N/A', '## Checklist', '- [x] Branch name', '',
  ].join('\n');
}

const taskFile = (repo: string, ticket: string): Promise<string> => readFile(join(repo, '.software-factory', `${ticket}.md`), 'utf8');

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

test('escalation: the Fix section has ids, the Implementer escalates R1, the job stops before the review; sf settle accept runs the review again, which may not reopen the accepted risk', async () => {
  const env = await newEnv('ledger-escalate', { SF_REVIEW: 'on' });
  const repo = await newRepo(env, 'ledger-escalate-repo', false);
  await putTask(env, repo, 'L-1', 'Greet the reader');
  await script(env, [
    { write: { 'README.md': 'hello world\n' }, text: 'Report of iteration 1' },
    { write: { 'README.md': 'hello reader\n' }, text: '## Fix 1 items\n| R1 | escalated | Should it greet in English or German? |' },
    { write: { '.software-factory/L-1.mr.md': mrText('feat(L-1): Greet the reader') }, text: 'prepared' },
  ]);
  const reopening = { ...ITEM, problem: 'The greeting is still English.', severity: 'blocker', reopens: 'R1' };
  await reviewScript(env, [{ output: FIX }, { output: { ...FIX, items: [reopening] } }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'L-1' });
    const stopped = await waitFor(served, 'L-1', 'needs_human', 2);
    assert.equal(stopped.error.code, 'escalated');
    assert.match(stopped.error.message, /R1 \(major, `README\.md`\): It greets the world\. Question: Should it greet in English or German\?/);
    assert.match(stopped.error.message, /sf settle <workspace> <ticket> <id> accept\|fix/);
    assert.ok((await taskFile(repo, 'L-1')).endsWith('1. [R1, major] `README.md`: It greets the world. Expected: It greets the reader.\n'));
    // No review ran on the escalated iteration.
    assert.equal((await reviewLog(env)).length, 1);
    const jobs = new JobStore(env.state);
    assert.deepEqual((await jobs.readLedger('app', 'L-1')).map((entry) => [entry.id, entry.status, entry.response]), [['R1', 'escalated', 'Should it greet in English or German?']]);

    // Refused: an unknown id, a decision that is not accept or fix.
    assert.match((await runCli(env, ['settle', 'app', 'L-1', 'R9', 'accept'])).stderr, /no entry R9/);
    assert.match((await runCli(env, ['settle', 'app', 'L-1', 'R1', 'maybe'])).stderr, /settle needs <workspace> <ticket> <id> accept\|fix/);

    const settled = await runCli(env, ['settle', 'app', 'L-1', 'R1', 'accept', 'English', 'only.']);
    assert.equal(settled.code, 0, settled.stderr);
    assert.match(settled.stdout, /status: accepted_risk/);
    await waitFor(served, 'L-1', 'ready_for_human_review', 2);
    // The review ran again, saw the settled finding, and its item reopening it was dropped.
    const reviews = await reviewLog(env);
    assert.equal(reviews.length, 2);
    assert.ok(reviews[1]!.prompt.includes('<settled_findings>\n- R1 · accepted_risk · major · `README.md`: It greets the world. Response: Should it greet in English or German? The user decided: accept the risk (English only.)\n</settled_findings>'), reviews[1]!.prompt);
    const record = await jobs.readReview('app', 'L-1', 2);
    assert.ok(record !== undefined && 'verdict' in record);
    assert.deepEqual(record.dropped, [{ ...reopening, caused_by: '' }]);
    assert.equal((await jobs.read('app', 'L-1'))!.fixes, 1);
    // The Merge request screen's notes list it as not fixed; the MR text does not.
    const mr = (await jobs.readMrText('app', 'L-1'))!;
    assert.ok(!mr.includes(FINDINGS_HEADING) && !mr.includes('R1 [major'), mr);
    const notes = await mrNotes(jobs, (await jobs.read('app', 'L-1'))!);
    assert.ok(notes.includes(`${FINDINGS_HEADING}\n- R1 [major, accepted risk] \`README.md\`: It greets the world. — English only. Should it greet in English or German?`), notes);
  } finally {
    await stop(served);
  }
});

test('escalation: sf settle fix writes the next Fix section with the user\'s decision, the Implementer fixes it, the review is clean', async () => {
  const env = await newEnv('ledger-userfix', { SF_REVIEW: 'on' });
  const repo = await newRepo(env, 'ledger-userfix-repo', false);
  await putTask(env, repo, 'L-2', 'Greet the reader');
  await script(env, [
    { write: { 'README.md': 'hello world\n' }, text: 'Report of iteration 1' },
    { write: { 'README.md': 'hello world!\n' }, text: '| R1 | escalated | Which language? |' },
    { write: { 'README.md': 'hallo Leser\n' }, text: '| R1 | fixed | German now. |' },
    { write: { '.software-factory/L-2.mr.md': mrText('feat(L-2): Greet the reader') }, text: 'prepared' },
  ]);
  await reviewScript(env, [{ output: FIX }, { output: CLEAN }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'L-2' });
    await waitFor(served, 'L-2', 'needs_human', 2);
    const settled = await runCli(env, ['settle', 'app', 'L-2', 'R1', 'fix', 'Greet', 'in', 'German.']);
    assert.equal(settled.code, 0, settled.stderr);
    await waitFor(served, 'L-2', 'ready_for_human_review', 3);
    const text = await taskFile(repo, 'L-2');
    assert.ok(text.endsWith([
      '## Fix 2', '', 'Review by the user: The user settled the stop (escalated): R1 to fix.', '',
      '1. [R1, major] `README.md`: It greets the world. Expected: It greets the reader. The user decided: fix. Greet in German.', '',
    ].join('\n')), text);
    const jobs = new JobStore(env.state);
    assert.deepEqual((await jobs.readLedger('app', 'L-2')).map((entry) => [entry.id, entry.status, entry.asked]), [['R1', 'fixed', 2]]);
    assert.equal((await jobs.read('app', 'L-2'))!.fixes, 2);
    // Fixed: nothing is listed as not fixed.
    assert.ok(!(await jobs.readMrText('app', 'L-2'))!.includes(FINDINGS_HEADING));
  } finally {
    await stop(served);
  }
});

test('escalation at the Fix round limit: sf settle fix runs the Fix the user decided (recorded as theirs), no iteration_limit stop; the next review\'s fix verdict meets the limit again', async () => {
  const env = await newEnv('ledger-userfix-limit', { SF_REVIEW: 'on', SF_MAX_ITERATIONS: '1' });
  const repo = await newRepo(env, 'ledger-userfix-limit-repo', false);
  await putTask(env, repo, 'L-12', 'Greet the reader');
  await script(env, [
    { write: { 'README.md': 'hello world\n' }, text: 'Report of iteration 1' },
    { write: { 'README.md': 'hello world!\n' }, text: '| R1 | escalated | Which language? |' },
    { write: { 'README.md': 'hallo Leser\n' }, text: '| R1 | fixed | German now. |' },
  ]);
  const later = { ...ITEM, path: 'a.txt', problem: 'Missing.', expected: 'A file.' };
  await reviewScript(env, [{ output: FIX }, { output: { ...FIX, items: [later] } }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'L-12' });
    assert.equal((await waitFor(served, 'L-12', 'needs_human', 2)).error.code, 'escalated');
    const jobs = new JobStore(env.state);
    assert.equal((await jobs.read('app', 'L-12'))!.fixes, 1);
    const settled = await runCli(env, ['settle', 'app', 'L-12', 'R1', 'fix', 'German.']);
    assert.equal(settled.code, 0, settled.stderr);
    assert.match(settled.stdout, /state: working/);
    // The Fix ran and its review's fix verdict stops the job at the limit, as before.
    const limited = await waitFor(served, 'L-12', 'needs_human', 3);
    assert.equal(limited.error.code, 'iteration_limit');
    assert.match(await taskFile(repo, 'L-12'), /## Fix 2\n\nReview by the user: The user settled the stop \(escalated\): R1 to fix\./);
    assert.ok(!(await taskFile(repo, 'L-12')).includes('## Fix 3'));
    assert.equal((await jobs.read('app', 'L-12'))!.fixes, 2);
    const history = (await readFile(join(env.state, 'tickets', 'app', 'L-12', 'history.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as { kind: string; by: string; fix?: number });
    assert.deepEqual(history.filter((event) => event.kind === 'fix_added').map((event) => [event.fix, event.by]), [[1, 'factory'], [2, 'you']]);
  } finally {
    await stop(served);
  }
});

test('escalation with a second open major: accepting R1 runs the stopped review again, no Fix by the user; its clean verdict (the gate off: it decides) settles R2', async () => {
  const env = await newEnv('ledger-escalate-open', { SF_REVIEW: 'on' });
  const repo = await newRepo(env, 'ledger-escalate-open-repo', false);
  await putTask(env, repo, 'L-6', 'Greet the reader');
  const second = { path: 'a.txt', problem: 'Empty.', expected: 'A line.', severity: 'major' };
  await script(env, [
    { write: { 'README.md': 'hello world\n' }, text: 'Report of iteration 1' },
    // R1 escalated, R2 left unanswered: it reads as open.
    { write: { 'README.md': 'hello reader\n' }, text: '| R1 | escalated | Which language? |' },
    { write: { '.software-factory/L-6.mr.md': mrText('feat(L-6): Greet the reader') }, text: 'prepared' },
  ]);
  await reviewScript(env, [{ output: { ...FIX, items: [ITEM, second] } }, { output: CLEAN }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'L-6' });
    const stopped = await waitFor(served, 'L-6', 'needs_human', 2);
    assert.equal(stopped.error.code, 'escalated');
    const settled = await runCli(env, ['settle', 'app', 'L-6', 'R1', 'accept']);
    assert.equal(settled.code, 0, settled.stderr);
    await waitFor(served, 'L-6', 'ready_for_human_review', 2);
    // The stopped iteration was reviewed, clean: no Fix followed.
    const reviews = await reviewLog(env);
    assert.equal(reviews.length, 2);
    assert.match(reviews[1]!.prompt, /^Code review of iteration 2 of ticket L-6\. /);
    const text = await taskFile(repo, 'L-6');
    assert.doesNotMatch(text, /The user settled the stop|## Fix 2/);
    const jobs = new JobStore(env.state);
    assert.deepEqual((await jobs.readLedger('app', 'L-6')).map((entry) => [entry.id, entry.status, entry.fixed_by_clean, entry.response]), [
      ['R1', 'accepted_risk', undefined, 'Which language?'], ['R2', 'fixed', 2, 'Settled by the clean Claude verdict of iteration 2.'],
    ]);
  } finally {
    await stop(served);
  }
});

test('a contested undeclared sensitive path the review still does not accept is a dispute (review_disputed); accepting the risk lets Clean pass the path', async () => {
  const env = await newEnv('ledger-sensitive-dispute', { SF_REVIEW: 'on' });
  const repo = await newRepo(env, 'ledger-sensitive-dispute-repo', false);
  await putTask(env, repo, 'L-7', 'Add a script');
  await script(env, [
    { write: { 'package.json': '{}\n', 'a.txt': 'npm test\n' }, text: 'Report of iteration 1' },
    { text: '| R1 | contested | The tests run with npm: a.txt:1 |' },
    { write: { '.software-factory/L-7.mr.md': mrText('feat(L-7): Add a script') }, text: 'prepared' },
  ]);
  // The review never accepts package.json: the factory raises it each round.
  await reviewScript(env, [{ output: CLEAN }, { output: CLEAN }, { output: CLEAN }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'L-7' });
    const stopped = await waitFor(served, 'L-7', 'needs_human', 2);
    assert.equal(stopped.error.code, 'review_disputed');
    assert.match(stopped.error.message, /The Implementer contests it: The tests run with npm: a\.txt:1 Evidence: a\.txt:1\./);
    assert.match(stopped.error.message, /Claude reopens it: Claude does not accept the undeclared sensitive path package\.json/);
    const jobs = new JobStore(env.state);
    const [entry] = await jobs.readLedger('app', 'L-7');
    assert.deepEqual([entry!.id, entry!.status, entry!.evidence, entry!.dispute?.reviewer], ['R1', 'contested', 'a.txt:1', 'claude']);
    // One Fix section only: the dispute did not become a second one.
    assert.deepEqual((await taskFile(repo, 'L-7')).match(/^## Fix \d+$/gm), ['## Fix 1']);

    const settled = await runCli(env, ['settle', 'app', 'L-7', 'R1', 'accept', 'The', 'tests', 'need', 'npm.']);
    assert.equal(settled.code, 0, settled.stderr);
    await waitFor(served, 'L-7', 'ready_for_human_review', 2);
    assert.equal((await reviewLog(env)).length, 3);
    const mr = (await jobs.readMrText('app', 'L-7'))!;
    assert.ok(!mr.includes(FINDINGS_HEADING) && !mr.includes('R1 [major'), mr);
    const notes = await mrNotes(jobs, (await jobs.read('app', 'L-7'))!);
    assert.ok(notes.includes('- R1 [major, accepted risk] `package.json`: Undeclared sensitive path. — The tests need npm. The tests run with npm: a.txt:1 Evidence: a.txt:1.'), notes);
  } finally {
    await stop(served);
  }
});

test('dispute: the Implementer contests R1 with evidence, the gate reopens it (review_disputed with both positions); Accept settles R1 as an accepted risk and prepares the MR, the notes keep the contest', async () => {
  const env = await newEnv('ledger-dispute', { SF_REVIEW: 'on', SF_GATE: 'codex', SF_GATE_LEVEL: 'full', SF_CODEX: fakeCodex });
  const repo = await newRepo(env, 'ledger-dispute-repo', false);
  await putTask(env, repo, 'L-3', 'Greet the reader');
  await script(env, [
    { write: { 'README.md': 'hello reader\n' }, text: 'Report of iteration 1' },
    { write: { 'a.txt': 'a\n' }, text: '| R1 | contested | The reader is greeted already at README.md:1 |' },
    { write: { '.software-factory/L-3.mr.md': mrText('feat(L-3): Greet the reader') }, text: 'prepared' },
  ]);
  await reviewScript(env, [{ output: CLEAN }, { output: CLEAN }]);
  const disputing = { ...ITEM, problem: 'It still says world in the title.', reopens: 'R1' };
  await codexScript(env, [{ output: FIX }, { output: { ...FIX, items: [disputing] } }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'L-3' });
    const stopped = await waitFor(served, 'L-3', 'needs_human', 2);
    assert.equal(stopped.error.code, 'review_disputed');
    assert.match(stopped.error.message, /The Implementer contests it: The reader is greeted already at README\.md:1 Evidence: README\.md:1\./);
    assert.match(stopped.error.message, /Codex reopens it: It still says world in the title\./);
    assert.match(stopped.error.message, /Accept and prepare the MR .*continue .*back to planning/);
    const jobs = new JobStore(env.state);
    const [entry] = await jobs.readLedger('app', 'L-3');
    assert.deepEqual([entry!.status, entry!.evidence, entry!.dispute?.reviewer], ['contested', 'README.md:1', 'codex']);
    assert.equal((await codexLog(env)).length, 2);

    const accepted = await runCli(env, ['accept', 'app', 'L-3']);
    assert.equal(accepted.code, 0, accepted.stderr);
    await waitFor(served, 'L-3', 'ready_for_human_review', 2);
    const override = await jobs.readGateOverride('app', 'L-3', 2);
    assert.equal(override?.code, 'review_disputed');
    assert.deepEqual(Array.isArray(override?.unapplied) && override.unapplied.map((item) => item.id ?? item.problem), ['R1']);
    // The disputed contest is settled as an accepted risk for the rest of the job, the contest kept.
    const [settled] = await jobs.readLedger('app', 'L-3');
    assert.deepEqual([settled!.status, settled!.dispute, settled!.settled?.decision, settled!.settled?.note, settled!.response, settled!.evidence], [
      'accepted_risk', null, 'accept', 'Accepted over review_disputed in iteration 2.', 'The reader is greeted already at README.md:1', 'README.md:1',
    ]);
    const mr = (await jobs.readMrText('app', 'L-3'))!;
    assert.ok(!mr.includes(FINDINGS_HEADING) && !mr.includes('R1 [major'), mr);
    const notes = await mrNotes(jobs, (await jobs.read('app', 'L-3'))!);
    assert.ok(notes.includes(`${FINDINGS_HEADING}\n- R1 [major, accepted risk] \`README.md\`: It greets the world. — Accepted over review_disputed in iteration 2. The reader is greeted already at README.md:1 Evidence: README.md:1.`), notes);
  } finally {
    await stop(served);
  }
});

test('churn: every blocking item caused by a fix stops the job (review_churn) for either reviewer; Accept needs a clean Claude review; sf reset clears the ledger', async () => {
  const env = await newEnv('ledger-churn', { SF_REVIEW: 'on', SF_GATE: 'codex', SF_GATE_LEVEL: 'full', SF_CODEX: fakeCodex });
  const repo = await newRepo(env, 'ledger-churn-repo', false);
  await putTask(env, repo, 'L-4', 'Churn by Claude');
  await putTask(env, repo, 'L-5', 'Churn by Codex');
  await script(env, [
    { write: { 'README.md': 'hello world\n' } },
    { write: { 'README.md': 'hello reader\n' }, text: '| R1 | fixed | Done. |' },
    { write: { 'README.md': 'hello world\n' } },
    { write: { 'README.md': 'hello reader\n' }, text: '| R1 | fixed | Done. |' },
    { write: { '.software-factory/L-5.mr.md': mrText('feat(L-5): Churn by Codex') }, text: 'prepared' },
  ]);
  const caused = { ...FIX, items: [{ path: 'b.txt', problem: 'The fix broke b.', expected: 'b works.', severity: 'major', caused_by: 'R1' }] };
  await reviewScript(env, [{ output: FIX }, { output: caused }, { output: CLEAN }, { output: CLEAN }]);
  const nit = { path: 'c.txt', problem: 'The name of c is vague.', expected: 'A clearer name.', severity: 'nit' };
  // Each round is joint: the gate is clean beside Claude's churn, and churns (with a nit) beside clean Claude verdicts.
  await codexScript(env, [{ output: CLEAN }, { output: CLEAN }, { output: FIX }, { output: { ...caused, items: [...caused.items, nit] } }]);
  const served = await serve(env);
  try {
    // Claude: R1, then an item its fix caused.
    await call(served, 'start', { workspace: 'app', ticket: 'L-4' });
    const byClaude = await waitFor(served, 'L-4', 'needs_human', 2);
    assert.equal(byClaude.error.code, 'review_churn');
    assert.match(byClaude.error.message, /caused by R1/);
    assert.match((await runCli(env, ['accept', 'app', 'L-4'])).stderr, /needs a clean Claude review of the last iteration \(2\); it says fix/);
    const jobs = new JobStore(env.state);
    // The refused Accept settled nothing.
    assert.deepEqual((await jobs.readLedger('app', 'L-4')).map((entry) => [entry.id, entry.status, entry.settled]), [['R1', 'fixed', null]]);
    // sf reset archives the job and its ledger with it.
    assert.equal((await runCli(env, ['reset', 'app', 'L-4'])).code, 0);
    assert.equal(await exists(join(env.state, 'jobs', 'app', 'L-4', 'ledger.json')), false);
    assert.deepEqual(await jobs.readLedger('app', 'L-4'), []);

    // Codex: the same beside a clean Claude review; Accept prepares the MR.
    await call(served, 'start', { workspace: 'app', ticket: 'L-5' });
    const byCodex = await waitFor(served, 'L-5', 'needs_human', 2);
    assert.equal(byCodex.error.code, 'review_churn');
    assert.match(byCodex.error.message, /Codex's review was caused by an earlier fix/);
    // The MR preflight fails after the Accept settled the finding (the base cannot be resolved): the
    // stop stays, the gate's item is an accepted risk under a new id, its cause kept.
    git(repo, 'branch', '-m', 'main', 'main-away');
    const failed = await runCli(env, ['accept', 'app', 'L-5']);
    assert.match(failed.stderr, /The base "main" was not found/);
    assert.deepEqual([(await jobs.read('app', 'L-5'))!.state, (await jobs.read('app', 'L-5'))!.error?.code], ['needs_human', 'review_churn']);
    const settledNote = 'Accepted over review_churn in iteration 2.';
    const afterFailure = await jobs.readLedger('app', 'L-5');
    assert.deepEqual(afterFailure.map((entry) => [entry.id, entry.status, entry.reviewer, entry.iteration, entry.asked, entry.caused_by, entry.settled?.note ?? null]), [
      ['R1', 'fixed', 'codex', 1, 1, '', null], ['R2', 'accepted_risk', 'codex', 2, 2, 'R1', settledNote],
    ]);
    assert.equal(await jobs.readGateOverride('app', 'L-5', 2), undefined);
    // The Accept again: the same ids, no entry twice.
    git(repo, 'branch', '-m', 'main-away', 'main');
    const accepted = await runCli(env, ['accept', 'app', 'L-5']);
    assert.equal(accepted.code, 0, accepted.stderr);
    await waitFor(served, 'L-5', 'ready_for_human_review', 2);
    assert.deepEqual(await jobs.readLedger('app', 'L-5'), afterFailure);
    const override = await jobs.readGateOverride('app', 'L-5', 2);
    assert.equal(override?.code, 'review_churn');
    // The gate's item that churned goes unapplied under its ledger id; the nit without an id.
    assert.deepEqual(Array.isArray(override?.unapplied) && override.unapplied.map((item) => [item.id ?? null, item.problem]), [['R2', 'The fix broke b.'], [null, nit.problem]]);
    // The notes: the accepted finding once, with its id; the nit only under the nits not applied.
    const notes = await mrNotes(jobs, (await jobs.read('app', 'L-5'))!);
    assert.ok(notes.includes(`${FINDINGS_HEADING}\n- R2 [major, accepted risk] \`b.txt\`: The fix broke b. — ${settledNote}`), notes);
    assert.equal(notes.split('The fix broke b.').length, 2, notes);
    assert.ok(notes.includes(`${NITS_HEADING}\n- [nit] \`c.txt\`: The name of c is vague. Expected: A clearer name.`), notes);
    assert.equal(notes.split(nit.problem).length, 2, notes);
  } finally {
    await stop(served);
  }
});

test('an Accept survives a Guard fix: the churned gate item without an id becomes an accepted risk before the guard, the next gate sees its id, a reworded repeat naming it is dropped, the notes list it', async () => {
  const env = await newEnv('ledger-accept-guard', { SF_REVIEW: 'on', SF_GATE: 'codex', SF_GATE_LEVEL: 'full', SF_CODEX: fakeCodex });
  const repo = await newRepo(env, 'ledger-accept-guard-repo', false);
  await saveRegistry({ workspaces: { app: { read_checkout: repo, work_checkout: repo, guard: true } } }, env.config);
  await writeFile(join(env.config, 'guard-terms.txt'), 'zebra\n');
  await putTask(env, repo, 'L-11', 'Greet the reader');
  await script(env, [
    { write: { 'README.md': 'hello world\n' } },
    { write: { 'README.md': 'hello reader\n', 'a.txt': 'a zebra crossing\n' }, text: '| R1 | fixed | Done. |' },
    { write: { 'a.txt': 'a crossing\n' }, text: 'Removed the term.' },
    { write: { '.software-factory/L-11.mr.md': mrText('feat(L-11): Greet the reader') }, text: 'prepared' },
  ]);
  const caused = { path: 'b.txt', problem: 'The fix broke b.', expected: 'b works.', severity: 'major', caused_by: 'R1' };
  const reworded = { path: 'b.txt', problem: 'b still fails after the greeting change.', expected: 'b works.', severity: 'major', reopens: 'R2', caused_by: '' };
  await reviewScript(env, [{ output: CLEAN }, { output: CLEAN }, { output: CLEAN }]);
  await codexScript(env, [{ output: FIX }, { output: { ...FIX, items: [caused] } }, { output: { ...FIX, items: [reworded] } }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'L-11' });
    const stopped = await waitFor(served, 'L-11', 'needs_human', 2);
    assert.equal(stopped.error.code, 'review_churn');
    const jobs = new JobStore(env.state);
    // Accept beside a clean Claude review: the guard finds the term and writes a Guard fix; the Accept stays.
    const accepted = await runCli(env, ['accept', 'app', 'L-11']);
    assert.equal(accepted.code, 0, accepted.stderr);
    assert.match(await taskFile(repo, 'L-11'), /^## Fix 2: Guard$/m);
    assert.equal(await jobs.readGateOverride('app', 'L-11', 2), undefined);
    await waitFor(served, 'L-11', 'ready_for_human_review', 3);
    const ledger = await jobs.readLedger('app', 'L-11');
    assert.deepEqual(ledger.map((entry) => [entry.id, entry.status, entry.path, entry.caused_by, entry.settled?.note ?? null]), [
      ['R1', 'fixed', 'README.md', '', null], ['R2', 'accepted_risk', 'b.txt', 'R1', 'Accepted over review_churn in iteration 2.'],
    ]);
    // The gate of the Guard fix's iteration saw R2 settled and was told to name it when it repeats it.
    const gates = await codexLog(env);
    assert.equal(gates.length, 3);
    assert.ok(gates[2]!.prompt.includes('- R2 · accepted_risk · major · `b.txt`: The fix broke b. The user decided: accept the risk (Accepted over review_churn in iteration 2.)'), gates[2]!.prompt);
    assert.ok(gates[2]!.prompt.includes('An accepted risk stays settled: if you report the same defect again, even in different words, set `reopens` to its id.'));
    // Its reworded repeat was dropped: no stop, no Fix.
    const gate = await jobs.readGate('app', 'L-11', 3);
    assert.ok(gate !== undefined && 'verdict' in gate);
    assert.deepEqual(gate.dropped, [reworded]);
    // Fix 1 is a pointer line now, read as the heading it points to.
    assert.deepEqual((await taskFile(repo, 'L-11')).match(/^## Fix \d+.*?(?=$| \(full text: )/gmu), ['## Fix 1', '## Fix 2: Guard']);
    const notes = await mrNotes(jobs, (await jobs.read('app', 'L-11'))!);
    assert.ok(notes.includes(`${FINDINGS_HEADING}\n- R2 [major, accepted risk] \`b.txt\`: The fix broke b. — Accepted over review_churn in iteration 2.`), notes);
  } finally {
    await stop(served);
  }
});

test('recovery: a Claude blocker that reopens an accepted risk is dropped; the runner dies before the joint round\'s gate has a verdict; the restarted sf serve runs the gate alone', async () => {
  const env = await newEnv('ledger-resume-dropped', { SF_REVIEW: 'on', SF_GATE: 'codex', SF_GATE_LEVEL: 'full', SF_CODEX: fakeCodex });
  const repo = await newRepo(env, 'ledger-resume-dropped-repo', false);
  await putTask(env, repo, 'L-8', 'Greet the reader');
  await script(env, [
    { write: { 'README.md': 'hello world\n' }, text: 'Report of iteration 1' },
    { write: { 'README.md': 'hello reader\n' }, text: '| R1 | escalated | Should it greet in English or German? |' },
    { write: { '.software-factory/L-8.mr.md': mrText('feat(L-8): Greet the reader') }, text: 'prepared' },
  ]);
  const reopening = { ...ITEM, problem: 'The greeting is still English.', severity: 'blocker', reopens: 'R1' };
  await reviewScript(env, [{ output: FIX }, { output: { ...FIX, items: [reopening] } }]);
  // The gate of iteration 2's round never ends in time: its runner is killed while it waits.
  await codexScript(env, [{ output: CLEAN }, { delayMs: 30_000 }, { output: CLEAN }]);
  const jobs = new JobStore(env.state);
  const lock = join(env.state, 'jobs', 'app', 'L-8', 'runner.pid');
  const until = async (what: string, condition: () => Promise<boolean>): Promise<void> => {
    const deadline = Date.now() + 20_000;
    while (!(await condition())) {
      assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };
  let served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'L-8' });
    await waitFor(served, 'L-8', 'needs_human', 2);
    assert.equal((await runCli(env, ['settle', 'app', 'L-8', 'R1', 'accept'])).code, 0);
    await until('the gate to start and the review to end', async () => (await exists(join(env.home, 'fake-codex.log'))) && (await codexLog(env)).length === 2
      && (await jobs.readReview('app', 'L-8', 2)) !== undefined);
  } finally {
    await stop(served);
  }
  // The review is recorded; no gate verdict yet, so nothing of the round applied.
  const record = await jobs.readReview('app', 'L-8', 2);
  assert.ok(record !== undefined && 'verdict' in record);
  assert.deepEqual([record.verdict, record.dropped], ['fix', undefined]);
  assert.equal(await jobs.readGate('app', 'L-8', 2), undefined);
  const runner = Number((await readFile(lock, 'utf8')).trim().split(' ')[0]);
  process.kill(runner, 'SIGKILL');
  await until('the runner to end', async () => {
    try {
      process.kill(runner, 0);
      return false;
    } catch {
      return true;
    }
  });
  assert.equal((await jobs.read('app', 'L-8'))!.state, 'awaiting_review');

  // The restarted sf serve runs the gate alone (the dropped blocker does not count) and on to Clean.
  served = await serve(env);
  try {
    await waitFor(served, 'L-8', 'ready_for_human_review', 2);
    assert.equal((await codexLog(env)).length, 3);
    // The Claude review was not run again: the stored one counts, its blocker dropped.
    assert.equal((await reviewLog(env)).length, 2);
    const applied = await jobs.readReview('app', 'L-8', 2);
    assert.ok(applied !== undefined && 'verdict' in applied);
    assert.deepEqual(applied.dropped?.map((item) => item.reopens), ['R1']);
    const ready = await call(served, 'check', { workspace: 'app', ticket: 'L-8' });
    assert.deepEqual(ready.review.gate, { status: 'done', verdict: 'clean', summary: CLEAN.summary });
  } finally {
    await stop(served);
  }
});

test("a contest with the user's message: the Implementer cites the message, the entry is contested, the next review sees it settled", async () => {
  const env = await newEnv('ledger-user-message', { SF_REVIEW: 'on' });
  const repo = await newRepo(env, 'ledger-user-message-repo', false);
  await putTask(env, repo, 'L-9', 'Greet the reader');
  await script(env, [
    { write: { 'README.md': 'hello reader\n' }, text: 'Report of iteration 1' },
    { write: { '.software-factory/L-9.mr.md': mrText('feat(L-9): Greet the reader') }, text: 'prepared' },
    { write: { 'README.md': 'hello world\n' }, text: 'Report of iteration 2' },
    { write: { 'a.txt': 'a\n' }, text: '## Fix 2 items\n| R1 | contested | Done as the user message "greet the world again" asked. |' },
    { write: { '.software-factory/L-9.mr.md': mrText('feat(L-9): Greet the reader') }, text: 'prepared again' },
  ]);
  await reviewScript(env, [{ output: CLEAN }, { output: FIX }, { output: CLEAN }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'L-9' });
    await waitFor(served, 'L-9', 'ready_for_human_review', 1);
    const said = await runCli(env, ['say', 'app', 'L-9', 'Please', 'greet', 'the', 'world', 'again.']);
    assert.equal(said.code, 0, said.stderr);
    await waitFor(served, 'L-9', 'ready_for_human_review', 3);
    const [entry] = await new JobStore(env.state).readLedger('app', 'L-9');
    assert.deepEqual([entry!.id, entry!.status, entry!.evidence], ['R1', 'contested', 'user message "greet the world again"']);
    const reviews = await reviewLog(env);
    assert.equal(reviews.length, 3);
    const third = reviews[2]!.prompt;
    assert.match(third, /<settled_findings>\n- R1 · contested · major · `README\.md`: It greets the world\. Response: [^\n]* Evidence: user message "greet the world again"\n<\/settled_findings>/);
    assert.match(third, /<user_decisions>\n<user_message iteration="2" at="[^"]+">\nPlease greet the world again\.\n<\/user_message>\n<\/user_decisions>/);
  } finally {
    await stop(served);
  }
});

test('a contest citing a FIFO in the worktree: the turn ends and the job goes on (no blocked read), with no evidence for that path', { timeout: 180_000 }, async () => {
  const env = await newEnv('ledger-fifo', { SF_REVIEW: 'on' });
  const repo = await newRepo(env, 'ledger-fifo-repo', false);
  await putTask(env, repo, 'L-10', 'Greet the reader');
  await script(env, [
    { write: { 'README.md': 'hello world\n' }, text: 'Report of iteration 1' },
    { run: [['mkfifo', 'pipe']], text: '## Fix 1 items\n| R1 | contested | The greeting is right: pipe:1 |' },
    { write: { '.software-factory/L-10.mr.md': mrText('feat(L-10): Greet the reader') }, text: 'prepared' },
  ]);
  await reviewScript(env, [{ output: FIX }, { output: CLEAN }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'L-10' });
    await waitFor(served, 'L-10', 'ready_for_human_review', 2);
    const [entry] = await new JobStore(env.state).readLedger('app', 'L-10');
    assert.equal(entry!.id, 'R1');
    assert.notEqual(entry!.status, 'contested');
    assert.equal(entry!.evidence, '');
  } finally {
    await stop(served);
  }
});

test('a clean gate verdict settles the open majors of earlier rounds: at the Fix round limit the job goes on to MR preparation, no iteration_limit stop', async () => {
  // The gate alone: the ticket does not ask for the Claude review.
  const env = await newEnv('ledger-clean-settles', { SF_REVIEW: 'on', SF_CLAUDE_REVIEW: 'ticket', SF_GATE: 'codex', SF_CODEX: fakeCodex, SF_MAX_ITERATIONS: '2' });
  const repo = await newRepo(env, 'ledger-clean-settles-repo', false);
  await putTask(env, repo, 'L-10', 'Greet the reader');
  const second = { path: 'a.txt', problem: 'Empty.', expected: 'A line.', severity: 'major' };
  const third = { path: 'b.txt', problem: 'Missing.', expected: 'A file.', severity: 'major' };
  await script(env, [
    { write: { 'README.md': 'hello world\n' }, text: 'Report of iteration 1' },
    // No Fix table in either Report: every entry stays open.
    { write: { 'README.md': 'hello reader\n', 'a.txt': 'a line\n' }, text: 'Report of iteration 2' },
    { write: { 'b.txt': 'b\n' }, text: 'Report of iteration 3' },
    { write: { '.software-factory/L-10.mr.md': mrText('feat(L-10): Greet the reader') }, text: 'prepared' },
  ]);
  await codexScript(env, [{ output: { ...FIX, items: [ITEM, second] } }, { output: { ...FIX, items: [third] } }, { output: CLEAN }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'L-10' });
    await waitFor(served, 'L-10', 'ready_for_human_review', 3);
    const jobs = new JobStore(env.state);
    assert.equal((await jobs.read('app', 'L-10'))!.fixes, 2);
    assert.equal((await codexLog(env)).length, 3);
    const settled = 'Settled by the clean Codex verdict of iteration 3.';
    assert.deepEqual((await jobs.readLedger('app', 'L-10')).map((entry) => [entry.id, entry.status, entry.fixed_by_clean, entry.response]), [
      ['R1', 'fixed', 3, settled], ['R2', 'fixed', 3, settled], ['R3', 'fixed', 3, settled],
    ]);
    assert.ok(!(await jobs.readMrText('app', 'L-10'))!.includes(FINDINGS_HEADING));
  } finally {
    await stop(served);
  }
});

test('only a clean round settles: a clean Claude verdict beside the gate\'s fix leaves the open entry, which the joint Fix carries with the gate\'s item', async () => {
  const env = await newEnv('ledger-claude-clean', { SF_REVIEW: 'on', SF_GATE: 'codex', SF_GATE_LEVEL: 'full', SF_CODEX: fakeCodex });
  const repo = await newRepo(env, 'ledger-claude-clean-repo', false);
  await putTask(env, repo, 'L-11', 'Greet the reader');
  await script(env, [
    { write: { 'README.md': 'hello world\n' }, text: 'Report of iteration 1' },
    // No Fix table: R1 stays open.
    { write: { 'a.txt': '\n' }, text: 'Report of iteration 2' },
    { write: { 'README.md': 'hello reader\n', 'a.txt': 'a line\n' }, text: '| R1 | fixed | It greets the reader. |\n| R2 | fixed | It has a line. |' },
    { write: { '.software-factory/L-11.mr.md': mrText('feat(L-11): Greet the reader') }, text: 'prepared' },
  ]);
  const empty = { path: 'a.txt', problem: 'Empty.', expected: 'A line.', severity: 'major' };
  await reviewScript(env, [{ output: FIX }, { output: CLEAN }, { output: CLEAN }]);
  await codexScript(env, [{ output: CLEAN }, { output: { ...FIX, summary: 'a.txt is empty.', items: [empty] } }, { output: CLEAN }]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'L-11' });
    await waitFor(served, 'L-11', 'ready_for_human_review', 3);
    assert.ok((await taskFile(repo, 'L-11')).includes([
      '## Fix 2', '', 'Review by Claude: Looks right.', 'Review by Codex: a.txt is empty.', '',
      '1. [R1, major] `README.md`: It greets the world. Expected: It greets the reader. (raised by Claude)',
      '2. [R2, major] `a.txt`: Empty. Expected: A line. (raised by Codex)',
    ].join('\n')));
    const jobs = new JobStore(env.state);
    assert.deepEqual((await jobs.readLedger('app', 'L-11')).map((entry) => [entry.id, entry.status, entry.fixed_by_clean, entry.response]), [
      ['R1', 'fixed', undefined, 'It greets the reader.'], ['R2', 'fixed', undefined, 'It has a line.'],
    ]);
    assert.deepEqual([(await codexLog(env)).length, (await jobs.read('app', 'L-11'))!.gate_fixes], [3, 1]);
  } finally {
    await stop(served);
  }
});
