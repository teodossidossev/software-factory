// The Implementer's attempt results (src/implementer-results.ts) and the session driver's turn
// hooks (src/session.ts) on the fake Claude Code: every row of the outcome table, startup and stream
// errors, a failed turn's diagnostics (each error on its own, a thrown error's status, scrubbed before
// the cut), a close after the result, known and unknown SDK usage, fresh and resumed USD baselines and
// same-session deltas, immutable writes, exact reads, malformed payloads, write gaps, receipts and
// their recovery, and the evaluator on the projected records.
import assert from 'node:assert/strict';
import { chmod, mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import type { SDKResultMessage } from '@anthropic-ai/claude-agent-sdk';
import { settledLimit, turnKind } from '../src/execution/implementer-adapter.js';
import {
  ACTIVE_RECEIPT, type ActiveReceipt, evaluatorPolicy, IMPLEMENTER_ROWS, type ImplementerResult, implementerWorkflowInput, interruptedResult, parseImplementerResult, questionResult,
  readImplementerResult, readReceipt, recordImplementerResult, recoverInterrupted, turnMetrics, turnResult, writeReceipt, clearReceipt,
} from '../src/implementer-results.js';
import type { Job } from '../src/jobs.js';
import { attemptId, RESULT_STEPS, type Scrub } from '../src/review-results.js';
import { type FinishedTurn, type IdleOutcome, ImplementerSession, type SessionHooks, type SessionOptions, type SettledTurn, type StartedTurn, type TurnEnd } from '../src/session.js';
import { LIMIT_RETRY_MS, resolveParkLimit } from '../src/usage-limit.js';
import { buildWorkflow, type EffectiveWorkflow } from '../src/workflow.js';
import { evaluateSequential, type WorkflowContext } from '../src/workflow-evaluator.js';
import { FAKE, temp } from './support/harness.js';

const plain: Scrub = { freeText: (text) => text };
const STARTED = '2026-12-12T10:00:00.000Z';
const ENDED = '2026-12-12T10:00:30.000Z';
const ATTEMPT = attemptId(STARTED, '0123abcd');

async function freshDir(name: string): Promise<string> {
  const dir = join(temp, 'implementer-results', name);
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  return dir;
}

const sdkResult = (extra: Record<string, unknown> = {}): SDKResultMessage => ({
  type: 'result', subtype: 'success', is_error: false, result: 'ok', num_turns: 1, duration_ms: 10, duration_api_ms: 5, total_cost_usd: 0.5, usage: {}, modelUsage: {}, permission_denials: [], ...extra,
}) as unknown as SDKResultMessage;

const finished = (end: TurnEnd, extra: Partial<FinishedTurn> = {}): FinishedTurn => ({ attempt: ATTEMPT, startedAt: STARTED, continued: 0, stalls: 0, end, result: undefined, model: undefined, costUsd: null, ...extra });

test('turnResult: every row of the table, the step registered, the fields every turn record holds, and the record reads back', async () => {
  assert.ok((RESULT_STEPS as readonly string[]).includes('implementer'));
  const failed: TurnEnd = { kind: 'failed', code: 'turn_failed', message: 'boom' };
  const cases: Array<[TurnEnd, boolean, string]> = [
    [{ kind: 'done' }, false, 'done/pass/completed'],
    [{ kind: 'turn_limit', continued: false }, false, 'turn_limit/needs_human/stopped'],
    [{ kind: 'turn_limit', continued: true }, false, 'turn_limit/fail/continued'],
    [{ kind: 'stall', resent: true }, false, 'stall/fail/resent'],
    [{ kind: 'stall', resent: false }, false, 'stall/needs_human/stopped'],
    [failed, true, 'usage_limit/fail/parked'],
    [failed, false, 'execution_error/fail/stopped'],
    [{ kind: 'interrupted' }, false, 'interrupted/needs_human/interrupted'],
  ];
  const dir = await freshDir('rows');
  const seen: string[] = [];
  for (const [index, [end, limited, row]] of cases.entries()) {
    const attempt = attemptId(STARTED, `0000000${index}`);
    const record = turnResult(finished(end, { attempt }), { iteration: 2, kind: 'implementation', endedAt: ENDED, model: undefined, ...(limited ? { limit: { resets_at: ENDED } } : {}) }, plain);
    const { implementer } = record;
    seen.push(`${implementer.outcome}/${record.status}/${implementer.disposition}`);
    assert.equal(seen.at(-1), row);
    assert.deepEqual([record.step, record.iteration, record.reason, record.classic_reason, record.reused_from, record.findings, record.evidence, record.omissions, record.metrics.role, 'codex' in record.metrics, 'exclusions' in record],
      ['implementer', 2, null, null, null, [], [], [], 'only', false, false]);
    assert.deepEqual(implementer.provider_limit, limited ? { provider: 'claude', resets_at: ENDED } : null);
    assert.deepEqual([implementer.source_result, implementer.stopped_at], [null, null]);
    const ref = await recordImplementerResult(dir, record);
    assert.deepEqual(await readImplementerResult(dir, ref), record);
  }
  const question = questionResult(attemptId(ENDED), 3, ENDED, null);
  seen.push(`${question.implementer.outcome}/${question.status}/${question.implementer.disposition}`);
  assert.deepEqual(seen, IMPLEMENTER_ROWS.map((row) => row.join('/')));
  // A limit given for an ending that is not a failure does not park it.
  assert.equal(turnResult(finished({ kind: 'done' }), { iteration: 1, kind: 'implementation', endedAt: ENDED, model: undefined, limit: { resets_at: ENDED } }, plain).implementer.provider_limit, null);
});

test('turnMetrics: dequeue to settlement, the USD delta, known and unknown SDK usage (cache writes in input, reads in cached_input), SF_MODEL and the init model', () => {
  const counted = sdkResult({ usage: { input_tokens: 10, output_tokens: 4, cache_read_input_tokens: 100, cache_creation_input_tokens: 7 } });
  assert.deepEqual(turnMetrics(finished({ kind: 'done' }, { result: counted, costUsd: 0.25, model: 'claude-opus-x' }), { endedAt: ENDED, model: 'opus' }, plain), {
    seconds: 30, cost_usd: 0.25, tokens: { input: 117, cached_input: 100, output: 4 }, model: 'opus', model_version: 'claude-opus-x', effort: null, role: 'only',
  });
  // modelUsage wins over usage; the init's model equal to SF_MODEL is no model_version.
  const models = sdkResult({ modelUsage: { a: { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 3, cacheCreationInputTokens: 4 } }, usage: { input_tokens: 999, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } });
  assert.deepEqual(turnMetrics(finished({ kind: 'done' }, { result: models, model: 'opus' }), { endedAt: ENDED, model: 'opus' }, plain).tokens, { input: 8, cached_input: 3, output: 2 });
  assert.equal(turnMetrics(finished({ kind: 'done' }, { result: models, model: 'opus' }), { endedAt: ENDED, model: 'opus' }, plain).model_version, null);
  // Unknown: no result, empty counters, SF_MODEL unset, no init model, a negative delta, an end before the start.
  assert.deepEqual(turnMetrics(finished({ kind: 'interrupted' }, { costUsd: -1 }), { endedAt: '2026-12-12T09:00:00.000Z', model: undefined }, plain), {
    seconds: null, cost_usd: null, tokens: null, model: null, model_version: null, effort: null, role: 'only',
  });
  assert.equal(turnMetrics(finished({ kind: 'done' }, { result: sdkResult() }), { endedAt: ENDED, model: undefined }, plain).tokens, null);
  // The model names go through the redaction.
  assert.equal(turnMetrics(finished({ kind: 'done' }, { model: 'secret-model' }), { endedAt: ENDED, model: 'secret' }, { freeText: (text) => text.replace('secret', '[redacted]') }).model_version, '[redacted]-model');
});

test('recordImplementerResult: written once at 0600 under the attempt, never over another; a reference of the exact bytes; an invalid record or a missing directory is refused', async () => {
  const dir = await freshDir('immutable');
  const record = turnResult(finished({ kind: 'done' }), { iteration: 1, kind: 'implementation', endedAt: ENDED, model: undefined }, plain);
  const ref = await recordImplementerResult(dir, record);
  assert.equal(ref.path, `implementer.result-${ATTEMPT}.json`);
  const bytes = await readFile(join(dir, ref.path));
  const { createHash } = await import('node:crypto');
  assert.equal(ref.sha256, createHash('sha256').update(bytes).digest('hex'));
  assert.equal((await stat(join(dir, ref.path))).mode & 0o777, 0o600);
  await assert.rejects(recordImplementerResult(dir, { ...record, iteration: 2 }), { code: 'EEXIST' });
  assert.deepEqual(JSON.parse(await readFile(join(dir, ref.path), 'utf8')), record);
  await assert.rejects(recordImplementerResult(dir, { ...record, attempt: attemptId(ENDED), iteration: 0 }), /not a valid Implementer record/);
  await assert.rejects(recordImplementerResult(join(dir, 'missing'), { ...record, attempt: attemptId(ENDED) }), { code: 'ENOENT' });
  // A linked job directory is not one of its own.
  await symlink(dir, join(temp, 'implementer-results', 'linked-dir')).catch(() => undefined);
  await assert.rejects(recordImplementerResult(join(temp, 'implementer-results', 'linked-dir'), { ...record, attempt: attemptId(ENDED) }), /not a directory of its own/);
});

test('readImplementerResult: only the exact name, digest and attempt, a regular unlinked file, in a directory of its own', async () => {
  const dir = await freshDir('exact');
  const record = turnResult(finished({ kind: 'done' }), { iteration: 1, kind: 'implementation', endedAt: ENDED, model: undefined }, plain);
  const ref = await recordImplementerResult(dir, record);
  assert.deepEqual(await readImplementerResult(dir, ref), record);
  const other = attemptId(ENDED, 'ffffffff');
  for (const bad of [
    { ...ref, sha256: '0'.repeat(64) }, { ...ref, sha256: ref.sha256.toUpperCase() }, { ...ref, path: `./${ref.path}` }, { ...ref, path: `sub/${ref.path}` },
    { ...ref, path: ref.path.replace('.json', '.JSON') }, { ...ref, path: 'implementer.json' }, { ...ref, path: `implementer.result-${other}.json` },
  ]) {
    assert.equal(await readImplementerResult(dir, bad), undefined, JSON.stringify(bad));
  }
  // The same bytes under another attempt's name: the attempt does not match.
  await writeFile(join(dir, `implementer.result-${other}.json`), await readFile(join(dir, ref.path)));
  assert.equal(await readImplementerResult(dir, { path: `implementer.result-${other}.json`, sha256: ref.sha256 }), undefined);
  // A link and a directory under a record's name.
  const linked = attemptId(ENDED, 'eeeeeeee');
  await symlink(join(dir, ref.path), join(dir, `implementer.result-${linked}.json`));
  assert.equal(await readImplementerResult(dir, { path: `implementer.result-${linked}.json`, sha256: ref.sha256 }), undefined);
  const folder = attemptId(ENDED, 'dddddddd');
  await mkdir(join(dir, `implementer.result-${folder}.json`));
  assert.equal(await readImplementerResult(dir, { path: `implementer.result-${folder}.json`, sha256: ref.sha256 }), undefined);
  assert.equal(await readImplementerResult(join(dir, 'missing'), ref), undefined);
});

test('parseImplementerResult: malformed payloads are refused (keys, extension, table, timestamps, source syntax, metrics)', () => {
  const turn = turnResult(finished({ kind: 'failed', code: 'turn_failed', message: 'x' }), { iteration: 1, kind: 'rebase', endedAt: ENDED, model: 'opus', limit: { resets_at: ENDED } }, plain);
  const source = { path: `implementer.result-${ATTEMPT}.json`, sha256: 'a'.repeat(64) };
  const question = questionResult(attemptId(ENDED), 2, ENDED, source);
  assert.deepEqual(parseImplementerResult(JSON.parse(JSON.stringify(turn))), turn);
  assert.deepEqual(parseImplementerResult(JSON.parse(JSON.stringify(question))), question);
  const ext = (record: ImplementerResult, change: Record<string, unknown>): unknown => ({ ...record, implementer: { ...record.implementer, ...change } });
  const without = (value: Record<string, unknown>, key: string): unknown => Object.fromEntries(Object.entries(value).filter(([name]) => name !== key));
  const bad: Array<[string, unknown]> = [
    ['extra key', { ...turn, extra: 1 }],
    ['exclusions', { ...turn, exclusions: [] }],
    ['no implementer', without(turn as unknown as Record<string, unknown>, 'implementer')],
    ['no reason', without(turn as unknown as Record<string, unknown>, 'reason')],
    ['extra extension key', ext(turn, { more: 1 })],
    ['another step', { ...turn, step: 'tests' }],
    ['null iteration', { ...turn, iteration: null }],
    ['a reason', { ...turn, reason: 'why' }],
    ['a finding', { ...turn, findings: [{ severity: 'nit', path: null, line: null, text: 't', source: 'claude' }] }],
    ['codex metrics', { ...turn, metrics: { ...turn.metrics, codex: turn.metrics } }],
    ['negative seconds', { ...turn, metrics: { ...turn.metrics, seconds: -1 } }],
    ['negative cost', { ...turn, metrics: { ...turn.metrics, cost_usd: -0.5 } }],
    ['an effort', { ...turn, metrics: { ...turn.metrics, effort: 'high' } }],
    ['model_version equal to model', { ...turn, metrics: { ...turn.metrics, model: 'opus', model_version: 'opus' } }],
    ['model_version not a string', { ...turn, metrics: { ...turn.metrics, model_version: 7 } }],
    ['tokens with an extra key', { ...turn, metrics: { ...turn.metrics, tokens: { input: 1, cached_input: 0, output: 1, reasoning: 2 } } }],
    ['tokens missing a key', { ...turn, metrics: { ...turn.metrics, tokens: { input: 1, output: 1 } } }],
    ['another role', { ...turn, metrics: { ...turn.metrics, role: 'joint' } }],
    ['a row not in the table', { ...turn, status: 'pass' }],
    ['unknown kind', ext(turn, { kind: 'review' })],
    ['a turn of kind question', ext(turn, { kind: 'question' })],
    ['no provider limit on a usage limit', ext(turn, { provider_limit: null })],
    ['a codex provider limit', ext(turn, { provider_limit: { provider: 'codex', resets_at: ENDED } })],
    ['a local reset', ext(turn, { provider_limit: { provider: 'claude', resets_at: '2026-12-12T12:00:00+02:00' } })],
    ['a provider limit on another outcome', { ...turn, status: 'fail', implementer: { ...turn.implementer, outcome: 'execution_error', disposition: 'stopped' } }],
    ['a turn with stopped_at', ext(turn, { stopped_at: ENDED })],
    ['a turn with a source', ext(turn, { source_result: source })],
    ['a question without stopped_at', ext(question, { stopped_at: null })],
    ['a question stopped_at not UTC', ext(question, { stopped_at: '2026-12-12T10:00:30Z' })],
    ['a question attempt of another time', { ...question, attempt: ATTEMPT }],
    ['a question with metrics', { ...question, metrics: { ...question.metrics, seconds: 1 } }],
    ['a source with a folder', ext(question, { source_result: { ...source, path: `x/${source.path}` } })],
    ['a source with an upper-case digest', ext(question, { source_result: { ...source, sha256: 'A'.repeat(64) } })],
    ['a source with an extra key', ext(question, { source_result: { ...source, more: 1 } })],
    ['a question of a turn kind', ext(question, { kind: 'implementation' })],
  ];
  for (const [name, value] of bad) {
    assert.equal(parseImplementerResult(JSON.parse(JSON.stringify(value))), undefined, name);
  }
  // Measured metrics as metricsOf makes them read back.
  const measured = { ...turn, metrics: { ...turn.metrics, seconds: 0, cost_usd: 0.25, tokens: { input: 3, cached_input: 1, output: 2 }, model: null, model_version: 'claude-x' } };
  assert.deepEqual(parseImplementerResult(JSON.parse(JSON.stringify(measured))), measured);
});

// A session on the fake Claude Code recording its turn hooks; HOME holds the fake's turns.
async function drive(name: string, turns: unknown[], run: (session: ImplementerSession, idle: () => Promise<IdleOutcome>, log: { started: StartedTurn[]; finished: FinishedTurn[] }) => Promise<void>, options: Partial<SessionOptions> = {}, settle?: (turn: FinishedTurn) => Promise<SettledTurn | undefined>, onMessage?: SessionHooks['message']): Promise<void> {
  const home = await freshDir(name);
  await writeFile(join(home, 'fake-claude.json'), JSON.stringify({ turns }));
  const saved = process.env.HOME;
  process.env.HOME = home;
  const log = { started: [] as StartedTurn[], finished: [] as FinishedTurn[] };
  let waiting: ((outcome: IdleOutcome) => void) | undefined;
  const outcomes: IdleOutcome[] = [];
  const session = new ImplementerSession({ cwd: home, maxTurns: 5, claudePath: FAKE, ...options }, {
    message: onMessage ?? (async () => undefined),
    prompt: async () => undefined,
    turnLimit: async () => ({ prompt: 'go on' }),
    turnStarted: async (turn) => void log.started.push(turn),
    turnFinished: async (turn) => {
      log.finished.push(turn);
      return settle === undefined ? { ref: { path: `implementer.result-${turn.attempt}.json`, sha256: 'a'.repeat(64) } } : settle(turn);
    },
    idle: async (outcome) => {
      outcomes.push(outcome);
      waiting?.(outcome);
    },
  });
  const idle = (): Promise<IdleOutcome> => new Promise((done) => {
    const ready = outcomes.shift();
    if (ready !== undefined) {
      done(ready);
    } else {
      waiting = (outcome) => {
        outcomes.shift();
        waiting = undefined;
        done(outcome);
      };
    }
  });
  try {
    await run(session, idle, log);
  } finally {
    await session.close();
    process.env.HOME = saved;
  }
}

test('session: one attempt per turn taken, a continuation is its own attempt, fresh USD from 0 with same-session deltas, the last settlement on the idle outcome', async () => {
  await drive('fresh', [{ maxTurns: true, costTotal: 0.01 }, { costTotal: 0.03, text: 'after the continuation' }, { costTotal: 0.035, text: 'second prompt' }], async (session, idle, log) => {
    session.send('first', []);
    const outcome = await idle();
    assert.equal(outcome.ok, true);
    assert.deepEqual(log.finished.map((turn) => [turn.end, turn.continued, turn.costUsd, turn.model]), [[{ kind: 'turn_limit', continued: true }, 0, 0.01, 'fake-model'], [{ kind: 'done' }, 1, 0.02, 'fake-model']]);
    assert.deepEqual(log.started.map((turn) => turn.attempt), log.finished.map((turn) => turn.attempt));
    assert.equal(new Set(log.started.map((turn) => turn.attempt)).size, 2);
    assert.ok(log.started.every((turn) => turn.attempt.startsWith(turn.startedAt.replace(/[-:.]/g, ''))));
    assert.deepEqual(outcome.settled, { ref: { path: `implementer.result-${log.finished[1]!.attempt}.json`, sha256: 'a'.repeat(64) } });
    session.send('second', []);
    await idle();
    assert.equal(log.finished[2]!.costUsd, 0.005);
  }, { turnLimitContinues: 1 });
});

test('session: a resumed session in a new driver has no USD baseline for its first turn, then deltas', async () => {
  await drive('resumed', [{ costTotal: 0.5 }, { costTotal: 0.75 }], async (session, idle, log) => {
    session.send('one', []);
    await idle();
    session.send('two', []);
    await idle();
    assert.deepEqual(log.finished.map((turn) => turn.costUsd), [null, 0.25]);
  }, { sessionId: 'earlier-session' });
});

test('session: a zero total without known tokens is unknown: its USD and the next turn\'s baseline stay null', async () => {
  await drive('zero-total', [{ costTotal: 0 }, { costTotal: 0.1 }, { costTotal: 0.15 }], async (session, idle, log) => {
    for (const prompt of ['one', 'two', 'three']) {
      session.send(prompt, []);
      await idle();
    }
    assert.deepEqual(log.finished.map((turn) => turn.costUsd), [null, null, 0.05]);
  });
});

test('session: a message hook that fails on the result settles the turn failed with that result, its usage and the init model', async () => {
  await drive('hook-fails', [{ costTotal: 0.3 }], async (session, idle, log) => {
    session.send('one', []);
    const outcome = await idle();
    assert.deepEqual(outcome.ok ? 'ok' : [outcome.code, outcome.message], ['session_failed', 'the hook failed on the result']);
    assert.deepEqual(log.finished.map((turn) => [turn.end.kind, turn.result?.subtype, turn.costUsd, turn.model]), [['failed', 'success', 0.3, 'fake-model']]);
  }, {}, undefined, async (message) => {
    if (message.type === 'result') {
      throw new Error('the hook failed on the result');
    }
  });
});

// A synthetic Claude login token, as scrubCredentials removes it.
const OAT = `sk-ant-oat01-${'Zq9x'.repeat(10)}`;
const LEAD = 'The turn ended with error_during_execution: ';

test('session: each error of error_during_execution is a diagnostic line of its own, scrubbed, before the errors are joined and given the lead-in; no status', async () => {
  const errors = ['OAuth token has expired: the first error', 'the second error\nwith a second line', `a third with ${OAT}`];
  await drive('diagnostics-errors', [{ subtype: 'error_during_execution', errors }], async (session, idle, log) => {
    session.send('one', []);
    const outcome = await idle();
    const lines = ['OAuth token has expired: the first error', 'the second error\nwith a second line', 'a third with [redacted]'];
    const message = `${LEAD}${lines.join('; ')}`;
    assert.deepEqual(log.finished[0]!.end, { kind: 'failed', code: 'turn_failed', message, diagnostics: lines });
    assert.ok(!outcome.ok);
    assert.deepEqual([outcome.code, outcome.message, outcome.diagnostics, 'status' in outcome], ['turn_failed', message, lines, false]);
  });
});

test('session: a thrown SDK error reaches failureOf with its message as the diagnostic and its structured status; one without a status gives none', async () => {
  const text = `Failed to authenticate. API Error: 401 OAuth token has expired. Token ${OAT}`;
  const scrubbed = 'Failed to authenticate. API Error: 401 OAuth token has expired. Token [redacted]';
  for (const [name, status] of [['diagnostics-thrown-401', 401], ['diagnostics-thrown-plain', undefined]] as const) {
    await drive(name, [{}], async (session, idle, log) => {
      session.send('one', []);
      const outcome = await idle();
      assert.ok(!outcome.ok);
      const expected = { code: 'session_failed', message: scrubbed, diagnostics: [scrubbed], ...(status === undefined ? {} : { status }) };
      assert.deepEqual({ code: outcome.code, message: outcome.message, diagnostics: outcome.diagnostics, ...('status' in outcome ? { status: outcome.status } : {}) }, expected);
      assert.deepEqual(log.finished[0]!.end, { kind: 'failed', ...expected });
    }, {}, undefined, async (message) => {
      if (message.type === 'result') {
        throw Object.assign(new Error(text), status === undefined ? {} : { status });
      }
    });
  }
});

test('session: a failure is scrubbed before it is cut to 1000 characters: a token across the cut never shows, in a thrown error or a failed result', async () => {
  // Thrown: the token starts 10 characters before the cut (after a space: the sk- pattern starts at a word boundary).
  const filler = `${'x'.repeat(989)} `;
  const thrown = `${filler}${OAT} tail`;
  await drive('diagnostics-cut-thrown', [{}], async (session, idle, log) => {
    session.send('one', []);
    const outcome = await idle();
    assert.ok(!outcome.ok);
    assert.equal(outcome.message, `${filler}[redacted]`);
    assert.deepEqual(outcome.diagnostics, [`${filler}[redacted] tail`]);
    const end = log.finished[0]!.end;
    assert.ok(end.kind === 'failed' && end.message === outcome.message);
  }, {}, undefined, async (message) => {
    if (message.type === 'result') {
      throw new Error(thrown);
    }
  });
  // A failed result: the token starts 5 characters before the cut of the lead-in and its error.
  const before = `${'y'.repeat(1000 - LEAD.length - 6)} `;
  const error = `${before}${OAT}`;
  await drive('diagnostics-cut-result', [{ subtype: 'error_during_execution', errors: [error] }], async (session, idle) => {
    session.send('one', []);
    const outcome = await idle();
    assert.ok(!outcome.ok);
    assert.equal(outcome.message, `${LEAD}${before}[reda`);
    assert.deepEqual(outcome.diagnostics, [`${before}[redacted]`]);
  });
  for (const text of [thrown, error]) {
    assert.ok(text.includes('sk-ant'), 'the fixture holds the token');
  }
});

test('session: a failed result (a usage limit message) settles failed with its result measured; the turn limit stops; a startup error has no result', async () => {
  await drive('failed', [{ subtype: 'error_during_execution', errors: ["You've hit your 5-hour limit · resets 3am (Europe/Sofia)"], costTotal: 0.2 }, { maxTurns: true }], async (session, idle, log) => {
    session.send('one', []);
    const outcome = await idle();
    assert.equal(outcome.ok, false);
    const [turn] = log.finished;
    // Its diagnostics: each error as Claude Code wrote it, without the lead-in; no HTTP status.
    assert.deepEqual(turn!.end, { kind: 'failed', code: 'turn_failed', message: !outcome.ok ? outcome.message : '', diagnostics: ["You've hit your 5-hour limit · resets 3am (Europe/Sofia)"] });
    assert.equal(turn!.costUsd, 0.2);
    assert.equal(turn!.result?.subtype, 'error_during_execution');
    // The turn limit with no continuation left stops, its error result kept.
    session.send('two', []);
    await idle();
    assert.deepEqual(log.finished[1]!.end, { kind: 'turn_limit', continued: false });
    assert.equal(log.finished[1]!.result?.subtype, 'error_max_turns');
  }, { turnLimitContinues: 0 });
  await drive('startup', [{}], async (session, idle, log) => {
    session.send('one', []);
    const outcome = await idle();
    assert.equal(outcome.ok, false);
    assert.equal(log.finished.length, 1);
    assert.equal(log.finished[0]!.end.kind, 'failed');
    assert.deepEqual([log.finished[0]!.result, log.finished[0]!.model, log.finished[0]!.costUsd], [undefined, undefined, null]);
  }, { claudePath: join(temp, 'no-such-claude') });
});

test('session: close after the result settles the turn interrupted with its result and usage, and close waits for it; dropped prompts have no attempt', async () => {
  await drive('post-result', [{ holdOpen: true, costTotal: 0.4 }, { text: 'never' }], async (session, _idle, log) => {
    session.send('held', []);
    session.send('dropped', []);
    const home = process.env.HOME!;
    const deadline = Date.now() + 20_000;
    while (!(await stat(join(home, 'fake-claude.held')).then(() => true, () => false))) {
      assert.ok(Date.now() < deadline, 'the fake never held its stream open');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await session.close();
    assert.equal(log.started.length, 1);
    assert.deepEqual(log.finished.map((turn) => [turn.end, turn.costUsd, turn.result?.subtype]), [[{ kind: 'interrupted' }, 0.4, 'success']]);
  }, { streamGraceMs: 60_000 });
});

test('session: a stall resent and a second stall stopped are two attempts; a failing turnFinished settles nothing and the session still idles', async () => {
  const probe = async (): Promise<'none'> => 'none';
  await drive('stalls', [{ hangTool: {} }, { hangTool: {} }], async (session, idle, log) => {
    session.send('go', []);
    const outcome = await idle();
    assert.equal(!outcome.ok && outcome.code, 'tool_stalled');
    assert.deepEqual(log.finished.map((turn) => turn.end), [{ kind: 'stall', resent: true }, { kind: 'stall', resent: false }]);
    assert.equal(outcome.settled, undefined);
  }, { toolStall: { afterMs: 150, checkMs: 40, probe } }, async () => {
    throw new Error('the record failed');
  });
});

test('settledLimit and turnKind: a working job\'s failure with a usage limit, parsed or by the fallback, at one time; the kinds of a turn', async () => {
  const at = '2026-12-12T10:00:00.000Z';
  const job = { state: 'working', target_commit: null, mr_conflict_turn: false } as unknown as Job;
  const failed = (message: string, code = 'turn_failed'): FinishedTurn => finished({ kind: 'failed', code, message });
  assert.deepEqual(settledLimit(failed("You've hit your limit · try again in 2 hours"), job, at), { at, provider: 'claude', resets_at: '2026-12-12T12:00:00.000Z' });
  assert.deepEqual(settledLimit(failed("You've hit your limit", 'session_failed'), job, at), { at, provider: 'claude', resets_at: new Date(Date.parse(at) + LIMIT_RETRY_MS).toISOString() });
  assert.deepEqual(resolveParkLimit({ provider: 'claude', resets_at: null }, at), { provider: 'claude', resets_at: '2026-12-12T10:30:00.000Z' });
  assert.equal(settledLimit(failed("You've hit your limit", 'sandbox_unavailable'), job, at), undefined);
  assert.equal(settledLimit(failed("You've hit your limit"), { ...job, state: 'preparing_mr' }, at), undefined);
  assert.equal(settledLimit(failed("You've hit your limit"), undefined, at), undefined);
  assert.equal(settledLimit(failed('plain failure'), job, at), undefined);
  assert.equal(settledLimit(finished({ kind: 'done' }), job, at), undefined);
  const cwd = await freshDir('kinds');
  assert.equal(await turnKind(job, cwd), 'implementation');
  assert.equal(await turnKind({ ...job, state: 'preparing_mr' } as Job, cwd), 'mr_text');
  assert.equal(await turnKind({ ...job, state: 'preparing_mr', mr_conflict_turn: true } as Job, cwd), 'rebase');
  assert.equal(await turnKind({ ...job, mr_conflict_turn: true } as Job, cwd), 'rebase');
});

test('settledLimit in MR preparation: a classic job\'s MR text or conflict turn and a workflow claim\'s MR text turn (a canary\'s too) take the usage limit, parsed or by the fallback; a workflow claim\'s conflict turn, a superseded claim, another kind or code, and an expired login do not', () => {
  const at = '2026-12-12T10:00:00.000Z';
  const classic = { workspace: 'software-factory', state: 'preparing_mr', target_commit: 'a'.repeat(40), mr_conflict_turn: false } as unknown as Job;
  const failed = (message: string, code = 'turn_failed', extra: { diagnostics?: string[]; status?: number } = {}): FinishedTurn => finished({ kind: 'failed', code, message, ...extra });
  const parsed = { at, provider: 'claude', resets_at: '2026-12-12T12:00:00.000Z' };
  const fallback = { at, provider: 'claude', resets_at: new Date(Date.parse(at) + LIMIT_RETRY_MS).toISOString() };
  // The MR text turn and a conflict turn, each with session_failed or turn_failed; an absent engine is classic.
  assert.deepEqual(settledLimit(failed("You've hit your limit · try again in 2 hours"), classic, at, 'mr_text'), parsed);
  assert.deepEqual(settledLimit(failed("You've hit your limit", 'session_failed'), classic, at, 'rebase'), fallback);
  assert.deepEqual(settledLimit(failed("You've hit your limit"), { ...classic, engine: 'classic' }, at, 'mr_text'), fallback);
  // Not without the recorded kind, not for an implementation turn, not for another code or a failure without the limit.
  assert.equal(settledLimit(failed("You've hit your limit"), classic, at), undefined);
  assert.equal(settledLimit(failed("You've hit your limit"), classic, at, 'implementation'), undefined);
  assert.equal(settledLimit(failed("You've hit your limit", 'mr_failed'), classic, at, 'mr_text'), undefined);
  assert.equal(settledLimit(failed('plain failure'), classic, at, 'mr_text'), undefined);
  // A workflow claim, a canary too, takes it for its MR text turn and never for a conflict turn.
  for (const workflow of [{ engine: 'workflow' }, { engine: 'workflow', canary_revision: 0 }]) {
    const job = { ...classic, ...workflow } as Job;
    assert.deepEqual(settledLimit(failed("You've hit your limit · try again in 2 hours"), job, at, 'mr_text'), parsed, JSON.stringify(workflow));
    assert.deepEqual(settledLimit(failed("You've hit your limit", 'session_failed'), job, at, 'mr_text'), fallback, JSON.stringify(workflow));
    assert.equal(settledLimit(failed("You've hit your limit"), job, at, 'rebase'), undefined, JSON.stringify(workflow));
    assert.equal(settledLimit(failed("You've hit your limit"), job, at), undefined, JSON.stringify(workflow));
    assert.equal(settledLimit(failed("You've hit your limit", 'mr_failed'), job, at, 'mr_text'), undefined, JSON.stringify(workflow));
  }
  // A superseded claim (its run pinned to classic) keeps its stop at either turn.
  const superseded = { ...classic, engine: 'workflow', workflow_superseded: 'move' } as Job;
  assert.equal(settledLimit(failed("You've hit your limit"), superseded, at, 'mr_text'), undefined);
  assert.equal(settledLimit(failed("You've hit your limit"), superseded, at, 'rebase'), undefined);
  // An expired OAuth login of the factory's own workspace parks a working turn, never an MR turn.
  const expired = failed('Failed to authenticate. API Error: 401 OAuth token has expired.', 'session_failed', { diagnostics: ['Failed to authenticate. API Error: 401 OAuth token has expired.'], status: 401 });
  assert.equal(settledLimit(expired, { ...classic, engine: 'workflow' }, at, 'mr_text'), undefined);
  assert.equal(settledLimit(expired, { ...classic, state: 'working' }, at, 'implementation')?.kind, 'login');
  assert.equal(settledLimit(expired, classic, at, 'mr_text'), undefined);
  assert.equal(settledLimit(expired, classic, at, 'rebase'), undefined);
});

test('receipts: written at 0600, cleared only for its own job and attempt; recovery records interrupted once, a valid record wins, another job\'s receipt stays, an unreadable one is a gap', async () => {
  const dir = await freshDir('receipts');
  const receipt: ActiveReceipt = { created_at: '2026-12-01T00:00:00.000Z', started_at: STARTED, iteration: 3, attempt: ATTEMPT, kind: 'mr_text' };
  await writeReceipt(dir, receipt);
  assert.equal((await stat(join(dir, ACTIVE_RECEIPT))).mode & 0o777, 0o600);
  assert.deepEqual(await readReceipt(dir), receipt);
  await clearReceipt(dir, 'another job', ATTEMPT);
  await clearReceipt(dir, receipt.created_at, attemptId(ENDED));
  assert.deepEqual(await readReceipt(dir), receipt);
  const site = { workspace: 'app', ticket: 'R-1' };
  const lines: string[] = [];
  const log = (line: string): void => void lines.push(line);
  // Another job's receipt (job.json was reset meanwhile) stays as it is.
  assert.equal(await recoverInterrupted(dir, site, 'another job', log), 'none');
  assert.deepEqual(await readReceipt(dir), receipt);
  assert.equal(await recoverInterrupted(dir, site, receipt.created_at, log), 'recorded');
  assert.equal(await readReceipt(dir), undefined);
  const ref = { path: `implementer.result-${ATTEMPT}.json`, sha256: (await import('node:crypto')).createHash('sha256').update(await readFile(join(dir, `implementer.result-${ATTEMPT}.json`))).digest('hex') };
  assert.deepEqual(await readImplementerResult(dir, ref), interruptedResult(receipt));
  assert.equal((await readImplementerResult(dir, ref))!.implementer.kind, 'mr_text');
  // Repeated: nothing more.
  assert.equal(await recoverInterrupted(dir, site, receipt.created_at, log), 'none');
  // A receipt whose turn did settle (its record is there): the record wins, the receipt goes.
  await writeReceipt(dir, receipt);
  assert.equal(await recoverInterrupted(dir, site, receipt.created_at, log), 'kept');
  assert.equal(await readReceipt(dir), undefined);
  assert.deepEqual(lines, []);
  // An unreadable receipt and one whose record name holds something invalid are gaps, logged once each.
  await writeFile(join(dir, ACTIVE_RECEIPT), '{"created_at": 1}\n');
  assert.equal(await recoverInterrupted(dir, site, receipt.created_at, log), 'gap');
  const blocked = { ...receipt, attempt: attemptId(ENDED, 'cccccccc') };
  await writeFile(join(dir, `implementer.result-${blocked.attempt}.json`), 'not json');
  await writeReceipt(dir, blocked);
  assert.equal(await recoverInterrupted(dir, site, receipt.created_at, log), 'gap');
  assert.deepEqual(await readReceipt(dir), blocked);
  assert.deepEqual(lines, Array(2).fill("review results: app/R-1: implementer: an attempt's result could not be recorded; the classic outcome stands"));
  // A job directory that cannot be written: the receipt write throws, recovery logs.
  const locked = await freshDir('receipts-locked');
  await writeReceipt(locked, receipt);
  await chmod(locked, 0o500);
  try {
    if (process.getuid?.() !== 0) {
      await assert.rejects(writeReceipt(locked, receipt));
      assert.equal(await recoverInterrupted(locked, site, receipt.created_at, log), 'gap');
    }
  } finally {
    await chmod(locked, 0o700);
  }
});

const BINDINGS = { executors: { claude: { kind: 'agent', handler: 'claude' } }, actions: { think: { executor: 'claude', handler: 'think' } } };
function workflow(): EffectiveWorkflow {
  const template = { schema_version: 1, id: 'mini', facts: [], bindings: BINDINGS, limits: { iterations: null, cost_usd: null, codex_tokens: null }, flow: { id: 'root', kind: 'sequential', children: [{ id: 'implement', executor: 'claude', action: 'think' }, { id: 'review', executor: 'claude', action: 'think' }] }, transitions: [] };
  return buildWorkflow('mini', JSON.stringify(template)).workflow;
}
const context = (extra: Partial<WorkflowContext> = {}): WorkflowContext => ({ facts: {}, results: {}, now: 0, edgeCapSettings: {}, usage: { claude_usd: { total: 0, complete: true }, codex_tokens: { total: 0, complete: true } }, ...extra });

test('implementerWorkflowInput with the evaluator: advance, human stops, waits on parsed and fallback resets, the exact auto reset and the manual stop; no result for delivery, continuation, resend or interruption', () => {
  const flow = workflow();
  const position = (attempt: string) => ({ stepId: 'implement', attempt, iterations: 0, edgeUses: {} });
  const evaluate = (record: ImplementerResult, policy: 'auto' | 'manual', now: number) => {
    const input = implementerWorkflowInput(record, 'implement', policy);
    assert.ok(input.result !== undefined);
    return evaluateSequential(flow, position(record.attempt), input.result, context({ now, ...(input.providerLimit === undefined ? {} : { providerLimit: input.providerLimit }) }));
  };
  const turn = (end: TurnEnd, kind: 'implementation' | 'mr_text' | 'rebase' = 'implementation', limit?: { resets_at: string }): ImplementerResult =>
    turnResult(finished(end), { iteration: 1, kind, endedAt: ENDED, model: undefined, limit }, plain);
  assert.deepEqual(implementerWorkflowInput(turn({ kind: 'done' }), 'implement', 'auto'), { kind: 'implementation', disposition: 'completed', result: { stepId: 'implement', attempt: ATTEMPT, status: 'pass', findings: [] } });
  const advanced = evaluate(turn({ kind: 'done' }), 'auto', 0);
  assert.deepEqual([advanced.kind, advanced.kind === 'advance' && advanced.to], ['advance', 'review']);
  for (const stop of [turn({ kind: 'turn_limit', continued: false }), turn({ kind: 'stall', resent: false }), questionResult(attemptId(ENDED), 1, ENDED, null)]) {
    const decision = evaluate(stop, 'auto', 0);
    assert.deepEqual([decision.kind, decision.kind === 'needs_human' && decision.reason], ['needs_human', { code: 'result_needs_human' }]);
  }
  assert.equal(implementerWorkflowInput(questionResult(attemptId(ENDED), 1, ENDED, null), 'implement', 'auto').kind, 'question');
  // An execution error stops with no edge for it.
  const error = evaluate(turn({ kind: 'failed', code: 'turn_failed', message: 'x' }), 'auto', 0);
  assert.deepEqual([error.kind, error.kind === 'needs_human' && error.reason], ['needs_human', { code: 'unhandled_result' }]);
  // A parked turn: waits before its reset (parsed or fallback), then auto retries at the exact reset, manual stops.
  const at = '2026-12-12T10:00:00.000Z';
  const parsed = settledLimit(finished({ kind: 'failed', code: 'turn_failed', message: "You've hit your limit · try again in 1 hour" }), { state: 'working', target_commit: null } as Job, at)!;
  const fallback = settledLimit(finished({ kind: 'failed', code: 'turn_failed', message: "You've hit your limit" }), { state: 'working', target_commit: null } as Job, at)!;
  for (const limit of [parsed, fallback]) {
    const parked = turn({ kind: 'failed', code: 'turn_failed', message: 'x' }, 'implementation', limit);
    assert.deepEqual(implementerWorkflowInput(parked, 'implement', 'manual').providerLimit, { provider: 'claude', resets_at: limit.resets_at, policy: 'manual' });
    const reset = Date.parse(limit.resets_at);
    const waiting = evaluate(parked, 'auto', reset - 1);
    assert.deepEqual([waiting.kind, waiting.kind === 'wait' && waiting.providerLimit.resets_at, waiting.iterationDelta], ['wait', limit.resets_at, 0]);
    const retried = evaluate(parked, 'auto', reset);
    assert.deepEqual([retried.kind, retried.kind === 'retry' && retried.to, retried.kind === 'retry' && retried.rule, retried.iterationDelta, retried.incrementEdgeIndex], ['retry', 'implement', { kind: 'provider_reset' }, 0, undefined]);
    const manual = evaluate(parked, 'manual', reset);
    assert.deepEqual([manual.kind, manual.kind === 'needs_human' && manual.reason], ['needs_human', { code: 'manual_reset' }]);
  }
  assert.equal(fallback.resets_at, '2026-12-12T10:30:00.000Z');
  // No evaluator result: delivery turns, a continuation, a resend, an interruption.
  for (const record of [turn({ kind: 'done' }, 'mr_text'), turn({ kind: 'done' }, 'rebase'), turn({ kind: 'failed', code: 'turn_failed', message: 'x' }, 'rebase', parsed), turn({ kind: 'turn_limit', continued: true }), turn({ kind: 'stall', resent: true }), turn({ kind: 'interrupted' })]) {
    const input = implementerWorkflowInput(record, 'implement', 'auto');
    assert.deepEqual(Object.keys(input), ['kind', 'disposition'], JSON.stringify(record.implementer));
  }
  assert.deepEqual([evaluatorPolicy('wait'), evaluatorPolicy('resume-only'), evaluatorPolicy('resume-then-queue')], ['manual', 'auto', 'auto']);
});
