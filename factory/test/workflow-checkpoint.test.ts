// The job's frozen workflow read back and its checkpoint (src/workflow-snapshot.ts's
// readWorkflowSnapshot, src/workflow-checkpoint.ts): both round trips, absence, symbolic and hard
// links, malformed and unsupported files, the digest and the run they are bound to, the exact
// diagnostics, the redaction of what is kept, the file's mode, a failed replacement and a stale
// completion, each refusal leaving the file's bytes as they were.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { chmod, link, mkdir, mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { FactoryError } from '../src/errors.js';
import { atEarlyOwnStep } from '../src/execution/workflow-step-control.js';
import type { Job } from '../src/jobs.js';
import { type HeldLock, tryLock } from '../src/pid-lock.js';
import { Redactor } from '../src/redact.js';
import { recordDeliveryResult } from '../src/review-result-store.js';
import { deliveryResult, type ResultFinding, type Scrub } from '../src/review-results.js';
import { lockPath } from '../src/runner.js';
import { buildWorkflow, type EffectiveWorkflow, validateEffectiveWorkflow, WorkflowError } from '../src/workflow.js';
import { checkpointRedactor, positionOf, readBoundResult, WorkflowCheckpointStore } from '../src/workflow-checkpoint.js';
import { CHECKPOINT_FILE, type ContinuationRecord, effectKey, type EffectIntent } from '../src/workflow-checkpoint-schema.js';
import { INPUTS_DIR, readInput, saveInput } from '../src/continuation-inputs.js';
import { pendingRequests, requestId } from '../src/workflow-decision-records.js';
import { evaluateSequential, type WorkflowContext, type WorkflowPosition } from '../src/workflow-evaluator.js';
import { readWorkflowSnapshot, SNAPSHOT_FILE, workflowSnapshotDigest, type WorkflowSnapshotV1, writeWorkflowSnapshot } from '../src/workflow-snapshot.js';

const root = await mkdtemp(join(tmpdir(), 'sf-checkpoint-'));
after(() => rm(root, { recursive: true, force: true }));

const BINDINGS = {
  executors: { claude: { kind: 'agent', handler: 'claude' }, human: { kind: 'human', handler: 'human' }, command: { kind: 'command', handler: 'command' } },
  actions: { think: { executor: 'claude', handler: 'think' }, ask: { executor: 'human', handler: 'ask' }, run: { executor: 'command', handler: 'tests' } },
  commands: { tests: { setting: 'test_command' } },
};

function mini(): EffectiveWorkflow {
  const template = {
    schema_version: 1, id: 'mini', bindings: BINDINGS, limits: { iterations: null, cost_usd: null, codex_tokens: null },
    flow: { id: 'root', kind: 'sequential', children: [{ id: 'a', executor: 'claude', action: 'think' }, { id: 'b', executor: 'command', action: 'run', command: 'tests', lock: null, ports: [] }] },
  };
  return buildWorkflow('mini', JSON.stringify(template)).workflow;
}

const PRINT = createHash('sha256').update('npm test').digest('hex');
const payloadOf = (workflow: EffectiveWorkflow): WorkflowSnapshotV1 => ({ schema_version: 1, template_id: workflow.id, workflow, required_check_ids: ['b'], floor_gaps: [], command_fingerprints: { tests: PRINT } });
const snapshotBytes = (payload: unknown, digest = workflowSnapshotDigest(payload as WorkflowSnapshotV1)): Buffer => Buffer.from(`${JSON.stringify({ digest, payload }, null, 2)}\n`);

let jobs = 0;
// A fresh job folder with the mini workflow's snapshot.
async function jobDir(payload: WorkflowSnapshotV1 = payloadOf(mini())): Promise<string> {
  jobs += 1;
  const dir = join(root, `job-${jobs}`);
  await writeWorkflowSnapshot(dir, snapshotBytes(payload));
  return dir;
}

const JOB = { workspace: 'app', ticket: 'T-1', created_at: '2026-12-12T09:00:00.000Z' };
const plain = new Redactor({ cwd: '/work/app', env: {}, secrets: [] });
const usage = { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } };
const context = (extra: Partial<WorkflowContext> = {}): WorkflowContext => ({ facts: {}, results: {}, usage, now: 0, edgeCapSettings: {}, ...extra });
const at = (stepId: string, attempt: string | null = null, extra: Partial<WorkflowPosition> = {}): WorkflowPosition => ({ stepId, attempt, iterations: 0, edgeUses: {}, ...extra });
const STARTED = '2026-12-12T10:00:00.000Z';

// Runs work as the job's runner: this process holds runner.pid.
async function asRunner<T>(dir: string, work: () => Promise<T>): Promise<T> {
  const taken = await tryLock(lockPath(dir));
  assert.ok('held' in taken);
  const held: HeldLock = taken.held;
  try {
    return await work();
  } finally {
    await held.release();
  }
}

// Asserts the refusal's exact code and message.
async function refuses(promise: Promise<unknown>, code: string, message: string): Promise<void> {
  await assert.rejects(promise, (error: unknown) => error instanceof FactoryError && error.code === code && error.message === message);
}

const MESSAGES = {
  malformed: 'Workflow state is malformed.', linked: 'Workflow state is linked.', unsupported: 'Workflow state version is unsupported.',
  mismatch: 'Workflow state does not match.', unreadable: 'Workflow state could not be read.',
} as const;

test('the snapshot round trip: the written payload reads back verified; no file reads as undefined; the workflow validates on its own', async () => {
  const workflow = mini();
  const dir = await jobDir();
  assert.deepEqual(await readWorkflowSnapshot(dir), payloadOf(workflow));
  assert.equal(await readWorkflowSnapshot(join(root, 'no-job')), undefined);
  await mkdir(join(root, 'empty-job'));
  assert.equal(await readWorkflowSnapshot(join(root, 'empty-job')), undefined);
  assert.deepEqual(validateEffectiveWorkflow(JSON.parse(JSON.stringify(workflow))), workflow);
  assert.throws(() => validateEffectiveWorkflow({ ...workflow, transitions: [{ id: 'x', from: { node: 'nope', status: 'pass' }, to: 'a' }] }), WorkflowError);
  assert.throws(() => validateEffectiveWorkflow({ ...workflow, extra: true }), (error: unknown) => error instanceof WorkflowError && error.diagnostics.every((diagnostic) => diagnostic.file === 'workflow'));
});

test('the snapshot refused: links, a FIFO, malformed and unsupported payloads, a digest that does not match, bad floor references and fingerprints; exact diagnostics', async () => {
  const payload = payloadOf(mini());
  const cases: Array<[string, (dir: string) => Promise<void>, keyof typeof MESSAGES]> = [
    ['symbolic link', async (dir) => {
      await rename(join(dir, SNAPSHOT_FILE), join(dir, 'real.json'));
      await symlink('real.json', join(dir, SNAPSHOT_FILE));
    }, 'linked'],
    ['hard link', (dir) => link(join(dir, SNAPSHOT_FILE), join(dir, 'other.json')), 'linked'],
    ['FIFO', async (dir) => {
      await rm(join(dir, SNAPSHOT_FILE));
      execFileSync('mkfifo', [join(dir, SNAPSHOT_FILE)]);
    }, 'unreadable'],
    ['not JSON', (dir) => writeFile(join(dir, SNAPSHOT_FILE), '{"digest": '), 'malformed'],
    ['not UTF-8', (dir) => writeFile(join(dir, SNAPSHOT_FILE), Buffer.from([0x7b, 0xff, 0x7d])), 'malformed'],
    ['an extra top-level key', (dir) => writeFile(join(dir, SNAPSHOT_FILE), JSON.stringify({ digest: workflowSnapshotDigest(payload), payload, more: 1 })), 'malformed'],
    ['version 2', (dir) => writeFile(join(dir, SNAPSHOT_FILE), snapshotBytes({ ...payload, schema_version: 2 })), 'unsupported'],
    ['no version', (dir) => writeFile(join(dir, SNAPSHOT_FILE), snapshotBytes({ ...payload, schema_version: undefined })), 'malformed'],
    ['a tampered payload', (dir) => writeFile(join(dir, SNAPSHOT_FILE), snapshotBytes({ ...payload, floor_gaps: ['review'] }, workflowSnapshotDigest(payload))), 'mismatch'],
    ['an uppercase digest', (dir) => writeFile(join(dir, SNAPSHOT_FILE), snapshotBytes(payload, workflowSnapshotDigest(payload).toUpperCase())), 'malformed'],
    ['an extra payload key', (dir) => writeFile(join(dir, SNAPSHOT_FILE), snapshotBytes({ ...payload, notes: 'x' })), 'malformed'],
    ['an invalid workflow', (dir) => writeFile(join(dir, SNAPSHOT_FILE), snapshotBytes({ ...payload, workflow: { ...payload.workflow, flow: { id: 'root', kind: 'sequential', children: [] } } })), 'malformed'],
    ['another template ID', (dir) => writeFile(join(dir, SNAPSHOT_FILE), snapshotBytes({ ...payload, template_id: 'classic' })), 'malformed'],
    ['a required check of no step', (dir) => writeFile(join(dir, SNAPSHOT_FILE), snapshotBytes({ ...payload, required_check_ids: ['ghost'] })), 'malformed'],
    ['an empty any_of', (dir) => writeFile(join(dir, SNAPSHOT_FILE), snapshotBytes({ ...payload, required_check_ids: [{ any_of: [] }] })), 'malformed'],
    ['an unknown floor gap', (dir) => writeFile(join(dir, SNAPSHOT_FILE), snapshotBytes({ ...payload, floor_gaps: ['tests'] })), 'malformed'],
    ['an uppercase fingerprint', (dir) => writeFile(join(dir, SNAPSHOT_FILE), snapshotBytes({ ...payload, command_fingerprints: { tests: PRINT.toUpperCase() } })), 'malformed'],
    ['a fingerprint value that is not a digest', (dir) => writeFile(join(dir, SNAPSHOT_FILE), snapshotBytes({ ...payload, command_fingerprints: { tests: 7 } })), 'malformed'],
    // A binding the workflow does not fingerprint, or one it does left out: the bindings do not match.
    ['a fingerprint of no command binding', (dir) => writeFile(join(dir, SNAPSHOT_FILE), snapshotBytes({ ...payload, command_fingerprints: { tests: PRINT, e2e: null } })), 'mismatch'],
    ['a used registry command without its fingerprint', (dir) => writeFile(join(dir, SNAPSHOT_FILE), snapshotBytes({ ...payload, command_fingerprints: {} })), 'mismatch'],
  ];
  for (const [label, damage, problem] of cases) {
    const dir = await jobDir();
    await damage(dir);
    await refuses(readWorkflowSnapshot(dir), `snapshot_${problem}`, MESSAGES[problem]).catch((error: unknown) => assert.fail(`${label}: ${String(error)}`));
  }
  // A null fingerprint and a group of reviewers are valid.
  const valid = await jobDir({ ...payload, required_check_ids: ['b', { any_of: ['a'] }], command_fingerprints: { tests: null } });
  assert.deepEqual((await readWorkflowSnapshot(valid))?.command_fingerprints, { tests: null });
  // The job folder itself as a symbolic link.
  const real = await jobDir();
  await symlink(real, join(root, 'linked-job'));
  await refuses(readWorkflowSnapshot(join(root, 'linked-job')), 'snapshot_linked', MESSAGES.linked);
});

test('the checkpoint round trip: initialize, begin, complete; load returns what each change committed, at mode 0600; absent reads as undefined', async () => {
  const dir = await jobDir();
  const store = new WorkflowCheckpointStore(dir, JOB, plain);
  assert.equal(await store.load(), undefined);
  await asRunner(dir, async () => {
    const first = await store.initialize(at('a', null, { iterations: 2, edgeUses: { 0: 1 } }), context({ facts: { go: true }, edgeCapSettings: { SF_MAX_ITERATIONS: 5 } }));
    assert.deepEqual(await store.load(), first);
    assert.deepEqual([first.schema_version, first.workspace, first.ticket, first.created_at, first.position, first.counters, first.usage], [1, 'app', 'T-1', JOB.created_at, { stepId: 'a', attempt: null }, { iterations: 2, edgeUses: { 0: 1 } }, usage]);
    assert.equal(first.snapshot_digest, workflowSnapshotDigest(payloadOf(mini())));
    assert.deepEqual(first.context, { facts: { go: true }, edgeCapSettings: { SF_MAX_ITERATIONS: 5 } });
    const begun = await store.beginAttempt(at('a', null, { iterations: 2, edgeUses: { 0: 1 } }), STARTED, ['claude']);
    const attempt = begun.position.attempt!;
    assert.match(attempt, /^20261212T100000000Z-[0-9a-f]{8}$/);
    assert.deepEqual(begun.attempts[attempt], { stepId: 'a', startedAt: STARTED, usageKeys: ['claude'], disposition: 'active', artifacts: [] });
    const done = await store.completeAttempt({ stepId: 'a', attempt, status: 'pass', findings: [] }, { claude: 0.25 }, { facts: { more: false }, artifacts: ['evidence/a/log.txt'] });
    assert.deepEqual(await store.load(), done);
    assert.deepEqual(done.usage, { claude_usd: { total: 0.25, complete: true }, codex_tokens: { total: 0, complete: true } });
    assert.deepEqual(done.context.facts, { go: true, more: false });
    assert.deepEqual(done.attempts[attempt]?.artifacts, ['evidence/a/log.txt']);
    assert.equal((await stat(join(dir, CHECKPOINT_FILE))).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(await readFile(join(dir, CHECKPOINT_FILE), 'utf8')), done);
    // A second initialize is refused: the checkpoint exists.
    await refuses(store.initialize(at('a'), context()), 'checkpoint_conflict', 'The checkpoint has changed.');
  });
  // No snapshot: nothing to initialize against.
  const bare = join(root, 'bare-job');
  await mkdir(bare);
  await asRunner(bare, () => refuses(new WorkflowCheckpointStore(bare, JOB, plain).initialize(at('a'), context()), 'snapshot_mismatch', MESSAGES.mismatch));
  assert.equal(await new WorkflowCheckpointStore(bare, JOB, plain).load(), undefined);
});

// The one place the loader allows for an own step: right after implement.
function withOwnStep(): EffectiveWorkflow {
  return buildWorkflow('own', JSON.stringify({
    schema_version: 1, id: 'own', limits: { iterations: null, cost_usd: null, codex_tokens: null },
    bindings: { ...BINDINGS, actions: { ...BINDINGS.actions, implement: { executor: 'claude', handler: 'implement' }, skill: { executor: 'claude', handler: 'skill' } } },
    flow: { id: 'root', kind: 'sequential', children: [
      { id: 'implement', executor: 'claude', action: 'implement' },
      { id: 'read_feedback', executor: 'claude', action: 'skill', skills: ['feedback'], findings: 'comments' },
      { id: 'b', executor: 'command', action: 'run', command: 'tests', lock: null, ports: [] },
    ] },
  })).workflow;
}

test('atEarlyOwnStep: a step that runs, is paused or parked, or failed, from job.json alone; a held job in iteration 0 whose saved position is an own step; not at implement, after a change, or with a checkpoint or snapshot that is missing or unreadable', async () => {
  const held = { ...JOB, engine: 'workflow', iteration: 0, state: 'needs_human', error: { code: 'workflow_auth_refresh_required', message: 'Sign in.' } } as Job;
  const ask = (dir: string, extra: Partial<Job> = {}): Promise<boolean> => atEarlyOwnStep({ dir: () => dir }, { ...held, ...extra });

  // No saved workflow is needed for these.
  const none = join(root, 'no-such-job');
  const paused = { from: 'running_step', step: 'workflow_step', at: STARTED } as const;
  for (const extra of [{ state: 'running_step' }, { state: 'paused', paused }, { state: 'waiting_limit', paused: { ...paused, step: null } }, { error: { code: 'own_step_failed', message: 'It failed.' } }] satisfies Partial<Job>[]) {
    assert.equal(await ask(none, extra), true, JSON.stringify(extra));
  }
  for (const extra of [{}, { state: 'working' }, { state: 'completed' }, { state: 'paused', paused: { ...paused, from: 'working', step: 'turn' } }] satisfies Partial<Job>[]) {
    assert.equal(await ask(none, extra), false, JSON.stringify(extra));
  }

  const saved = async (stepId: string): Promise<string> => {
    const dir = await jobDir(payloadOf(withOwnStep()));
    await asRunner(dir, () => new WorkflowCheckpointStore(dir, held, plain).initialize(at(stepId), context()));
    return dir;
  };
  assert.equal(await ask(await saved('implement')), false);
  const dir = await saved('read_feedback');
  assert.equal(await ask(dir), true);
  assert.equal(await ask(dir, { iteration: 1 }), false, 'after a published change');
  assert.equal(await ask(dir, { state: 'aborted' }), false, 'not held');
  assert.equal(await ask(dir, { created_at: STARTED }), false, 'the checkpoint of another run');
  for (const file of [CHECKPOINT_FILE, SNAPSHOT_FILE]) {
    const bytes = await readFile(join(dir, file));
    await rm(join(dir, file));
    assert.equal(await ask(dir), false, `${file} missing`);
    await writeFile(join(dir, file), '{');
    assert.equal(await ask(dir), false, `${file} unreadable`);
    await writeFile(join(dir, file), bytes);
    assert.equal(await ask(dir), true, `${file} restored`);
  }
});

// A job folder with a checkpoint at an active attempt of a, and its bytes.
async function begun(): Promise<{ dir: string; store: WorkflowCheckpointStore; attempt: string; bytes: Buffer }> {
  const dir = await jobDir();
  const store = new WorkflowCheckpointStore(dir, JOB, plain);
  const attempt = await asRunner(dir, async () => {
    await store.initialize(at('a'), context());
    return (await store.beginAttempt(at('a'), STARTED, ['claude'])).position.attempt!;
  });
  return { dir, store, attempt, bytes: await readFile(join(dir, CHECKPOINT_FILE)) };
}

test('timestamps are UTC: a start or reset time without a zone, with another offset or not ISO is malformed, written or read; the bytes stay', async () => {
  const dir = await jobDir();
  const store = new WorkflowCheckpointStore(dir, JOB, plain);
  await asRunner(dir, async () => {
    await store.initialize(at('a'), context());
    const initial = await readFile(join(dir, CHECKPOINT_FILE));
    for (const startedAt of ['2026-12-12T10:00:00', '2026-12-12T12:00:00+02:00', 'December 12, 2026 10:00 UTC', '2026-12-12']) {
      await refuses(store.beginAttempt(at('a'), startedAt, ['claude']), 'checkpoint_malformed', MESSAGES.malformed).catch((error: unknown) => assert.fail(`${startedAt}: ${String(error)}`));
    }
    assert.deepEqual(await readFile(join(dir, CHECKPOINT_FILE)), initial);
    const attempt = (await store.beginAttempt(at('a'), STARTED, ['claude'])).position.attempt!;
    const active = await readFile(join(dir, CHECKPOINT_FILE));
    for (const resetsAt of ['2026-12-12T13:00:00', '2026-12-12T15:00:00+02:00']) {
      const providerLimit = { provider: 'claude' as const, resets_at: resetsAt, policy: 'auto' as const };
      await refuses(store.completeAttempt({ stepId: 'a', attempt, status: 'fail', findings: [] }, { claude: 1 }, { providerLimit }), 'checkpoint_malformed', MESSAGES.malformed);
    }
    assert.deepEqual(await readFile(join(dir, CHECKPOINT_FILE)), active);
    // A UTC reset time with or without milliseconds is kept.
    const done = await store.completeAttempt({ stepId: 'a', attempt, status: 'fail', findings: [] }, { claude: 1 }, { providerLimit: { provider: 'claude', resets_at: '2026-12-12T13:00:00Z', policy: 'auto' } });
    assert.equal(done.context.providerLimit?.resets_at, '2026-12-12T13:00:00Z');
  });
  // A file whose start time has no zone reads as malformed.
  const { dir: other, store: otherStore, bytes } = await begun();
  const local = Buffer.from(bytes.toString('utf8').replace(`"startedAt": "${STARTED}"`, '"startedAt": "2026-12-12T10:00:00.000"'));
  assert.notDeepEqual(local, bytes);
  await writeFile(join(other, CHECKPOINT_FILE), local);
  await refuses(otherStore.load(), 'checkpoint_malformed', MESSAGES.malformed);
});

test('the checkpoint refused: links, malformed and unsupported files, another snapshot, job or workflow, no snapshot; exact diagnostics; the bytes stay', async () => {
  const cases: Array<[string, (dir: string, text: string) => Promise<void>, keyof typeof MESSAGES]> = [
    ['symbolic link', async (dir) => {
      await rename(join(dir, CHECKPOINT_FILE), join(dir, 'real.json'));
      await symlink('real.json', join(dir, CHECKPOINT_FILE));
    }, 'linked'],
    ['hard link', (dir) => link(join(dir, CHECKPOINT_FILE), join(dir, 'other.json')), 'linked'],
    ['a directory', async (dir) => {
      await rm(join(dir, CHECKPOINT_FILE));
      await mkdir(join(dir, CHECKPOINT_FILE));
    }, 'unreadable'],
    ['not JSON', (dir) => writeFile(join(dir, CHECKPOINT_FILE), 'garbage'), 'malformed'],
    ['version 2', (dir, text) => writeFile(join(dir, CHECKPOINT_FILE), JSON.stringify({ ...JSON.parse(text), schema_version: 2 })), 'unsupported'],
    ['an extra field', (dir, text) => writeFile(join(dir, CHECKPOINT_FILE), JSON.stringify({ ...JSON.parse(text), prompt: 'x' })), 'malformed'],
    ['an absolute artifact', (dir, text) => {
      const value = JSON.parse(text);
      const attempt = value.position.attempt as string;
      value.attempts[attempt].artifacts = ['/etc/passwd'];
      return writeFile(join(dir, CHECKPOINT_FILE), JSON.stringify(value));
    }, 'malformed'],
    ['a cursor attempt that does not exist', (dir, text) => writeFile(join(dir, CHECKPOINT_FILE), JSON.stringify({ ...JSON.parse(text), attempts: {} })), 'malformed'],
    ['another snapshot', (dir, text) => writeFile(join(dir, CHECKPOINT_FILE), JSON.stringify({ ...JSON.parse(text), snapshot_digest: '0'.repeat(64) })), 'mismatch'],
    ['another ticket', (dir, text) => writeFile(join(dir, CHECKPOINT_FILE), JSON.stringify({ ...JSON.parse(text), ticket: 'T-2' })), 'mismatch'],
    ['another workspace', (dir, text) => writeFile(join(dir, CHECKPOINT_FILE), JSON.stringify({ ...JSON.parse(text), workspace: 'web' })), 'mismatch'],
    ['another run of the ticket', (dir, text) => writeFile(join(dir, CHECKPOINT_FILE), JSON.stringify({ ...JSON.parse(text), created_at: '2026-12-11T09:00:00.000Z' })), 'mismatch'],
    ['a step the workflow lacks', (dir, text) => {
      const value = JSON.parse(text);
      value.position.stepId = 'ghost';
      value.attempts[value.position.attempt].stepId = 'ghost';
      return writeFile(join(dir, CHECKPOINT_FILE), JSON.stringify(value));
    }, 'mismatch'],
    ['no snapshot', (dir) => rm(join(dir, SNAPSHOT_FILE)), 'mismatch'],
  ];
  for (const [label, damage, problem] of cases) {
    const { dir, store, attempt, bytes } = await begun();
    await damage(dir, bytes.toString('utf8'));
    const before = await readFile(join(dir, CHECKPOINT_FILE)).catch(() => undefined);
    const code = `checkpoint_${problem}`;
    await refuses(store.load(), code, MESSAGES[problem]).catch((error: unknown) => assert.fail(`${label}: ${String(error)}`));
    await asRunner(dir, () => refuses(store.interruptAttempt(attempt, {}), code, MESSAGES[problem])).catch((error: unknown) => assert.fail(`${label}: ${String(error)}`));
    assert.deepEqual(await readFile(join(dir, CHECKPOINT_FILE)).catch(() => undefined), before, label);
  }
});

test('what is kept is scrubbed: secrets in findings\' text and source redacted, quoted prose kept, unsafe paths withheld with their lines, unsafe artifacts refused', async () => {
  const state = join(root, 'state');
  await mkdir(state, { recursive: true });
  const token = createHash('sha256').update('dashboard').digest('hex');
  await writeFile(join(state, 'dashboard-token'), `${token}\n`, { mode: 0o600 });
  const worktree = join(root, 'worktrees', 'app', 'T-1');
  const scrub = await checkpointRedactor({ worktree, stateDir: state });
  const dir = await jobDir();
  const store = new WorkflowCheckpointStore(dir, JOB, scrub);
  const findings: ResultFinding[] = [
    { severity: 'major', path: 'src/a.ts', line: 3, text: `The log prints "${token}" in plain text.`, source: 'claude' },
    { severity: 'nit', path: '/etc/passwd', line: 7, text: 'It says: "keep `x` as it is".', source: 'claude' },
    { severity: 'nit', path: '../outside.ts', line: 1, text: 'Climbs out.', source: 'codex' },
    { severity: 'advice', path: 'src/b.ts', line: 4, text: 'From a source.', source: `reviewer ${token}` },
  ];
  await asRunner(dir, async () => {
    await store.initialize(at('a'), context());
    const attempt = (await store.beginAttempt(at('a'), STARTED, ['claude'])).position.attempt!;
    const position = at('a', attempt);
    const bytes = await readFile(join(dir, CHECKPOINT_FILE));
    for (const artifact of ['/abs/log.txt', '../log.txt', 'a/../../b', '', 'a//b', '~/x', 'a\\b']) {
      await refuses(store.completeAttempt({ stepId: 'a', attempt, status: 'findings', findings }, { claude: 1 }, { artifacts: [artifact] }), 'checkpoint_malformed', MESSAGES.malformed);
    }
    assert.deepEqual(await readFile(join(dir, CHECKPOINT_FILE)), bytes);
    const done = await store.completeAttempt({ stepId: 'a', attempt, status: 'findings', findings }, { claude: 1 }, { artifacts: ['evidence/a/with space.txt'] });
    const kept = done.results.a!.findings;
    assert.deepEqual(kept, [
      { severity: 'major', path: 'src/a.ts', line: 3, text: 'The log prints "[redacted]" in plain text.', source: 'claude' },
      { severity: 'nit', path: null, line: null, text: 'It says: "keep `x` as it is".', source: 'claude' },
      { severity: 'nit', path: null, line: null, text: 'Climbs out.', source: 'codex' },
      { severity: 'advice', path: 'src/b.ts', line: 4, text: 'From a source.', source: 'reviewer [redacted]' },
    ]);
    const decision = evaluateSequential(mini(), position, { stepId: 'a', attempt, status: 'findings', findings }, context());
    const staged = await store.stageDecision('d1', decision);
    assert.deepEqual(staged.decisions.pending?.decision.findings, kept);
    assert.equal((await readFile(join(dir, CHECKPOINT_FILE), 'utf8')).includes(token), false);
  });
});

test('a write by another process between the read and the replacement: checkpoint_conflict, and that writer\'s bytes stay', async () => {
  const { dir, attempt } = await begun();
  const path = join(dir, CHECKPOINT_FILE);
  let foreign = '';
  // The scrub runs inside the change, after its first read: there the other writer replaces the file.
  let wrote = false;
  const racing: Scrub = {
    freeText: (text) => {
      if (!wrote) {
        wrote = true;
        foreign = `${readFileSync(path, 'utf8').trimEnd()}\n\n`;
        writeFileSync(path, foreign);
      }
      return text;
    },
  };
  const store = new WorkflowCheckpointStore(dir, JOB, racing);
  await asRunner(dir, () => refuses(store.completeAttempt({ stepId: 'a', attempt, status: 'findings', findings: [{ severity: 'nit', path: null, line: null, text: 'x', source: 'claude' }] }, {}), 'checkpoint_conflict', 'The checkpoint has changed.'));
  assert.ok(wrote);
  assert.equal(await readFile(path, 'utf8'), foreign);
});

test('a failed replacement leaves the bytes and reports its own reason; a stale or repeated completion is checkpoint_conflict', async () => {
  const { dir, store, attempt, bytes } = await begun();
  // The runner holds the lock; then the folder turns read-only and the replacement fails.
  await asRunner(dir, async () => {
    await chmod(dir, 0o500);
    try {
      await assert.rejects(store.completeAttempt({ stepId: 'a', attempt, status: 'pass', findings: [] }, { claude: 1 }), { code: 'EACCES' });
    } finally {
      await chmod(dir, 0o700);
    }
    assert.deepEqual(await readFile(join(dir, CHECKPOINT_FILE)), bytes);
    const done = await store.completeAttempt({ stepId: 'a', attempt, status: 'pass', findings: [] }, { claude: 1 });
    const after = await readFile(join(dir, CHECKPOINT_FILE));
    // The same completion again, one of another step and one of an attempt that is not the cursor's.
    await refuses(store.completeAttempt({ stepId: 'a', attempt, status: 'pass', findings: [] }, { claude: 1 }), 'checkpoint_conflict', 'The checkpoint has changed.');
    await refuses(store.completeAttempt({ stepId: 'b', attempt, status: 'pass', findings: [] }, {}), 'checkpoint_conflict', 'The checkpoint has changed.');
    await refuses(store.interruptAttempt(attempt, {}), 'checkpoint_conflict', 'The checkpoint has changed.');
    await refuses(store.beginAttempt(at('a', attempt), STARTED, ['claude']), 'checkpoint_conflict', 'The checkpoint has changed.');
    assert.deepEqual(await readFile(join(dir, CHECKPOINT_FILE)), after);
    assert.equal(done.usage.claude_usd.total, 1);
  });
  // An attempt interrupted, then replaced: the old attempt's completion is stale.
  const second = await begun();
  await asRunner(second.dir, async () => {
    await second.store.interruptAttempt(second.attempt, { claude: 0.5 });
    const replaced = await second.store.beginAttempt(at('a', second.attempt), STARTED, ['claude']);
    const bytes2 = await readFile(join(second.dir, CHECKPOINT_FILE));
    await refuses(second.store.completeAttempt({ stepId: 'a', attempt: second.attempt, status: 'pass', findings: [] }, { claude: 1 }), 'checkpoint_conflict', 'The checkpoint has changed.');
    assert.deepEqual(await readFile(join(second.dir, CHECKPOINT_FILE)), bytes2);
    assert.notEqual(replaced.position.attempt, second.attempt);
    assert.equal(replaced.attempts[second.attempt]?.disposition, 'interrupted');
  });
});

test('effects: a key not derived from the intent is malformed, a receipt of another intent conflicts, the same intent again is inert, a recorded receipt takes no proof', async () => {
  const { dir, store, attempt } = await begun();
  await asRunner(dir, async () => {
    const intent: EffectIntent = {
      key: '', stepId: 'a', attempt, targetRef: 'refs/heads/T-1', inputCommit: 'c'.repeat(40), inputDigest: 'd'.repeat(64), kind: 'commit', remoteBinding: null,
    };
    intent.key = effectKey(intent);
    await refuses(store.recordEffectIntent({ ...intent, key: 'e'.repeat(64) }), 'checkpoint_malformed', MESSAGES.malformed);
    await refuses(store.recordEffectIntent({ ...intent, kind: 'push', key: effectKey({ ...intent, kind: 'push' }) }), 'checkpoint_malformed', MESSAGES.malformed);
    const recorded = await store.recordEffectIntent(intent);
    assert.deepEqual(recorded.effects[intent.key], [{ intent }]);
    assert.deepEqual(await store.recordEffectIntent(intent), recorded);
    await refuses(store.recordEffectReceipt({ ...intent, inputDigest: 'f'.repeat(64), commit: 'a'.repeat(40) }), 'checkpoint_conflict', 'The checkpoint has changed.');
    const receipt = { ...intent, commit: 'a'.repeat(40) };
    const kept = await store.recordEffectReceipt(receipt);
    assert.deepEqual(kept.effects[intent.key], [{ intent, receipt }]);
    await refuses(store.recordEffectProof(intent.key, attempt, { kind: 'absent' }), 'checkpoint_conflict', 'The checkpoint has changed.');
    // A second intent of the same effect by a later attempt, once it has a receipt, conflicts.
    await store.completeAttempt({ stepId: 'a', attempt, status: 'pass', findings: [] }, {});
    await refuses(store.recordEffectIntent({ ...intent, attempt: '20261212T100000000Z-00000000' }), 'checkpoint_conflict', 'The checkpoint has changed.');
  });
});

// A begun attempt at a that intended a commit, its effect left in this state.
async function withEffect(settle: 'none' | 'receipt' | 'present' | 'conflicting' | 'unavailable' | 'absent'): Promise<Awaited<ReturnType<typeof begun>> & { intent: EffectIntent }> {
  const begin = await begun();
  const { dir, store, attempt } = begin;
  const fields = { stepId: 'a', targetRef: 'refs/heads/T-1', inputCommit: 'c'.repeat(40), inputDigest: 'd'.repeat(64), kind: 'commit' as const, remoteBinding: null };
  const intent: EffectIntent = { ...fields, key: effectKey(fields), attempt };
  await asRunner(dir, async () => {
    await store.recordEffectIntent(intent);
    if (settle === 'receipt') {
      await store.recordEffectReceipt({ ...intent, commit: 'a'.repeat(40) });
    } else if (settle === 'present') {
      await store.recordEffectProof(intent.key, attempt, { kind: 'present', receipt: { ...intent, commit: 'a'.repeat(40) } });
    } else if (settle !== 'none') {
      await store.recordEffectProof(intent.key, attempt, { kind: settle });
    }
  });
  return { ...begin, intent };
}

test('an attempt is interrupted only once each effect it intended is proven absent, and completed only once each has a receipt or is proven absent; a file that breaks that is malformed', async () => {
  const end = {
    interrupted: (store: WorkflowCheckpointStore, attempt: string) => store.interruptAttempt(attempt, { claude: 1 }),
    completed: (store: WorkflowCheckpointStore, attempt: string) => store.completeAttempt({ stepId: 'a', attempt, status: 'pass', findings: [] }, { claude: 1 }),
  };
  const allowed = { interrupted: ['absent'], completed: ['receipt', 'present', 'absent'] };
  for (const disposition of ['interrupted', 'completed'] as const) {
    for (const settle of ['none', 'receipt', 'present', 'conflicting', 'unavailable', 'absent'] as const) {
      const label = `${disposition} with ${settle}`;
      const { dir, store, attempt } = await withEffect(settle);
      await asRunner(dir, async () => {
        const bytes = await readFile(join(dir, CHECKPOINT_FILE));
        const byHand = bytes.toString('utf8').replace('"disposition": "active"', `"disposition": "${disposition}"`);
        if (allowed[disposition].includes(settle)) {
          // The same state with the attempt ended by hand reads back; then the store ends it.
          await writeFile(join(dir, CHECKPOINT_FILE), byHand);
          assert.equal((await store.load())?.attempts[attempt]?.disposition, disposition, label);
          await writeFile(join(dir, CHECKPOINT_FILE), bytes);
          assert.equal((await end[disposition](store, attempt)).attempts[attempt]?.disposition, disposition, label);
          return;
        }
        await refuses(end[disposition](store, attempt), 'checkpoint_conflict', 'The checkpoint has changed.');
        assert.deepEqual(await readFile(join(dir, CHECKPOINT_FILE)), bytes, label);
        // The same state with the attempt ended by hand reads as malformed.
        await writeFile(join(dir, CHECKPOINT_FILE), byHand);
        await refuses(store.load(), 'checkpoint_malformed', MESSAGES.malformed);
      }).catch((error: unknown) => assert.fail(`${label}: ${String(error)}`));
    }
  }
});

test('a recorded absence is final: no receipt and no other proof after it, active or interrupted; a file with a receipt beside it is malformed', async () => {
  for (const disposition of ['active', 'interrupted'] as const) {
    const { dir, store, attempt, intent } = await withEffect('absent');
    await asRunner(dir, async () => {
      if (disposition === 'interrupted') {
        await store.interruptAttempt(attempt, { claude: 1 });
      }
      const bytes = await readFile(join(dir, CHECKPOINT_FILE));
      const receipt = { ...intent, commit: 'a'.repeat(40) };
      await refuses(store.recordEffectReceipt(receipt), 'checkpoint_conflict', 'The checkpoint has changed.');
      for (const proof of [{ kind: 'present', receipt }, { kind: 'conflicting' }, { kind: 'unavailable' }] as const) {
        await refuses(store.recordEffectProof(intent.key, attempt, proof), 'checkpoint_conflict', 'The checkpoint has changed.');
      }
      assert.deepEqual(await readFile(join(dir, CHECKPOINT_FILE)), bytes, disposition);
      // The same absence again is inert.
      assert.deepEqual((await store.recordEffectProof(intent.key, attempt, { kind: 'absent' })).effects[intent.key], [{ intent, proof: { kind: 'absent' } }]);
      const edited = JSON.parse(bytes.toString('utf8')) as { effects: Record<string, Array<Record<string, unknown>>> };
      edited.effects[intent.key]![0]!.receipt = receipt;
      await writeFile(join(dir, CHECKPOINT_FILE), JSON.stringify(edited));
      await refuses(store.load(), 'checkpoint_malformed', MESSAGES.malformed);
    }).catch((error: unknown) => assert.fail(`${disposition}: ${String(error)}`));
  }
});

// A workflow with a parallel group of two steps between a and b.
function grouped(): EffectiveWorkflow {
  const template = {
    schema_version: 1, id: 'grouped', bindings: BINDINGS, limits: { iterations: null, cost_usd: null, codex_tokens: null },
    flow: {
      id: 'root', kind: 'sequential', children: [
        { id: 'a', executor: 'claude', action: 'think' },
        { id: 'grp', kind: 'parallel', join: 'all_pass', children: [{ id: 'c1', executor: 'claude', action: 'think' }, { id: 'c2', executor: 'claude', action: 'think' }] },
        { id: 'b', executor: 'command', action: 'run', command: 'tests', lock: null, ports: [] },
      ],
    },
  };
  return buildWorkflow('grouped', JSON.stringify(template)).workflow;
}

const editCheckpoint = async (dir: string, edit: (value: Record<string, any>) => void): Promise<void> => {
  const value = JSON.parse(await readFile(join(dir, CHECKPOINT_FILE), 'utf8')) as Record<string, any>;
  edit(value);
  await writeFile(join(dir, CHECKPOINT_FILE), JSON.stringify(value));
};

test('v1 compatibility: a checkpoint without the bound fields, joins or superseded loads; a saved superseded value loads', async () => {
  const dir = await jobDir();
  const store = new WorkflowCheckpointStore(dir, JOB, plain);
  await asRunner(dir, async () => {
    await store.initialize(at('a'), context());
    const plainFile = JSON.parse(await readFile(join(dir, CHECKPOINT_FILE), 'utf8')) as Record<string, unknown>;
    assert.equal('joins' in plainFile || 'superseded' in plainFile, false);
    await editCheckpoint(dir, (value) => {
      value.superseded = 'quick_fix';
    });
    assert.equal((await store.load())!.superseded, 'quick_fix');
  });
  await editCheckpoint(dir, (value) => {
    value.superseded = 'other';
  });
  await refuses(store.load(), 'checkpoint_malformed', MESSAGES.malformed);
});

test('decision requests: a checkpoint without them reads as none and keeps no field; a failed replacement of a request or an answer leaves the bytes', async () => {
  const dir = await jobDir();
  const store = new WorkflowCheckpointStore(dir, JOB, plain);
  await asRunner(dir, async () => {
    const legacy = await store.initialize(at('a'), context());
    assert.equal('decision_requests' in legacy, false);
    assert.deepEqual(pendingRequests((await store.load())!.decision_requests), []);
    const fields = { workspace: JOB.workspace, ticket: JOB.ticket, created_at: JOB.created_at, snapshot_digest: legacy.snapshot_digest, origin: { step_id: 'a', attempt: null, iterations: 0 }, cause: { kind: 'infrastructure' as const, code: 'tests_unavailable' as const } };
    const request = {
      schema_version: 1 as const, id: requestId(fields), ...fields, category: 'infrastructure_error' as const, binding: 'infra', mode: 'human' as const,
      offers: [{ action: 'retry', handler: 'retry', payload: { type: 'null' as const } }], evidence: [], requested_at: STARTED, stop_code: 'tests_unavailable',
    };
    const bytes = await readFile(join(dir, CHECKPOINT_FILE));
    await chmod(dir, 0o500);
    try {
      await assert.rejects(store.stageDecisionRequest(request), { code: 'EACCES' });
    } finally {
      await chmod(dir, 0o700);
    }
    assert.deepEqual(await readFile(join(dir, CHECKPOINT_FILE)), bytes);
    await store.stageDecisionRequest(request);
    const staged = await readFile(join(dir, CHECKPOINT_FILE));
    await chmod(dir, 0o500);
    try {
      await assert.rejects(store.resolveDecisionRequest({ requestId: request.id, priorHead: null, action: 'retry', payload: null, actor: 'user', at: STARTED, reason: 'Run it again.' }), { code: 'EACCES' });
    } finally {
      await chmod(dir, 0o700);
    }
    assert.deepEqual(await readFile(join(dir, CHECKPOINT_FILE)), staged);
  });
});

test('continuations: absent reads as none; a workflow route is staged with its decision in one write, applied, given its destination once, carried out once; a drop removes both; strict and coherent on read', async () => {
  const { dir, store, attempt } = await begun();
  const stop = { code: 'tests_failed', message: 'The tests still fail in /work/app/x.ts.' };
  const key = `command:accept:${attempt}`;
  await asRunner(dir, async () => {
    const done = await store.completeAttempt({ stepId: 'a', attempt, status: 'needs_human', findings: [] }, { claude: 0 });
    assert.equal('continuations' in done, false);
    const decision = { source: at('a', attempt), findings: [], iterationDelta: 0 as const, kind: 'advance' as const, to: 'b', rule: { kind: 'edge' as const, edgeId: 'accept', edgeIndex: 0 } };
    const record = { action: 'accept' as const, original_stop: stop, continued_at: null, route: 'workflow' as const, decision, destination_attempt: null };
    // A failed replacement writes neither the decision nor the record.
    const before = await readFile(join(dir, CHECKPOINT_FILE));
    await chmod(dir, 0o500);
    try {
      await assert.rejects(store.stageContinuation(key, record), { code: 'EACCES' });
    } finally {
      await chmod(dir, 0o700);
    }
    assert.deepEqual(await readFile(join(dir, CHECKPOINT_FILE)), before);
    const staged = await store.stageContinuation(key, record);
    // One write: the decision staged under the key, the record beside it, the stop kept (through the store's redaction).
    assert.deepEqual([staged.decisions.pending?.id, staged.continuations?.[key]?.continued_at, staged.continuations?.[key]?.original_stop], [key, null, stop]);
    const same = await readFile(join(dir, CHECKPOINT_FILE));
    await store.stageContinuation(key, record);
    assert.deepEqual(await readFile(join(dir, CHECKPOINT_FILE)), same);
    await refuses(store.stageContinuation(key, { ...record, action: 'retry' }), 'checkpoint_conflict', 'The checkpoint has changed.');
    // A drop before the decision applies removes both; a drop of a missing key is inert.
    const dropped = await store.dropContinuation(key);
    assert.deepEqual([dropped.decisions.pending, dropped.continuations?.[key]], [null, undefined]);
    await store.dropContinuation(key);
    await store.stageContinuation(key, record);
    await refuses(store.setContinuationDestination(key, attempt), 'checkpoint_conflict', 'The checkpoint has changed.');
    const applied = await store.applyDecision(key);
    // A command edge charges nothing.
    assert.deepEqual([applied.position, applied.counters], [{ stepId: 'b', attempt: null }, { iterations: 0, edgeUses: {} }]);
    await refuses(store.dropContinuation(key), 'checkpoint_conflict', 'The checkpoint has changed.');
    const destination = (await store.beginAttempt(positionOf(applied), STARTED, [])).position.attempt!;
    const set = (await store.setContinuationDestination(key, destination)).continuations![key]!;
    assert.equal(set.route === 'workflow' ? set.destination_attempt : undefined, destination);
    await store.setContinuationDestination(key, destination);
    const marked = await store.markContinuation(key, '2026-12-12T10:05:00.000Z');
    await store.markContinuation(key, '2026-12-12T11:00:00.000Z');
    assert.deepEqual([(await store.load())!.continuations![key]!.continued_at, marked.continuations![key]!.continued_at], ['2026-12-12T10:05:00.000Z', '2026-12-12T10:05:00.000Z']);
    await refuses(store.dropContinuation(key), 'checkpoint_conflict', 'The checkpoint has changed.');
  });
  // Strict on read: an unknown field, a bad key, a Say without its request, another route's decision,
  // a workflow route whose decision is neither staged nor applied, a local time.
  const good = await readFile(join(dir, CHECKPOINT_FILE), 'utf8');
  const broken: Array<(value: Record<string, any>) => void> = [
    (value) => void (value.continuations[key].extra = 1),
    (value) => void (value.continuations[`command:push:${attempt}`] = value.continuations[key]),
    (value) => void (value.continuations[`command:accept:20261212T100000000Z-00000000`] = value.continuations[key]),
    (value) => void (value.continuations[key].action = 'say'),
    (value) => void (value.continuations[key].route = 'classic'),
    (value) => void (value.continuations[key].route = 'stop'),
    (value) => void (value.decisions.applied = []),
    (value) => void (value.continuations[key].continued_at = '2026-12-12T10:05:00'),
    (value) => void (value.continuations[key].destination_attempt = attempt),
  ];
  for (const edit of broken) {
    await writeFile(join(dir, CHECKPOINT_FILE), good);
    await editCheckpoint(dir, edit);
    await refuses(store.load(), 'checkpoint_malformed', MESSAGES.malformed);
  }
  await writeFile(join(dir, CHECKPOINT_FILE), good);
  assert.equal((await store.load())!.continuations![key]!.action, 'accept');
});

test('the mark of a judgement: only with the bound result of a marked launch, read back, bound again without a change, and neither taken away nor added later', async () => {
  const session = '20261212T100001000Z-0000000a';
  const resultRef = { attempt: session, step: 'skill' as const, iteration: 0, path: `iterations/000/skill.result-${session}.json`, sha256: 'a'.repeat(64) };
  const judged = { adapterAttempt: session, resultRef, judged: true as const };
  const begun = async (): Promise<{ dir: string; store: WorkflowCheckpointStore; attempt: string }> => {
    const dir = await jobDir();
    const store = new WorkflowCheckpointStore(dir, JOB, plain);
    const attempt = await asRunner(dir, async () => {
      await store.initialize(at('a'), context());
      return (await store.beginAttempt(at('a'), STARTED, ['claude'])).position.attempt!;
    });
    return { dir, store, attempt };
  };
  const mark = (store: WorkflowCheckpointStore, attempt: string) => store.amend((next) => {
    next.attempts[attempt]!.own_launch = { session, iteration: 0 };
    return true;
  });
  const { dir, store, attempt } = await begun();
  await asRunner(dir, async () => {
    await refuses(store.bindResult(attempt, judged), 'checkpoint_malformed', MESSAGES.malformed);
    await mark(store, attempt);
    await refuses(store.bindResult(attempt, { adapterAttempt: session, judged: true }), 'checkpoint_malformed', MESSAGES.malformed);
    assert.equal((await store.load())!.attempts[attempt]!.adapterAttempt, undefined);
    const bound = await store.bindResult(attempt, judged);
    assert.deepEqual([bound.attempts[attempt]!.resultRef, bound.attempts[attempt]!.judged], [resultRef, true]);
    assert.deepEqual(await store.load(), bound);
    assert.deepEqual(await store.bindResult(attempt, judged), bound);
    await refuses(store.bindResult(attempt, { adapterAttempt: session, resultRef }), 'checkpoint_conflict', 'The checkpoint has changed.');
    assert.deepEqual(await store.load(), bound);
  });
  // A hand-edited mark without what it is about is malformed.
  await editCheckpoint(dir, (value) => {
    delete value.attempts[attempt].own_launch;
  });
  await refuses(store.load(), 'checkpoint_malformed', MESSAGES.malformed);
  const plainly = await begun();
  await asRunner(plainly.dir, async () => {
    await mark(plainly.store, plainly.attempt);
    const bound = await plainly.store.bindResult(plainly.attempt, { adapterAttempt: session, resultRef });
    assert.equal(Object.hasOwn(bound.attempts[plainly.attempt]!, 'judged'), false);
    await refuses(plainly.store.bindResult(plainly.attempt, judged), 'checkpoint_conflict', 'The checkpoint has changed.');
  });
});

test('a bound result: only on an active attempt, at its canonical path, once; read back only with its bytes\' SHA-256, through no link', async () => {
  const dir = await jobDir();
  const store = new WorkflowCheckpointStore(dir, JOB, plain);
  await asRunner(dir, async () => {
    await store.initialize(at('a'), context());
    const begun = await store.beginAttempt(at('a'), STARTED, ['claude']);
    const attempt = begun.position.attempt!;
    const adapter = '20261212T100001000Z-0000000a';
    const result = deliveryResult('commit', 1, { status: 'pass', reason: null }, { startedAt: STARTED, endedAt: STARTED }, adapter);
    const written = await recordDeliveryResult(dir, result);
    assert.ok(written !== undefined);
    const bytes = await readFile(join(dir, written.path));
    const ref = { ...written, step: 'commit' as const, iteration: 1, sha256: createHash('sha256').update(bytes).digest('hex') };
    await refuses(store.bindResult(attempt, { adapterAttempt: adapter, resultRef: { ...ref, path: 'job.result-x.json' } }), 'checkpoint_malformed', MESSAGES.malformed);
    await refuses(store.bindResult('20261212T100009000Z-00000009', { adapterAttempt: adapter }), 'checkpoint_conflict', 'The checkpoint has changed.');
    const bound = await store.bindResult(attempt, { adapterAttempt: adapter, resultRef: ref, sourceRef: { iteration: 1, attempt: adapter } });
    assert.deepEqual(bound.attempts[attempt]!.resultRef, ref);
    assert.deepEqual(await store.bindResult(attempt, { adapterAttempt: adapter, resultRef: ref, sourceRef: { iteration: 1, attempt: adapter } }), bound);
    await refuses(store.bindResult(attempt, { adapterAttempt: adapter }), 'checkpoint_conflict', 'The checkpoint has changed.');
    assert.deepEqual(await readBoundResult(dir, ref), result);
    assert.equal(await readBoundResult(dir, { ...ref, sha256: ref.sha256.toUpperCase() }), undefined);
    assert.equal(await readBoundResult(dir, { ...ref, iteration: 2 }), undefined);
    assert.equal(await readBoundResult(dir, { ...ref, step: 'push' }), undefined);
    await writeFile(join(dir, written.path), Buffer.concat([bytes, Buffer.from(' ')]));
    assert.equal(await readBoundResult(dir, ref), undefined);
    await rm(join(dir, written.path));
    await writeFile(join(dir, 'elsewhere.json'), bytes);
    await symlink('elsewhere.json', join(dir, written.path));
    assert.equal(await readBoundResult(dir, ref), undefined);
    // A hand-edited reference off its canonical path, or naming another attempt, is malformed.
    await editCheckpoint(dir, (value) => {
      value.attempts[attempt].resultRef.path = 'iterations/001/review.result-x.json';
    });
    await refuses(store.load(), 'checkpoint_malformed', MESSAGES.malformed);
    await editCheckpoint(dir, (value) => {
      value.attempts[attempt].resultRef = { ...ref, attempt: '20261212T100002000Z-0000000b' };
    });
    await refuses(store.load(), 'checkpoint_malformed', MESSAGES.malformed);
  });
});

test('an Accept binds to the cursor\'s completed attempt and its own adapter result; any other target conflicts; a file with a foreign target is malformed', async () => {
  const dir = await jobDir();
  const store = new WorkflowCheckpointStore(dir, JOB, plain);
  await asRunner(dir, async () => {
    await store.initialize(at('a'), context());
    const begun = await store.beginAttempt(at('a'), STARTED, ['claude']);
    const attempt = begun.position.attempt!;
    const adapter = '20261212T100001000Z-0000000a';
    await store.bindResult(attempt, { adapterAttempt: adapter });
    const accept = { at: '2026-12-12T11:00:00.000Z', code: 'tests_failed', targetAttempt: adapter };
    await refuses(store.recordAccept(accept), 'checkpoint_conflict', 'The checkpoint has changed.');
    await store.completeAttempt({ stepId: 'a', attempt, status: 'fail', findings: [] }, { claude: 0.1 });
    await refuses(store.recordAccept({ ...accept, targetAttempt: attempt }), 'checkpoint_conflict', 'The checkpoint has changed.');
    assert.deepEqual((await store.recordAccept(accept)).attempts[attempt]!.accept, accept);
    assert.deepEqual((await store.recordAccept(accept)).attempts[attempt]!.accept, accept);
    await refuses(store.recordAccept({ ...accept, code: 'e2e_failed' }), 'checkpoint_conflict', 'The checkpoint has changed.');
    await editCheckpoint(dir, (value) => {
      value.attempts[attempt].accept.targetAttempt = '20261212T100002000Z-0000000b';
    });
    await refuses(store.load(), 'checkpoint_malformed', MESSAGES.malformed);
    await editCheckpoint(dir, (value) => {
      value.attempts[attempt].accept = { ...accept, targetAttempt: adapter, at: '2026-12-12T11:00:00+02:00' };
    });
    await refuses(store.load(), 'checkpoint_malformed', MESSAGES.malformed);
  });
});

test('a withdrawn continuation leaves no credit: a drop removes its staged Accept; an abandon interrupts the destination, puts the cursor back at the source and un-applies it, so the next command stages afresh', async () => {
  const dir = await jobDir();
  const store = new WorkflowCheckpointStore(dir, JOB, plain);
  await asRunner(dir, async () => {
    await store.initialize(at('a'), context());
    const attempt = (await store.beginAttempt(at('a'), STARTED, ['claude'])).position.attempt!;
    const adapter = '20261212T100001000Z-0000000a';
    await store.bindResult(attempt, { adapterAttempt: adapter });
    await store.completeAttempt({ stepId: 'a', attempt, status: 'fail', findings: [] }, { claude: 0.1 });
    const key = `command:accept:${attempt}`;
    const accept = { at: '2026-12-12T11:00:00.000Z', code: 'tests_failed', targetAttempt: adapter };
    const decision = { source: at('a', attempt), findings: [], iterationDelta: 0 as const, kind: 'advance' as const, to: 'b', rule: { kind: 'edge' as const, edgeId: 'accept', edgeIndex: 0 } };
    const record = { action: 'accept' as const, original_stop: { code: 'tests_failed', message: 'm' }, continued_at: null, route: 'workflow' as const, decision, destination_attempt: null };
    assert.deepEqual((await store.stageContinuation(key, record, accept)).attempts[attempt]!.accept, accept);
    const dropped = await store.dropContinuation(key);
    assert.deepEqual([dropped.attempts[attempt]!.accept, dropped.decisions.pending, dropped.continuations], [undefined, null, {}]);
    // Staged again with a later Accept: no stale record conflicts with it.
    await store.stageContinuation(key, record, { ...accept, at: '2026-12-12T11:05:00.000Z' });
    await refuses(store.dropContinuation(key, true), 'checkpoint_conflict', 'The checkpoint has changed.');
    const applied = await store.applyDecision(key);
    const destination = (await store.beginAttempt(positionOf(applied), STARTED, [])).position.attempt!;
    await store.setContinuationDestination(key, destination);
    await refuses(store.dropContinuation(key), 'checkpoint_conflict', 'The checkpoint has changed.');
    const back = await store.dropContinuation(key, true);
    assert.deepEqual([back.position, back.attempts[destination]!.disposition, back.decisions.applied.includes(key), back.attempts[attempt]!.accept, back.continuations], [{ stepId: 'a', attempt }, 'interrupted', false, undefined, {}]);
    assert.deepEqual(back.counters, { iterations: 0, edgeUses: {} });
    // The same command again stages and applies its decision afresh from the source.
    await store.stageContinuation(key, record, accept);
    assert.deepEqual((await store.applyDecision(key)).position, { stepId: 'b', attempt: null });
  });
});

test('joins: children begun in plan order as active attempts within the active group attempt; a partial join reads back; a replaced child keeps no failure; malformed joins are refused', async () => {
  const workflow = grouped();
  const dir = await jobDir({ ...payloadOf(workflow), required_check_ids: ['b'] });
  const store = new WorkflowCheckpointStore(dir, JOB, plain);
  await asRunner(dir, async () => {
    await store.initialize(at('grp'), context());
    const group = (await store.beginAttempt(at('grp'), STARTED, [])).position.attempt!;
    const plan = { groupId: 'grp', groupAttempt: group, childIds: ['c1', 'c2'] };
    await refuses(store.beginJoin({ ...plan, childIds: ['c2', 'c1'] }, STARTED, () => ['claude']), 'checkpoint_mismatch', MESSAGES.mismatch);
    await refuses(store.beginJoin({ ...plan, groupAttempt: '20261212T100009000Z-00000009' }, STARTED, () => ['claude']), 'checkpoint_conflict', 'The checkpoint has changed.');
    const joined = await store.beginJoin(plan, STARTED, () => ['claude']);
    assert.deepEqual(await store.beginJoin(plan, STARTED, () => ['claude']), joined);
    const children = joined.joins![group]!.childAttempts;
    assert.deepEqual(Object.keys(children), ['c1', 'c2']);
    assert.equal(joined.attempts[children.c1!]!.disposition, 'active');
    const first = { stepId: 'c1', attempt: children.c1!, status: 'pass' as const, findings: [] };
    await refuses(store.completeChild(group, { ...first, attempt: children.c2! }, [], {}), 'checkpoint_conflict', 'The checkpoint has changed.');
    const partial = await store.completeChild(group, first, [], { claude: 0.5 });
    assert.deepEqual(partial.joins![group]!.completions, [{ groupAttempt: group, result: first, descendantResults: [] }]);
    assert.equal(partial.usage.claude_usd.total, 0.5);
    assert.deepEqual(await store.load(), partial);
    // The interrupted child is replaced: interrupted, its usage settled once, a new active attempt; no result.
    const replaced = await store.replaceChild(group, 'c2', '2026-12-12T10:05:00.000Z', { claude: 0.25 }, ['claude']);
    const next = replaced.joins![group]!.childAttempts.c2!;
    assert.notEqual(next, children.c2);
    assert.equal(replaced.attempts[children.c2!]!.disposition, 'interrupted');
    assert.equal(replaced.usage.claude_usd.total, 0.75);
    assert.equal(replaced.results.c2, undefined);
    await refuses(store.replaceChild(group, 'c1', STARTED, {}, ['claude']), 'checkpoint_conflict', 'The checkpoint has changed.');
    const good = await readFile(join(dir, CHECKPOINT_FILE));
    const cases: Array<[string, (value: Record<string, any>) => void, keyof typeof MESSAGES]> = [
      ['a child attempt that is not recorded', (value) => { value.joins[group].childAttempts.c1 = '20261212T100009000Z-00000009'; }, 'malformed'],
      ['a completion repeated', (value) => { value.joins[group].completions.push(value.joins[group].completions[0]); }, 'malformed'],
      ['a completion of another group attempt', (value) => { value.joins[group].completions[0].groupAttempt = next; }, 'malformed'],
      ['a completion of an unplanned child', (value) => { value.joins[group].plan.childIds = ['c2']; delete value.joins[group].childAttempts.c1; }, 'malformed'],
      ['a join keyed by another attempt', (value) => { value.joins[next] = value.joins[group]; delete value.joins[group]; }, 'malformed'],
      ['an active attempt outside every active join', (value) => { value.attempts[children.c2!].disposition = 'active'; }, 'malformed'],
      ['a plan out of declaration order', (value) => { value.joins[group].plan.childIds = ['c2', 'c1']; }, 'mismatch'],
      ['a completion of a child attempt no longer current', (value) => { value.joins[group].completions.push({ groupAttempt: group, result: { stepId: 'c2', attempt: children.c2, status: 'pass', findings: [] }, descendantResults: [] }); }, 'malformed'],
      ['a descendant result outside its child\'s subtree', (value) => { value.joins[group].completions[0].descendantResults = [{ stepId: 'c2', attempt: next, status: 'pass', findings: [] }]; }, 'mismatch'],
      ['a child id the group does not have', (value) => { value.joins[group].plan.childIds = ['c1', 'a']; value.joins[group].childAttempts = { c1: children.c1, a: next }; value.attempts[next].stepId = 'a'; }, 'mismatch'],
    ];
    for (const [name, edit, problem] of cases) {
      await writeFile(join(dir, CHECKPOINT_FILE), good);
      await editCheckpoint(dir, edit);
      await refuses(store.load(), `checkpoint_${problem}`, MESSAGES[problem]).catch((error: unknown) => assert.fail(`${name}: ${String(error)}`));
    }
    await writeFile(join(dir, CHECKPOINT_FILE), good);
    // A completion carrying a result outside its child's subtree is refused before anything is written.
    await refuses(store.completeChild(group, { stepId: 'c2', attempt: next, status: 'pass', findings: [] }, [{ stepId: 'c1', attempt: children.c1!, status: 'pass', findings: [] }], {}), 'checkpoint_mismatch', MESSAGES.mismatch);
    assert.deepEqual(await readFile(join(dir, CHECKPOINT_FILE)), good);
    // The group completes with the joined result once both children did.
    await store.completeChild(group, { stepId: 'c2', attempt: next, status: 'pass', findings: [] }, [], {});
    const done = await store.completeAttempt({ stepId: 'grp', attempt: group, status: 'pass', findings: [] }, {});
    assert.equal(done.attempts[group]!.disposition, 'completed');
  });
});

test('a conflicting or unavailable stop takes no late receipt, only an explicit present proof; a file with a receipt beside it is malformed', async () => {
  for (const settle of ['conflicting', 'unavailable'] as const) {
    const { dir, store, attempt, intent } = await withEffect(settle);
    await asRunner(dir, async () => {
      const bytes = await readFile(join(dir, CHECKPOINT_FILE));
      const receipt = { ...intent, commit: 'a'.repeat(40) };
      await refuses(store.recordEffectReceipt(receipt), 'checkpoint_conflict', 'The checkpoint has changed.');
      assert.deepEqual(await readFile(join(dir, CHECKPOINT_FILE)), bytes, settle);
      const edited = JSON.parse(bytes.toString('utf8')) as { effects: Record<string, Array<Record<string, unknown>>> };
      edited.effects[intent.key]![0]!.receipt = receipt;
      await writeFile(join(dir, CHECKPOINT_FILE), JSON.stringify(edited));
      await refuses(store.load(), 'checkpoint_malformed', MESSAGES.malformed);
      await writeFile(join(dir, CHECKPOINT_FILE), bytes);
      const resolved = await store.recordEffectProof(intent.key, attempt, { kind: 'present', receipt });
      assert.deepEqual(resolved.effects[intent.key], [{ intent, receipt, proof: { kind: 'present', receipt } }], settle);
    }).catch((error: unknown) => assert.fail(`${settle}: ${String(error)}`));
  }
});

// ------------------------------------------------------------------ a continuation's journal

const DIGEST_A = createHash('sha256').update('a').digest('hex');
const DIGEST_B = createHash('sha256').update('b').digest('hex');
const REQUEST = '001797204830226-000000002-fec26fa4';

// A completed attempt at a's stop, with a journaled workflow continuation staged for it (intent at
// iteration 2, no effect yet).
async function journaled(): Promise<{ dir: string; store: WorkflowCheckpointStore; attempt: string; key: string; record: ContinuationRecord }> {
  const { dir, store, attempt } = await begun();
  const key = `command:accept:${attempt}`;
  const decision = { source: at('a', attempt), findings: [], iterationDelta: 0 as const, kind: 'advance' as const, to: 'b', rule: { kind: 'edge' as const, edgeId: 'accept', edgeIndex: 0 } };
  const record: ContinuationRecord = { action: 'accept', original_stop: { code: 'tests_failed', message: 'Failed.' }, continued_at: null, route: 'workflow', decision, destination_attempt: null, intent: { iteration: 2, effects: [] } };
  await asRunner(dir, async () => {
    await store.completeAttempt({ stepId: 'a', attempt, status: 'needs_human', findings: [] }, { claude: 0 });
    await store.stageContinuation(key, record);
  });
  return { dir, store, attempt, key, record };
}

test('a continuation\'s journal: an effect recorded before its write, done false; the same input again inert, another input under its kind and selector checkpoint_conflict; a mark sets done once, a missing one conflicts; a continuation without intent takes none', async () => {
  const { dir, store, attempt, key } = await journaled();
  const conflict = (promise: Promise<unknown>): Promise<void> => refuses(promise, 'checkpoint_conflict', 'The checkpoint has changed.');
  await asRunner(dir, async () => {
    const recorded = await store.recordContinuationEffect(key, { kind: 'ledger', selector: 'accept', input_sha256: DIGEST_A });
    assert.deepEqual(recorded.continuations![key]!.intent!.effects, [{ kind: 'ledger', selector: 'accept', input_sha256: DIGEST_A, done: false }]);
    const bytes = await readFile(join(dir, CHECKPOINT_FILE));
    await store.recordContinuationEffect(key, { kind: 'ledger', selector: 'accept', input_sha256: DIGEST_A });
    assert.deepEqual(await readFile(join(dir, CHECKPOINT_FILE)), bytes, 'the same input again writes nothing');
    await conflict(store.recordContinuationEffect(key, { kind: 'ledger', selector: 'accept', input_sha256: DIGEST_B }));
    await conflict(store.recordContinuationEffect(key, { kind: 'ledger', selector: 'accept', input_sha256: null }));
    // Selectors outside their kind's, and a digest that is not one, are malformed; nothing written.
    for (const entry of [{ kind: 'ledger', selector: 'stop' }, { kind: 'job_write', selector: 'transition/nowhere/1' }, { kind: 'event', selector: 'state/working/0' }, { kind: 'say', selector: 'x' }, { kind: 'fix', selector: '0' }] as const) {
      await refuses(store.recordContinuationEffect(key, { ...entry, input_sha256: null }), 'checkpoint_malformed', MESSAGES.malformed);
    }
    await refuses(store.recordContinuationEffect(key, { kind: 'gate_override', selector: '2', input_sha256: 'ABC' }), 'checkpoint_malformed', MESSAGES.malformed);
    assert.deepEqual(await readFile(join(dir, CHECKPOINT_FILE)), bytes);
    // Every selector form each kind takes.
    const forms = [['branch', 'go_on'], ['branch', 'prepare'], ['gate_override', '7'], ['skip', '7'], ['check_waiver', 'e2e'], ['fix', '12'], ['fix_history', '12'], ['review_reset', 'gate'],
      ['job_write', 'restore_stop'], ['job_write', 'pin'], ['job_write', 'publish'], ['job_write', 'restart'], ['job_write', 'transition/preparing_mr/2'], ['event', 'gate_overridden'], ['event', 'user_action/say'],
      ['event', 'user_action/settle/R12'], ['event', 'state/aborted/1'], ['launch', 'mr_prep']] as const;
    for (const [kind, selector] of forms) {
      await store.recordContinuationEffect(key, { kind, selector, input_sha256: kind === 'branch' ? null : DIGEST_A });
    }
    assert.equal((await store.load())!.continuations![key]!.intent!.effects.length, forms.length + 1);
    // The mark: once, a repeat writes nothing, a missing effect conflicts.
    const marked = await store.markContinuationEffect(key, 'ledger', 'accept');
    assert.equal(marked.continuations![key]!.intent!.effects[0]!.done, true);
    const after = await readFile(join(dir, CHECKPOINT_FILE));
    await store.markContinuationEffect(key, 'ledger', 'accept');
    assert.deepEqual(await readFile(join(dir, CHECKPOINT_FILE)), after);
    await conflict(store.markContinuationEffect(key, 'ledger', 'settle'));
    await conflict(store.markContinuationEffect('command:retry:' + attempt, 'ledger', 'accept'));
    // A record staged without intent (a legacy one) takes no effect.
    const legacy = `command:retry:${attempt}`;
    await store.stageContinuation(legacy, { action: 'retry', original_stop: { code: 'tests_unavailable', message: 'x' }, continued_at: null, route: 'classic' });
    await conflict(store.recordContinuationEffect(legacy, { kind: 'launch', selector: 'mr_prep', input_sha256: DIGEST_A }));
    await conflict(store.finalizeContinuation(legacy, STARTED));
    // The Say effect of a record that delivers no request is malformed.
    await refuses(store.recordContinuationEffect(key, { kind: 'say', selector: '001797204830226-000000003-fec26fa4', input_sha256: DIGEST_A }), 'checkpoint_malformed', MESSAGES.malformed);
  });
});

test('a continuation\'s journal: finalized only once every effect has its proof, continued_at set once; then an identical input is still inert and a new effect conflicts; restaging compares the intent\'s presence and iteration, never its effects, and keeps the journal', async () => {
  const { dir, store, key, record } = await journaled();
  const conflict = (promise: Promise<unknown>): Promise<void> => refuses(promise, 'checkpoint_conflict', 'The checkpoint has changed.');
  await asRunner(dir, async () => {
    await store.recordContinuationEffect(key, { kind: 'event', selector: 'state/preparing_mr/1', input_sha256: DIGEST_A });
    // Restaged: the same record (an empty journal) is inert and keeps the stored effect; another
    // iteration, or no intent, is another record.
    const bytes = await readFile(join(dir, CHECKPOINT_FILE));
    await store.stageContinuation(key, record);
    assert.deepEqual(await readFile(join(dir, CHECKPOINT_FILE)), bytes);
    await store.stageContinuation(key, { ...record, intent: { iteration: 2, effects: [{ kind: 'branch', selector: 'go_on', input_sha256: null, done: true }] } });
    assert.deepEqual(await readFile(join(dir, CHECKPOINT_FILE)), bytes, 'effect progress is not compared');
    await conflict(store.stageContinuation(key, { ...record, intent: { iteration: 3, effects: [] } }));
    const { intent: _intent, ...withoutIntent } = record;
    await conflict(store.stageContinuation(key, withoutIntent as ContinuationRecord));
    await conflict(store.finalizeContinuation(key, STARTED));
    await store.markContinuationEffect(key, 'event', 'state/preparing_mr/1');
    const finalized = await store.finalizeContinuation(key, STARTED);
    assert.equal(finalized.continuations![key]!.continued_at, STARTED);
    const done = await readFile(join(dir, CHECKPOINT_FILE));
    await store.finalizeContinuation(key, '2026-12-12T11:00:00.000Z');
    await store.recordContinuationEffect(key, { kind: 'event', selector: 'state/preparing_mr/1', input_sha256: DIGEST_A });
    assert.deepEqual(await readFile(join(dir, CHECKPOINT_FILE)), done, 'a repeat after completion writes nothing');
    await conflict(store.recordContinuationEffect(key, { kind: 'event', selector: 'state/preparing_mr/1', input_sha256: DIGEST_B }));
    await conflict(store.recordContinuationEffect(key, { kind: 'launch', selector: 'mr_prep', input_sha256: DIGEST_A }));
    // A request that is not consumed cannot be finalized with it.
    await conflict(store.finalizeContinuation(key, STARTED, createHash('sha256').update('none').digest('hex')));
  });
});

test('a continuation\'s journal is strict on read: an unknown field, an invalid selector, two effects of one kind and selector, a Say effect not its request\'s, a negative iteration are malformed; a legacy record without intent reads', async () => {
  const { dir, store, key } = await journaled();
  await asRunner(dir, () => store.recordContinuationEffect(key, { kind: 'ledger', selector: 'accept', input_sha256: DIGEST_A }));
  const good = await readFile(join(dir, CHECKPOINT_FILE), 'utf8');
  const broken: Array<(value: Record<string, any>) => void> = [
    (value) => void (value.continuations[key].intent.extra = 1),
    (value) => void (value.continuations[key].intent.effects[0].extra = 1),
    (value) => void (value.continuations[key].intent.effects[0].selector = 'bogus'),
    (value) => void (value.continuations[key].intent.effects[0].kind = 'unknown'),
    (value) => void (value.continuations[key].intent.effects[0].done = 'yes'),
    (value) => void value.continuations[key].intent.effects.push({ ...value.continuations[key].intent.effects[0], input_sha256: DIGEST_B }),
    (value) => void value.continuations[key].intent.effects.push({ kind: 'say', selector: REQUEST, input_sha256: DIGEST_A, done: false }),
    (value) => void (value.continuations[key].intent.iteration = -1),
    (value) => void delete value.continuations[key].intent.effects,
  ];
  for (const edit of broken) {
    await writeFile(join(dir, CHECKPOINT_FILE), good);
    await editCheckpoint(dir, edit);
    await refuses(store.load(), 'checkpoint_malformed', MESSAGES.malformed);
  }
  await writeFile(join(dir, CHECKPOINT_FILE), good);
  await editCheckpoint(dir, (value) => void delete value.continuations[key].intent);
  assert.equal((await store.load())!.continuations![key]!.intent, undefined);
});

test('a journal\'s saved inputs: continuation-inputs/<sha256>.json at mode 0600 in a 0700 folder, its name the digest of its canonical bytes; the same input is the same file; read back only verified (digest, kind, shape), through no link', async () => {
  const dir = await jobDir();
  const payload = { prior_sha256: null, ledger: [{ id: 'R1' }] };
  const digest = await saveInput(dir, 'ledger', payload);
  const path = join(dir, INPUTS_DIR, `${digest}.json`);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal((await stat(join(dir, INPUTS_DIR))).mode & 0o777, 0o700);
  assert.equal(createHash('sha256').update(await readFile(path)).digest('hex'), digest);
  assert.equal(await saveInput(dir, 'ledger', { ledger: [{ id: 'R1' }], prior_sha256: null }), digest, 'key order does not change the input');
  assert.deepEqual(await readInput(dir, 'ledger', digest), payload);
  // A payload not of its kind's shape is refused before anything is written.
  await refuses(saveInput(dir, 'ledger', { ledger: [] }), 'checkpoint_malformed', MESSAGES.malformed);
  await refuses(saveInput(dir, 'branch', { choice: 'elsewhere' }), 'checkpoint_malformed', MESSAGES.malformed);
  await refuses(saveInput(dir, 'gate_override', { source_iteration: 0, override: { at: STARTED, code: 'x', unapplied: [] } }), 'checkpoint_malformed', MESSAGES.malformed);
  // Read back as another kind, changed, missing, through a link: refused, each with its problem.
  await refuses(readInput(dir, 'skip', digest), 'checkpoint_malformed', MESSAGES.malformed);
  await refuses(readInput(dir, 'ledger', DIGEST_A), 'checkpoint_unreadable', MESSAGES.unreadable);
  await refuses(readInput(dir, 'ledger', 'not-a-digest'), 'checkpoint_malformed', MESSAGES.malformed);
  const original = await readFile(path);
  await writeFile(path, Buffer.concat([original, Buffer.from(' ')]));
  await refuses(readInput(dir, 'ledger', digest), 'checkpoint_mismatch', MESSAGES.mismatch);
  await refuses(saveInput(dir, 'ledger', payload), 'checkpoint_mismatch', MESSAGES.mismatch);
  await writeFile(path, original);
  const elsewhere = join(root, `elsewhere-${jobs}.json`);
  await writeFile(elsewhere, original);
  await rm(path);
  await symlink(elsewhere, path);
  await refuses(readInput(dir, 'ledger', digest), 'checkpoint_linked', MESSAGES.linked);
  // A linked folder refuses both the write and the read.
  const other = await jobDir();
  await mkdir(join(root, `inputs-${jobs}`));
  await symlink(join(root, `inputs-${jobs}`), join(other, INPUTS_DIR));
  await refuses(saveInput(other, 'ledger', payload), 'checkpoint_linked', MESSAGES.linked);
  await refuses(readInput(other, 'ledger', digest), 'checkpoint_linked', MESSAGES.linked);
});
