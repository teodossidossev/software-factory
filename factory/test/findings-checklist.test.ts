// Tests of the findings checklist and the recurring kinds (src/findings-checklist.ts and
// src/findings-kinds.ts) on fixture state directories: which ledger entries feed them (current and
// archived jobs; contested, dropped, nit, old, closed by a clean verdict, the factory's own scope and
// sensitive entries and the workspace's rules left out), the distil with a fake model (invented ids, the
// counts the factory makes itself, at most 12 kinds, generic texts only, the kinds of the last time, both
// files' formats), the cases that write nothing and keep the old files, a save that fails between the
// two, the kinds' file that cannot be read, GET api/checks, the daily refresh's conditions and failures,
// the setting, and the commands' lines.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, { chmod, constants, mkdir, mkdtemp, open, readdir, readFile, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { COMMANDS, answerLines, usageLines } from '../src/commands.js';
import { type Config, findingsChecklistSetting, loadConfig } from '../src/config.js';
import { type DashboardActions, startDashboard } from '../src/dashboard.js';
import { FactoryError } from '../src/errors.js';
import {
  checklistPath, type DistillOptions, type FindingsModel, type FindingsOutput, FindingsRefresh, distill, distillPrompt, isRealFinding, keptChecks,
  refreshDue, showChecklist, type SourceFinding, sourceFindings, startFindingsRefresh,
} from '../src/findings-checklist.js';
import { findingsPath, isGeneric, type Kind, kindId, MAX_KINDS, readKinds, type SavedKinds, type WorkspaceKinds, writeKinds } from '../src/findings-kinds.js';
import { type Job, JobStore } from '../src/jobs.js';
import { type LedgerEntry, RULE_PROBLEM_PREFIX, SCOPE_PROBLEM, SENSITIVE_PROBLEM } from '../src/ledger.js';
import { saveRegistry } from '../src/registry.js';

const DAY = 24 * 60 * 60_000;
const NOW = new Date();
const ago = (days: number): string => new Date(NOW.getTime() - days * DAY).toISOString();

async function stateDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'sf-findings-'));
}

function job(workspace: string, ticket: string, updated: string): Job {
  return {
    workspace, ticket, branch: `${ticket}-x`, base: 'main', base_commit: null, target_commit: null, worktree: null, prepared_commit: null,
    mr_attempts: 0, mr_conflict_turn: false, state: 'pushed', iteration: 2, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: null,
    created_at: updated, updated_at: updated, mr: null,
  } as Job;
}

function entry(id: string, extra: Partial<LedgerEntry> = {}): LedgerEntry {
  return {
    id, iteration: 1, reviewer: 'codex', severity: 'major', path: 'src/secret-place.ts', problem: `Problem ${id}.`, expected: `Expected ${id}.`, status: 'fixed',
    response: '', evidence: '', reopened: 0, asked: 1, caused_by: '', dispute: null, settled: null, ...extra,
  };
}

// A job directory (dir: its name, <ticket>.<stamp> when archived) with its ledger and, when
// ended is given, the meta.json of iteration 1 ending then.
async function jobDir(state: string, workspace: string, dir: string, ticket: string, ledger: LedgerEntry[], options: { ended?: string; updated?: string } = {}): Promise<void> {
  const path = join(state, 'jobs', workspace, dir);
  await mkdir(join(path, 'iterations', '001'), { recursive: true });
  await writeFile(join(path, 'job.json'), JSON.stringify(job(workspace, ticket, options.updated ?? ago(1))));
  await writeFile(join(path, 'ledger.json'), JSON.stringify(ledger));
  if (options.ended !== undefined) {
    await writeFile(join(path, 'iterations', '001', 'meta.json'), JSON.stringify({ iteration: 1, started_at: options.ended, ended_at: options.ended }));
  }
}

// count real findings of one time over the jobs J-1..J-<jobs> of workspace app, in blocks of
// ceil(count / jobs): the model reads them in job order, so E1.. are J-1's, then J-2's (12 over 3:
// E1-E4 J-1, E5-E8 J-2, E9-E12 J-3).
async function realFindings(state: string, count: number, jobs: number, ended = ago(2)): Promise<void> {
  const per = Math.ceil(count / jobs);
  for (let n = 1; n <= jobs; n += 1) {
    const ledger: LedgerEntry[] = [];
    for (let i = (n - 1) * per + 1; i <= Math.min(count, n * per); i += 1) {
      ledger.push(entry(`R${i}`, { problem: `Finding ${i} problem.`, expected: `Finding ${i} expected.` }));
    }
    await jobDir(state, 'app', `J-${n}`, `J-${n}`, ledger, { ended });
  }
}

const fakeModel = (output: FindingsOutput, calls: Array<{ prompt: string; model: string | undefined; cwd: string }> = []): FindingsModel => async (prompt, options) => {
  calls.push({ prompt, model: options.model, cwd: options.cwd });
  return { ok: true, output, costUsd: 0, model: 'fake', startedAt: NOW.toISOString(), endedAt: NOW.toISOString() };
};
const failingModel: FindingsModel = async () => ({ ok: false, message: 'The findings checklist ended with error_max_turns.', model: null, startedAt: '', endedAt: '' });

const options = (state: string, call: FindingsModel): DistillOptions => ({ stateDir: state, model: 'review-model', claudePath: undefined, call, now: () => NOW });

// One answer of the model. It continues no kind unless it says so.
type Answered = FindingsOutput['checks'][number];
const answer = (text: string, entries: string[], extra: Partial<Answered> = {}): Answered => ({ text, entries, check: 'review', continues: '', ...extra });

const source = (ticket: string, extra: Partial<SourceFinding> = {}): SourceFinding => (
  { job: ticket, run: ago(9), iteration: 1, finding: 'R1', path: 'src/secret-place.ts', problem: 'A problem.', expected: 'An expected text.', at: ago(1), ...extra });
// The findings E1, E2 and so on, each of the ticket at its place.
const sources = (...tickets: string[]): SourceFinding[] => tickets.map((ticket, index) => source(ticket, { finding: `R${index + 1}`, problem: `p${index + 1}` }));

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
const DATE = NOW.toISOString().slice(0, 10);

// The kinds and the list of the workspace app as they are saved.
const bothFiles = (state: string): Promise<string[]> => Promise.all((['json', 'md'] as const).map((extension) => readFile(findingsPath(state, 'app', extension), 'utf8')));
const savedKinds = async (state: string): Promise<SavedKinds> => {
  const file = await readKinds(state, 'app');
  assert.equal(file.state, 'kinds');
  return (file as Extract<typeof file, { state: 'kinds' }>).saved;
};
const setAge = (path: string, days: number): Promise<void> => utimes(path, new Date(ago(days)), new Date(ago(days)));

// Runs work while the file at path cannot be replaced.
async function unsaved(path: string, work: () => Promise<void>): Promise<void> {
  const move = fs.rename;
  const failing = mock.method(fs, 'rename', async (from: string, to: string) => (to === path ? Promise.reject(new Error('disk full')) : move(from, to)));
  syncBuiltinESMExports();
  try {
    await work();
  } finally {
    failing.mock.restore();
    syncBuiltinESMExports();
  }
}

// The answer of GET api/checks of a dashboard over the state, with these workspaces registered.
async function checksOf(state: string, ...workspaces: string[]): Promise<WorkspaceKinds[]> {
  const configRoot = await mkdtemp(join(tmpdir(), 'sf-findings-config-'));
  await saveRegistry({ workspaces: Object.fromEntries(workspaces.map((name) => [name, { read_checkout: configRoot }])) }, configRoot);
  const workflowEditor = { config: loadConfig({ HOME: configRoot, SF_STATE_DIR: state }), configRoot };
  const dashboard = await startDashboard(0, state, new JobStore(state), {} as DashboardActions, undefined, { workflowEditor });
  try {
    return await (await fetch(new URL('api/checks', dashboard.url))).json() as WorkspaceKinds[];
  } finally {
    await dashboard.close();
  }
}

test('only real findings feed the checklist: fixed blocker and major entries of the Claude review and the Codex gate, of current and archived jobs, of the last 30 days', async () => {
  const state = await stateDir();
  await jobDir(state, 'app', 'A-1', 'A-1', [
    entry('R1', { problem: 'Real gate finding.' }),
    entry('R2', { reviewer: 'claude', severity: 'blocker', problem: 'Real review finding.' }),
    entry('R3', { status: 'contested' }),
    entry('R4', { status: 'left' }),
    entry('R5', { status: 'accepted_risk' }),
    entry('R6', { status: 'open' }),
    entry('R7', { severity: 'nit' }),
    entry('R8', { fixed_by_clean: 2 }),
    entry('R9', { problem: SCOPE_PROBLEM }),
    entry('R10', { problem: SENSITIVE_PROBLEM }),
    entry('R11', { reviewer: 'simplify' }),
    entry('R12', { reviewer: 'user', status: 'user_fix' }),
    // A rule of the workspace found it, and a reviewer raised it in the same round.
    entry('R13', { reviewer: 'claude', problem: `${RULE_PROBLEM_PREFIX}no-console.` }),
  ], { ended: ago(3) });
  // Archived: its directory is <ticket>.<stamp>; the entry's time is the job's last change (no meta.json).
  await jobDir(state, 'app', 'A-0.20261101T080000Z', 'A-0', [entry('R1', { problem: 'Archived finding.' })], { updated: ago(10) });
  // A-1's earlier run, archived at a restart: the same ticket.
  await jobDir(state, 'app', 'A-1.20261102T080000Z', 'A-1', [entry('R1', { problem: 'Earlier run finding.' })], { updated: ago(5) });
  // Old: its iteration ended 40 days ago.
  await jobDir(state, 'app', 'A-OLD', 'A-OLD', [entry('R1', { problem: 'Old finding.' })], { ended: ago(40) });
  // Another workspace's.
  await jobDir(state, 'other', 'O-1', 'O-1', [entry('R1', { problem: 'Other workspace finding.' })], { ended: ago(1) });
  // An unreadable ledger gives nothing.
  await mkdir(join(state, 'jobs', 'app', 'BAD'), { recursive: true });
  await writeFile(join(state, 'jobs', 'app', 'BAD', 'job.json'), JSON.stringify(job('app', 'BAD', ago(1))));
  await writeFile(join(state, 'jobs', 'app', 'BAD', 'ledger.json'), '{');

  const found = await sourceFindings(new JobStore(state), 'app', NOW);
  assert.deepEqual(found.map((finding) => [finding.job, finding.problem]), [
    ['A-0', 'Archived finding.'],
    // A restarted ticket's archived run and its present one are one ticket.
    ['A-1', 'Earlier run finding.'],
    ['A-1', 'Real gate finding.'],
    ['A-1', 'Real review finding.'],
  ]);
  const checksFrom = (...entries: string[]) => keptChecks({ checks: [answer('Test the new path.', entries)] }, found).checks;
  assert.deepEqual(checksFrom('E2', 'E3', 'E4'), [], 'three findings of one ticket');
  assert.deepEqual(checksFrom('E1', 'E2', 'E3'), [{ text: 'Test the new path.', findings: 3, jobs: 2 }]);
  assert.deepEqual(found.slice(0, 2).map(({ run, iteration, finding, path }) => ({ run, iteration, finding, path })),
    [ago(10), ago(5)].map((run) => ({ run, iteration: 1, finding: 'R1', path: 'src/secret-place.ts' })), 'each with its own run');
  assert.deepEqual([entry('R1', { fixed_by_clean: 0 }), entry('R1', { problem: `${RULE_PROBLEM_PREFIX}no-console.` }), entry('R1')].map(isRealFinding), [false, false, true]);
});

test('the prompt gives the findings as E<n> with one key J<m> for each ticket and their two texts only, in one line of at most 600 characters each; it has the kinds of the last time as K<n> with their sentence only', () => {
  const findings = [
    source('X-1', { problem: 'P one.', expected: 'E one.', run: ago(20) }),
    source('X-2', { problem: 'P two.', expected: 'E two.' }),
    source('X-1', { problem: 'P   three\nlines.', expected: 'E three.', run: ago(3) }),
  ];
  const prompt = distillPrompt(findings);
  assert.ok(prompt.includes('{"id":"E1","job":"J1","problem":"P one.","expected":"E one."}'));
  assert.ok(prompt.includes('{"id":"E2","job":"J2","problem":"P two.","expected":"E two."}'));
  assert.ok(prompt.includes('{"id":"E3","job":"J1","problem":"P three lines.","expected":"E three."}'));
  assert.ok(!prompt.includes('X-1') && !prompt.includes('secret-place'));
  assert.match(prompt, /no ticket ids, no file or directory paths/);
  assert.doesNotMatch(prompt, /last_kinds/);

  const again = distillPrompt(findings, ['Test every new error path.', 'Name the case in the message.']);
  assert.ok(again.includes('<last_kinds>\n{"id":"K1","text":"Test every new error path."}\n{"id":"K2","text":"Name the case in the message."}\n</last_kinds>'));
  assert.ok(!again.includes('kind-') && !again.includes('X-1') && !again.includes('secret-place'));

  // What a text itself names stays, and a long one is cut.
  const named = distillPrompt([source('X-9', { problem: 'src/named.ts breaks what X-7 made.', expected: 'x'.repeat(601) })]);
  assert.ok(named.includes(`{"id":"E1","job":"J1","problem":"src/named.ts breaks what X-7 made.","expected":"${'x'.repeat(599)}…"}`));
  assert.ok(!named.includes('X-9') && !named.includes('secret-place'));
});

test('the factory keeps a check only with a generic text and 3 real cited findings from 2 tickets, counts them itself, the most first, at most 12', () => {
  const findings = sources('A', 'A', 'B', 'B', 'C', 'A');
  const output: FindingsOutput = {
    checks: [
      answer('Test every new error path.', ['E1', 'E3', 'E4', 'E99', 'X']),
      answer('  Name   the  failure\n in the message. ', ['E1', 'E2', 'E3', 'E4', 'E5']),
      answer('Invented ids do not count.', ['E1', 'E77', 'E88', 'E3']),
      answer('One job is not enough.', ['E1', 'E2', 'E6']),
      answer('Repeated ids count once.', ['E1', 'E1', 'E3', ' E3']),
      answer('Check SF-318 again.', ['E1', 'E3', 'E5']),
      answer('Update src/cli.ts too.', ['E1', 'E3', 'E5']),
      answer('Keep cli.ts small.', ['E1', 'E3', 'E5']),
      answer('Call `readLedger` once.', ['E1', 'E3', 'E5']),
      answer('Use readLedger once.', ['E1', 'E3', 'E5']),
      answer('Read fixed_by_clean first.', ['E1', 'E3', 'E5']),
      answer('Never call load() twice.', ['E1', 'E3', 'E5']),
      answer(`${'Long '.repeat(50)}text.`, ['E1', 'E3', 'E5']),
    ],
  };
  const { checks, dropped } = keptChecks(output, findings);
  assert.deepEqual(checks, [
    { text: 'Name the failure in the message.', findings: 5, jobs: 3 },
    { text: 'Test every new error path.', findings: 3, jobs: 2 },
  ]);
  assert.equal(dropped, 11);

  const many: FindingsOutput = { checks: Array.from({ length: 15 }, (_, index) => answer(`Check number ${index + 1}.`, index === 14 ? ['E1', 'E2', 'E3', 'E4'] : ['E1', 'E3', 'E5'])) };
  const kept = keptChecks(many, findings);
  assert.equal(kept.checks.length, MAX_KINDS);
  assert.equal(kept.checks[0]!.text, 'Check number 15.');
  assert.equal(kept.dropped, 3);
});

test('a kind needs two tickets, and a restarted ticket is one; its ID is made from its sentence alone', () => {
  const kindsOf = (findings: SourceFinding[]) => keptChecks({ checks: [answer('Test every new error path.', ['E1', 'E2', 'E3'])] }, findings).kinds.map(({ findings: found, tickets }) => [found, tickets]);
  // Two findings of the ticket's archived run and one of its present one.
  const restarted = [source('A', { run: ago(20) }), source('A', { run: ago(20), finding: 'R2' }), source('A')];
  assert.deepEqual(kindsOf(restarted), []);
  assert.deepEqual(kindsOf([restarted[0]!, restarted[2]!, source('B')]), [[3, 2]]);

  const { kinds } = keptChecks({ checks: [answer('Test every new error path.', ['E1', 'E2', 'E3']), answer('Name the case in the message.', ['E1', 'E2', 'E3'])] }, sources('A', 'A', 'B'));
  assert.deepEqual(kinds.map(({ id, sentence }) => [id, sentence]), [
    [`kind-${sha('Test every new error path.').slice(0, 12)}`, 'Test every new error path.'], [`kind-${sha('Name the case in the message.').slice(0, 12)}`, 'Name the case in the message.'],
  ]);
  assert.match(kinds[0]!.id, /^kind-[0-9a-f]{12}$/);
  assert.notEqual(kinds[0]!.id, kinds[1]!.id);
});

const LAST = ['Test every new error path.', 'Name the case in the message.'];
test('an answer belongs to the last kind that has its sentence, else to the one that it names, which only the first such answer continues; answers of one kind are joined before the threshold, and the first decides what could check it', () => {
  // E1 to E6 and E7 to E12 are two groups that share nothing, each of two tickets.
  const findings = sources('A', 'A', 'B', 'C', 'C', 'D', 'A', 'A', 'B', 'C', 'C', 'D');
  const [first, second] = [['E1', 'E2', 'E3'], ['E7', 'E8', 'E9']] as const;
  const kindsOf = (...checks: Answered[]) => keptChecks({ checks }, findings, LAST).kinds.map(({ id, sentence, check, findings: count, tickets }) => [id, sentence, check, count, tickets]);
  const kind = (sentence: string, count = 3, tickets = 2, check = 'review') => [kindId(sentence), sentence, check, count, tickets];
  const [k1, k2] = LAST as [string, string];
  const cases: Array<[string, Answered[], unknown[]]> = [
    ['another sentence: K1 keeps its ID and its sentence', [answer('Try each failure once.', [...first, 'E4'], { continues: 'K1' })], [kind(k1, 4, 3)]],
    ['spaces around the name', [answer('Try each failure once.', [...first], { continues: ' K1 ' })], [kind(k1)]],
    ['a sentence with a path claims nothing', [answer('Try src/a.ts once.', [...first], { continues: 'K1' }), answer('Try each failure once.', [...second], { continues: 'K1' })], [kind(k1)]],
    ['two continue K1', [answer('Try each failure once.', [...first], { continues: 'K1' }), answer('Try each fault twice.', [...second], { continues: 'K1' })], [kind(k1), kind('Try each fault twice.')]],
    ['two continue K1, the first with its sentence', [answer(k1, [...first], { continues: 'K1' }), answer('Try each fault twice.', [...second], { continues: 'K1' })], [kind(k1), kind('Try each fault twice.')]],
    ['an unknown kind', [answer('Try each failure once.', [...first], { continues: 'K9' })], [kind('Try each failure once.')]],
    ['one sentence and one shared finding', [answer('Try each failure once.', [...first]), answer('Try each failure once.', ['E3', 'E4', 'E5'])], [kind('Try each failure once.', 5, 3)]],
    ['K1\'s sentence without a name', [answer(k1, [...first])], [kind(k1)]],
    ['K1 is free for the first that names it after its sentence without a name', [answer(k1, [...first]), answer('Try each failure once.', [...second], { continues: 'K1' })], [kind(k1, 6)]],
    ['K1\'s name and K2\'s sentence', [answer(k2, [...first], { continues: 'K1' })], [kind(k2)]],
    ['K1 is free after that', [answer(k2, [...first], { continues: 'K1' }), answer('Try each failure once.', [...second], { continues: 'K1' })], [kind(k2), kind(k1)]],
    ['the sentence of an earlier answer that continued K1', [answer('Try each failure once.', ['E1', 'E2'], { continues: 'K1' }), answer('Try each failure once.', ['E3'], { continues: 'K2' })], [kind(k1)]],
    ['one ticket each, two together', [answer('Try each failure once.', ['E1', 'E2'], { check: 'rule' }), answer('Try each failure once.', ['E3'])], [kind('Try each failure once.', 3, 2, 'rule')]],
  ];
  for (const [name, answers, expected] of cases) {
    assert.deepEqual(kindsOf(...answers), expected, name);
  }
  // Answers that became one kind are not dropped.
  assert.equal(keptChecks({ checks: [answer(k1, [...first]), answer(k1, ['E4']), answer('Too thin.', ['E1'])] }, findings, LAST).dropped, 1);
  // The findings of the answer that was left out are in no kind.
  const { kinds } = keptChecks({ checks: [answer('Try src/a.ts once.', [...first], { continues: 'K1' }), answer('Try each failure once.', [...second], { continues: 'K1' })] }, findings, LAST);
  assert.deepEqual(kinds[0]!.places.map(({ finding }) => finding), ['R9', 'R8', 'R7']);
});

test('a generic text: no ticket id, path, file name or code', () => {
  for (const text of ['Test every new error path.', 'Say what the user sees when the request fails.', "Don't leave a timer running after close."]) {
    assert.equal(isGeneric(text), true, text);
  }
  for (const text of ['Check edge cases, e.g. empty input, i.e. nothing at all.', 'Name the error, the cause, etc. before the fix.',
    'Test the API error paths. Then check the UI in a narrow window.', 'Before the handover: Run every test once.', "Don't leave the user's timer running.",
    'Run the tests a 2nd time after the 1st fix, and keep under 10 steps.']) {
    assert.equal(isGeneric(text), true, text);
  }
  for (const text of [
    '', 'Fix ABC-123 first.', 'Fix SF318 first.', 'Fix sf318 first.', 'Fix Sf318 first.', 'Fix abc-123 first.', 'Fix 318sf first.', 'Upgrade to utf8 first.', 'See docs/guide.', 'Edit config.json.', 'Load the ontology.ttl fixture.', 'Never commit .env files.', 'Use a && b; then.', 'x => y',
    'Run `npm test`.', 'Set maxTurns.', 'Read it through JobStore.', 'Use SF_REVIEW_MODEL.', 'Call it()', 'Use job.ticket.',
    'Check Makefile before handing over.', 'Makefile targets must pass.', 'Set the "strict" flag.', "Set the 'strict' flag.",
    'Run the Cypress specs serially.', 'Update the Turtle fixtures.',
    // Symbols that are not plain text's.
    'Keep the list [0] safe.', 'Use a * b.', 'Pass -f to force it.', 'Check !done first.', 'Use 0x1F as the mask.', 'Cover 50% of the cases.', 'Use a & b.', 'Mention @owner.',
  ]) {
    assert.equal(isGeneric(text), false, text);
  }
});

test('code is told by its shape, not by its words: ordinary English words such as if and class pass, an identifier with a call does not', () => {
  for (const text of ['If the request fails, add a test.', 'Check that every class has a label.']) {
    assert.equal(isGeneric(text), true, text);
  }
  assert.equal(isGeneric('call fooBar() first'), false);
});

test('identifier shapes are told with Unicode letters too, while accented plain words pass', () => {
  for (const text of ['Check that every résumé has a date.', 'Keep the café menu in sync with the API.', 'Name every état of the form.']) {
    assert.equal(isGeneric(text), true, text);
  }
  for (const text of [
    'call résuméValeur first', 'use foo_βar carefully', 'call résuméÉtat first', 'read it through ÉtatStore', 'call éditer() first', 'Fix ÄBC-12 first.', 'Open ÜBER7 first.',
    'XMLParser reads the input.', 'Read the Ölçü value.',
  ]) {
    assert.equal(isGeneric(text), false, text);
  }
});

test('sf findings distill writes the checklist from the kept checks: the generated line, then one line per check with its count, 0600', async () => {
  const state = await stateDir();
  await realFindings(state, 12, 3);
  const calls: Array<{ prompt: string; model: string | undefined; cwd: string }> = [];
  const output: FindingsOutput = {
    checks: [
      answer('Cover each new branch with a test.', ['E3', 'E4', 'E5', 'E6'], { check: 'code' }),
      answer('Name the case in the error message.', ['E5', 'E6', 'E7', 'E8', 'E9', 'E404']),
      answer('Only one job.', ['E1', 'E2', 'E4']),
    ],
  };
  const result = await distill('app', options(state, fakeModel(output, calls)));
  const path = checklistPath(state, 'app');
  assert.deepEqual(result, { workspace: 'app', path, written: true, findings: 12, jobs: 3, checks: 2, dropped: 1, existing: false });
  assert.equal(await readFile(path, 'utf8'), [
    `<!-- generated ${NOW.toISOString().slice(0, 10)} from 12 findings in 3 jobs -->`,
    '- Name the case in the error message. (5)',
    '- Cover each new branch with a test. (4)',
    '',
  ].join('\n'));
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.model, 'review-model');
  assert.equal(calls[0]!.cwd, join(state, 'findings', 'session'));
  assert.ok(!calls[0]!.prompt.includes('secret-place'));
  const shown = await showChecklist(state, 'app');
  assert.equal(shown.age_days, 0);
  assert.deepEqual(answerLines(COMMANDS.findingsShow, shown as never, {}).lines.slice(-1), [`${path} (written today)`]);
  assert.match(answerLines(COMMANDS.findingsDistill, result as never, {}).lines[0]!, /^Wrote the findings checklist of app: 2 checks from 12 findings in 3 jobs/);

  // The kinds beside it, for their owner only, with the hash of the list's text. No folder of a job is named.
  const kindsPath = findingsPath(state, 'app', 'json');
  assert.equal((await stat(kindsPath)).mode & 0o777, 0o600);
  const place = (ticket: string, n: number): Kind['places'][number] => ({ ticket, run: ago(1), iteration: 1, finding: `R${n}`, path: 'src/secret-place.ts' });
  const example = (ticket: string, n: number): Kind['examples'][number] => ({ ticket, problem: `Finding ${n} problem.` });
  assert.deepEqual(JSON.parse(await readFile(kindsPath, 'utf8')), {
    schema_version: 1, date: DATE, list_sha256: sha(await readFile(path, 'utf8')), findings: 12, tickets: 3,
    kinds: [
      {
        id: kindId('Name the case in the error message.'), sentence: 'Name the case in the error message.', check: 'review', findings: 5, tickets: 2,
        examples: [example('J-3', 9), example('J-2', 8), example('J-2', 7)], places: [place('J-3', 9), place('J-2', 8), place('J-2', 7), place('J-2', 6), place('J-2', 5)],
      },
      {
        id: kindId('Cover each new branch with a test.'), sentence: 'Cover each new branch with a test.', check: 'code', findings: 4, tickets: 2,
        examples: [example('J-2', 6), example('J-2', 5), example('J-1', 4)], places: [place('J-2', 6), place('J-2', 5), place('J-1', 4), place('J-1', 3)],
      },
    ],
  });
  assert.deepEqual((await readdir(join(state, 'findings'))).sort(), ['app.json', 'app.md', 'session']);

  // The next grouping sees their sentences, and a kind that was away comes back with its ID.
  const branch = 'Cover each new branch with a test.';
  await distill('app', options(state, fakeModel({ checks: [answer('Say which case failed.', ['E5', 'E6', 'E9'], { continues: 'K1' })] }, calls)));
  assert.match(calls[1]!.prompt, /\{"id":"K1","text":"Name the case in the error message\."\}\n\{"id":"K2","text":"Cover each new branch with a test\."\}/);
  assert.deepEqual((await savedKinds(state)).kinds.map(({ id, sentence, findings }) => [id, sentence, findings]), [[kindId('Name the case in the error message.'), 'Name the case in the error message.', 3]]);
  await distill('app', options(state, fakeModel({ checks: [answer(branch, ['E3', 'E4', 'E5'])] }, calls)));
  assert.ok(!calls[2]!.prompt.includes(branch));
  assert.deepEqual((await savedKinds(state)).kinds.map(({ id, sentence }) => [id, sentence]), [[kindId(branch), branch]]);
});

test('105 findings of one kind: every one counts, the 100 newest have their place, and the 3 newest are the examples, with their problem cut at 600 characters, in the saved file and in GET api/checks', async () => {
  const state = await stateDir();
  // Finding n has version n, which ended a quarter of a day after the one before. The archived run of T-0
  // has every second of that ticket's findings.
  const runs: Array<{ dir: string; ticket: string; created: string; has: (n: number) => boolean }> = [
    { dir: 'T-0.20261101T080000Z', ticket: 'T-0', created: ago(29), has: (n) => n % 6 === 0 }, { dir: 'T-0', ticket: 'T-0', created: ago(1), has: (n) => n % 6 === 3 },
    { dir: 'T-1', ticket: 'T-1', created: ago(28), has: (n) => n % 3 === 1 }, { dir: 'T-2.20261105T080000Z', ticket: 'T-2', created: ago(27), has: (n) => n % 3 === 2 },
  ];
  const numbers = Array.from({ length: 105 }, (_, index) => index + 1);
  const problem = (n: number): string => (n === 105 ? 'a'.repeat(601) : n === 104 ? 'b'.repeat(600) : `Problem ${n}.`);
  for (const { dir, ticket, created, has } of runs) {
    const own = numbers.filter(has);
    await jobDir(state, 'app', dir, ticket, own.map((n) => entry(`R${n}`, { iteration: n, path: `src/p${n}.ts`, problem: problem(n) })), { updated: created });
    for (const n of own) {
      const folder = join(state, 'jobs', 'app', dir, 'iterations', String(n).padStart(3, '0'));
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, 'meta.json'), JSON.stringify({ iteration: n, ended_at: ago(28 - n / 4) }));
    }
  }
  const cited = [...numbers].reverse().map((n) => `E${n}`);
  await distill('app', options(state, fakeModel({ checks: [answer('Test every new error path.', [...cited, 'E1', 'E105'], { check: 'rule' })] })));

  const runOf = (n: number) => runs.find(({ has }) => has(n))!;
  const examples = [{ ticket: 'T-0', problem: `${'a'.repeat(599)}…` }, { ticket: 'T-2', problem: 'b'.repeat(600) }, { ticket: 'T-1', problem: 'Problem 103.' }];
  const saved = await savedKinds(state);
  assert.deepEqual([saved.findings, saved.tickets, saved.kinds.map(({ findings, tickets }) => [findings, tickets])], [105, 3, [[105, 3]]]);
  assert.deepEqual(saved.kinds[0]!.examples, examples);
  assert.deepEqual(saved.kinds[0]!.places, numbers.slice(5).reverse().map((n) => ({ ticket: runOf(n).ticket, run: runOf(n).created, iteration: n, finding: `R${n}`, path: `src/p${n}.ts` })));
  const { id, sentence } = saved.kinds[0]!;
  assert.deepEqual(await checksOf(state, 'app'), [{ workspace: 'app', state: 'kinds', date: DATE, findings: 105, tickets: 3, kinds: [{ id, sentence, check: 'rule', findings: 105, tickets: 3, examples }] }]);
});

test('two answers with one new sentence, each of one ticket, are one saved kind with what the first says of a check, also in GET api/checks', async () => {
  const state = await stateDir();
  await realFindings(state, 10, 2);
  const text = 'Test every new error path.';
  await distill('app', options(state, fakeModel({ checks: [answer(text, ['E1', 'E2'], { check: 'rule' }), answer(text, ['E6'], { check: 'review' })] })));
  assert.deepEqual((await savedKinds(state)).kinds.map(({ check, findings, tickets }) => [check, findings, tickets]), [['rule', 3, 2]]);
  assert.deepEqual((await checksOf(state, 'app'))[0]!.kinds.map(({ check, findings, tickets }) => [check, findings, tickets]), [['rule', 3, 2]]);
});

// One grouping of app's findings that makes one kind with this sentence, which every call can change.
const group = (state: string, sentence: string): ReturnType<typeof distill> => distill('app', options(state, fakeModel({ checks: [answer(sentence, ['E3', 'E4', 'E5'])] })));

test('the kinds and the list stay byte for byte when the model fails, when nothing passes the threshold and with too few findings', async () => {
  const state = await stateDir();
  await realFindings(state, 10, 3);
  await group(state, 'Test every new error path.');
  const before = await bothFiles(state);
  await assert.rejects(distill('app', options(state, failingModel)));
  assert.equal((await distill('app', options(state, fakeModel({ checks: [answer('Too thin.', ['E1', 'E2'])] })))).reason, 'no_check');
  await realFindings(state, 9, 3);
  assert.equal((await distill('app', options(state, fakeModel({ checks: [] })))).reason, 'too_few_findings');
  assert.deepEqual(await bothFiles(state), before);
});

test('a save that fails: without the kinds no list is written; kinds without their list ask for the next pass, unless the saved list has the same text', async () => {
  const state = await stateDir();
  await realFindings(state, 10, 3);
  const [kinds, list] = [findingsPath(state, 'app', 'json'), checklistPath(state, 'app')];
  await group(state, 'Test every new error path.');
  const before = await bothFiles(state);
  assert.equal(await refreshDue(state, 'app', NOW), false);

  await unsaved(kinds, () => assert.rejects(group(state, 'Name the case in the message.'), /disk full/));
  assert.deepEqual(await bothFiles(state), before);
  assert.equal(await refreshDue(state, 'app', NOW), false);

  // The same text on the same day: the saved list belongs to the new kinds, although it is older.
  const same = answer('Test every new error path.', ['E4', 'E5', 'E6'], { check: 'rule' });
  await unsaved(list, () => assert.rejects(distill('app', options(state, fakeModel({ checks: [same] }))), /disk full/));
  const [newKinds, oldList] = await bothFiles(state);
  assert.deepEqual([newKinds === before[0], oldList === before[1], (await savedKinds(state)).kinds[0]!.check], [false, true, 'rule']);
  await setAge(list, 1);
  assert.equal(await refreshDue(state, 'app', NOW), false, 'they belong together');

  // Another text on the same day: they do not belong together, also with one time for both files.
  await unsaved(list, () => assert.rejects(group(state, 'Name the case in the message.'), /disk full/));
  const between = await bothFiles(state);
  assert.deepEqual([between[1] === before[1], (await savedKinds(state)).date, (await savedKinds(state)).kinds[0]!.sentence], [true, DATE, 'Name the case in the message.']);
  assert.equal(await refreshDue(state, 'app', NOW), true, 'the list is older');
  await setAge(list, 0);
  await setAge(kinds, 0);
  assert.equal(await refreshDue(state, 'app', NOW), true, 'both have one time');

  // Each shows as it is saved until a pass saves both, once.
  assert.deepEqual([(await checksOf(state, 'app'))[0]!.kinds[0]!.sentence, (await showChecklist(state, 'app')).text], ['Name the case in the message.', before[1]]);
  let calls = 0;
  const refresh = new FindingsRefresh({
    stateDir: state, workspaces: async () => ['app'], now: () => NOW, log: () => undefined, error: (line) => assert.fail(line),
    distill: () => {
      calls += 1;
      return group(state, 'Name the case in the message.');
    },
  });
  await refresh.pass();
  await refresh.pass();
  assert.deepEqual([calls, await refreshDue(state, 'app', NOW)], [1, false]);
  assert.equal((await savedKinds(state)).list_sha256, sha(await readFile(list, 'utf8')));
});

test('a file of kinds that does not pass its schema, a link, a folder and one without the right to read it cannot be read: a refresh is due from 10 findings on, also beside a fresh list of theirs; a missing one is none and as due', async () => {
  const state = await stateDir();
  await realFindings(state, 10, 3);
  await group(state, 'Test every new error path.');
  const path = findingsPath(state, 'app', 'json');
  const valid = await savedKinds(state);
  const [kind] = valid.kinds as [Kind];
  const [place, ...places] = kind.places as [Kind['places'][number], ...Kind['places']];
  const withKind = (change: Partial<Kind>): object => ({ ...valid, kinds: [{ ...kind, ...change }] });
  const invalid: Array<[string, object]> = [
    ['an impossible day', { ...valid, date: '2026-02-30' }], ['a time', { ...valid, date: NOW.toISOString() }],
    ['a name in the sentence', withKind({ sentence: 'Read it through JobStore.', id: kindId('Read it through JobStore.') })],
    ['no kinds', { ...valid, kinds: [] }], ['one ID twice', { ...valid, kinds: [kind, kind] }],
    ['an ID of another sentence', withKind({ id: 'kind-0123456789ab' })],
    ...Object.entries({ ticket: '', run: 'yesterday', iteration: -1, finding: '7', path: 7 }).map(([field, value]): [string, object] => [`the place's ${field}`, withKind({ places: [{ ...place, [field]: value }, ...places] })]),
    ['the folder of a job', withKind({ places: [{ ...place, dir: 'J-1' } as typeof place] })],
    ['an example of 601 characters', withKind({ examples: [{ ticket: 'J-1', problem: 'x'.repeat(601) }] })],
    ['a check of another name', withKind({ check: 'model' as Kind['check'] })], ['another version', { ...valid, schema_version: 2 }], ['half a finding', { ...valid, findings: 1.5 }], ['a short hash', { ...valid, list_sha256: 'abc' }],
  ];
  const stands = async (name: string, expected: 'kinds' | 'none' | 'unreadable'): Promise<void> => {
    assert.deepEqual([(await readKinds(state, 'app')).state, await refreshDue(state, 'app', NOW)], [expected, expected !== 'kinds'], name);
  };
  await stands('as it was saved', 'kinds');
  for (const [name, content] of invalid) {
    await writeFile(path, JSON.stringify(content));
    await stands(name, 'unreadable');
  }
  await writeFile(path, '{');
  await stands('no JSON', 'unreadable');
  await writeFile(path, JSON.stringify(valid));
  await chmod(path, 0);
  await stands('no right to read it', 'unreadable');
  await rm(path);
  const elsewhere = join(state, 'elsewhere.json');
  await writeFile(elsewhere, JSON.stringify(valid));
  await symlink(elsewhere, path);
  await stands('a link', 'unreadable');
  // A grouping puts a file in its place and starts with no kinds of the last time.
  const calls: Array<{ prompt: string; model: string | undefined; cwd: string }> = [];
  await distill('app', options(state, fakeModel({ checks: [answer('Test every new error path.', ['E3', 'E4', 'E5'])] }, calls)));
  assert.doesNotMatch(calls[0]!.prompt, /last_kinds/);
  await stands('made again', 'kinds');
  assert.equal(await readFile(elsewhere, 'utf8'), JSON.stringify(valid));
  await rm(path);
  await mkdir(path);
  await stands('a folder', 'unreadable');
  await rm(path, { recursive: true });
  await stands('missing', 'none');
  await realFindings(state, 9, 3);
  assert.equal(await refreshDue(state, 'app', NOW), false, '9 findings');
});

test('under 10 findings, or no surviving check, or a failed model call: no file written and the old file kept', async () => {
  const state = await stateDir();
  const path = checklistPath(state, 'app');
  await mkdir(join(state, 'findings'), { recursive: true });
  await writeFile(path, 'old checklist\n');

  await realFindings(state, 9, 3);
  const calls: Array<{ prompt: string; model: string | undefined; cwd: string }> = [];
  const few = await distill('app', options(state, fakeModel({ checks: [] }, calls)));
  assert.equal(few.written, false);
  assert.equal(few.reason, 'too_few_findings');
  assert.equal(few.existing, true);
  assert.equal(calls.length, 0);
  assert.match(answerLines(COMMANDS.findingsDistill, few as never, {}).lines.join('\n'), /only 9 findings in 3 jobs of the last 30 days; it takes 10\.\nThe checklist from before is kept/);

  await realFindings(state, 10, 3);
  const none = await distill('app', options(state, fakeModel({ checks: [answer('Too thin.', ['E1', 'E2']), answer('Path in src/x.ts.', ['E1', 'E2', 'E3'])] })));
  assert.equal(none.written, false);
  assert.equal(none.reason, 'no_check');
  assert.equal(none.dropped, 2);

  await assert.rejects(distill('app', options(state, failingModel)), (error: unknown) => error instanceof FactoryError && error.code === 'findings_failed' && /error_max_turns/.test(error.message));
  assert.equal(await readFile(path, 'utf8'), 'old checklist\n');

  const empty = await stateDir();
  const nothing = await distill('app', options(empty, fakeModel({ checks: [] })));
  assert.equal(nothing.existing, false);
  assert.match(answerLines(COMMANDS.findingsDistill, nothing as never, {}).lines.join('\n'), /It has no checklist\./);
  const shown = await showChecklist(empty, 'app');
  assert.equal(shown.text, null);
  assert.deepEqual(answerLines(COMMANDS.findingsShow, shown as never, {}).lines, ['app has no findings checklist (sf findings distill app makes one).']);
});

test('the refresh distils when the file is missing or older than 7 days and at least 10 findings are newer than it; a list that somebody changed after the kinds stays as long', async () => {
  const state = await stateDir();
  await realFindings(state, 9, 3);
  assert.equal(await refreshDue(state, 'app', NOW), false, 'missing, 9 findings');
  await realFindings(state, 10, 3, ago(5));
  assert.equal(await refreshDue(state, 'app', NOW), true, 'missing, 10 findings');

  const path = checklistPath(state, 'app');
  await mkdir(join(state, 'findings'), { recursive: true });
  await writeFile(path, 'edited checklist\n');
  assert.equal(await refreshDue(state, 'app', NOW), true, 'a fresh list without kinds');
  const sentence = 'Test every new error path.';
  await writeKinds(state, 'app', { date: ago(9).slice(0, 10), list_sha256: sha('the list before the edit\n'), findings: 10, tickets: 3, kinds: [{ id: kindId(sentence), sentence, check: 'review', findings: 3, tickets: 2, examples: [], places: [] }] });
  await setAge(findingsPath(state, 'app', 'json'), 9);
  await setAge(path, 6);
  assert.equal(await refreshDue(state, 'app', NOW), false, 'six days old');
  const elsewhere = join(state, 'elsewhere.md');
  await rename(path, elsewhere);
  await symlink(elsewhere, path);
  assert.equal(await refreshDue(state, 'app', NOW), false, 'six days old, as a link to a file');
  await setAge(path, 8);
  assert.equal(await refreshDue(state, 'app', NOW), true, 'eight days old, 10 findings newer');
  await realFindings(state, 10, 3, ago(9));
  assert.equal(await refreshDue(state, 'app', NOW), false, 'eight days old, the findings are older');
});

test('a refresh pass distils the due workspaces only, and a failed distil keeps the old file and logs the error', async () => {
  const state = await stateDir();
  await realFindings(state, 10, 3);
  const path = checklistPath(state, 'app');
  await mkdir(join(state, 'findings'), { recursive: true });
  await writeFile(path, 'old checklist\n');
  await utimes(path, new Date(ago(8)), new Date(ago(8)));

  const errors: string[] = [];
  const distilled: string[] = [];
  const failing = new FindingsRefresh({
    stateDir: state, workspaces: async () => ['app', 'quiet'], now: () => NOW, log: () => undefined, error: (line) => errors.push(line),
    distill: (workspace) => {
      distilled.push(workspace);
      return distill(workspace, options(state, failingModel));
    },
  });
  await failing.pass();
  assert.deepEqual(distilled, ['app']);
  assert.equal(errors.length, 1);
  assert.match(errors[0]!, /^findings refresh: The findings checklist of app could not be distilled/);
  assert.equal(await readFile(path, 'utf8'), 'old checklist\n');

  const logs: string[] = [];
  const working = new FindingsRefresh({
    stateDir: state, workspaces: async () => ['app'], now: () => NOW, log: (line) => logs.push(line), error: (line) => errors.push(line),
    distill: (workspace) => distill(workspace, options(state, fakeModel({ checks: [answer('Test the new path.', ['E3', 'E4', 'E5'])] }))),
  });
  await working.pass();
  assert.deepEqual(logs, ['findings checklist of app: 1 checks from 10 findings']);
  assert.match(await readFile(path, 'utf8'), /^<!-- generated .* from 10 findings in 3 jobs -->\n- Test the new path\. \(3\)\n$/);
  // Fresh now: the next pass leaves it.
  await working.pass();
  assert.equal(logs.length, 1);
});

test('a pipe in place of the developer\'s list counts as a missing list and does not stall the refresh pass, with and without saved kinds: it gets a list, and so does the workspace after it', async (t) => {
  for (const withKinds of [false, true]) {
    const state = await stateDir();
    await realFindings(state, 10, 3);
    for (const ticket of ['N-1', 'N-2']) {
      await jobDir(state, 'next', ticket, ticket, Array.from({ length: 5 }, (_, index) => entry(`R${index + 1}`)), { ended: ago(2) });
    }
    const path = checklistPath(state, 'app');
    await mkdir(join(state, 'findings'), { recursive: true });
    if (withKinds) {
      // The pipe is newer than these kinds, as a list is that somebody changed by hand.
      await group(state, 'Test every new error path.');
      await setAge(findingsPath(state, 'app', 'json'), 1);
      await rm(path);
    }
    try {
      execFileSync('mkfifo', [path]);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
      t.skip('The sandbox forbids mkfifo.');
      return;
    }
    const distilled: string[] = [];
    const refresh = new FindingsRefresh({
      stateDir: state, workspaces: async () => ['app', 'next'], now: () => NOW, log: () => undefined, error: (line) => assert.fail(line),
      distill: (workspace) => {
        distilled.push(workspace);
        return distill(workspace, options(state, fakeModel({ checks: [answer('Test the new path.', ['E4', 'E5', 'E6'])] })));
      },
    });
    const waiting = new AbortController();
    try {
      const ended = await Promise.race([refresh.pass().then(() => 'ended'), delay(10_000, 'stalled', { signal: waiting.signal })]);
      assert.deepEqual([ended, distilled], ['ended', ['app', 'next']]);
    } finally {
      waiting.abort();
      // A writer lets a read go that waits at the pipe. Without it a failure here would never exit.
      await (await open(path, constants.O_RDWR | constants.O_NONBLOCK)).close();
    }
    assert.match(await readFile(path, 'utf8'), /\n- Test the new path\. \(3\)\n$/);
    assert.deepEqual([await refreshDue(state, 'app', NOW), await refreshDue(state, 'next', NOW)], [false, false]);
  }
});

test('SF_FINDINGS_CHECKLIST: on by default, off turns the refresh off, anything else is refused', () => {
  assert.equal(findingsChecklistSetting({}), true);
  assert.equal(findingsChecklistSetting({ SF_FINDINGS_CHECKLIST: 'on' }), true);
  assert.equal(findingsChecklistSetting({ SF_FINDINGS_CHECKLIST: 'off' }), false);
  assert.throws(() => findingsChecklistSetting({ SF_FINDINGS_CHECKLIST: 'yes' }), /SF_FINDINGS_CHECKLIST must be on or off/);
  assert.equal(loadConfig({ SF_STATE_DIR: '/tmp/sf-state', SF_GATE: 'off', SF_FINDINGS_CHECKLIST: 'off' }).findingsChecklist, false);
  const refresh = startFindingsRefresh({ stateDir: '/nonexistent', findingsChecklist: false } as Config);
  assert.equal(refresh, undefined);
});

test('sf findings distill and show are in the help', () => {
  const help = usageLines().join('\n');
  assert.match(help, /sf findings distill <workspace> +Distil the workspace's findings checklist now/);
  assert.match(help, /each backed by at least 3 findings from 2 jobs, where a restarted ticket counts once; with fewer than 10 findings/);
  assert.match(help, /sf findings show <workspace> +Print the workspace's findings checklist and its age/);
});
