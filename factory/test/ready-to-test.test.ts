// The ready-to-test hand-over (src/ready-to-test.ts): the acceptance criteria of a Task's text, the
// approval snapshot frozen at the claim (the exact sha256, builds_on included, the first approval by
// you, a history that cannot be read), the strict records and their refusals (malformed, linked,
// another job's, a write that fails), the delivery evidence of each command gap, a legacy record's
// match, ambiguity and reuse, an unconfigured e2e step, a tree changed by a rebase, missing evidence,
// an Accept over a proved failure and over a run that could not happen, and the view the dashboard
// derives from them.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { link, mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { attachCommandResult, type CommandRun, recordCommandRun } from '../src/execution/test-result-hooks.js';
import type { Check } from '../src/execution/workflow-command-adapters.js';
import type { Handover, Job } from '../src/jobs.js';
import { JobStore } from '../src/jobs.js';
import { OutputTail } from '../src/result-evidence.js';
import {
  ACCEPTANCE_FILE, acceptanceCriteria, type ApprovedAcceptance, deliveryEvidence, freezeApprovedAcceptance, READY_FILE, readReadyToTest, type ReadyToTestRecord, recordDeliveryEvidence,
} from '../src/ready-to-test.js';
import { taskSha256 } from '../src/task-file.js';
import type { TestsRecord } from '../src/test-command.js';
import { type HistoryEvent, TicketHistory } from '../src/ticket-history.js';
import { call, newEnv, newRepo, putTask, runCli, script, serve, stop, waitFor } from './support/harness.js';

const START = '2026-12-11T10:15:00.123Z';
const END = '2026-12-11T10:16:30.623Z';
const LATER = '2026-12-11T10:20:00.000Z';
const TREE = 'a'.repeat(40);
const OTHER = 'c'.repeat(40);
const COMMIT = 'b'.repeat(40);
const RUN = '2026-12-11T09:00:00.000Z';
const AT = '2026-12-11T11:00:00.000Z';

const record = (extra: Partial<TestsRecord> = {}): TestsRecord => ({
  command: 'npm test', started_at: START, ended_at: END, duration_ms: 90_500, exit_code: 0, timed_out: false, outcome: 'passed', output: '', output_truncated: false, ...extra,
});
const accept = (from: 'failed' | 'unavailable') => (each: TestsRecord): TestsRecord => ({ ...each, outcome: 'accepted_failing', accepted_at: LATER, accepted_from: from });

function tail(text: string): OutputTail {
  const output = new OutputTail();
  output.push(Buffer.from(text, 'utf8'));
  return output;
}

interface State {
  dir: string;
  jobs: JobStore;
  jobDir: string;
  job: Job;
}

// Runs body on a state directory of its own with job app/T-1 on iteration, removed afterwards.
async function withState(body: (state: State) => Promise<void>, iteration = 1): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'sf-ready-'));
  const jobs = new JobStore(dir);
  const jobDir = jobs.dir('app', 'T-1');
  await mkdir(jobDir, { recursive: true });
  const job = { workspace: 'app', ticket: 'T-1', iteration, worktree: '/wt/T-1', created_at: RUN, state: 'handed_over', prepared_commit: COMMIT } as Job;
  try {
    await body({ dir, jobs, jobDir, job });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// One run's end as the steps write it: the classic record, its result with the proof, then the
// record again with that result attached (attach false: a legacy record, no attachment). Returns
// the result's attempt id.
async function ended(jobs: JobStore, job: Job, check: Check, classic: TestsRecord, proof: CommandRun['proof'], output?: string, attach = true): Promise<string> {
  await jobs.writeTests(job.workspace, job.ticket, job.iteration, classic, check);
  const run: CommandRun = { cwd: '/wt/T-1', ...(output !== undefined ? { output: tail(output) } : {}), proof };
  const id = await recordCommandRun(jobs, job, check, run, classic);
  assert.ok(id !== undefined, 'the result was published');
  if (attach) {
    await attachCommandResult(jobs, job, check, run, classic, id);
  }
  return id;
}

async function rewrite(jobs: JobStore, job: Job, change: (each: TestsRecord) => TestsRecord, check: Check = 'tests'): Promise<void> {
  await jobs.writeTests(job.workspace, job.ticket, job.iteration, change((await jobs.readTests(job.workspace, job.ticket, job.iteration, check))!), check);
}

const log = (step: Check, attempt: string) => ({ step, iteration: 1, attempt, path: `evidence/${step}/${attempt}/output.log`, label: 'output.log', accepted_failure: false });
const gapsOf = async (state: State, e2e = false, tree: string | null = TREE) => (await deliveryEvidence(state.jobs, state.job, e2e, tree)).gaps;

// console.error's lines while body runs.
async function errors(body: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => lines.push(args.map(String).join(' '));
  try {
    await body();
  } finally {
    console.error = original;
  }
  return lines;
}

test('acceptance criteria: the three exact headings under the # title, in order; front matter and fenced headings ignored; items without their outer marker, continuations and nesting kept; paragraphs as written', () => {
  const text = [
    '---', 'ticket: T-1', '## Acceptance', '---', '', '# T-1 Title', '', '## Context', '- not a criterion', '',
    '## Acceptance', '- First item', '  continued here', '  - nested item', '', '  more of the first, after a blank', '* Second item', '1. Third, numbered', '',
    'A standalone paragraph', 'on two lines.', '', '```', '## Not a heading', '```', '',
    '## acceptance', '- wrong case', '## Tests and acceptance', '- Run `npm test`.', '### Sub', 'kept as a paragraph', '',
    '## Acceptance criteria', '- Last one', '# Another title', '## Acceptance', '- not under the title',
  ].join('\n');
  assert.deepEqual(acceptanceCriteria(text), [
    'First item\n  continued here\n  - nested item\n\n  more of the first, after a blank', 'Second item', 'Third, numbered',
    'A standalone paragraph\non two lines.', '```\n## Not a heading\n```', 'Run `npm test`.', '### Sub\nkept as a paragraph', 'Last one',
  ]);
  // A fenced block inside an item belongs to it; a fenced "## Acceptance" opens nothing.
  assert.deepEqual(acceptanceCriteria('# T\n## Acceptance\n- With code:\n  ```\n  - not an item\n\n  ```\n- Next\n'), ['With code:\n  ```\n  - not an item\n\n  ```', 'Next']);
  assert.deepEqual(acceptanceCriteria('# T\n```\n## Acceptance\n- fenced\n```\n'), []);
  assert.deepEqual(acceptanceCriteria('## Acceptance\n- before any title\n'), []);
  assert.deepEqual(acceptanceCriteria('# T\r\n## Acceptance\r\n- CRLF line\r\n'), ['CRLF line']);
  // Indented code is no fence: a real heading after a four-space ``` line still opens its section;
  // within a list item a fence opens up to three spaces past the item's content, nested items too.
  assert.deepEqual(acceptanceCriteria('# T\n## Context\nSome text\n\n    ```\n## Acceptance\n    ```\n- Seen\n'), ['    ```', 'Seen']);
  assert.deepEqual(acceptanceCriteria('# T\n## Acceptance\n- a\n  - b\n      ```\n      ## hidden\n      ```\n- c\n'), ['a\n  - b\n      ```\n      ## hidden\n      ```', 'c']);
  // A fence line indented four spaces past the item's content closes nothing: the heading after it stays in the block.
  assert.deepEqual(acceptanceCriteria('# T\n## Acceptance\n- ```\n      ```\n  ## inside\n  ```\n- next\n'), ['```\n      ```\n  ## inside\n  ```', 'next']);
  // A fence that ends with a nested item leaves the outer item open: a sibling nested item and a
  // continuation of the outer item stay in it.
  assert.deepEqual(acceptanceCriteria('# T\n## Acceptance\n- Parent\n  - ```\n    code\n  - Next nested\n'), ['Parent\n  - ```\n    code\n  - Next nested']);
  assert.deepEqual(acceptanceCriteria('# T\n## Acceptance\n- a\n  - ```\n    code\n  more of a\n'), ['a\n  - ```\n    code\n  more of a']);
  // A fence left open in a list item ends with the item: the heading and the lines after it are read.
  assert.deepEqual(acceptanceCriteria('# T\n- ```\n## Acceptance\n- Works\n'), ['Works']);
  assert.deepEqual(acceptanceCriteria('# T\n## Acceptance\n- ```\n  code\nNot code\n- Next\n'), ['```\n  code', 'Not code', 'Next']);
  // A criteria heading after up to three spaces counts; after four it is no heading.
  assert.deepEqual(acceptanceCriteria('# T\n ## Acceptance\n- One\n   ## Tests and acceptance\n- Two\n    ## Acceptance\n'), ['One', 'Two\n    ## Acceptance']);
  // A fence opened on a list item's line hides the headings in it: the item stays whole, the next one follows.
  assert.deepEqual(acceptanceCriteria('# T\n## Acceptance\n- ```\n  ## Not a section end\n  ```\n- After the fence\n1. - ~~~\n     # nor a title\n     ~~~\n'), [
    '```\n  ## Not a section end\n  ```', 'After the fence', '- ~~~\n     # nor a title\n     ~~~',
  ]);
  // Outer items after up to three spaces: their markers removed; nested items are those indented to
  // the open item's content, continuations after a blank line too; four spaces is no outer marker.
  assert.deepEqual(acceptanceCriteria([
    '# T', '## Acceptance', '  - Two spaces', '    - nested under it', '', '    continued after a blank', '   1. Three spaces, numbered', '      - nested', ' * One space',
    '  - Last', '', '  A paragraph not indented to the item', '', '    - four spaces, no marker of its own',
  ].join('\n')), [
    'Two spaces\n    - nested under it\n\n    continued after a blank', 'Three spaces, numbered\n      - nested', 'One space', 'Last', '  A paragraph not indented to the item', '    - four spaces, no marker of its own',
  ]);
});

const TASK = ['---', 'ticket: T-1', 'title: Title', 'base: main', 'builds_on: T-0', '---', '', '# T-1 Title', '', '## Acceptance', '- It works.', ''].join('\n');
const event = (sha256: string, extra: Partial<HistoryEvent> = {}): HistoryEvent => ({ ts: '2026-12-10T08:00:00.000Z', kind: 'plan_approved', by: 'you', sha256, ...extra });
const history = (events: HistoryEvent[] | Error) => ({ read: async () => { if (events instanceof Error) { throw events; } return events; } });
const readAcceptance = async (jobDir: string): Promise<ApprovedAcceptance> => JSON.parse(await readFile(join(jobDir, ACCEPTANCE_FILE), 'utf8')) as ApprovedAcceptance;

test('the approval snapshot: the sha256 of the exact Task text with builds_on, the first valid approval by you of that sha256; a stale approval, another actor, an unreadable history or a Task without criteria recorded as its gap', async () => {
  await withState(async ({ jobDir, job }) => {
    const sha256 = taskSha256(TASK);
    const first = event(sha256, { ts: '2026-12-10T09:00:00.000Z' });
    const events = [event(taskSha256(`${TASK}\n`)), event(sha256, { by: 'context_owner' }), event(sha256, { ts: 'not a time' }), first, event(sha256, { ts: '2026-12-10T10:00:00.000Z' })];
    await freezeApprovedAcceptance(jobDir, history(events), job, TASK);
    const frozen = await readAcceptance(jobDir);
    assert.deepEqual({ ...frozen, created_at: 'x' }, {
      schema_version: 1, workspace: 'app', ticket: 'T-1', run: RUN, created_at: 'x', sha256, approved_at: first.ts, receipt: { ts: first.ts, by: 'you', sha256 }, criteria: ['It works.'], gap: null,
    });
    assert.match(frozen.created_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    // Stale: only an earlier revision was approved.
    await freezeApprovedAcceptance(jobDir, history([event(taskSha256(TASK.replace('It works.', 'It worked.')))]), job, TASK);
    assert.deepEqual(await readAcceptance(jobDir).then((each) => [each.approved_at, each.receipt, each.criteria, each.gap]), [null, null, [], 'no_approval']);
    await freezeApprovedAcceptance(jobDir, history(new Error('EACCES')), job, TASK);
    assert.deepEqual(await readAcceptance(jobDir).then((each) => [each.approved_at, each.receipt, each.criteria, each.gap]), [null, null, [], 'history_unreadable']);
    const bare = TASK.replace('## Acceptance\n- It works.\n', '## Notes\n- none\n');
    await freezeApprovedAcceptance(jobDir, history([event(taskSha256(bare))]), job, bare);
    assert.deepEqual(await readAcceptance(jobDir).then((each) => [each.approved_at !== null, each.criteria, each.gap]), [true, [], 'no_criteria']);
    // The file is mode 0600.
    const { stat } = await import('node:fs/promises');
    assert.equal((await stat(join(jobDir, ACCEPTANCE_FILE))).mode & 0o777, 0o600);
  });
});

test('a record that cannot be written is logged as one fixed line and never thrown', async () => {
  await withState(async ({ jobs, jobDir, job }) => {
    await mkdir(join(jobDir, ACCEPTANCE_FILE));
    await mkdir(join(jobDir, READY_FILE));
    const lines = await errors(async () => {
      await freezeApprovedAcceptance(jobDir, history([]), job, TASK);
      await recordDeliveryEvidence(jobs, job, false, { checkout: jobDir, saved: COMMIT, at: AT });
    });
    assert.deepEqual(lines, ['Could not save the approved checklist.', 'Could not save delivery evidence.']);
  });
});

// A handed-over job's hand-over record, finished, of COMMIT at AT.
const handover = (extra: Partial<Handover> = {}): Handover => ({
  branch: 'T-1-x', saved: COMMIT, base: OTHER, previous: { branch: 'main' }, untracked: [], template: null, cleanup: null, at: AT, checked_at: null, step: null, ...extra,
});
const packageOf = (extra: Partial<ReadyToTestRecord> = {}): ReadyToTestRecord => ({
  schema_version: 1, workspace: 'app', ticket: 'T-1', run: RUN, created_at: AT, iteration: 1, handover_at: AT, commit: COMMIT, tree: TREE, e2e_required: false, evidence: [], gaps: [], ...extra,
});
const writeJson = (path: string, value: unknown): Promise<void> => writeFile(path, `${JSON.stringify(value)}\n`, { mode: 0o600 });

test('the dashboard view: ready with criteria, readable evidence and no gap; handed_over with its gaps; package_unavailable for a package of another time, commit, run or iteration, a malformed, linked or hard-linked one, and while Ask for changes runs; awaiting; interrupted first; none in other states', async () => {
  await withState(async ({ jobs, jobDir, job }) => {
    await freezeApprovedAcceptance(jobDir, history([event(taskSha256(TASK))]), job, TASK);
    const id = await ended(jobs, job, 'tests', record({ tree: TREE }), { tree: TREE }, 'ok\n');
    await writeJson(join(jobDir, READY_FILE), packageOf({ evidence: [log('tests', id)] }));
    const handed = { ...job, handover: handover() };
    const ready = await readReadyToTest(jobs, handed);
    assert.deepEqual(ready, { status: 'ready', run: RUN, reason: null, tree: TREE, criteria: ['It works.'], gaps: [], evidence: [{ ...log('tests', id), available: true }] });
    // The package as recordDeliveryEvidence writes it is the one read back.
    assert.deepEqual((await deliveryEvidence(jobs, job, false, TREE)), { e2e_required: false, evidence: [log('tests', id)], gaps: [] });

    const unavailable = { status: 'handed_over', run: RUN, reason: null, tree: null, criteria: ['It works.'], gaps: [{ code: 'package_unavailable', step: null }], evidence: [] };
    for (const other of [{ ...handed, handover: handover({ at: LATER }) }, { ...handed, handover: handover({ saved: OTHER }) }, { ...handed, created_at: LATER }, { ...handed, iteration: 2 },
      { ...handed, handover: handover({ step: 'asking', snapshot: OTHER }) }, { ...handed, handover: undefined }]) {
      const view = await readReadyToTest(jobs, other as Job);
      // Another run reads the approval snapshot as another job's too.
      const expected = other.created_at === LATER ? { ...unavailable, run: LATER, criteria: [], gaps: [{ code: 'checklist_unavailable', step: null }, { code: 'package_unavailable', step: null }] } : unavailable;
      assert.deepEqual(view, expected, JSON.stringify(other.handover ?? null));
    }
    const original = await readFile(join(jobDir, READY_FILE), 'utf8');
    const malformed: unknown[] = [{ ...packageOf(), extra: 1 }, { ...packageOf(), schema_version: 2 }, { ...packageOf(), commit: 'B'.repeat(40) }, { ...packageOf(), tree: 'x' },
      { ...packageOf(), gaps: [{ code: 'nope', step: null }] }, { ...packageOf(), evidence: [{ ...log('tests', id), label: 1 }] }, { ...packageOf(), handover_at: '2026-12-11 11:00' }, [packageOf()]];
    for (const value of malformed) {
      await writeJson(join(jobDir, READY_FILE), value);
      assert.deepEqual((await readReadyToTest(jobs, handed))?.gaps, [{ code: 'package_unavailable', step: null }], JSON.stringify(value));
    }
    await writeFile(join(jobDir, READY_FILE), '{not json');
    assert.equal((await readReadyToTest(jobs, handed))?.status, 'handed_over');
    // A symbolic link to a valid package, and a valid package with a second link: refused.
    await writeFile(join(jobDir, 'elsewhere.json'), original);
    await unlink(join(jobDir, READY_FILE));
    await symlink(join(jobDir, 'elsewhere.json'), join(jobDir, READY_FILE));
    assert.deepEqual((await readReadyToTest(jobs, handed))?.gaps, [{ code: 'package_unavailable', step: null }]);
    await unlink(join(jobDir, READY_FILE));
    await link(join(jobDir, 'elsewhere.json'), join(jobDir, READY_FILE));
    assert.deepEqual((await readReadyToTest(jobs, handed))?.gaps, [{ code: 'package_unavailable', step: null }]);
    // A FIFO in place of the package or of the snapshot is refused at once, never waited on.
    await unlink(join(jobDir, READY_FILE));
    execFileSync('mkfifo', [join(jobDir, READY_FILE)]);
    const soon = <T>(promise: Promise<T>): Promise<T> => Promise.race([promise, new Promise<T>((_, reject) => setTimeout(() => reject(new Error('the read waited on a FIFO')), 5000))]);
    assert.deepEqual((await soon(readReadyToTest(jobs, handed)))?.gaps, [{ code: 'package_unavailable', step: null }]);
    await unlink(join(jobDir, READY_FILE));
    const snapshot = await readFile(join(jobDir, ACCEPTANCE_FILE), 'utf8');
    await unlink(join(jobDir, ACCEPTANCE_FILE));
    execFileSync('mkfifo', [join(jobDir, ACCEPTANCE_FILE)]);
    assert.deepEqual((await soon(readReadyToTest(jobs, handed)))?.gaps, [{ code: 'checklist_unavailable', step: null }, { code: 'package_unavailable', step: null }]);
    await unlink(join(jobDir, ACCEPTANCE_FILE));
    await writeFile(join(jobDir, ACCEPTANCE_FILE), snapshot, { mode: 0o600 });
    await link(join(jobDir, 'elsewhere.json'), join(jobDir, READY_FILE));
    await unlink(join(jobDir, 'elsewhere.json'));
    assert.equal((await readReadyToTest(jobs, handed))?.status, 'ready');
    // The approval snapshot linked, or with a receipt of another time: checklist_unavailable.
    const acceptance = await readFile(join(jobDir, ACCEPTANCE_FILE), 'utf8');
    await writeJson(join(jobDir, ACCEPTANCE_FILE), { ...JSON.parse(acceptance), receipt: { ts: LATER, by: 'you', sha256: taskSha256(TASK) } });
    assert.deepEqual((await readReadyToTest(jobs, handed))?.gaps, [{ code: 'checklist_unavailable', step: null }]);
    await writeFile(join(jobDir, 'acceptance.copy'), acceptance);
    await unlink(join(jobDir, ACCEPTANCE_FILE));
    await symlink(join(jobDir, 'acceptance.copy'), join(jobDir, ACCEPTANCE_FILE));
    assert.deepEqual(await readReadyToTest(jobs, handed).then((view) => [view?.status, view?.criteria, view?.gaps]), ['handed_over', [], [{ code: 'checklist_unavailable', step: null }]]);
    await unlink(join(jobDir, ACCEPTANCE_FILE));
    await writeFile(join(jobDir, ACCEPTANCE_FILE), acceptance, { mode: 0o600 });

    // Awaiting the hand-over, with why it did not happen; interrupted wins, as the error or the skip.
    const waiting = { ...job, state: 'ready_for_human_review', handoff_skipped: { code: 'config_locked', message: 'Another job runs.' } } as Job;
    assert.deepEqual(await readReadyToTest(jobs, waiting), { status: 'awaiting', run: RUN, reason: 'Another job runs.', tree: null, criteria: ['It works.'], gaps: [], evidence: [] });
    assert.equal((await readReadyToTest(jobs, { ...waiting, handoff_skipped: undefined }))?.reason, null);
    const cut = { code: 'handover_interrupted', message: 'sf serve restarted during the hand-over.' };
    assert.deepEqual(await readReadyToTest(jobs, { ...waiting, handoff_skipped: cut }).then((view) => [view?.status, view?.reason]), ['interrupted', cut.message]);
    assert.deepEqual(await readReadyToTest(jobs, { ...job, state: 'needs_human', error: cut } as Job).then((view) => [view?.status, view?.reason]), ['interrupted', cut.message]);
    for (const state of ['working', 'needs_human', 'pushed', 'aborted'] as const) {
      assert.equal(await readReadyToTest(jobs, { ...job, state } as Job), undefined, state);
    }
    assert.equal(await readReadyToTest(jobs, { ...waiting, prepared_commit: null }), undefined);
  });
});

test('missing evidence: an attempt that kept no log is evidence_unavailable at the hand-over; a listed file gone or linked since is unavailable on the dashboard, no link and not ready', async () => {
  await withState(async (state) => {
    const { jobs, jobDir, job } = state;
    await ended(jobs, job, 'tests', record({ tree: TREE }), { tree: TREE });
    assert.deepEqual(await gapsOf(state), [{ code: 'evidence_unavailable', step: 'tests' }]);
    const id = await ended(jobs, job, 'tests', record({ tree: TREE, started_at: LATER, ended_at: LATER }), { tree: TREE }, 'ok\n');
    assert.deepEqual(await gapsOf(state), []);
    await freezeApprovedAcceptance(jobDir, history([event(taskSha256(TASK))]), job, TASK);
    // One unreadable file among readable ones is enough to keep the step unproved.
    const gone = { ...log('tests', id), path: `evidence/tests/${id}/gone.log`, label: 'gone.log' };
    await writeJson(join(jobDir, READY_FILE), packageOf({ evidence: [log('tests', id), gone] }));
    assert.deepEqual(await readReadyToTest(jobs, { ...job, handover: handover() }).then((view) => [view?.status, view?.gaps, view?.evidence.map((ref) => ref.available)]),
      ['handed_over', [{ code: 'evidence_unavailable', step: 'tests' }], [true, false]]);
    await writeJson(join(jobDir, READY_FILE), packageOf({ evidence: [log('tests', id)] }));
    assert.equal((await readReadyToTest(jobs, { ...job, handover: handover() }))?.status, 'ready');
    const file = join(jobDir, 'evidence', 'tests', id, 'output.log');
    await rm(file);
    const view = await readReadyToTest(jobs, { ...job, handover: handover() });
    assert.deepEqual([view?.status, view?.gaps, view?.evidence.map((ref) => ref.available)], ['handed_over', [{ code: 'evidence_unavailable', step: 'tests' }], [false]]);
    await writeFile(join(jobDir, 'log.copy'), 'ok\n');
    await symlink(join(jobDir, 'log.copy'), file);
    assert.deepEqual((await readReadyToTest(jobs, { ...job, handover: handover() }))?.evidence.map((ref) => ref.available), [false]);
  });
});

test('every command gap: missing, failed, unavailable, Accept over unavailable, a proof gap, an invalid attachment, another tree, an unresolved delivered tree; an Accept over a proved failure credits its evidence', async () => {
  await withState(async (state) => {
    const { jobs, job } = state;
    assert.deepEqual(await gapsOf(state), [{ code: 'command_unavailable', step: 'tests' }]);
    await jobs.writeTests('app', 'T-1', 1, record(), 'tests');
    await writeFile(join(state.jobDir, 'tests-1.json'), '{not json');
    assert.deepEqual(await gapsOf(state), [{ code: 'command_unavailable', step: 'tests' }]);
    // A failure whose proof and record hold no tree proves nothing of the delivered tree.
    await ended(jobs, job, 'tests', record({ outcome: 'failed', exit_code: 1 }), {}, 'not ok\n');
    assert.deepEqual(await gapsOf(state), [{ code: 'proof_missing', step: 'tests' }]);
    const failed = await ended(jobs, job, 'tests', record({ tree: TREE, outcome: 'failed', exit_code: 1, started_at: LATER, ended_at: LATER }), { tree: TREE }, 'not ok\n');
    assert.deepEqual(await gapsOf(state), [{ code: 'command_failed', step: 'tests' }]);
    // The user's Accept over the proved failure: credited, its evidence marked as an accepted failure.
    await rewrite(jobs, job, accept('failed'));
    assert.deepEqual(await deliveryEvidence(jobs, job, false, TREE), { e2e_required: false, evidence: [{ ...log('tests', failed), accepted_failure: true }], gaps: [] });
    // Unavailable, and the Accept over it: a new run is needed.
    await ended(jobs, job, 'tests', record({ tree: TREE, outcome: 'unavailable', exit_code: 127, reason: 'not found' }), { tree: TREE });
    assert.deepEqual(await gapsOf(state), [{ code: 'command_unavailable', step: 'tests' }]);
    // Unavailable wins over the tree: proved on another tree, still command_unavailable.
    assert.deepEqual(await gapsOf(state, false, OTHER), [{ code: 'command_unavailable', step: 'tests' }]);
    await rewrite(jobs, job, accept('unavailable'));
    assert.deepEqual(await gapsOf(state), [{ code: 'command_unavailable', step: 'tests' }]);
    assert.deepEqual(await gapsOf(state, false, OTHER), [{ code: 'command_unavailable', step: 'tests' }]);
    // A pass on another tree (a rebase since): tree_changed; on the delivered tree: credited.
    const id = await ended(jobs, job, 'tests', record({ tree: OTHER }), { tree: OTHER }, 'ok\n');
    assert.deepEqual(await gapsOf(state), [{ code: 'tree_changed', step: 'tests' }]);
    assert.deepEqual(await gapsOf(state, false, OTHER), []);
    // The attached result gone, or the attachment malformed: proof_missing, never a legacy lookup.
    await rewrite(jobs, job, (each) => ({ ...each, tree: TREE, workflow_result: { attempt: '20261211T101500123Z-00000000', tree: TREE } }));
    assert.deepEqual(await gapsOf(state), [{ code: 'proof_missing', step: 'tests' }]);
    for (const workflow_result of [{ attempt: 'x' }, { attempt: id, tree: 'T' }, { attempt: id, source: { iteration: 0, attempt: id } }, 'attached']) {
      await rewrite(jobs, job, (each) => ({ ...each, workflow_result: workflow_result as TestsRecord['workflow_result'] }));
      assert.deepEqual(await gapsOf(state), [{ code: 'proof_missing', step: 'tests' }], JSON.stringify(workflow_result));
    }
    // A fresh pass whose proof holds no tree proves nothing about the delivered one, even with the
    // delivered tree in its classic record.
    await ended(jobs, job, 'tests', record(), {}, 'ok\n');
    assert.deepEqual(await gapsOf(state), [{ code: 'proof_missing', step: 'tests' }]);
    await ended(jobs, job, 'tests', record({ tree: TREE }), {}, 'ok\n');
    assert.equal((await jobs.readTests('app', 'T-1', 1, 'tests'))?.tree, TREE);
    assert.deepEqual(await gapsOf(state), [{ code: 'proof_missing', step: 'tests' }]);
    // Without the delivered tree: tree_unavailable once, and only a missing record's gap besides.
    assert.deepEqual(await gapsOf(state, true, null), [{ code: 'tree_unavailable', step: null }, { code: 'command_unavailable', step: 'e2e' }]);
  });
});

test('e2e: required only when the workspace has an e2e command or the iteration has a record; its pass credits it', async () => {
  await withState(async (state) => {
    const { jobs, job } = state;
    const tests = await ended(jobs, job, 'tests', record({ tree: TREE }), { tree: TREE }, 'ok\n');
    assert.deepEqual(await deliveryEvidence(jobs, job, false, TREE), { e2e_required: false, evidence: [log('tests', tests)], gaps: [] });
    assert.deepEqual(await deliveryEvidence(jobs, job, true, TREE), { e2e_required: true, evidence: [log('tests', tests)], gaps: [{ code: 'command_unavailable', step: 'e2e' }] });
    const e2e = await ended(jobs, job, 'e2e', record({ tree: TREE, command: 'npm run e2e' }), { tree: TREE }, 'e2e ok\n');
    assert.deepEqual(await deliveryEvidence(jobs, job, false, TREE), { e2e_required: true, evidence: [log('tests', tests), log('e2e', e2e)], gaps: [] });
  });
});

test('a reuse cites its original pass: attached through its proved source, legacy through its iteration and start (same tree and command, no reuse itself); a reuse that does not lead there is proof_missing', async () => {
  await withState(async (state) => {
    const { jobs, job } = state;
    const first = { ...job, iteration: 1 };
    const original = await ended(jobs, first, 'tests', record({ tree: TREE }), { tree: TREE }, 'first\n');
    const reuse = record({ started_at: LATER, ended_at: LATER, duration_ms: 0, tree: TREE, reused: { iteration: 1, started_at: START, duration_ms: 90_500 } });
    const own = await ended(jobs, job, 'tests', reuse, { tree: TREE, source: { iteration: 1, attempt: original } });
    assert.deepEqual(await deliveryEvidence(jobs, job, false, TREE), { e2e_required: false, evidence: [log('tests', original)], gaps: [] });
    // Legacy: the same reuse without its attachment.
    await rewrite(jobs, job, ({ workflow_result: _attached, ...rest }) => rest);
    assert.deepEqual((await deliveryEvidence(jobs, job, false, TREE)).evidence, [log('tests', original)]);
    // The reuse's own result on the delivery iteration must be there, once: two are ambiguous, none is no proof.
    const twice = await recordCommandRun(jobs, job, 'tests', { cwd: '/wt/T-1', proof: { tree: TREE } }, reuse);
    assert.deepEqual(await gapsOf(state), [{ code: 'proof_ambiguous', step: 'tests' }]);
    await rm(join(state.jobDir, `tests-2.result-${own}.json`));
    assert.deepEqual((await deliveryEvidence(jobs, job, false, TREE)).evidence, [log('tests', original)]);
    await rm(join(state.jobDir, `tests-2.result-${twice}.json`));
    assert.deepEqual(await gapsOf(state), [{ code: 'proof_missing', step: 'tests' }]);
    await recordCommandRun(jobs, job, 'tests', { cwd: '/wt/T-1', proof: { tree: TREE } }, reuse);
    assert.deepEqual((await deliveryEvidence(jobs, job, false, TREE)).evidence, [log('tests', original)]);
    for (const reused of [{ iteration: 1, started_at: LATER, duration_ms: 1 }, { iteration: 3, started_at: START, duration_ms: 1 }, null]) {
      await rewrite(jobs, job, (each) => ({ ...each, reused: reused as TestsRecord['reused'] }));
      assert.deepEqual(await gapsOf(state), [{ code: 'proof_missing', step: 'tests' }], JSON.stringify(reused));
    }
    await rewrite(jobs, job, (each) => ({ ...each, reused: reuse.reused, command: 'npm  test' }));
    assert.deepEqual(await gapsOf(state), [{ code: 'proof_missing', step: 'tests' }]);
  }, 2);
});

test('a legacy record: matched to its one result by step, iteration and start; tree changed or unknown, no result, two results, a result of another status; an Accept over a failure needs a failed result', async () => {
  await withState(async (state) => {
    const { jobs, job } = state;
    const id = await ended(jobs, job, 'tests', record({ tree: TREE }), { tree: TREE }, 'ok\n', false);
    assert.deepEqual((await deliveryEvidence(jobs, job, false, TREE)).evidence, [log('tests', id)]);
    assert.deepEqual(await gapsOf(state, false, OTHER), [{ code: 'tree_changed', step: 'tests' }]);
    await rewrite(jobs, job, ({ tree: _tree, ...rest }) => rest);
    assert.deepEqual(await gapsOf(state), [{ code: 'proof_missing', step: 'tests' }]);
    await rewrite(jobs, job, (each) => ({ ...each, tree: TREE, started_at: LATER }));
    assert.deepEqual(await gapsOf(state), [{ code: 'proof_missing', step: 'tests' }]);
    // A second result from the same start: ambiguous.
    await rewrite(jobs, job, (each) => ({ ...each, started_at: START }));
    await recordCommandRun(jobs, job, 'tests', { cwd: '/wt/T-1', output: tail('again\n') }, record({ tree: TREE }));
    assert.deepEqual(await gapsOf(state), [{ code: 'proof_ambiguous', step: 'tests' }]);
  });
  await withState(async (state) => {
    const { jobs, job } = state;
    const id = await ended(jobs, job, 'tests', record({ tree: TREE, outcome: 'failed', exit_code: 1 }), { tree: TREE }, 'not ok\n', false);
    assert.deepEqual(await gapsOf(state), [{ code: 'command_failed', step: 'tests' }]);
    // On another tree a failure is tree_changed, as an attached one is.
    assert.deepEqual(await gapsOf(state, false, OTHER), [{ code: 'tree_changed', step: 'tests' }]);
    // A failure is proved only on the delivered tree and by its one failed result: no tree, no result, two results are proof gaps.
    await rewrite(jobs, job, ({ tree: _tree, ...rest }) => rest);
    assert.deepEqual(await gapsOf(state), [{ code: 'proof_missing', step: 'tests' }]);
    await rewrite(jobs, job, (each) => ({ ...each, tree: TREE, started_at: LATER }));
    assert.deepEqual(await gapsOf(state), [{ code: 'proof_missing', step: 'tests' }]);
    await rewrite(jobs, job, (each) => ({ ...each, started_at: START }));
    const second = await recordCommandRun(jobs, job, 'tests', { cwd: '/wt/T-1', output: tail('again\n') }, record({ tree: TREE, outcome: 'failed', exit_code: 1 }));
    assert.deepEqual(await gapsOf(state), [{ code: 'proof_ambiguous', step: 'tests' }]);
    await rm(join(state.jobDir, `tests-1.result-${second}.json`));
    assert.deepEqual(await gapsOf(state), [{ code: 'command_failed', step: 'tests' }]);
    await rewrite(jobs, job, accept('failed'));
    assert.deepEqual((await deliveryEvidence(jobs, job, false, TREE)).evidence, [{ ...log('tests', id), accepted_failure: true }]);
    await rewrite(jobs, job, (each) => ({ ...each, accepted_at: 'yesterday' }));
    assert.deepEqual(await gapsOf(state), [{ code: 'proof_missing', step: 'tests' }]);
    await rewrite(jobs, job, accept('unavailable'));
    assert.deepEqual(await gapsOf(state), [{ code: 'command_unavailable', step: 'tests' }]);
    // Unavailable wins over the tree: on another tree, still command_unavailable.
    assert.deepEqual(await gapsOf(state, false, OTHER), [{ code: 'command_unavailable', step: 'tests' }]);
    // A pass whose result says fail: proof_missing.
    await rewrite(jobs, job, (each) => ({ ...each, outcome: 'passed' }));
    assert.deepEqual(await gapsOf(state), [{ code: 'proof_missing', step: 'tests' }]);
    await rewrite(jobs, job, (each) => ({ ...each, outcome: 'unavailable' }));
    assert.deepEqual(await gapsOf(state), [{ code: 'command_unavailable', step: 'tests' }]);
  });
});

test('the claim freezes the snapshot of the exact Task text it started from; an edit of the Task and a later turn leave it as it was', async () => {
  const env = await newEnv('readyclaim');
  const repo = await newRepo(env, 'readyclaim-repo', false);
  await script(env, [{ write: { 'README.md': 'one\n' }, text: 'iteration 1' }, { write: { 'README.md': 'two\n' }, text: 'iteration 2' }]);
  const taskPath = join(repo, '.software-factory', 'C-1.md');
  await putTask(env, repo, 'C-1', 'Claimed');
  await writeFile(taskPath, `${await readFile(taskPath, 'utf8')}\n## Acceptance\n- The README changes.\n`);
  const text = await readFile(taskPath, 'utf8');
  await new TicketHistory(env.state).append('app', 'C-1', { kind: 'plan_approved', by: 'you', sha256: taskSha256(text) });
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'C-1' });
    await waitFor(served, 'C-1', 'awaiting_review');
    const jobs = new JobStore(env.state);
    const path = join(jobs.dir('app', 'C-1'), ACCEPTANCE_FILE);
    const frozen = await readFile(path, 'utf8');
    const parsed = JSON.parse(frozen) as ApprovedAcceptance;
    assert.deepEqual([parsed.sha256, parsed.criteria, parsed.gap, parsed.run], [taskSha256(text), ['The README changes.'], null, (await jobs.read('app', 'C-1'))!.created_at]);
    await writeFile(taskPath, text.replace('The README changes.', 'Something else.'));
    const said = await runCli(env, ['say', 'app', 'C-1', 'once', 'more']);
    assert.equal(said.code, 0, said.stdout + said.stderr);
    await waitFor(served, 'C-1', 'awaiting_review', 2);
    assert.equal(await readFile(path, 'utf8'), frozen);
  } finally {
    await stop(served);
  }
});

test('recordDeliveryEvidence: the delivered commit\'s tree from Git, the transfer\'s time and commit; an unresolved commit is tree_unavailable', async () => {
  await withState(async ({ jobs, jobDir, job }) => {
    const repo = join(jobDir, 'repo');
    await mkdir(repo);
    const git = (...args: string[]): string => execFileSync('git', args, { cwd: repo, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.invalid' } }).trim();
    git('init', '-q');
    await writeFile(join(repo, 'a.txt'), 'a\n');
    git('add', '.');
    git('commit', '-q', '-m', 'one');
    const commit = git('rev-parse', 'HEAD');
    const tree = git('rev-parse', 'HEAD^{tree}');
    const id = await ended(jobs, job, 'tests', record({ tree }), { tree }, 'ok\n');
    await recordDeliveryEvidence(jobs, job, false, { checkout: repo, saved: commit, at: AT });
    const written = JSON.parse(await readFile(join(jobDir, READY_FILE), 'utf8')) as ReadyToTestRecord;
    assert.deepEqual({ ...written, created_at: 'x' }, { ...packageOf({ commit, tree, created_at: 'x', evidence: [log('tests', id)] }) });
    await recordDeliveryEvidence(jobs, job, false, { checkout: repo, saved: COMMIT, at: LATER });
    const unresolved = JSON.parse(await readFile(join(jobDir, READY_FILE), 'utf8')) as ReadyToTestRecord;
    assert.deepEqual([unresolved.tree, unresolved.handover_at, unresolved.gaps, unresolved.evidence], [null, LATER, [{ code: 'tree_unavailable', step: null }], []]);
  });
});
