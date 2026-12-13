// The usage limit of a failure message (SF-072): the known Claude and Codex messages as fixtures,
// only the caller's source's pattern, only the first line, and the reset-time rules.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LOGIN_EXHAUSTED_CODE, LOGIN_EXHAUSTED_MESSAGE, loginRecovery, settledLimit } from '../src/execution/implementer-adapter.js';
import type { Job } from '../src/jobs.js';
import type { FinishedTurn, TurnEnd } from '../src/session.js';
import { LIMIT_RETRY_MS, LOGIN_RETRY_MS, loginExpired, resetTime, resolveParkLimit, usageLimit } from '../src/usage-limit.js';

// 2026-11-05 01:00 in Sofia (UTC+2 in November).
const NOW = new Date('2026-11-04T23:00:00.000Z');

test('the Claude messages are detected with their reset time in the named zone', () => {
  assert.deepEqual(usageLimit("You've hit your 5-hour limit · resets 3am (Europe/Sofia)", NOW, 'claude'), { provider: 'claude', resets_at: '2026-11-05T01:00:00.000Z' });
  assert.deepEqual(usageLimit("You've hit your weekly limit · resets Nov 7, 3am (Europe/Sofia)", NOW, 'claude'), { provider: 'claude', resets_at: '2026-11-07T01:00:00.000Z' });
  const plain = usageLimit("You've hit your limit · resets 3am", NOW, 'claude');
  assert.equal(plain?.provider, 'claude');
  assert.notEqual(plain?.resets_at, null);
});

test('the Codex messages are detected from the gate and reported as codex', () => {
  assert.deepEqual(usageLimit("Codex reported an error: You've hit your usage limit. Try again in 2 hours 13 minutes.", NOW, 'codex'), {
    provider: 'codex', resets_at: new Date(NOW.getTime() + (2 * 60 + 13) * 60_000).toISOString(),
  });
  assert.deepEqual(usageLimit('Codex exited with code 1: Rate limit reached for requests. Try again in 20s.', NOW, 'codex'), {
    provider: 'codex', resets_at: new Date(NOW.getTime() + 20_000).toISOString(),
  });
});

test('only the source of the caller applies', () => {
  assert.equal(usageLimit("You've hit your usage limit. Try again in 2 hours 13 minutes.", NOW, 'claude')?.provider, 'claude');
  assert.equal(usageLimit('Rate limit reached for requests. Try again in 20s.', NOW, 'claude'), undefined);
  assert.equal(usageLimit("You've hit your 5-hour limit · resets 3am (Europe/Sofia)", NOW, 'codex'), undefined);
});

test('a failure that is no usage limit is not detected', () => {
  assert.equal(usageLimit('The turn ended with error_during_execution: the process exited', NOW, 'claude'), undefined);
  assert.equal(usageLimit('Codex exited with code 1: unexpected argument', NOW, 'codex'), undefined);
  assert.equal(usageLimit('The Implementer ended the turn without a result.', NOW, 'claude'), undefined);
});

test('only the first line is read', () => {
  assert.equal(usageLimit("The review failed\nquoted: You've hit your 5-hour limit · resets 3am", NOW, 'claude'), undefined);
  assert.equal(usageLimit("You've hit your 5-hour limit · resets 3am (Europe/Sofia)\nmore", NOW, 'claude')?.resets_at, '2026-11-05T01:00:00.000Z');
});

test('a time already past today is the same time tomorrow', () => {
  // 05:00 in Sofia: 3am is past.
  const later = new Date('2026-11-05T03:00:00.000Z');
  assert.equal(resetTime('resets 3am (Europe/Sofia)', later), '2026-11-06T01:00:00.000Z');
  assert.equal(resetTime('resets 3:30pm (Europe/Sofia)', later), '2026-11-05T13:30:00.000Z');
  assert.equal(resetTime('resets 12am (UTC)', later), '2026-11-06T00:00:00.000Z');
});

test('a date already past is next year', () => {
  assert.equal(resetTime('resets Nov 1, 3am (Europe/Sofia)', NOW), '2027-11-01T01:00:00.000Z');
});

test('no zone or an unknown zone is the zone of this process', () => {
  const local = new Date(NOW);
  local.setHours(3, 0, 0, 0);
  if (local.getTime() <= NOW.getTime()) {
    local.setDate(local.getDate() + 1);
  }
  assert.equal(resetTime('resets 3am', NOW), local.toISOString());
  assert.equal(resetTime('resets 3am (Mars/Olympus)', NOW), local.toISOString());
});

test('nothing parseable is null', () => {
  assert.deepEqual(usageLimit("You've hit your limit", NOW, 'claude'), { provider: 'claude', resets_at: null });
  assert.equal(resetTime('resets soon', NOW), null);
  assert.equal(resetTime('resets 13pm', NOW), null);
  assert.equal(resetTime('try again in a while', NOW), null);
});

// SF-407: the expired Claude login, as SDK 0.3.316 reports it (fake-claude's loginExpired turn).
const LOGIN_TEXT = 'Failed to authenticate. API Error: 401 OAuth token has expired. Please obtain a new token or refresh your existing token.';
const LOGIN = { provider: 'claude', resets_at: null, kind: 'login' };

test('the fixture of an expired login is detected, with its structured status, without it, and as a bare 401 at the start', () => {
  assert.deepEqual(loginExpired(LOGIN_TEXT, 401), LOGIN);
  assert.deepEqual(loginExpired(LOGIN_TEXT), LOGIN);
  assert.deepEqual(loginExpired(LOGIN_TEXT, null), LOGIN);
  assert.deepEqual(loginExpired('401 OAuth token has expired.'), LOGIN);
  assert.deepEqual(loginExpired('API Error: 401 OAuth token has expired.'), LOGIN);
  // Only the structured status says 401: enough.
  assert.deepEqual(loginExpired('Failed to authenticate: OAuth token has expired.', 401), LOGIN);
});

test('an expired login needs status 401: a conflicting structured status vetoes it, and a missing or embedded one does not count', () => {
  assert.equal(loginExpired(LOGIN_TEXT, 403), undefined);
  assert.equal(loginExpired(LOGIN_TEXT, 500), undefined);
  assert.equal(loginExpired('Failed to authenticate: OAuth token has expired.'), undefined);
  assert.equal(loginExpired('Failed to authenticate: OAuth token has expired.', null), undefined);
  assert.equal(loginExpired('Error 401 OAuth token has expired.'), undefined);
  assert.equal(loginExpired('API Error: 4010 OAuth token has expired.'), undefined);
  assert.equal(loginExpired('code 1401: OAuth token has expired.'), undefined);
});

test('an expired login needs the exact phrase on the first diagnostic line', () => {
  assert.equal(loginExpired('Failed to authenticate. API Error: 401 Unauthorized.', 401), undefined);
  assert.equal(loginExpired('Failed to authenticate. API Error: 401 oauth token has expired.', 401), undefined);
  assert.equal(loginExpired(`The turn failed\n${LOGIN_TEXT}`, 401), undefined);
  assert.equal(loginExpired('', 401), undefined);
  assert.deepEqual(loginExpired(`${LOGIN_TEXT}\nmore`, 401), LOGIN);
});

test('an expired login is no usage limit, and a usage limit stays one', () => {
  assert.equal(usageLimit(LOGIN_TEXT, NOW, 'claude'), undefined);
  assert.equal(usageLimit(`The turn ended with success: ${LOGIN_TEXT}`, NOW, 'claude'), undefined);
  assert.equal(loginExpired("You've hit your 5-hour limit · resets 3am (Europe/Sofia)", 401), undefined);
  assert.deepEqual(usageLimit("You've hit your 5-hour limit · resets 3am (Europe/Sofia)", NOW, 'claude'), { provider: 'claude', resets_at: '2026-11-05T01:00:00.000Z' });
});

test('a login park resets two minutes after it, a usage limit without a reset thirty, a parsed reset stands', () => {
  const at = '2026-12-13T10:00:00.000Z';
  assert.equal(LOGIN_RETRY_MS, 2 * 60_000);
  assert.deepEqual(resolveParkLimit(loginExpired(LOGIN_TEXT, 401)!, at), { provider: 'claude', resets_at: '2026-12-13T10:02:00.000Z', kind: 'login' });
  assert.deepEqual(resolveParkLimit({ provider: 'claude', resets_at: null }, at), { provider: 'claude', resets_at: new Date(Date.parse(at) + LIMIT_RETRY_MS).toISOString() });
  assert.deepEqual(resolveParkLimit({ provider: 'codex', resets_at: '2026-12-13T11:00:00.000Z' }, at), { provider: 'codex', resets_at: '2026-12-13T11:00:00.000Z' });
});

// The settlement (settledLimit) and the locked idle (loginRecovery) of a failed turn of a working job.
const AT = '2026-12-13T10:00:00.000Z';
const WORKING = {
  workspace: 'software-factory', ticket: 'S-1', branch: 'S-1-x', base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null,
  state: 'working', worktree: '/wt', prepared_commit: null, iteration: 0, fixes: 0, gate_fixes: 0, gate_tokens: 0, session_id: 's', mr: null,
  target_commit: null, mr_attempts: 0, mr_conflict_turn: false, created_at: AT, updated_at: AT,
} as Job;
const FAILED: Extract<TurnEnd, { kind: 'failed' }> = { kind: 'failed', code: 'turn_failed', message: `The turn ended with success: ${LOGIN_TEXT}`, diagnostics: [LOGIN_TEXT], status: 401 };
const finished = (end: TurnEnd): FinishedTurn => ({ attempt: 'a', startedAt: AT, continued: 0, stalls: 0, end, result: undefined, model: undefined, costUsd: null });
const ago = (ms: number): string => new Date(Date.parse(AT) - ms).toISOString();

test('a login park counts the retries at or after the 30-minute cutoff and appends its time; three in the window spend the budget', () => {
  assert.deepEqual(loginRecovery(FAILED, WORKING, AT), { kind: 'park', limit: LOGIN, retries: [AT] });
  // Exactly at the cutoff still counts; a millisecond older drops out.
  const edge = { ...WORKING, login_retries: [ago(30 * 60_000 + 1), ago(30 * 60_000), ago(1000)] };
  assert.deepEqual(loginRecovery(FAILED, edge, AT), { kind: 'park', limit: LOGIN, retries: [ago(30 * 60_000), ago(1000), AT] });
  const spent = { ...WORKING, login_retries: [ago(30 * 60_000), ago(60_000), ago(1000)] };
  assert.deepEqual(loginRecovery(FAILED, spent, AT), { kind: 'exhausted' });
  assert.deepEqual([LOGIN_EXHAUSTED_CODE, LOGIN_EXHAUSTED_MESSAGE], ['session_failed', 'The Claude login expired and was not renewed: log in to Claude Code again, then Go on.']);
});

test('only a working job of the factory\'s workspace whose turn failed with session_failed or turn_failed and an expired login in its diagnostics may park on it', () => {
  assert.equal(loginRecovery(FAILED, { ...WORKING, workspace: 'app' }, AT), undefined);
  assert.equal(loginRecovery(FAILED, { ...WORKING, state: 'preparing_mr' }, AT), undefined);
  assert.equal(loginRecovery(FAILED, undefined, AT), undefined);
  assert.equal(loginRecovery({ ...FAILED, code: 'sandbox_unavailable' }, WORKING, AT), undefined);
  assert.deepEqual(loginRecovery({ ...FAILED, code: 'session_failed' }, WORKING, AT)?.kind, 'park');
  // The display message alone (its lead-in first) is not read; no diagnostics, no park.
  assert.equal(loginRecovery({ code: 'turn_failed', message: FAILED.message }, WORKING, AT), undefined);
  assert.equal(loginRecovery({ ...FAILED, status: 403 }, WORKING, AT), undefined);
});

test('the settlement gives a usage limit precedence, records a login park with the idle\'s reset, and none once the budget is spent', () => {
  // The settlement's reset is the one the idle's park resolves from the same time.
  const login = loginRecovery(FAILED, WORKING, AT);
  assert.ok(login?.kind === 'park');
  assert.deepEqual(settledLimit(finished(FAILED), WORKING, AT), { at: AT, ...resolveParkLimit(login.limit, AT) });
  assert.deepEqual(settledLimit(finished(FAILED), WORKING, AT), { at: AT, provider: 'claude', resets_at: '2026-12-13T10:02:00.000Z', kind: 'login' });
  // A usage limit in the message wins over the login in the diagnostics.
  const limited = { ...FAILED, message: "You've hit your limit · try again in 2 hours" };
  assert.deepEqual(settledLimit(finished(limited), WORKING, AT), { at: AT, provider: 'claude', resets_at: '2026-12-13T12:00:00.000Z' });
  assert.equal(settledLimit(finished(FAILED), { ...WORKING, login_retries: [ago(3000), ago(2000), ago(1000)] }, AT), undefined);
  assert.equal(settledLimit(finished(FAILED), { ...WORKING, workspace: 'app' }, AT), undefined);
  assert.equal(settledLimit(finished({ kind: 'done' }), WORKING, AT), undefined);
});
