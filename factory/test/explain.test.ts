// The plain explanation of each stop (SF-106, src/explain.ts) with a fake model: the file of a stop
// and the model's input; the stops that get none (a usage limit, explain off); a new stop, a newer
// stop that replaces and aborts an older one; a failure retried once, then stored; sf serve's start;
// at most two at once; the dashboard asked to refresh the job; the stop's real answers; the cap of
// the input; sf explain.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { acceptFindings } from '../src/accepted-findings.js';
import { jobDetail, jobsPayload, ToolCallCounter } from '../src/dashboard-payloads.js';
import {
  capExplainInput, currentExplanation, explainInput, EXPLAIN_SCHEMA, type ExplainInput, type ExplainModel, type ExplainOutput, Explainer, explanationLines, explanationPath,
  actionCommand, type ExplanationRecord, ledgerStopEntries, MAX_EXPLANATION_WORDS, outputProblem, readExplanation, stopAnswers, stopId, taskGoal,
} from '../src/explain.js';
import { type Job, JobStore, type ReviewRecord } from '../src/jobs.js';
import type { LedgerEntry } from '../src/ledger.js';
import { tryLock } from '../src/pid-lock.js';
import { explainPrompt } from '../src/prompts.js';
import { saveRegistry } from '../src/registry.js';
import { lockPath } from '../src/runner.js';
import { jobActions, NO_FACTS, OWN_STEP_STOPS, SETTLE_LABELS, STOP_CODES, STOPS } from '../src/stops.js';
import type { StructuredOutcome } from '../src/review.js';
import { buildWorkflow } from '../src/workflow.js';
import { READ_ONLY_SCRUB } from '../src/workflow-checkpoint-budget.js';
import { WorkflowCheckpointStore } from '../src/workflow-checkpoint.js';
import { CHECKPOINT_FILE } from '../src/workflow-checkpoint-schema.js';
import { workflowSnapshotDigest, type WorkflowSnapshotV1, writeWorkflowSnapshot } from '../src/workflow-snapshot.js';
import { fakeActions, fakeSetup } from './support/dashboard-client.js';
import { newEnv, runCli } from './support/harness.js';

const OUTPUT: ExplainOutput = {
  headline: 'Keep your version of the rows, or go back to the Task file?',
  explanation: 'You asked for the undescribed expressions to share one row. The code does that. The Task file still says one row each.',
  choices: [
    { choice: 'Keep your version', effect: 'The Implementer keeps one shared row.', recommended: true },
    { choice: 'Go back', effect: 'Each expression gets its own row again.', recommended: false },
  ],
  recommendation: 'Keep your version: it is what you asked for last.',
};

const TASK = `---
ticket: T-1
title: Rows of the collection editor
base: main
---

# T-1: Rows of the collection editor

## Goal and agreed basis

The undescribed expressions share one row.

## Behaviour

1. Something else.
`;

const REPORT = '# Report: T-1, iteration 3\n\n## Done\n\nShared the row.\n\n## Checks\n\nnpm test: pass.\n\n## Open questions\n\nShould the row be shared?\n';

function entry(id: string, status: LedgerEntry['status'], extra: Partial<LedgerEntry> = {}): LedgerEntry {
  return {
    id, iteration: 1, reviewer: 'claude', severity: 'major', path: 'src/editor.ts', problem: `Problem of ${id}.`, expected: `Expected of ${id}.`, status,
    response: '', evidence: '', reopened: 0, asked: 1, caused_by: '', dispute: null, settled: null, ...extra,
  };
}

const T0 = '2026-11-06T10:00:00.000Z';
function stopped(code: string, extra: Partial<Job> = {}, message = `The stop of ${code}.`): Job {
  return {
    workspace: 'app', ticket: 'T-1', branch: 'T-1-rows', base: 'main', continues: null, builds_on: null, builds_on_commit: null,base_commit: null, target_commit: null, worktree: '/wt/T-1', prepared_commit: null,
    mr_attempts: 0, mr_conflict_turn: false, fixes: 2, gate_fixes: 0, gate_tokens: 0, state: 'needs_human', iteration: 3, session_id: 's1', mr: null,
    created_at: '2026-11-06T09:00:00.000Z', updated_at: T0, error: { code, message }, engine: 'workflow', ...extra,
  };
}

const RULES = '\n\nRules from the Software Factory:\n- Do not commit.';
async function fixture(name: string, explain?: Record<string, unknown>, job: Job = stopped('escalated')): Promise<{ jobs: JobStore; config: string; job: Job }> {
  const root = await mkdtemp(join(tmpdir(), `sf-explain-${name}-`));
  const config = join(root, 'config');
  const jobs = new JobStore(join(root, 'state'));
  await saveRegistry({ workspaces: {}, ...(explain !== undefined ? { explain } : {}) }, config);
  await jobs.write(job);
  await jobs.writeTaskCopy('app', 'T-1', Buffer.from(TASK));
  await jobs.writeLedger('app', 'T-1', [entry('R1', 'fixed'), entry('R5', 'escalated', { response: 'Keep the user\'s shared row or the Task file\'s one row each?' })]);
  await jobs.writeIteration('app', 'T-1', {
    report: REPORT, patch: Buffer.from(''),
    meta: { iteration: 3, started_at: T0, ended_at: T0, denials: [], changed_files: [], patch_truncated: false, submodule_changed: [], cost_usd: 0.5, cost_usd_total: 1.5, duration_ms: 10 },
  });
  await jobs.appendEvent('app', 'T-1', { ts: '2026-11-06T08:00:00.000Z', iteration: 0, prompt: `/implement .software-factory/T-1.md${RULES}`, by: 'factory' });
  await jobs.appendEvent('app', 'T-1', { ts: '2026-11-06T08:10:00.000Z', iteration: 1, prompt: `An old message of iteration one.${RULES}`, by: 'user' });
  await jobs.appendEvent('app', 'T-1', { ts: '2026-11-06T09:30:00.000Z', iteration: 2, prompt: `Let the undescribed expressions share one row.${RULES}`, by: 'user' });
  await jobs.appendEvent('app', 'T-1', { ts: '2026-11-06T09:40:00.000Z', iteration: 3, prompt: `/implement .software-factory/T-1.md Fix 2${RULES}`, by: 'factory' });
  return { jobs, config, job };
}

type Call = { prompt: string; model: string; cwd: string; signal: AbortSignal; pending: ExplanationRecord | undefined };

// A fake model: each call takes the next outcome of the list (the last one again when used up); an
// outcome 'block' waits until release() (or, when abortable, until its signal aborts).
function fakeModel(jobs: JobStore, outcomes: Array<'ok' | 'fail' | 'block' | 'hang' | ExplainOutput> = ['ok']) {
  const calls: Call[] = [];
  const releases: Array<() => void> = [];
  let running = 0;
  let most = 0;
  const done = (output: ExplainOutput): StructuredOutcome<ExplainOutput> => ({ ok: true, output, costUsd: 0.0123, model: 'fake', startedAt: T0, endedAt: T0 });
  const model: ExplainModel = async (prompt, { model: name, cwd, signal }) => {
    const call: Call = { prompt, model: name, cwd, signal, pending: await readExplanation(jobs, 'app', 'T-1') };
    calls.push(call);
    const outcome = outcomes[Math.min(calls.length - 1, outcomes.length - 1)]!;
    running += 1;
    most = Math.max(most, running);
    try {
      if (outcome === 'block') {
        await new Promise<void>((resolve) => releases.push(resolve));
        return done(OUTPUT);
      }
      if (outcome === 'hang') {
        // The signal may have aborted before this call listens (the timeout runs from before the
        // call's own reads, which a loaded machine can make slower than it): no abort event follows.
        await new Promise<void>((resolve) => {
          if (signal.aborted) {
            resolve();
            return;
          }
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        return { ok: false, message: 'The explanation session failed: aborted', model: null, startedAt: T0, endedAt: T0 };
      }
      if (outcome === 'fail') {
        return { ok: false, message: 'The explanation session failed: overloaded', model: null, startedAt: T0, endedAt: T0 };
      }
      return done(outcome === 'ok' ? OUTPUT : outcome);
    } finally {
      running -= 1;
    }
  };
  return { model, calls, release: () => releases.splice(0).forEach((release) => release()), most: () => most, waiting: () => releases.length };
}

async function until(check: () => boolean): Promise<void> {
  for (let tries = 0; !check(); tries += 1) {
    assert.ok(tries < 500, 'the condition never held');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const dataOf = (prompt: string): ExplainInput => JSON.parse(/<stop_data>\n(.*)\n<\/stop_data>/s.exec(prompt)![1]!) as ExplainInput;

test('explain: a job entering needs_human gets one file with its stop; the input holds the goal, the escalated entry and the user\'s last messages; pending first, then the dashboard refreshes the job', async () => {
  const { jobs, config, job } = await fixture('first', { language: 'Bulgarian' });
  const before = await readFile(join(jobs.dir('app', 'T-1'), 'job.json'));
  const fake = fakeModel(jobs);
  const refreshed: string[] = [];
  const explainer = new Explainer({ jobs, configDir: config, model: fake.model, onWritten: (workspace, ticket) => refreshed.push(`${workspace}/${ticket}`) });
  explainer.jobChanged(job);
  await explainer.idle();

  assert.equal(fake.calls.length, 1);
  const [call] = fake.calls;
  assert.equal(call!.model, 'sonnet');
  assert.ok(call!.cwd.startsWith(tmpdir()));
  // The pending file came first: the page says "Explaining…".
  assert.deepEqual([call!.pending?.stop, call!.pending?.output, call!.pending?.error, call!.pending?.ended_at], [{ at: T0, code: 'escalated' }, null, null, null]);
  assert.ok(call!.prompt.startsWith(explainPrompt('Bulgarian', null).slice(0, 80)));
  assert.match(call!.prompt, /in Bulgarian/);
  const data = dataOf(call!.prompt);
  assert.deepEqual(data.task, { title: 'Rows of the collection editor', goal: '## Goal and agreed basis\n\nThe undescribed expressions share one row.' });
  assert.deepEqual(data.stop, { code: 'escalated', message: 'The stop of escalated.' });
  assert.deepEqual(data.entries, [{ id: 'R5', severity: 'major', status: 'escalated', path: 'src/editor.ts', problem: 'Problem of R5.', expected: 'Expected of R5.', response: 'Keep the user\'s shared row or the Task file\'s one row each?', dispute: null }]);
  assert.deepEqual(data.report, { done: 'Shared the row.', open_questions: 'Should the row be shared?' });
  // The user's messages of the last two iterations, the rules block cut; not the factory's prompts.
  assert.deepEqual(data.your_messages, [{ iteration: 2, at: '2026-11-06T09:30:00.000Z', text: 'Let the undescribed expressions share one row.' }]);
  assert.ok(data.answers.some((answer) => answer.command === 'sf settle app T-1 R5 accept'));
  // SF-203: the settle answers name R5 with the page's button labels, and the prompt says how to name them.
  assert.deepEqual(data.answers.filter((answer) => answer.command.startsWith('sf settle ')).map((answer) => answer.label), [`${SETTLE_LABELS.accept} (R5)`, `${SETTLE_LABELS.fix} (R5)`]);
  assert.deepEqual(SETTLE_LABELS, { accept: 'Accept risk', fix: 'Must fix' });
  assert.match(call!.prompt, /\("the Must fix button next to R5"\)/);

  const record = await readExplanation(jobs, 'app', 'T-1');
  assert.deepEqual({ ...record, started_at: '', ended_at: typeof record?.ended_at },
    { stop: { at: T0, code: 'escalated' }, model: 'sonnet', language: 'Bulgarian', started_at: '', ended_at: 'string', cost_usd: 0.0123, output: OUTPUT, error: null });
  assert.deepEqual(await currentExplanation(jobs, job), record);
  // Pending, then final: the running dashboard is asked to refresh the job each time.
  assert.deepEqual(refreshed, ['app/T-1', 'app/T-1']);
  // It never acts on the job.
  assert.deepEqual(await readFile(join(jobs.dir('app', 'T-1'), 'job.json')), before);

  // The same stop again (another field of job.json changed, a settled entry): no new explanation.
  explainer.jobChanged({ ...job, gate_tokens: 5 });
  await explainer.idle();
  assert.equal(fake.calls.length, 1);
  assert.deepEqual(explanationLines(record!), [
    OUTPUT.headline, '', OUTPUT.explanation, '', 'Choices:', '- Keep your version (recommended): The Implementer keeps one shared row.', '- Go back: Each expression gets its own row again.',
    '', `Recommendation: ${OUTPUT.recommendation}`, '', 'Explained by sonnet · $0.01',
  ]);
});

test('explain: a usage-limit stop gets none, another session_failed stop gets one; explain.on false gets none; the setting is read at each stop', async () => {
  const limited = stopped('session_failed', {}, "You've hit your limit · resets 3am (Europe/Sofia)\nMore.");
  const { jobs, config } = await fixture('limit', undefined, limited);
  const fake = fakeModel(jobs);
  const explainer = new Explainer({ jobs, configDir: config, model: fake.model });
  explainer.jobChanged(limited);
  await explainer.idle();
  assert.equal(fake.calls.length, 0);
  assert.equal(await readExplanation(jobs, 'app', 'T-1'), undefined);

  const failed = stopped('session_failed', { updated_at: '2026-11-06T10:01:00.000Z' }, 'The session crashed.');
  explainer.jobChanged(failed);
  await explainer.idle();
  assert.equal(fake.calls.length, 1);
  assert.deepEqual((await readExplanation(jobs, 'app', 'T-1'))?.stop, { at: '2026-11-06T10:01:00.000Z', code: 'session_failed' });

  // Off: read again at the next stop, without a restart.
  await saveRegistry({ workspaces: {}, explain: { on: false } }, config);
  explainer.jobChanged(stopped('escalated', { updated_at: '2026-11-06T10:02:00.000Z' }));
  await explainer.idle();
  assert.equal(fake.calls.length, 1);
  assert.equal(await currentExplanation(jobs, stopped('escalated', { updated_at: '2026-11-06T10:02:00.000Z' })), null);
});

test('explain: a needs_human to needs_human stop with a new updated_at gets a new explanation; the older file is never shown for the new stop', async () => {
  const { jobs, config, job } = await fixture('again');
  const fake = fakeModel(jobs);
  const explainer = new Explainer({ jobs, configDir: config, model: fake.model });
  explainer.jobChanged(job);
  await explainer.idle();
  const retry = stopped('mr_retry', { updated_at: '2026-11-06T11:00:00.000Z' });
  // Before its explanation is written, the old file is not the new stop's.
  assert.equal(await currentExplanation(jobs, retry), null);
  assert.equal(await currentExplanation(jobs, { ...job, state: 'working' }), null);
  explainer.jobChanged(retry);
  await explainer.idle();
  assert.equal(fake.calls.length, 2);
  assert.equal(dataOf(fake.calls[1]!.prompt).stop.code, 'mr_retry');
  assert.deepEqual((await currentExplanation(jobs, retry))?.stop, { at: '2026-11-06T11:00:00.000Z', code: 'mr_retry' });
  assert.equal(await currentExplanation(jobs, job), null);
});

test('explain: a model failure is tried once more, then stored as the error; an output without exactly one recommended choice fails; a timeout; the job is unchanged', async () => {
  const { jobs, config, job } = await fixture('fail');
  const before = await readFile(join(jobs.dir('app', 'T-1'), 'job.json'));
  const twice = { ...OUTPUT, choices: OUTPUT.choices.map((choice) => ({ ...choice, recommended: true })) };
  const fake = fakeModel(jobs, ['fail', twice]);
  const explainer = new Explainer({ jobs, configDir: config, model: fake.model });
  explainer.jobChanged(job);
  await explainer.idle();
  assert.equal(fake.calls.length, 2);
  const record = await readExplanation(jobs, 'app', 'T-1');
  assert.deepEqual([record?.output, record?.cost_usd, record?.error], [null, null, 'The explanation recommends 2 choices; exactly one must be recommended.']);
  assert.notEqual(record?.ended_at, null);
  // A failed one is the stop's, but shows nothing: sf explain says there is none.
  assert.deepEqual(explanationLines(await currentExplanation(jobs, job)), ['No explanation for the current stop.', `The explanation failed: ${record!.error}`]);
  assert.deepEqual(await readFile(join(jobs.dir('app', 'T-1'), 'job.json')), before);

  // A retry that works after a failure.
  const second = fakeModel(jobs, ['fail', 'ok']);
  const next = stopped('escalated', { updated_at: '2026-11-06T12:00:00.000Z' });
  const again = new Explainer({ jobs, configDir: config, model: second.model });
  again.jobChanged(next);
  await again.idle();
  assert.deepEqual([second.calls.length, (await readExplanation(jobs, 'app', 'T-1'))?.output], [2, OUTPUT]);

  // Each call times out.
  const slow = fakeModel(jobs, ['hang']);
  const late = stopped('escalated', { updated_at: '2026-11-06T13:00:00.000Z' });
  const timed = new Explainer({ jobs, configDir: config, model: slow.model, timeoutMs: 20 });
  timed.jobChanged(late);
  await timed.idle();
  assert.equal(slow.calls.length, 2);
  assert.equal((await readExplanation(jobs, 'app', 'T-1'))?.error, 'The model call timed out after 0.02 seconds.');
});

test('explain: an explanation over 120 words is a failed output: tried once more, then stored as the error; 120 words pass', async () => {
  const words = (count: number): string => Array.from({ length: count }, (_, index) => `word${index}`).join(' \n ');
  assert.equal(MAX_EXPLANATION_WORDS, 120);
  assert.equal(outputProblem({ ...OUTPUT, explanation: words(120) }), null);
  assert.equal(outputProblem({ ...OUTPUT, explanation: `  ${words(121)}  ` }), 'The explanation has 121 words; at most 120 are allowed.');

  const { jobs, config, job } = await fixture('long');
  const long = { ...OUTPUT, explanation: words(121) };
  const fake = fakeModel(jobs, [long, long]);
  const explainer = new Explainer({ jobs, configDir: config, model: fake.model });
  explainer.jobChanged(job);
  await explainer.idle();
  assert.equal(fake.calls.length, 2);
  const record = await readExplanation(jobs, 'app', 'T-1');
  assert.deepEqual([record?.output, record?.error], [null, 'The explanation has 121 words; at most 120 are allowed.']);
  // Not shown: the page and sf explain fall back to the technical stop.
  assert.deepEqual(explanationLines(await currentExplanation(jobs, job)), ['No explanation for the current stop.', `The explanation failed: ${record!.error}`]);

  // An over-long first answer, then a valid one: the valid one is stored.
  const retried = fakeModel(jobs, [long, 'ok']);
  const next = stopped('escalated', { updated_at: '2026-11-06T12:30:00.000Z' });
  const again = new Explainer({ jobs, configDir: config, model: retried.model });
  again.jobChanged(next);
  await again.idle();
  assert.deepEqual([retried.calls.length, (await readExplanation(jobs, 'app', 'T-1'))?.output], [2, OUTPUT]);
});

test('explain: at sf serve\'s start a stopped job without an explanation gets one, one with a finished explanation of its stop does not, a pending one is written again, a stored error is not', async () => {
  const { jobs, config, job } = await fixture('start');
  const fake = fakeModel(jobs);
  const first = new Explainer({ jobs, configDir: config, model: fake.model });
  await first.start();
  await first.idle();
  assert.equal(fake.calls.length, 1);
  const count = 1;
  assert.deepEqual((await currentExplanation(jobs, job))?.output, OUTPUT);

  // Finished for this stop: none.
  const again = new Explainer({ jobs, configDir: config, model: fake.model });
  await again.start();
  await again.idle();
  assert.equal(fake.calls.length, count);

  // Pending (a stopped sf serve left it): written again.
  const record = (await readExplanation(jobs, 'app', 'T-1'))!;
  await writeFile(explanationPath(jobs, 'app', 'T-1'), JSON.stringify({ ...record, ended_at: null, output: null, cost_usd: null }));
  const resumed = new Explainer({ jobs, configDir: config, model: fake.model });
  await resumed.start();
  await resumed.idle();
  assert.equal(fake.calls.length, count + 1);
  assert.deepEqual((await readExplanation(jobs, 'app', 'T-1'))?.output, OUTPUT);

  // A stored error: not retried.
  await writeFile(explanationPath(jobs, 'app', 'T-1'), JSON.stringify({ ...record, output: null, cost_usd: null, error: 'Overloaded.' }));
  const errored = new Explainer({ jobs, configDir: config, model: fake.model });
  await errored.start();
  await errored.idle();
  assert.equal(fake.calls.length, count + 1);

  // A question of the workflow is its own explanation: none, and the page waits for none.
  for (const error of [
    { code: 'workflow_question', message: 'The step go asks: Do we fly?' },
    { code: 'workflow_edge_question', message: 'The step listen sent the work back to score 1 time, the most this workflow allows. Is its result good enough to go on?' },
  ]) {
    const held: Job = { ...job, error };
    await jobs.write(held);
    await writeFile(explanationPath(jobs, 'app', 'T-1'), '{}');
    const asked = new Explainer({ jobs, configDir: config, model: fake.model });
    await asked.start();
    await asked.idle();
    assert.deepEqual([fake.calls.length, stopId(held), await currentExplanation(jobs, held)], [count + 1, null, null], error.code);
  }

  // A job that is not in needs_human: none.
  await jobs.write({ ...job, state: 'working' });
  await writeFile(explanationPath(jobs, 'app', 'T-1'), '{}');
  const working = new Explainer({ jobs, configDir: config, model: fake.model });
  await working.start();
  await working.idle();
  assert.equal(fake.calls.length, count + 1);
});

test('explain: an old run of each kind starts no model call, at sf serve\'s start and at a later stop; a finished explanation of its stop stays readable, a pending one is no "being written"; a run that becomes an old one at its stop has its call aborted; the same stops on workflow records are explained', async () => {
  const kinds: Array<[kind: string, old: (job: Job) => Job]> = [
    ['no engine', ({ engine: _engine, ...rest }) => rest],
    ['engine: classic', (job) => ({ ...job, engine: 'classic' })],
    ['workflow_superseded', (job) => ({ ...job, workflow_superseded: 'move' })],
    ['the workflow engine', (job) => job],
  ];
  for (const [index, [kind, old]] of kinds.entries()) {
    const own = kind === 'the workflow engine';
    const { jobs, config, job } = await fixture(`old-${index}`, undefined, old(stopped('serve_restarted')));
    const fake = fakeModel(jobs);
    const explainer = new Explainer({ jobs, configDir: config, model: fake.model });
    await explainer.start();
    await explainer.idle();
    assert.deepEqual([fake.calls.length, (await currentExplanation(jobs, job))?.output], own ? [1, OUTPUT] : [0, undefined], `${kind}: the start`);
    // What the job follower sees next: the stop again, then the job at work and a new stop.
    const next: Job = { ...job, updated_at: '2026-11-06T11:00:00.000Z', error: { code: 'escalated', message: 'm' } };
    for (const seen of [job, { ...job, state: 'working' as const }, next]) {
      explainer.jobChanged(seen);
      await explainer.idle();
    }
    assert.equal(fake.calls.length, own ? 2 : 0, `${kind}: a later stop`);
    if (own) {
      continue;
    }
    assert.equal(await readExplanation(jobs, 'app', 'T-1'), undefined, kind);
    // Left by an earlier sf serve: finished it shows, pending nothing finishes it.
    const record: ExplanationRecord = { stop: { at: T0, code: 'serve_restarted' }, model: 'sonnet', language: 'English', started_at: T0, ended_at: T0, cost_usd: 0.01, output: OUTPUT, error: null };
    await writeFile(explanationPath(jobs, 'app', 'T-1'), JSON.stringify(record));
    assert.deepEqual(await currentExplanation(jobs, job), record, kind);
    const pending = JSON.stringify({ ...record, ended_at: null, cost_usd: null, output: null });
    await writeFile(explanationPath(jobs, 'app', 'T-1'), pending);
    const again = new Explainer({ jobs, configDir: config, model: fake.model });
    await again.start();
    await again.idle();
    assert.deepEqual([fake.calls.length, await readFile(explanationPath(jobs, 'app', 'T-1'), 'utf8')], [0, pending], kind);
    assert.deepEqual(explanationLines(await currentExplanation(jobs, job)), ['No explanation for the current stop.'], kind);
    // The pin written at the same stop while its call runs.
    const hung = fakeModel(jobs, ['hang']);
    const running = new Explainer({ jobs, configDir: config, model: hung.model });
    running.jobChanged(stopped('escalated'));
    await until(() => hung.calls.length === 1);
    running.jobChanged(old(stopped('escalated')));
    await running.idle();
    assert.deepEqual([hung.calls.length, hung.calls[0]!.signal.aborted], [1, true], kind);
  }
});

test('explain: at most two are written at once; the others wait, one per job', async () => {
  const { jobs, config, job } = await fixture('parallel');
  for (const ticket of ['T-2', 'T-3']) {
    await jobs.write({ ...job, ticket, branch: `${ticket}-x` });
  }
  const fake = fakeModel(jobs, ['block']);
  const explainer = new Explainer({ jobs, configDir: config, model: fake.model });
  for (const ticket of ['T-1', 'T-2', 'T-3']) {
    explainer.jobChanged({ ...job, ticket, branch: `${ticket}-x` });
  }
  await until(() => fake.waiting() === 2);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual([fake.calls.length, fake.most()], [2, 2]);
  while (fake.calls.length < 3 || fake.waiting() > 0) {
    fake.release();
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await explainer.idle();
  assert.deepEqual([fake.calls.length, fake.most()], [3, 2]);
  for (const ticket of ['T-1', 'T-2', 'T-3']) {
    assert.deepEqual((await readExplanation(jobs, 'app', ticket))?.output, OUTPUT, ticket);
  }
});

test('explain: a newer stop aborts the older running call; the older call that ends after the newer stop\'s file was written does not overwrite it; sf serve\'s stop aborts every call', async () => {
  const { jobs, config, job } = await fixture('replace');
  const newer = { ...OUTPUT, headline: 'The newer stop.' };
  const fake = fakeModel(jobs, ['block', newer]);
  const explainer = new Explainer({ jobs, configDir: config, model: fake.model });
  explainer.jobChanged(job);
  await until(() => fake.waiting() === 1);
  const next = stopped('review_churn', { updated_at: '2026-11-06T11:00:00.000Z' });
  explainer.jobChanged(next);
  await until(() => fake.calls.length === 2);
  assert.equal(fake.calls[0]!.signal.aborted, true);
  assert.equal(fake.calls[1]!.signal.aborted, false);
  await until(() => fake.waiting() === 1);
  // The newer stop is written while the older call still runs; then the older call ends with an output.
  await until(() => fake.calls.length === 2);
  for (let tries = 0; (await readExplanation(jobs, 'app', 'T-1'))?.output?.headline !== newer.headline; tries += 1) {
    assert.ok(tries < 500);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  fake.release();
  await explainer.idle();
  const record = await readExplanation(jobs, 'app', 'T-1');
  assert.deepEqual([record?.stop, record?.output?.headline], [{ at: '2026-11-06T11:00:00.000Z', code: 'review_churn' }, newer.headline]);

  // The stop of sf serve aborts the running call; nothing is written after it.
  const hung = fakeModel(jobs, ['hang']);
  const closing = new Explainer({ jobs, configDir: config, model: hung.model });
  closing.jobChanged(stopped('escalated', { updated_at: '2026-11-06T12:00:00.000Z' }));
  await until(() => hung.calls.length === 1);
  closing.close();
  await closing.idle();
  assert.equal(hung.calls.length, 1);
  const left = await readExplanation(jobs, 'app', 'T-1');
  assert.deepEqual([left?.stop.at, left?.ended_at, left?.output], ['2026-11-06T12:00:00.000Z', null, null]);
});

// ---------- The stop's answers ----------

const CLEAN_REVIEW: ReviewRecord = { reviewer: 'claude', verdict: 'clean', summary: 'Right.', items: [], accepted_sensitive: [], cost_usd: 0.1, started_at: T0, ended_at: T0 };
const FIX_REVIEW: ReviewRecord = { ...CLEAN_REVIEW, verdict: 'fix', items: [{ severity: 'major', path: 'a.ts', problem: 'Wrong.', expected: 'Right.' }] };
const commands = (job: Job, facts: { ledger?: LedgerEntry[]; review?: ReviewRecord } = {}): string[][] =>
  stopAnswers(job, { ledger: facts.ledger ?? [], review: facts.review }).map((answer) => [answer.label, answer.command]);
const ALWAYS = [['Send a message', 'sf say app T-1 "<message>"'], ['Abort', 'sf abort app T-1']];

test('stopAnswers: a stop the user settles in (escalated, review_disputed, review_churn) lists Accept risk and Must fix per escalated or contested entry with the sf settle commands; every stop ends with Send a message and Abort', () => {
  const ledger = [entry('R1', 'escalated'), entry('R2', 'fixed'), entry('R3', 'contested', { dispute: { reviewer: 'codex', iteration: 2, reason: 'No.' } }), entry('R4', 'open')];
  const settles = (...ids: string[]) => ids.flatMap((id) => [[`Accept risk (${id})`, `sf settle app T-1 ${id} accept`], [`Must fix (${id})`, `sf settle app T-1 ${id} fix`]]);
  assert.deepEqual(commands(stopped('escalated'), { ledger }), [...settles('R1', 'R3'), ...ALWAYS]);
  assert.deepEqual(commands(stopped('review_disputed'), { ledger: [ledger[2]!], review: CLEAN_REVIEW }), [
    ['Accept and prepare MR', 'sf accept app T-1'], ...settles('R3'), ...ALWAYS,
  ]);
  // SF-129: every row with a settlement, over the entries sf settle takes: a contest without a
  // dispute too, and review_churn's (its settlement is recorded; the job stays needs_human).
  const contested = entry('R5', 'contested');
  assert.deepEqual(commands(stopped('escalated'), { ledger: [contested] }), [...settles('R5'), ...ALWAYS]);
  assert.deepEqual(commands(stopped('review_churn'), { ledger: [...ledger, contested], review: CLEAN_REVIEW }), [
    ['Accept and prepare MR', 'sf accept app T-1'], ...settles('R1', 'R3', 'R5'), ...ALWAYS,
  ]);
  assert.deepEqual(commands(stopped('gate_rounds'), { ledger }), [['Tell it to go on', 'sf say app T-1 "Go on."'], ...ALWAYS]);
  assert.deepEqual(commands(stopped('odd_code')), ALWAYS);
  assert.deepEqual(commands(stopped('mr_push_protected')), ALWAYS);
});

test('stopAnswers: Accept only when the gate is acceptable (review_churn, gate stops); Retry only when retryable; an aliased code gets its target\'s actions', () => {
  assert.deepEqual(commands(stopped('review_churn'), { review: CLEAN_REVIEW, ledger: [entry('R1', 'open')] }), [['Accept and prepare MR', 'sf accept app T-1'], ...ALWAYS]);
  assert.deepEqual(commands(stopped('review_churn'), { review: FIX_REVIEW }), ALWAYS);
  assert.deepEqual(commands(stopped('review_churn'), { review: { reviewer: 'claude', error: 'Overloaded.' } }), ALWAYS);
  // A major item the ledger dropped does not count.
  assert.deepEqual(commands(stopped('gate_budget'), { review: { ...FIX_REVIEW, dropped: FIX_REVIEW.items } }), [['Accept and prepare MR', 'sf accept app T-1'], ['Tell it to go on', 'sf say app T-1 "Go on."'], ...ALWAYS]);
  assert.deepEqual(commands(stopped('gate_failed'), { review: CLEAN_REVIEW }), [['Accept and prepare MR', 'sf accept app T-1'], ['Tell it to go on', 'sf say app T-1 "Go on."'], ...ALWAYS]);
  assert.deepEqual(commands(stopped('gate_failed')), [['Tell it to go on', 'sf say app T-1 "Go on."'], ...ALWAYS]);

  // session_failed and its aliases: no Retry, ever; a usage limit only Tell it to go on.
  const goOnRestart = [['Tell it to go on', 'sf say app T-1 "Go on."'], ['Restart', 'sf restart app T-1'], ...ALWAYS];
  for (const code of ['session_failed', 'turn_failed', 'permission_mode_mismatch']) {
    assert.deepEqual(commands(stopped(code)), goOnRestart, code);
  }
  assert.deepEqual(commands(stopped('session_failed', {}, "You've hit your limit · resets 3am")), [['Tell it to go on', 'sf say app T-1 "Go on."'], ...ALWAYS]);
  // The MR preparation's stops: Retry while retryable, never after a conflict turn.
  const retry = [['Retry', 'sf retry app T-1'], ['Tell it to go on', 'sf say app T-1 "Go on."'], ...ALWAYS];
  for (const code of ['mr_failed', 'mr_commit_failed', 'mr_rebase_failed', 'mr_serve_restarted', 'mr_interrupted']) {
    assert.deepEqual(commands(stopped(code)), retry, code);
    assert.deepEqual(commands(stopped(code, { mr_conflict_turn: true })), [['Tell it to go on', 'sf say app T-1 "Go on."'], ...ALWAYS], code);
  }
  assert.deepEqual(commands(stopped('fetch_failed')), [['Retry', 'sf retry app T-1'], ...ALWAYS]);
  assert.deepEqual(commands(stopped('simplify_offered')), [['Simplify', 'sf simplify app T-1'], ['Skip', 'sf accept app T-1'], ...ALWAYS]);
  assert.deepEqual(commands(stopped('review_failed')), [['Retry review', 'sf review app T-1'], ...ALWAYS]);
  assert.deepEqual(commands(stopped('mr_push_failed')), [['Push again', 'sf approve app T-1'], ...ALWAYS]);
  assert.deepEqual(commands(stopped('mr_conflict')), [['Tell it how', 'sf say app T-1 "<message>"'], ...ALWAYS]);
  assert.deepEqual(commands(stopped('mr_text_invalid')), ALWAYS);
});

test('stopAnswers (SF-131): at iteration_limit Accept whatever the last verdict, in both arms; without the Claude review Accept over every gate and ledger stop with no review; with it, a clean review still needed', () => {
  const limit = [['Accept and prepare MR', 'sf accept app T-1'], ['Tell it to go on', 'sf say app T-1 "Go on."'], ['Restart', 'sf restart app T-1'], ...ALWAYS];
  for (const review of [CLEAN_REVIEW, FIX_REVIEW, undefined]) {
    assert.deepEqual(commands(stopped('iteration_limit'), { review }), limit);
    assert.deepEqual(commands(stopped('iteration_limit', { claude_review: false })), limit);
  }
  const accept = ['Accept and prepare MR', 'sf accept app T-1'];
  for (const code of ['review_churn', 'review_disputed', 'gate_rounds', 'gate_budget']) {
    assert.deepEqual(commands(stopped(code, { claude_review: false }))[0], accept, code);
    // A job started before (no claude_review) is the Claude arm: no Accept without a clean review.
    assert.notDeepEqual(commands(stopped(code))[0], accept, code);
    assert.notDeepEqual(commands(stopped(code, { claude_review: true }), { review: FIX_REVIEW })[0], accept, code);
  }
  assert.deepEqual(commands(stopped('gate_failed', { claude_review: false })), [accept, ['Tell it to go on', 'sf say app T-1 "Go on."'], ...ALWAYS]);
  assert.deepEqual(commands(stopped('simplify_offered', { claude_review: false })), [['Simplify', 'sf simplify app T-1'], ['Skip', 'sf accept app T-1'], ...ALWAYS]);
});

test('stopAnswers (SF-129): per row, its commands are those of the actions the job page shows, then the settlements, Send a message and Abort; they cannot disagree', () => {
  const ledger = [entry('R1', 'escalated'), entry('R2', 'contested'), entry('R3', 'open')];
  const REVIEWS: Array<ReviewRecord | undefined> = [CLEAN_REVIEW, FIX_REVIEW, undefined];
  // decision_requested, hook_failed, design_proof_required and the stops of own steps take no message: their own tests below.
  const cases: Array<[string, string]> = [...STOP_CODES.filter((code) => !['usage_limit', 'other', 'decision_requested', 'hook_failed', 'design_proof_required', ...OWN_STEP_STOPS].includes(code)).map((code): [string, string] => [code, `The stop of ${code}.`]),
    ['session_failed', "You've hit your limit · resets 3am"], ['odd_code', 'Odd.'],
    ...STOP_CODES.flatMap((code) => STOPS[code].aliases.map((alias): [string, string] => [alias, 'Aliased.']))];
  for (const [code, message] of cases) {
    for (const extra of [{}, { mr_conflict_turn: true }, { claude_review: false }]) {
      for (const review of REVIEWS) {
        const job = stopped(code, { ...extra, prepared_commit: code === 'mr_push_failed' ? 'a'.repeat(40) : null }, message);
        const shown = jobActions(job, { ...NO_FACTS, ledger, review }, new Date()).actions.map((action) => actionCommand(job, action.action));
        const answers: string[] = stopAnswers(job, { ledger, review }).map((answer) => answer.command);
        const settle = answers.filter((command) => command.startsWith('sf settle '));
        assert.deepEqual(answers.slice(-2), ['sf say app T-1 "<message>"', 'sf abort app T-1'], code);
        assert.deepEqual(new Set(answers.filter((command) => !settle.includes(command))), new Set([...shown, 'sf say app T-1 "<message>"', 'sf abort app T-1']), `${code} ${JSON.stringify(extra)}`);
        // The settlements come after the shown actions, only on a row the user settles in.
        assert.equal(settle.length > 0, ['escalated', 'review_disputed', 'review_churn'].includes(code), code);
      }
    }
  }
});

test('a workflow step that failed before the first change: the answers are exactly Retry and Abort, the actions the job page shows; no Send, and a person\'s two answers where a command has no result', () => {
  const [retry, abort] = [{ label: 'Retry', command: 'sf retry app T-1' }, { label: 'Abort', command: 'sf abort app T-1' }];
  for (const [code, answers] of [
    ['own_step_failed', [retry, abort]], ['own_command_failed', [retry, abort]],
    ['own_command_unknown', [retry, { label: 'It passed', command: 'sf answer app T-1 yes' }, { label: 'It failed', command: 'sf answer app T-1 no' }, abort]],
    ['workflow_question', [{ label: 'Yes', command: 'sf answer app T-1 yes' }, { label: 'No', command: 'sf answer app T-1 no' }, abort]],
    ['workflow_edge_question', [{ label: 'Yes', command: 'sf answer app T-1 yes' }, { label: 'No', command: 'sf answer app T-1 no' }, { label: 'Restart', command: 'sf restart app T-1' }, abort]],
  ] as const) {
    const job = stopped(code, { iteration: 0 });
    const facts = { ledger: [], review: undefined, earlyStep: true };
    assert.deepEqual(jobActions(job, { ...NO_FACTS, ...facts }, new Date()).actions.map((action) => actionCommand(job, action.action)), answers.map(({ command }) => command), code);
    assert.deepEqual(stopAnswers(job, facts), answers, code);
  }
});

// Saves a run's frozen workflow with an own step right after implement, and its checkpoint at stepId.
async function saveCheckpoint(jobs: JobStore, job: Job, stepId: string): Promise<string> {
  const { workflow } = buildWorkflow('own', JSON.stringify({
    schema_version: 1, id: 'own', limits: { iterations: null, cost_usd: null, codex_tokens: null },
    bindings: {
      executors: { claude: { kind: 'agent', handler: 'claude' }, command: { kind: 'command', handler: 'command' } },
      actions: { implement: { executor: 'claude', handler: 'implement' }, skill: { executor: 'claude', handler: 'skill' }, run: { executor: 'command', handler: 'tests' } },
      commands: { tests: { setting: 'test_command' } },
    },
    flow: { id: 'root', kind: 'sequential', children: [
      { id: 'implement', executor: 'claude', action: 'implement' },
      { id: 'read_feedback', executor: 'claude', action: 'skill', skills: ['feedback'], findings: 'comments' },
      { id: 'b', executor: 'command', action: 'run', command: 'tests', lock: null, ports: [] },
    ] },
  }));
  const payload: WorkflowSnapshotV1 = { schema_version: 1, template_id: 'own', workflow, required_check_ids: ['b'], floor_gaps: [], command_fingerprints: { tests: null } };
  const dir = jobs.dir(job.workspace, job.ticket);
  await writeWorkflowSnapshot(dir, Buffer.from(`${JSON.stringify({ digest: workflowSnapshotDigest(payload), payload }, null, 2)}\n`));
  const lock = await tryLock(lockPath(dir));
  assert.ok('held' in lock);
  try {
    const usage = { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } };
    await new WorkflowCheckpointStore(dir, job, READ_ONLY_SCRUB).initialize({ stepId, attempt: null, iterations: 0, edgeUses: {} }, { facts: {}, results: {}, usage, now: 0, edgeCapSettings: {} });
  } finally {
    await lock.held.release();
  }
  return join(dir, CHECKPOINT_FILE);
}

test('the explanation, the dashboard\'s list and its detail read the saved job: Retry and Abort alone and early_step at a stop before the first change; the choices of today at implement, with an unreadable checkpoint and after Implement; a completed workflow gives its note and Archive alone', async () => {
  const SIGN_IN = 'workflow_auth_refresh_required';
  const rows = async (jobs: JobStore, job: Job) => {
    const [actions, setup] = [fakeActions(), fakeSetup()];
    const { jobs: list } = await jobsPayload(jobs, setup, actions, new ToolCallCounter());
    assert.equal(list.length, 1);
    return [list[0]!, (await jobDetail(jobs, job, true, actions, setup)).job];
  };
  const early = ['sf retry app T-1', 'sf abort app T-1'];
  const today = ['sf say app T-1 "Go on."', 'sf say app T-1 "<message>"', 'sf abort app T-1'];
  const cases: Array<[string, Job, string | undefined, boolean, string[], string[]]> = [
    ['failed', stopped('own_step_failed', { iteration: 0 }), undefined, true, early, ['retry', 'abort']],
    ['command-failed', stopped('own_command_failed', { iteration: 0 }), undefined, true, early, ['retry', 'abort']],
    ['command-unknown', stopped('own_command_unknown', { iteration: 0 }), undefined, true, ['sf retry app T-1', 'sf answer app T-1 yes', 'sf answer app T-1 no', 'sf abort app T-1'], ['retry', 'answer-yes', 'answer-no', 'abort']],
    ['edge-question', stopped('workflow_edge_question', { iteration: 0 }), undefined, true, ['sf answer app T-1 yes', 'sf answer app T-1 no', 'sf restart app T-1', 'sf abort app T-1'], ['answer-yes', 'answer-no', 'restart', 'abort']],
    ['own-step', stopped(SIGN_IN, { iteration: 0 }), 'read_feedback', true, early, ['retry', 'abort']],
    ['implement', stopped(SIGN_IN, { iteration: 0 }), 'implement', false, today, ['goon', 'abort']],
    ['unreadable', stopped(SIGN_IN, { iteration: 0 }), 'read_feedback', false, today, ['goon', 'abort']],
    ['after-implement', stopped(SIGN_IN), 'read_feedback', false, today, ['goon', 'abort']],
  ];
  for (const [name, job, stepId, isEarly, answers, actions] of cases) {
    const { jobs } = await fixture(name, undefined, job);
    const checkpoint = stepId === undefined ? undefined : await saveCheckpoint(jobs, job, stepId);
    if (name === 'unreadable') {
      await writeFile(checkpoint!, '{');
    }
    assert.deepEqual((await explainInput(jobs, job)).answers.map((answer) => answer.command), answers, name);
    for (const row of await rows(jobs, job)) {
      assert.deepEqual(row.actions.map((shown) => shown.action), actions, name);
      assert.deepEqual(['early_step' in row, row.early_step, 'completion_note' in row], [isEarly, isEarly ? true : undefined, false], name);
    }
  }

  const { error: _none, ...rest } = stopped('own_step_failed', { iteration: 0 });
  const completed: Job = { ...rest, state: 'completed', completion_note: 'Check the worktree: it has local changes.' };
  const { jobs } = await fixture('completed', undefined, completed);
  assert.equal(await currentExplanation(jobs, completed), null);
  for (const row of await rows(jobs, completed)) {
    assert.deepEqual([row.completion_note, 'early_step' in row, row.stop_code, row.actions.map((shown) => shown.action)], [completed.completion_note, false, null, ['archive']]);
  }
});

test('a failed workflow hook and a delivery without its design proof: the answers are exactly Restart and Abort, the actions the job page shows; no Send, no Go on, no Retry, no Accept', () => {
  const ledger = [entry('R1', 'escalated')];
  const jobs = [stopped('hook_failed', {}, 'A workflow hook failed.'), stopped('design_proof_required', {}, 'The design review of iteration 1 has findings. Restart or abort the job.'), stopped('design_proof_required', { prepared_commit: 'a'.repeat(40) }, 'No proof. Restart or abort the job.')];
  for (const [job, review] of jobs.flatMap((each) => [CLEAN_REVIEW, FIX_REVIEW, undefined].map((read) => [each, read] as const))) {
    const shown = jobActions(job, { ...NO_FACTS, ledger, review }, new Date()).actions.map((action) => actionCommand(job, action.action));
    assert.deepEqual(shown, ['sf restart app T-1', 'sf abort app T-1']);
    assert.deepEqual(stopAnswers(job, { ledger, review }), [
      { label: 'Restart', command: 'sf restart app T-1' },
      { label: 'Abort', command: 'sf abort app T-1' },
    ]);
  }
});

test('a waiting workflow decision: the answers are its list and Abort, the Abort the job page shows; no Send, no settlement', () => {
  const ledger = [entry('R1', 'escalated')];
  const job = stopped('decision_requested', {}, 'A workflow decision is waiting for you.');
  const shown = jobActions(job, { ...NO_FACTS, ledger, review: CLEAN_REVIEW }, new Date()).actions.map((action) => actionCommand(job, action.action));
  assert.deepEqual(shown, ['sf abort app T-1']);
  assert.deepEqual(stopAnswers(job, { ledger, review: CLEAN_REVIEW }), [
    { label: 'List the decisions', command: 'sf decision list app T-1' },
    { label: 'Abort', command: 'sf abort app T-1' },
  ]);
});

test('ledgerStopEntries (SF-131): at iteration_limit the open blocker and major entries, nits and settled ones aside', () => {
  const ledger = [entry('R1', 'fixed'), entry('R2', 'open'), entry('R3', 'open', { severity: 'nit' }), entry('R4', 'open', { severity: 'blocker' }), entry('R5', 'accepted_risk')];
  assert.deepEqual(ledgerStopEntries('iteration_limit', ledger)?.map((item) => item.id), ['R2', 'R4']);
  assert.deepEqual(ledgerStopEntries('review_churn', ledger)?.map((item) => item.id), ['R2', 'R3', 'R4']);
  assert.equal(ledgerStopEntries('gate_rounds', ledger), null);
});

test('ledgerStopEntries after an Accept whose MR preflight failed: the stop lists its open or unsettled entries and those this Accept settled, accepted_risk; an older accepted risk and another iteration\'s Accept are not listed', () => {
  const older = entry('R1', 'accepted_risk', { settled: { decision: 'accept', note: 'Accepted over review_churn in iteration 2.', at: T0 } });
  const ledger = [
    older, entry('R2', 'open'), entry('R3', 'contested', { evidence: 'a.ts:1', dispute: { reviewer: 'codex', iteration: 3, reason: 'No.' } }), entry('R4', 'fixed'),
    entry('R5', 'escalated'), entry('R6', 'open', { severity: 'nit' }),
  ];
  for (const code of ['review_churn', 'review_disputed'] as const) {
    // The Accept wrote its settlement before the target check failed: the stop stays in place.
    const accepted = acceptFindings({ ledger, code, iteration: 3, gateItems: [{ path: 'b.ts', problem: 'New.', expected: 'Better.', severity: 'major', reopens: '', caused_by: 'R4' }], at: T0 }).ledger;
    // An entry opened again after the Accept (another reviewer's round) is listed as open.
    const after = [...accepted, entry('R8', 'open')];
    const listed = ledgerStopEntries(code, after, 3)!;
    const expected = code === 'review_churn'
      ? [['R2', 'accepted_risk'], ['R3', 'accepted_risk'], ['R6', 'accepted_risk'], ['R7', 'accepted_risk'], ['R8', 'open']]
      : [['R2', 'accepted_risk'], ['R3', 'accepted_risk'], ['R5', 'escalated'], ['R6', 'accepted_risk'], ['R7', 'accepted_risk']];
    assert.deepEqual(listed.map((found) => [found.id, found.status]), expected, code);
    // Without the iteration, or for another iteration or stop code, today's list alone.
    const today = code === 'review_churn' ? ['R8'] : ['R5'];
    assert.deepEqual(ledgerStopEntries(code, after)?.map((found) => found.id), today, code);
    assert.deepEqual(ledgerStopEntries(code, after, 4)?.map((found) => found.id), today, code);
    assert.deepEqual(ledgerStopEntries(code === 'review_churn' ? 'review_disputed' : 'review_churn', after, 3)?.map((found) => found.id), code === 'review_churn' ? ['R5'] : ['R8'], code);
  }
});

test('stopAnswers (SF-128): tests_failed offers Accept with a clean review; tests_unavailable offers Retry; both Send a message and Abort', () => {
  const accept = ['Accept and prepare MR', 'sf accept app T-1'];
  const retry = ['Retry', 'sf retry app T-1'];
  assert.deepEqual(commands(stopped('tests_failed'), { review: CLEAN_REVIEW }), [accept, ...ALWAYS]);
  assert.deepEqual(commands(stopped('tests_failed'), { review: FIX_REVIEW }), ALWAYS);
  // An unavailable check has no Accept, whatever the review.
  assert.deepEqual(commands(stopped('tests_unavailable'), { review: CLEAN_REVIEW }), [retry, ...ALWAYS]);
  assert.deepEqual(commands(stopped('tests_unavailable')), [retry, ...ALWAYS]);
  assert.deepEqual(commands(stopped('tests_unavailable', { mr_conflict_turn: true }), { review: CLEAN_REVIEW }), ALWAYS);
  // Without the Claude review (SF-131) Accept needs no review.
  assert.deepEqual(commands(stopped('tests_failed', { claude_review: false })), [accept, ...ALWAYS]);
});

// ---------- The cap ----------

test('the cap: an input over the limit loses the user\'s messages first (oldest first), then the Report from the end, then expected; never the stop message or the answers; too long alone: null', () => {
  const input: ExplainInput = {
    task: { title: 'Title', goal: 'Goal.' },
    stop: { code: 'escalated', message: 'M'.repeat(200) },
    entries: [{ id: 'R1', severity: 'major', status: 'escalated', path: 'a.ts', problem: 'P'.repeat(50), expected: 'E'.repeat(300), response: 'Q'.repeat(50), dispute: null }],
    report: { done: 'D'.repeat(300), open_questions: 'O'.repeat(300) },
    your_messages: [{ iteration: 2, at: null, text: 'old'.repeat(100) }, { iteration: 3, at: null, text: 'new'.repeat(100) }],
    answers: [{ label: 'Abort', command: 'sf abort app T-1' }],
  };
  const size = (value: unknown): number => JSON.stringify(value).length;
  const whole = size(input);
  // Within the limit: as it is.
  assert.deepEqual(capExplainInput(input, whole), input);

  // The oldest message goes first.
  const one = capExplainInput(input, whole - 10)!;
  assert.deepEqual(one.your_messages.map((message) => message.iteration), [3]);
  assert.deepEqual([one.report, one.entries], [input.report, input.entries]);
  assert.ok(size(one) <= whole - 10);
  // Then every message, then the Report from its end: open questions first, then done.
  const report = capExplainInput(input, whole - 700)!;
  assert.deepEqual(report.your_messages, []);
  assert.equal(report.report.done, input.report.done);
  assert.ok(report.report.open_questions.length < 300 && report.report.open_questions.endsWith('…'));
  assert.ok(size(report) <= whole - 700);
  const both = capExplainInput(input, whole - 1000)!;
  assert.equal(both.report.open_questions, '');
  assert.ok(both.report.done.length < 300);
  assert.equal(both.entries[0]!.expected, input.entries[0]!.expected);
  // Then expected; never the stop message, the problem, the response or the answers.
  const expected = capExplainInput(input, whole - 1450)!;
  assert.deepEqual([expected.report, expected.entries[0]!.expected.length < 300], [{ done: '', open_questions: '' }, true]);
  for (const capped of [one, report, both, expected]) {
    assert.deepEqual([capped.stop, capped.task, capped.answers, capped.entries[0]!.problem, capped.entries[0]!.response], [input.stop, input.task, input.answers, input.entries[0]!.problem, input.entries[0]!.response]);
  }
  assert.equal(capExplainInput(input, 500), null);
  // The input itself is not changed.
  assert.equal(size(input), whole);
});

test('taskGoal: the first level-2 section starting with Goal, else the first level-2 section; the title from the front matter, else the level-1 heading', () => {
  assert.deepEqual(taskGoal('# T-1: Title\n\n## Context\n\nA.\n\n## Goal\n\nB.\n```\n## not a heading\n```\n# End'), { title: 'T-1: Title', goal: '## Goal\n\nB.\n```\n## not a heading\n```' });
  assert.deepEqual(taskGoal('# T-1: Title\n\n## Context\n\nA.\n\n## Other\n\nB.'), { title: 'T-1: Title', goal: '## Context\n\nA.' });
  assert.deepEqual(taskGoal(undefined), { title: '', goal: '' });
});

test('explain: the output schema is draft-07 without $schema and asks for the four fields', () => {
  assert.equal(EXPLAIN_SCHEMA.$schema, undefined);
  assert.deepEqual(Object.keys(EXPLAIN_SCHEMA.properties as object), ['headline', 'explanation', 'choices', 'recommendation']);
});

// ---------- sf explain ----------

test('sf explain prints the current stop\'s explanation, or the No explanation line; without sf serve', async () => {
  const env = await newEnv('sf-explain');
  const jobs = new JobStore(env.state);
  const job = stopped('escalated');
  await jobs.write(job);
  const none = await runCli(env, ['explain', 'app', 'T-1']);
  assert.deepEqual([none.code, none.stdout], [0, 'No explanation for the current stop.\n']);

  await mkdir(jobs.dir('app', 'T-1'), { recursive: true });
  const record: ExplanationRecord = { stop: { at: T0, code: 'escalated' }, model: 'sonnet', language: 'English', started_at: T0, ended_at: T0, cost_usd: 0.02, output: OUTPUT, error: null };
  await writeFile(explanationPath(jobs, 'app', 'T-1'), JSON.stringify(record));
  const shown = await runCli(env, ['explain', 'app', 'T-1']);
  assert.equal(shown.code, 0);
  assert.equal(shown.stdout, `${explanationLines(record).join('\n')}\n`);
  assert.match(shown.stdout, /^Keep your version of the rows/);
  assert.match(shown.stdout, /- Keep your version \(recommended\): /);
  assert.match(shown.stdout, /Recommendation: Keep your version/);

  // Another stop's file: none.
  await jobs.write({ ...job, updated_at: '2026-11-06T11:00:00.000Z' });
  assert.equal((await runCli(env, ['explain', 'app', 'T-1'])).stdout, 'No explanation for the current stop.\n');
  // Pending.
  await jobs.write(job);
  await writeFile(explanationPath(jobs, 'app', 'T-1'), JSON.stringify({ ...record, ended_at: null, output: null, cost_usd: null }));
  assert.equal((await runCli(env, ['explain', 'app', 'T-1'])).stdout, 'No explanation for the current stop.\nIt is being written.\n');
  const missing = await runCli(env, ['explain', 'app', 'T-9']);
  assert.notEqual(missing.code, 0);
  assert.match(missing.stderr, /There is no job for app\/T-9/);
  assert.notEqual((await runCli(env, ['explain', 'app'])).code, 0);
});
