// SF-398: the advisory screenshot verdicts (src/execution/screenshot-judgement.ts): the [visual]
// criteria frozen at the claim (a Task edited since changes nothing), unavailable and empty snapshots,
// mixed verdicts in capture order, malformed batches rejected whole, unsafe inputs (secrets in
// criteria and reasons, buffers that are no PNG, linked or hidden read-only inputs), refusals and
// timeouts, and the one visual_judgement event recorded only for the current capture.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { type Job, JobStore } from '../src/jobs.js';
import { freezeApprovedAcceptance } from '../src/ready-to-test.js';
import { Redactor } from '../src/redact.js';
import { commandClassic, writeResultAt } from '../src/review-result-store.js';
import { type ReviewResult, visualResult } from '../src/review-results.js';
import type { VisualCase, VisualCaseStatus } from '../src/visual-result.js';
import {
  frozenVisualCriteria, JUDGEMENT_DEADLINE_MS, judgeScreenshots, type JudgementSession, type JudgementSessionInput, MAX_SCREENSHOT_VERDICT_TEXT, parseJudgement, recordJudgement, visualCriteria,
  visualJudgement,
} from '../src/execution/screenshot-judgement.js';
import { type IsolatedOutcome, prepareWorkflowAgentLaunch } from '../src/execution/workflow-agent-launch.js';

const root = await realpath(await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), 'sf-judgement-test-')));
after(() => rm(root, { recursive: true, force: true }));
let counter = 0;

const T0 = '2026-12-15T10:00:00.000Z';
const A1 = '20261215T100000000Z-0000000a';
const A2 = '20261215T110000000Z-0000000b';
const A3 = '20261215T120000000Z-0000000c';
// A secret the Redactor is given, made at run time.
const SECRET = randomBytes(16).toString('hex');

// The Task the job was claimed with: two [visual] criteria (one with a continuation and a nested
// item), a plain one between them.
const TASK = [
  '---', 'ticket: T-1', '---', '', '# T-1: Lamps', '', '## Acceptance', '',
  '- [visual] The board shows the lamps',
  '  in one row.',
  '  - each lamp is octagonal',
  '- The tests pass.',
  `- [visual] The header keeps its title ${SECRET}.`, '',
].join('\n');
// The first [visual] block as frozen: its marker gone, its continuation and nested item as written.
const LAMPS = '[visual] The board shows the lamps\n  in one row.\n  - each lamp is octagonal';

function jobOf(extra: Partial<Job> = {}): Job {
  return {
    workspace: 'app', ticket: 'T-1', branch: 'T-1-x', base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, target_commit: null,
    worktree: null, prepared_commit: null, mr_attempts: 1, mr_conflict_turn: false, fixes: 0, gate_fixes: 0, gate_tokens: 0, state: 'preparing_mr',
    iteration: 1, session_id: null, mr: null, created_at: T0, updated_at: T0, engine: 'workflow', ...extra,
  };
}

// A store with the job written and its approval snapshot frozen from content (approved, unless history says otherwise).
async function storeWith(content: string | null = TASK, history: 'approved' | 'none' | 'unreadable' = 'approved', job: Job = jobOf()): Promise<{ jobs: JobStore; job: Job }> {
  counter += 1;
  const jobs = new JobStore(join(root, `state-${counter}`));
  await jobs.write(job);
  if (content !== null) {
    const sha256 = createHash('sha256').update(content, 'utf8').digest('hex');
    await freezeApprovedAcceptance(jobs.dir(job.workspace, job.ticket), {
      read: async () => {
        if (history === 'unreadable') {
          throw new Error('unreadable');
        }
        return history === 'approved' ? [{ ts: T0, kind: 'plan_approved', by: 'you', sha256 }] : [];
      },
    }, job, content);
  }
  return { jobs, job };
}

// A PNG's signature and IHDR (the factory reads no further).
function png(seed: number): Buffer {
  const head = Buffer.alloc(8 + 8 + 13 + 4);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head, 0);
  head.writeUInt32BE(13, 8);
  head.write('IHDR', 12, 'latin1');
  head.writeUInt32BE(4, 16);
  head.writeUInt32BE(3, 20);
  return Buffer.concat([head, Buffer.alloc(16, seed)]);
}

// A visual result of the given case statuses (ids case-<index>) and the PNG buffers of each case.
function capture(statuses: readonly VisualCaseStatus[], attempt = A1, iteration = 1): { result: ReviewResult; pngs: Map<number, Record<string, Buffer>> } {
  const cases: VisualCase[] = statuses.map((status, position) => ({
    index: position + 1, id: `case-${position + 1}`, label: `Case ${position + 1}`, status, side: status === 'failed' ? 'both' : null, reason: status === 'failed' ? 'capture_failed' : null,
    files: status === 'failed' ? {} : Object.fromEntries((status === 'equal' ? ['base', 'change'] : ['base', 'change', 'diff']).map((role) => [role, `evidence/visual/${attempt}/${role}-${position + 1}.png`])),
  }));
  const evidence = cases.flatMap((entry) => Object.entries(entry.files).map(([role, path]) => ({ kind: 'screenshot' as const, path, note: role, producer: 'visual', created_at: T0 })));
  const result = visualResult(iteration, 'pass', null, { target_commit: null, change_tree: null, profile_sha256: null, cases }, { evidence, omissions: [] }, { startedAt: T0, endedAt: T0 }, attempt);
  const pngs = new Map(cases.map((entry) => [entry.index, { base: png(entry.index * 3), change: png(entry.index * 3 + 1), diff: png(entry.index * 3 + 2) }]));
  return { result, pngs };
}

// A session that records what it was given (the images' bytes read while it runs) and answers reply.
function stub(reply: unknown | ((input: JudgementSessionInput) => IsolatedOutcome<unknown>)) {
  const calls: Array<{ prompt: string; input: JudgementSessionInput; bytes: Buffer[]; modes: number[] }> = [];
  const session: JudgementSession = async (prompt, input) => {
    calls.push({ prompt, input, bytes: await Promise.all(input.images.map((path) => readFile(path))), modes: await Promise.all(input.images.map(async (path) => (await stat(path)).mode & 0o777)) });
    return typeof reply === 'function' ? (reply as (input: JudgementSessionInput) => IsolatedOutcome<unknown>)(input) : { ok: true, reply, usage: { codex_tokens: 10 }, model: null, startedAt: T0, endedAt: T0 };
  };
  return { session, calls };
}

const redactor = new Redactor({ cwd: root, env: {}, secrets: [SECRET] });

async function judge(store: { jobs: JobStore; job: Job }, statuses: readonly VisualCaseStatus[], session: JudgementSession, extra: { signal?: AbortSignal; pngs?: Map<number, Record<string, Buffer>> } = {}) {
  const { result, pngs } = capture(statuses);
  const tmp = join(root, `tmp-${counter}`);
  await mkdir(tmp, { recursive: true });
  const verdicts = await judgeScreenshots({ jobs: store.jobs, job: store.job, result, pngs: extra.pngs ?? pngs, redactor, session, signal: extra.signal ?? new AbortController().signal, tmpRoot: tmp });
  return { verdicts, tmp, pngs };
}

test('criteria: the [visual] blocks of the snapshot frozen at the claim, numbered V1 onward with their continuations and nested items; a Task edited since changes nothing', async () => {
  assert.deepEqual(visualCriteria(['[visual] a', 'plain', '  [visual] b\n  more', '[Visual] not tagged', 'x [visual]']), [{ id: 'V1', text: '[visual] a' }, { id: 'V2', text: '  [visual] b\n  more' }]);
  const store = await storeWith();
  // The Task file is edited after the claim (a Fix section, a new criterion): the snapshot stays.
  await writeFile(join(root, 'edited.md'), `${TASK}- [visual] A new criterion.\n`);
  assert.deepEqual(await frozenVisualCriteria(store.jobs, store.job), [
    { id: 'V1', text: LAMPS },
    { id: 'V2', text: `[visual] The header keeps its title ${SECRET}.` },
  ]);
  const { session, calls } = stub({ verdicts: [{ id: 'case-2', kind: 'expected', criterion: 'V2', reason: null }] });
  const { verdicts } = await judge(store, ['equal', 'different'], session);
  // The criteria reach the session numbered and scrubbed; the expected verdict is kept by its V-number.
  assert.ok(calls[0]!.prompt.includes(`V1: ${LAMPS}\n`));
  assert.ok(calls[0]!.prompt.includes('V2: [visual] The header keeps its title [redacted].'));
  assert.ok(!calls[0]!.prompt.includes(SECRET));
  assert.ok(!calls[0]!.prompt.includes('The tests pass.'));
  assert.deepEqual(verdicts, [{ id: 'case-2', kind: 'expected', criterion: 'V2' }]);
});

test('unavailable snapshots start no session (no verdict); a snapshot without criteria permits only unexpected', async () => {
  for (const store of [await storeWith(null), await storeWith(TASK, 'none'), await storeWith(TASK, 'unreadable')]) {
    const { session, calls } = stub({ verdicts: [] });
    assert.equal((await judge(store, ['different'], session)).verdicts, undefined);
    assert.equal(calls.length, 0);
  }
  // A malformed snapshot (another run's) is unavailable too.
  const other = await storeWith(TASK, 'approved', jobOf({ created_at: '2026-12-14T10:00:00.000Z' }));
  const moved = { jobs: other.jobs, job: jobOf() };
  assert.equal(await frozenVisualCriteria(moved.jobs, moved.job), undefined);
  // No criteria at all (no_criteria) and approved criteria without a [visual] one: available, empty.
  for (const content of ['---\nticket: T-1\n---\n\n# T-1: Lamps\n\n## Goal\n\nNone.\n', '# T-1: Lamps\n\n## Acceptance\n\n- The tests pass.\n']) {
    const store = await storeWith(content);
    assert.deepEqual(await frozenVisualCriteria(store.jobs, store.job), []);
    const expected = stub({ verdicts: [{ id: 'case-1', kind: 'expected', criterion: 'V1', reason: null }] });
    assert.equal((await judge(store, ['different'], expected.session)).verdicts, undefined);
    assert.match(expected.calls[0]!.prompt, /no visual criteria: every difference is unexpected/u);
    const unexpected = stub({ verdicts: [{ id: 'case-1', kind: 'unexpected', criterion: null, reason: 'Moved.' }] });
    assert.deepEqual((await judge(store, ['different'], unexpected.session)).verdicts, [{ id: 'case-1', kind: 'unexpected', reason: 'Moved.' }]);
  }
});

test('mixed verdicts: one per differing case in capture order, whatever the reply\'s order; only the differing cases\' Base, Change and Diff reach the session, read-only copies removed after', async () => {
  const store = await storeWith();
  const { session, calls } = stub({
    verdicts: [{ id: 'case-4', kind: 'unexpected', criterion: null, reason: 'The footer is gone.' }, { id: 'case-2', kind: 'expected', criterion: 'V1', reason: null }],
  });
  const { verdicts, tmp, pngs } = await judge(store, ['equal', 'different', 'failed', 'different'], session);
  assert.deepEqual(verdicts, [
    { id: 'case-2', kind: 'expected', criterion: 'V1' },
    { id: 'case-4', kind: 'unexpected', reason: 'The footer is gone.' },
  ]);
  const { input, bytes, modes } = calls[0]!;
  assert.deepEqual(bytes, [pngs.get(2)!.base, pngs.get(2)!.change, pngs.get(2)!.diff, pngs.get(4)!.base, pngs.get(4)!.change, pngs.get(4)!.diff]);
  assert.deepEqual(modes, [0o400, 0o400, 0o400, 0o400, 0o400, 0o400]);
  assert.equal(input.readOnly.length, 1);
  assert.ok(input.images.every((path) => path.startsWith(`${input.readOnly[0]}/`)));
  assert.equal(input.deadlineMs, JUDGEMENT_DEADLINE_MS);
  assert.equal(JUDGEMENT_DEADLINE_MS, 120_000);
  assert.match(calls[0]!.prompt, /Case "case-2": images 1 \(Base\), 2 \(Change\) and 3 \(Diff\)/u);
  assert.match(calls[0]!.prompt, /Case "case-4": images 4 \(Base\), 5 \(Change\) and 6 \(Diff\)/u);
  assert.ok(!calls[0]!.prompt.includes('case-1') && !calls[0]!.prompt.includes('case-3'));
  // Nothing is left of the copies.
  assert.deepEqual(await readdir(tmp), []);
  // No differing case: no session.
  const none = stub({ verdicts: [] });
  assert.equal((await judge(store, ['equal', 'failed'], none.session)).verdicts, undefined);
  assert.equal(none.calls.length, 0);
});

test('malformed batches are rejected whole, nothing truncated: the count, ids, keys, kinds, criteria and the reason\'s bound', () => {
  const ids = ['a', 'b'];
  const ok = (id: string) => ({ id, kind: 'unexpected', criterion: null, reason: 'Moved.' });
  const bad: unknown[] = [
    null, [], { verdicts: 'x' }, { verdicts: [ok('a')] }, { verdicts: [ok('a'), ok('b'), ok('a')] }, { verdicts: [ok('a'), ok('a')] }, { verdicts: [ok('a'), ok('c')] },
    { verdicts: [ok('a'), ok('b')], extra: 1 }, { verdicts: [ok('a'), { ...ok('b'), note: 'x' }] }, { verdicts: [ok('a'), { id: 'b', kind: 'unexpected', reason: 'x' }] },
    { verdicts: [ok('a'), { id: 'b', kind: 'expected', criterion: 'V9', reason: null }] }, { verdicts: [ok('a'), { id: 'b', kind: 'expected', criterion: 'V1', reason: 'why' }] },
    { verdicts: [ok('a'), { id: 'b', kind: 'expected', criterion: null, reason: null }] }, { verdicts: [ok('a'), { id: 'b', kind: 'unexpected', criterion: 'V1', reason: 'x' }] },
    { verdicts: [ok('a'), { id: 'b', kind: 'unexpected', criterion: null, reason: ' \n ' }] }, { verdicts: [ok('a'), { id: 'b', kind: 'unexpected', criterion: null, reason: 'x'.repeat(MAX_SCREENSHOT_VERDICT_TEXT + 1) }] },
    { verdicts: [ok('a'), { id: 'b', kind: 'other', criterion: null, reason: 'x' }] }, { verdicts: [ok('a'), { id: 1, kind: 'unexpected', criterion: null, reason: 'x' }] },
  ];
  for (const reply of bad) {
    assert.equal(parseJudgement(reply, ids, ['V1']), undefined, JSON.stringify(reply));
  }
  // The bound itself is accepted: 500 UTF-16 code units (a surrogate pair counts two).
  const longest = `${'x'.repeat(MAX_SCREENSHOT_VERDICT_TEXT - 2)}😀`;
  assert.equal(longest.length, MAX_SCREENSHOT_VERDICT_TEXT);
  assert.deepEqual(parseJudgement({ verdicts: [{ id: 'b', kind: 'expected', criterion: 'V1', reason: null }, { ...ok('a'), reason: longest }] }, ids, ['V1']), [
    { id: 'a', kind: 'unexpected', reason: longest }, { id: 'b', kind: 'expected', criterion: 'V1' },
  ]);
});

test('unsafe inputs: secrets in a reason are scrubbed, a scrubbed reason past the bound rejects the batch; buffers that are no PNG, missing ones or repeated ids start no session', async () => {
  const store = await storeWith();
  const scrubbed = stub({ verdicts: [{ id: 'case-1', kind: 'unexpected', criterion: null, reason: `It shows ${SECRET}.` }] });
  assert.deepEqual((await judge(store, ['different'], scrubbed.session)).verdicts, [{ id: 'case-1', kind: 'unexpected', reason: 'It shows [redacted].' }]);
  // A reason within the bound that grows past it by its scrubbing (each two-letter secret becomes [redacted]).
  const short = new Redactor({ cwd: root, env: {}, secrets: ['ab'] });
  const { result, pngs } = capture(['different']);
  const grown = stub({ verdicts: [{ id: 'case-1', kind: 'unexpected', criterion: null, reason: 'ab '.repeat(166) }] });
  assert.equal(await judgeScreenshots({ jobs: store.jobs, job: store.job, result, pngs, redactor: short, session: grown.session, signal: new AbortController().signal, tmpRoot: root }), undefined);
  assert.equal(grown.calls.length, 1);
  // No redactor: nothing can be scrubbed, no session.
  const blind = stub({ verdicts: [] });
  assert.equal(await judgeScreenshots({ jobs: store.jobs, job: store.job, result, pngs, redactor: undefined, session: blind.session, signal: new AbortController().signal, tmpRoot: root }), undefined);
  // A buffer that is no PNG, or a missing diff.
  for (const broken of [new Map([[1, { base: Buffer.from('GIF89a'), change: png(1), diff: png(2) }]]), new Map([[1, { base: png(1), change: png(2) }]])]) {
    const never = stub({ verdicts: [] });
    assert.equal((await judge(store, ['different'], never.session, { pngs: broken as Map<number, Record<string, Buffer>> })).verdicts, undefined);
    assert.equal(never.calls.length, 0);
  }
  // Two differing cases under one id (cannot be told apart): no session.
  const twice = capture(['different', 'different']);
  twice.result.visual!.cases![1]!.id = 'case-1';
  const repeated = stub({ verdicts: [] });
  assert.equal(await judgeScreenshots({ jobs: store.jobs, job: store.job, result: twice.result, pngs: twice.pngs, redactor, session: repeated.session, signal: new AbortController().signal, tmpRoot: root }), undefined);
  assert.equal(repeated.calls.length, 0);
});

test('the isolated launch\'s read-only inputs: bound after every other mount at their own path; a linked, missing or hidden one, or one that holds the scratch or a hidden folder, refuses (sandbox_unavailable)', async () => {
  const home = join(root, 'launch-home');
  const tmp = join(root, 'launch-tmp');
  const copies = join(root, 'copies');
  await Promise.all([home, tmp, copies].map((dir) => mkdir(dir, { recursive: true })));
  await writeFile(join(copies, 'case-1-base.png'), png(1));
  const env = { HOME: home, PATH: '/usr/bin' };
  const prepared = await prepareWorkflowAgentLaunch({ vendor: 'codex', env, hide: [], tmpRoot: tmp, readOnly: [copies] });
  try {
    const wrapper = prepared.wrapper(process.execPath);
    const bind = wrapper.findIndex((arg, index) => arg === '--ro-bind' && wrapper[index + 1] === copies && wrapper[index + 2] === copies);
    assert.ok(bind > wrapper.indexOf(prepared.scratch), 'bound after the scratch');
    assert.equal(wrapper.at(-2), '--chdir');
  } finally {
    await prepared.dispose();
  }
  const link = join(root, 'copies-link');
  await symlink(copies, link);
  const inside = join(home, 'copies');
  await mkdir(inside);
  for (const readOnly of [[link], [join(link, 'case-1-base.png')], [join(root, 'missing')], ['relative/path'], [inside], [root]]) {
    await assert.rejects(prepareWorkflowAgentLaunch({ vendor: 'codex', env, hide: [], tmpRoot: tmp, readOnly }), { code: 'sandbox_unavailable' }, JSON.stringify(readOnly));
  }
  // An input that holds a hidden folder (a registered checkout beneath it), the scratch elsewhere: its bind would show the checkout again.
  const holder = join(root, 'holder');
  await mkdir(join(holder, 'checkout'), { recursive: true });
  await writeFile(join(holder, 'case-1-base.png'), png(1));
  await assert.rejects(prepareWorkflowAgentLaunch({ vendor: 'codex', env, hide: [join(holder, 'checkout')], tmpRoot: tmp, readOnly: [holder] }), { code: 'sandbox_unavailable' });
  // The same input with nothing hidden beneath it is bound.
  const free = await prepareWorkflowAgentLaunch({ vendor: 'codex', env, hide: [join(root, 'elsewhere')], tmpRoot: tmp, readOnly: [holder] });
  await free.dispose();
  // A refused launch leaves no scratch behind.
  assert.deepEqual((await readdir(tmp)).filter((name) => name.startsWith('sf-arbiter-')), []);
  assert.ok((await lstat(copies)).isDirectory());
});

test('refusals, failures, timeouts and cancellation give no verdict; the copies are removed even when the session throws', async () => {
  const store = await storeWith();
  for (const code of ['sandbox_unavailable', 'arbiter_vendor_unavailable', 'timeout', 'cancelled', 'invalid'] as const) {
    const refused = stub(() => ({ ok: false, code, message: code, usage: null, model: null, startedAt: T0, endedAt: T0 }));
    const { verdicts, tmp } = await judge(store, ['different'], refused.session);
    assert.equal(verdicts, undefined, code);
    assert.deepEqual(await readdir(tmp), []);
  }
  const thrown = join(root, 'thrown');
  await mkdir(thrown);
  const { result, pngs } = capture(['different']);
  await assert.rejects(judgeScreenshots({ jobs: store.jobs, job: store.job, result, pngs, redactor, session: async () => { throw new Error('boom'); }, signal: new AbortController().signal, tmpRoot: thrown }), /boom/u);
  assert.deepEqual(await readdir(thrown), []);
  // Cancelled before it started: no session.
  const cancelled = new AbortController();
  cancelled.abort();
  const never = stub({ verdicts: [] });
  assert.equal((await judge(store, ['different'], never.session, { signal: cancelled.signal })).verdicts, undefined);
  assert.equal(never.calls.length, 0);
});

// The operation lock as Core holds it: one work at a time, in order.
function serialLock() {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    locked<T>(work: () => Promise<T>): Promise<T> {
      const run = tail.then(work, work);
      tail = run.catch(() => undefined);
      return run;
    },
  };
}

test('the record: one visual_judgement event while owned, for the job\'s current capture only (its run, iteration, attempt and SHA-256); shown by visualJudgement while current', async () => {
  const { jobs, job } = await storeWith();
  const write = async (attempt: string, iteration = 1): Promise<string> => {
    const path = await writeResultAt(commandClassic(jobs.dir('app', 'T-1'), 'visual', iteration), capture(['equal', 'different'], attempt, iteration).result);
    return createHash('sha256').update(await readFile(path)).digest('hex');
  };
  const sha256 = await write(A1);
  const ports = { store: { jobs }, locks: serialLock() };
  const verdicts = [{ id: 'case-2', kind: 'expected' as const, criterion: 'V1' }];
  const shown = { sha256, verdicts: { 'case-2': { kind: 'expected', criterion: 'V1', text: LAMPS } } };
  const capt = { workspace: 'app', ticket: 'T-1', created_at: T0, iteration: 1, attempt: A1, sha256 };
  const events = async () => (await readFile(jobs.eventsPath('app', 'T-1'), 'utf8').catch(() => '')).split('\n').filter((line) => line.includes('visual_judgement')).map((line) => JSON.parse(line) as Record<string, unknown>);
  // Not owned (cancelled, replaced): nothing.
  assert.equal(await recordJudgement(ports, capt, verdicts, () => false), false);
  // Another run, another iteration, another attempt or SHA-256: nothing.
  for (const other of [{ created_at: '2026-12-14T10:00:00.000Z' }, { iteration: 2 }, { attempt: A2 }, { sha256: 'e'.repeat(64) }]) {
    assert.equal(await recordJudgement(ports, { ...capt, ...other }, verdicts, () => true), false, JSON.stringify(other));
  }
  assert.deepEqual(await events(), []);
  assert.equal(await recordJudgement(ports, capt, verdicts, () => true), true);
  const [event] = await events();
  assert.deepEqual({ ...event, ts: undefined }, { ts: undefined, iteration: 1, type: 'visual_judgement', version: 1, created_at: T0, attempt: A1, sha256, verdicts });
  assert.deepEqual(await visualJudgement(jobs, job), shown);
  // One event per capture: a repeated publication (other verdicts too) writes nothing and changes nothing shown.
  assert.equal(await recordJudgement(ports, capt, [{ id: 'case-2', kind: 'unexpected', reason: 'Other.' }], () => true), false);
  assert.equal((await events()).length, 1);
  assert.deepEqual(await visualJudgement(jobs, job), shown);
  // Commit, push, MR or needs_human leave the advice eligible: a newer capture judged for the first time after them is recorded.
  await jobs.write({ ...job, state: 'needs_human', mr: { host: 'github', number: 7, url: 'https://example.test/7', state: 'open' } as Job['mr'] });
  const second = { ...capt, attempt: A2, sha256: await write(A2) };
  assert.equal(await recordJudgement(ports, second, verdicts, () => true), true);
  assert.deepEqual((await events()).map((each) => each.attempt), [A1, A2]);
  // An aborted job takes none.
  const third = { ...capt, attempt: A3, sha256: await write(A3) };
  await jobs.write({ ...job, state: 'aborted' });
  assert.equal(await recordJudgement(ports, third, verdicts, () => true), false);
  await jobs.write(job);
  // A newer capture published meanwhile: the late judgement of an older one records nothing, and its advice is no longer shown.
  assert.equal(await recordJudgement(ports, capt, verdicts, () => true), false);
  assert.equal(await visualJudgement(jobs, job), null);
  assert.equal((await events()).length, 2);
});

test('the record: a cancellation that comes while its eligibility reads run wins, nothing appended', async () => {
  const { jobs } = await storeWith();
  const path = await writeResultAt(commandClassic(jobs.dir('app', 'T-1'), 'visual', 1), capture(['different'], A1).result);
  const sha256 = createHash('sha256').update(await readFile(path)).digest('hex');
  let cancelled = false;
  // The runner's stop() cancels outside the operation lock: here while the job and its current result are read.
  for (const during of ['read', 'readdir'] as const) {
    cancelled = false;
    const store = new Proxy(jobs, {
      get: (target, prop) => {
        const value = Reflect.get(target, prop) as unknown;
        if (prop === 'read' && during === 'read') {
          return async (...args: Parameters<JobStore['read']>) => {
            const read = await target.read(...args);
            cancelled = true;
            return read;
          };
        }
        if (prop === 'dir' && during === 'readdir') {
          return (...args: Parameters<JobStore['dir']>) => {
            cancelled = true;
            return target.dir(...args);
          };
        }
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
    const written = await recordJudgement({ store: { jobs: store }, locks: serialLock() }, { workspace: 'app', ticket: 'T-1', created_at: T0, iteration: 1, attempt: A1, sha256 },
      [{ id: 'case-1', kind: 'unexpected', reason: 'Moved.' }], () => !cancelled);
    assert.deepEqual([written, cancelled], [false, true], during);
  }
  assert.equal(await readFile(jobs.eventsPath('app', 'T-1'), 'utf8').catch(() => ''), '');
});

test('the detail: an expected verdict shows its frozen criterion\'s text, scrubbed when read; an ineligible V-number, a stored text, an unavailable approval or a no-criteria one is no verdict; an all-unexpected batch shows only when no criterion is eligible', async () => {
  const event = (store: { jobs: JobStore }, sha256: string, verdicts: unknown[]) => store.jobs.appendEvent('app', 'T-1', {
    ts: T0, iteration: 1, type: 'visual_judgement', version: 1, created_at: T0, attempt: A1, sha256, verdicts: verdicts as never,
  });
  const put = async (store: { jobs: JobStore }): Promise<string> => createHash('sha256').update(await readFile(await writeResultAt(commandClassic(store.jobs.dir('app', 'T-1'), 'visual', 1), capture(['different', 'different'], A1).result))).digest('hex');
  const unexpected = { id: 'case-2', kind: 'unexpected', reason: 'Moved.' };
  // Approved: V2 shown with its text, the secret scrubbed when read.
  const approved = await storeWith();
  const sha256 = await put(approved);
  await event(approved, sha256, [{ id: 'case-1', kind: 'expected', criterion: 'V2' }, unexpected]);
  assert.deepEqual(await visualJudgement(approved.jobs, approved.job, undefined, redactor), {
    sha256, verdicts: { 'case-1': { kind: 'expected', criterion: 'V2', text: '[visual] The header keeps its title [redacted].' }, 'case-2': { kind: 'unexpected', reason: 'Moved.' } },
  });
  // An ineligible V-number, or a stored text beside it: no verdict.
  for (const expected of [{ id: 'case-1', kind: 'expected', criterion: 'V3' }, { id: 'case-1', kind: 'expected', criterion: 'V1', text: 'Anything.' }]) {
    const store = await storeWith();
    await event(store, await put(store), [expected, unexpected]);
    assert.equal(await visualJudgement(store.jobs, store.job, undefined, redactor), null, JSON.stringify(expected));
  }
  // No approval snapshot, one without approval, or an approved Task without [visual] criteria: V1 is no criterion of it.
  for (const store of [await storeWith(null), await storeWith(TASK, 'none'), await storeWith('# T-1: Lamps\n\n## Acceptance\n\n- The tests pass.\n')]) {
    await event(store, await put(store), [{ id: 'case-1', kind: 'expected', criterion: 'V1' }, unexpected]);
    assert.equal(await visualJudgement(store.jobs, store.job, undefined, redactor), null);
  }
  // An all-unexpected batch: no verdict without a validated snapshot (missing, not approved, history unreadable) or with one whose
  // [visual] criteria are eligible; shown only for a validated one with zero eligible criteria. A mixed batch stays (above).
  const allUnexpected = [{ ...unexpected, id: 'case-1' }, unexpected];
  for (const store of [await storeWith(null), await storeWith(TASK, 'none'), await storeWith(TASK, 'unreadable'), await storeWith(TASK)]) {
    await event(store, await put(store), allUnexpected);
    assert.equal(await visualJudgement(store.jobs, store.job, undefined, redactor), null);
  }
  for (const content of ['# T-1: Lamps\n\n## Goal\n\nNone.\n', '# T-1: Lamps\n\n## Acceptance\n\n- The tests pass.\n']) {
    const zero = await storeWith(content);
    const zeroSha = await put(zero);
    await event(zero, zeroSha, allUnexpected);
    assert.deepEqual(await visualJudgement(zero.jobs, zero.job, undefined, redactor), { sha256: zeroSha, verdicts: { 'case-1': { kind: 'unexpected', reason: 'Moved.' }, 'case-2': { kind: 'unexpected', reason: 'Moved.' } } });
  }
});

test('the record: a repeated publication whose log cannot be read publishes nothing (the read fails, nothing is appended); only a missing log counts as empty', async () => {
  const { jobs } = await storeWith();
  const path = await writeResultAt(commandClassic(jobs.dir('app', 'T-1'), 'visual', 1), capture(['different'], A1).result);
  const capt = { workspace: 'app', ticket: 'T-1', created_at: T0, iteration: 1, attempt: A1, sha256: createHash('sha256').update(await readFile(path)).digest('hex') };
  const ports = { store: { jobs }, locks: serialLock() };
  const verdicts = [{ id: 'case-1', kind: 'unexpected' as const, reason: 'Moved.' }];
  // No log yet: empty, the first publication written.
  await rm(jobs.eventsPath('app', 'T-1'), { force: true });
  assert.equal(await recordJudgement(ports, capt, verdicts, () => true), true);
  // The log cannot be read now: the repeat throws (the judgement's own error handler logs it) and appends nothing.
  await chmod(jobs.eventsPath('app', 'T-1'), 0o200);
  try {
    await assert.rejects(recordJudgement(ports, capt, verdicts, () => true), { code: 'EACCES' });
  } finally {
    await chmod(jobs.eventsPath('app', 'T-1'), 0o600);
  }
  const lines = (await readFile(jobs.eventsPath('app', 'T-1'), 'utf8')).split('\n').filter((line) => line.includes('visual_judgement'));
  assert.equal(lines.length, 1);
});
