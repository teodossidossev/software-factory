// The table of stops and the actions a job offers (SF-129, src/stops.ts): the codes resolve
// (aliases, the usage limit, other), the actions per state and per row with each precondition both
// ways, the availability reasons, the derived lists the Execution and the stats read, and a flow
// with the real sf serve: a settlement at a churn stop is recorded and the job stays needs_human.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GATE_OVERRIDE_CODES, LEDGER_ACCEPT_CODES, MR_RETRY_CODES } from '../src/execution.js';
import { type Job, JobStore, type ReviewRecord } from '../src/jobs.js';
import type { LedgerEntry } from '../src/ledger.js';
import { FactoryError } from '../src/errors.js';
import {
  ACTION_IDS, canonicalStop, checkNoPendingDecision, pendingDecisionMessage, codesWith, codesWithAction, fixCodes, GUARDED_RETRY_STOPS, type JobFacts, jobActions, NO_FACTS, settleCodes, settleEntries, settles,
  STOP_CODES, stopFields, STOPS, WORKFLOW_BUILTIN_STOP, WORKFLOW_COMMAND_SANDBOX_STOP,
} from '../src/stops.js';
import { call, newEnv, newRepo, putTask, reviewScript, runCli, script, serve, stop, waitFor } from './support/harness.js';

const NOW = new Date('2026-11-07T10:00:00.000Z');
const T0 = '2026-11-07T09:00:00.000Z';

function job(state: Job['state'], extra: Partial<Job> = {}): Job {
  return {
    workspace: 'app', ticket: 'T-1', branch: 'T-1-demo', base: 'main', continues: null, builds_on: null, builds_on_commit: null,base_commit: null, target_commit: null, worktree: '/wt/T-1', prepared_commit: null,
    mr_attempts: 0, mr_conflict_turn: false, fixes: 0, gate_fixes: 0, gate_tokens: 0, state, iteration: 2, session_id: 's1', mr: null,
    created_at: T0, updated_at: T0, ...extra,
  };
}
const stopped = (code: string, extra: Partial<Job> = {}, message = `The ${code} message.`): Job => job('needs_human', { error: { code, message }, ...extra });

const CLEAN: ReviewRecord = { reviewer: 'claude', verdict: 'clean', summary: 'Right.', items: [], accepted_sensitive: [], cost_usd: 0.1, started_at: T0, ended_at: T0 };
const FIX: ReviewRecord = { ...CLEAN, verdict: 'fix', items: [{ severity: 'major', path: 'a.ts', problem: 'Wrong.', expected: 'Right.' }] };
const GITHUB = { host: 'github', reason: null };

function entry(id: string, status: LedgerEntry['status']): LedgerEntry {
  return {
    id, iteration: 1, reviewer: 'claude', severity: 'major', path: 'a.ts', problem: 'P.', expected: 'E.', status, response: '', evidence: '', reopened: 0, asked: 1,
    caused_by: '', dispute: null, settled: null,
  };
}

// The shown actions as "id:label", the primary marked with "*", a dangerous one with "!".
const shown = (subject: Job, facts: Partial<JobFacts> = {}): string[] =>
  jobActions(subject, { ...NO_FACTS, mrHost: GITHUB, ...facts }, NOW).actions.map((a) => `${a.primary ? '*' : ''}${a.danger ? '!' : ''}${a.action}:${a.label}`);
const reason = (subject: Job, action: (typeof ACTION_IDS)[number], facts: Partial<JobFacts> = {}): string =>
  jobActions(subject, { ...NO_FACTS, mrHost: GITHUB, ...facts }, NOW).availability[action];

test('canonicalStop: every row is its own code, aliases resolve to their row, the usage-limit form of session_failed is usage_limit, any other code is other', () => {
  for (const code of STOP_CODES) {
    assert.equal(canonicalStop(code, 'Some message.', NOW), code);
  }
  for (const [alias, row] of [['mr_interrupted', 'mr_serve_restarted'], ['turn_failed', 'session_failed'], ['permission_mode_mismatch', 'session_failed'],
    ['mr_text_invalid', 'mr_text_missing'], ['mr_commit_failed', 'mr_failed'], ['mr_rebase_failed', 'mr_failed'], ['last_review_failed', 'mr_failed'], ['dashboard_screenshots_missing', 'mr_failed'],
    ['guard_terms_invalid', 'guard_hit'], ['guard_failed', 'guard_hit']] as const) {
    assert.equal(canonicalStop(alias, '', NOW), row, alias);
  }
  assert.equal(canonicalStop('session_failed', "You've hit your 5-hour limit · resets 3am (Europe/Sofia)", NOW), 'usage_limit');
  // Only the first line counts, and only session_failed (as usage-limit.ts reads it).
  assert.equal(canonicalStop('session_failed', "Crashed.\nYou've hit your limit", NOW), 'session_failed');
  assert.equal(canonicalStop('turn_failed', "You've hit your limit · resets 3am", NOW), 'session_failed');
  for (const code of ['start_failed', '', undefined, null]) {
    assert.equal(canonicalStop(code, 'x', NOW), 'other', String(code));
  }
  // A guarded workflow command's sandbox refusal is its own row; a workflow agent's and the
  // Implementer's classic refusal keep sandbox_unavailable (Go on, Abort: the agent's fallback).
  assert.equal(canonicalStop('sandbox_unavailable', WORKFLOW_COMMAND_SANDBOX_STOP, NOW), 'workflow_sandbox_unavailable');
  assert.equal(canonicalStop('sandbox_unavailable', 'The workflow agent sandbox could not start: bubblewrap (bwrap) is not installed.', NOW), 'sandbox_unavailable');
  assert.equal(canonicalStop('sandbox_unavailable', `${WORKFLOW_COMMAND_SANDBOX_STOP} More.`, NOW), 'sandbox_unavailable');
  assert.deepEqual(STOPS.sandbox_unavailable.actions.map((each) => each.id), ['goon', 'abort']);
  assert.equal(canonicalStop('builtin_unavailable', WORKFLOW_BUILTIN_STOP, NOW), 'builtin_unavailable');
  assert.deepEqual(stopFields(stopped('sandbox_unavailable', {}, WORKFLOW_COMMAND_SANDBOX_STOP), NOW), { stop_code: 'workflow_sandbox_unavailable', stop_kind: 'error', stop_group: null });
  assert.deepEqual(stopFields(stopped('mr_rebase_failed'), NOW), { stop_code: 'mr_failed', stop_kind: 'error', stop_group: null });
  assert.deepEqual(stopFields(stopped('review_churn'), NOW), { stop_code: 'review_churn', stop_kind: 'decision', stop_group: 'ledger' });
  // Only a needs_human job has a stop.
  assert.deepEqual(stopFields(job('failed', { error: { code: 'start_failed', message: 'Git failed.' } }), NOW), { stop_code: null, stop_kind: null, stop_group: null });
});

test('a pending workflow decision refuses a mutation with its list command: the job published at decision_requested, or any unfinished request (a staged hold at any state); nothing else is refused here', () => {
  const pending = { workspace: 'app', ticket: 'T-1', state: 'needs_human' as const, error: { code: 'decision_requested', message: 'Waiting for a decision: sf decision list app T-1' } };
  const refused = (error: unknown): boolean => error instanceof FactoryError && error.code === 'invalid_state' && error.message === 'A decision is pending: sf decision list app T-1';
  assert.throws(() => checkNoPendingDecision(pending, 0), refused);
  assert.equal(pendingDecisionMessage(pending), 'A decision is pending: sf decision list app T-1');
  // A staged hold whose stop was cut off: the job still working, or at another stop.
  assert.throws(() => checkNoPendingDecision({ ...pending, state: 'working', error: undefined }, 1), refused);
  assert.throws(() => checkNoPendingDecision({ ...pending, error: { code: 'iteration_limit', message: 'm' } }, 2), refused);
  for (const job of [{ ...pending, error: { code: 'iteration_limit', message: 'm' } }, { ...pending, state: 'aborted' as const }, { ...pending, error: undefined }]) {
    assert.doesNotThrow(() => checkNoPendingDecision(job, 0));
  }
  // Abort stays on the stop's row; Reset is not a row action and is not refused either.
  assert.deepEqual(STOPS.decision_requested.actions.map((action) => action.id), ['abort']);
  assert.equal(canonicalStop('decision_requested', 'm', new Date()), 'decision_requested');
});

test('jobActions per state: the shown list in order, the first non-dangerous one primary; none primary on a finished or handed-over job', () => {
  for (const state of ['starting', 'working', 'awaiting_review'] as const) {
    assert.deepEqual(shown(job(state)), ['*say:Send', 'pause:Pause', '!abort:Abort…'], state);
  }
  // preparing_mr: Pause on the workflow engine only.
  assert.deepEqual(shown(job('preparing_mr')), ['!abort:Abort…']);
  assert.deepEqual(shown(job('preparing_mr'), { engine: 'classic' }), ['!abort:Abort…']);
  assert.deepEqual(shown(job('preparing_mr'), { engine: 'workflow' }), ['*pause:Pause', '!abort:Abort…']);
  assert.deepEqual(shown(job('paused')), ['*resume:Resume', 'restart:Restart…', '!abort:Abort…']);
  assert.deepEqual(shown(job('waiting_limit')), ['*resume:Resume now', '!abort:Abort…']);
  // ready_for_human_review: the workspace's way to finish first (its hand-over setting).
  const ready = job('ready_for_human_review', { prepared_commit: 'a'.repeat(40) });
  const readyTail = ['approve:Approve without review…', 'mr-create:Create merge request', 'mr-status:Refresh MR status', 'say:Send', 'quickfix:Quick fix', 'merged-archive:Merged — archive', '!abort:Abort…'];
  for (const facts of [{}, { handsOver: false }]) {
    assert.deepEqual(shown(ready, facts), ['*review-mr:Review the MR and push', 'handover:Hand over to my checkout', ...readyTail], JSON.stringify(facts));
  }
  assert.deepEqual(shown(ready, { handsOver: true }), ['*handover:Hand over to my checkout', 'review-mr:Review the MR and push', ...readyTail]);
  // handed_over: its panel draws Ask for changes and Quick fix itself; Abort is listed for the header's Job menu.
  assert.deepEqual(shown(job('handed_over')), ['!abort:Abort…']);
  assert.deepEqual(shown(job('aborted')), ['restart:Restart…', 'archive:Archive']);
  assert.deepEqual(shown(job('failed')), ['restart:Restart…', 'archive:Archive']);
  // pushed: Create merge request without an open or merged one, Merge on an open one, Refresh always
  // (without a record it looks the branch up, SF-200).
  const mr = (state: 'open' | 'merged' | 'closed') => ({ host: 'github' as const, number: 3, url: 'https://github.com/acme/app/pull/3', state });
  // Merged — archive right before Archive.
  const tail = ['merged-archive:Merged — archive', 'archive:Archive'];
  assert.deepEqual(shown(job('pushed')), ['mr-create:Create merge request', 'mr-status:Refresh MR status', ...tail]);
  assert.deepEqual(shown(job('pushed', { mr: mr('open') })), ['mr-merge:Merge…', 'mr-status:Refresh MR status', ...tail]);
  assert.deepEqual(shown(job('pushed', { mr: mr('merged') })), ['mr-status:Refresh MR status', ...tail]);
  assert.deepEqual(shown(job('pushed', { mr: mr('closed') })), ['mr-create:Create merge request', 'mr-status:Refresh MR status', ...tail]);
});

test('a job at work on the workflow engine: working offers Send first and primary (SF-535), its goon off since the agent works; awaiting_review takes no message (SF-522), shows Pause first and no Send, and says what to do; every other state, a classic run and a run without the fact stay as they were', () => {
  const workflow = { engine: 'workflow' } as const;
  const reviews = 'the reviewers are at work; send the message when the reviews end.';
  for (const [state, actions, say, goon] of [
    ['working', ['*say:Send', 'pause:Pause', '!abort:Abort…'], '', 'the agent is already working.'],
    ['awaiting_review', ['*pause:Pause', '!abort:Abort…'], reviews, reviews],
  ] as const) {
    assert.deepEqual(shown(job(state), workflow), actions, state);
    assert.deepEqual([reason(job(state), 'say', workflow), reason(job(state), 'goon', workflow)], [say, goon], state);
    assert.deepEqual([reason(job(state), 'pause', workflow), reason(job(state), 'abort', workflow)], ['', ''], state);
    // The Merge request screen's saves share the message's states, not its new reasons.
    assert.deepEqual([reason(job(state), 'mr-save', workflow), reason(job(state), 'mr-reset', workflow)], ['', ''], state);
    for (const facts of [{}, { engine: 'classic' as const }]) {
      assert.deepEqual(shown(job(state), facts), ['*say:Send', 'pause:Pause', '!abort:Abort…'], `${state} ${JSON.stringify(facts)}`);
      assert.deepEqual([reason(job(state), 'say', facts), reason(job(state), 'goon', facts)], ['', ''], `${state} ${JSON.stringify(facts)}`);
    }
  }
  // Where the job waits for the user, a message has a route on either engine.
  for (const subject of [stopped('escalated'), job('ready_for_human_review'), job('handed_over')]) {
    assert.deepEqual([reason(subject, 'say', workflow), reason(subject, 'goon', workflow)], ['', ''], subject.state);
  }
  // starting keeps its actions and its reason; a paused turn's Resume takes the message.
  assert.deepEqual(shown(job('starting'), workflow), ['*say:Send', 'pause:Pause', '!abort:Abort…']);
  assert.equal(reason(job('starting'), 'say', workflow), 'messages need working, awaiting_review, needs_human, ready_for_human_review or handed_over; the job is starting.');
  const paused = job('paused', { paused: { from: 'working', step: 'turn', at: T0 } });
  assert.deepEqual([shown(paused, workflow)[0], reason(paused, 'resume', workflow), reason(paused, 'say', workflow)], ['*resume:Resume', '', 'the job is paused: Resume sends the message.']);
  // The engine changes these two states, preparing_mr's Pause and an unavailable check's Accept only.
  const at = (subject: Job, facts: Partial<JobFacts>) => jobActions(subject, { ...NO_FACTS, mrHost: GITHUB, ...facts }, NOW);
  for (const state of ['starting', 'needs_human', 'paused', 'waiting_limit', 'ready_for_human_review', 'handed_over', 'pushed', 'aborted', 'failed'] as const) {
    assert.deepEqual(at(job(state), workflow), at(job(state), {}), state);
  }
  for (const state of ['starting', 'working', 'awaiting_review', 'preparing_mr', 'needs_human', 'paused', 'waiting_limit', 'ready_for_human_review', 'handed_over', 'pushed', 'aborted', 'failed'] as const) {
    assert.deepEqual(at(job(state), { engine: 'classic' }), at(job(state), {}), state);
  }
});

test('hook_failed: an ungrouped error row of exactly Restart (primary) then Abort, on either engine; say, goon, retry and accept unavailable', () => {
  assert.equal(canonicalStop('hook_failed', 'A workflow hook failed.', NOW), 'hook_failed');
  assert.deepEqual([STOPS.hook_failed.kind, STOPS.hook_failed.group, STOPS.hook_failed.settle, STOPS.hook_failed.fix], ['error', null, null, false]);
  assert.deepEqual(STOPS.hook_failed.actions.map((each) => each.id), ['restart', 'abort']);
  const reviews: Array<ReviewRecord | undefined> = [CLEAN, FIX, undefined];
  for (const engine of ['classic', 'workflow'] as const) {
    for (const last of reviews) {
      const actions: string[] = shown(stopped('hook_failed', { engine }), { review: last, engine });
      assert.deepEqual(actions, ['*restart:Restart…', '!abort:Abort…'], engine);
    }
  }
  assert.equal(reason(stopped('hook_failed'), 'restart'), '');
  assert.notEqual(reason(stopped('hook_failed'), 'retry'), '');
  assert.notEqual(reason(stopped('hook_failed'), 'accept'), '');
});

test('a workflow that the engine cannot run: both codes are one ungrouped error row of exactly Restart (primary) then Abort, whatever the review and the engine, also after a conflict turn; Retry and Accept unavailable', () => {
  const reviews: Array<ReviewRecord | undefined> = [CLEAN, FIX, undefined];
  for (const code of ['workflow_route_unsupported', 'workflow_setting_unsupported']) {
    assert.equal(canonicalStop(code, 'The workflow selects the step fix.', NOW), 'workflow_route_unsupported', code);
    for (const engine of ['classic', 'workflow'] as const) {
      for (const last of reviews) {
        for (const extra of [{}, { mr_conflict_turn: true }, { claude_review: false }]) {
          const actions: string[] = shown(stopped(code, { engine, ...extra }), { review: last, engine });
          assert.deepEqual(actions, ['*restart:Restart…', '!abort:Abort…'], `${code} ${engine}`);
        }
      }
    }
    assert.deepEqual([reason(stopped(code), 'restart'), reason(stopped(code), 'abort')], ['', ''], code);
    assert.notEqual(reason(stopped(code), 'retry'), '', code);
    assert.notEqual(reason(stopped(code), 'accept'), '', code);
  }
  const { kind, group, settle, fix } = STOPS.workflow_route_unsupported;
  assert.deepEqual({ kind, group, settle, fix }, { kind: 'error', group: null, settle: null, fix: false });
});

test('jobActions per row: each stop shows its row\'s actions in order, each precondition both ways', () => {
  const clean = { review: CLEAN };
  const send = 'say:Send';
  const abort = '!abort:Abort…';
  const goOn = 'goon:Tell it to go on';
  // clean_review: Accept with a clean Claude review, the dropped items aside; without the Claude
  // review none is needed; at the Fix round limit whatever the last verdict.
  for (const code of ['review_churn', 'review_disputed', 'tests_failed', 'e2e_failed']) {
    assert.deepEqual(shown(stopped(code), clean), ['*accept:Accept and prepare MR', send, abort], code);
    assert.deepEqual(shown(stopped(code), { review: FIX }), [`*${send}`, abort], code);
    assert.deepEqual(shown(stopped(code)), [`*${send}`, abort], code);
    assert.deepEqual(shown(stopped(code), { review: { ...FIX, dropped: FIX.items } })[0], '*accept:Accept and prepare MR', code);
    assert.deepEqual(shown(stopped(code, { claude_review: false }))[0], '*accept:Accept and prepare MR', code);
  }
  // The gate's limit stops offer Tell it to go on right after Accept; without Accept it is the primary action.
  for (const code of ['gate_rounds', 'gate_budget']) {
    assert.deepEqual(shown(stopped(code), clean), ['*accept:Accept and prepare MR', goOn, send, abort], code);
    assert.deepEqual(shown(stopped(code), { review: FIX }), [`*${goOn}`, send, abort], code);
    assert.deepEqual(shown(stopped(code)), [`*${goOn}`, send, abort], code);
    assert.deepEqual(shown(stopped(code), { review: { ...FIX, dropped: FIX.items } })[0], '*accept:Accept and prepare MR', code);
    assert.deepEqual(shown(stopped(code, { claude_review: false })), ['*accept:Accept and prepare MR', goOn, send, abort], code);
  }
  assert.deepEqual(shown(stopped('gate_failed'), clean), ['*accept:Accept and prepare MR', goOn, abort]);
  assert.deepEqual(shown(stopped('gate_failed'), { review: { reviewer: 'claude', error: 'Overloaded.' } }), [`*${goOn}`, abort]);
  for (const review of [CLEAN, FIX, undefined]) {
    assert.deepEqual(shown(stopped('iteration_limit'), { review }), ['*accept:Accept and prepare MR', goOn, send, 'restart:Restart…', abort]);
  }
  assert.deepEqual(shown(stopped('simplify_offered')), ['*simplify:Simplify', 'accept:Skip', send, abort]);
  assert.deepEqual(shown(stopped('escalated')), [`*${send}`, abort]);
  // A waiting workflow decision is answered with sf decision resolve: its row is ungrouped, settles
  // nothing and offers Abort alone, whatever the review.
  for (const review of [CLEAN, FIX, undefined]) {
    assert.deepEqual(shown(stopped('decision_requested'), { review }), [abort]);
  }
  assert.deepEqual({ kind: STOPS.decision_requested.kind, group: STOPS.decision_requested.group, settle: STOPS.decision_requested.settle }, { kind: 'decision', group: null, settle: null });
  // retryable and not_retryable: Retry, never after a conflict turn.
  for (const code of ['tests_unavailable', 'e2e_unavailable']) {
    assert.deepEqual(shown(stopped(code), clean), ['*retry:Retry', 'accept:Accept and prepare MR', send, abort], code);
    assert.deepEqual(shown(stopped(code, { mr_conflict_turn: true })), [`*${send}`, abort], code);
  }
  assert.deepEqual(shown(stopped('fetch_failed')), ['*retry:Retry', abort]);
  assert.deepEqual(shown(stopped('fetch_failed', { mr_conflict_turn: true })), [`*${goOn}`, abort]);
  for (const code of ['mr_failed', 'mr_commit_failed', 'mr_rebase_failed', 'last_review_failed', 'dashboard_screenshots_missing', 'mr_serve_restarted', 'mr_interrupted', 'builds_on_not_ready']) {
    assert.deepEqual(shown(stopped(code)), ['*retry:Retry', goOn, abort], code);
    assert.deepEqual(shown(stopped(code, { mr_conflict_turn: true })), [`*${goOn}`, abort], code);
  }
  assert.deepEqual(shown(stopped('review_failed')), ['*review:Retry review', send, abort]);
  for (const code of ['serve_restarted', 'session_failed', 'turn_failed', 'permission_mode_mismatch']) {
    assert.deepEqual(shown(stopped(code)), [`*${goOn}`, 'restart:Restart…', abort], code);
  }
  assert.deepEqual(shown(stopped('session_failed', {}, "You've hit your limit · resets 3am")), [`*${goOn}`, abort]);
  for (const code of ['max_turns', 'sandbox_unavailable', 'publish_failed', 'worktree_remove_failed']) {
    assert.deepEqual(shown(stopped(code)), [`*${goOn}`, abort], code);
  }
  assert.deepEqual(shown(stopped('mr_conflict')), ['*say:Tell it how', abort]);
  // A pinned skill missing or corrupt: an ungrouped error that offers only Restart and Abort, whatever the review.
  for (const review of [CLEAN, FIX, undefined]) {
    assert.deepEqual(shown(stopped('skill_unavailable'), { review }), ['*restart:Restart…', abort]);
  }
  assert.deepEqual({ kind: STOPS.skill_unavailable.kind, group: STOPS.skill_unavailable.group, settle: STOPS.skill_unavailable.settle, fix: STOPS.skill_unavailable.fix }, { kind: 'error', group: null, settle: null, fix: false });
  for (const code of ['mr_text_missing', 'mr_text_invalid', 'mr_empty', 'odd_code']) {
    assert.deepEqual(shown(stopped(code)), [`*${send}`, abort], code);
  }
  // The guard's stops (SF-122): Retry, as sf retry takes them, never after a conflict turn.
  for (const code of ['guard_hit', 'guard_terms_invalid', 'guard_failed']) {
    assert.deepEqual(shown(stopped(code)), ['*retry:Retry', send, abort], code);
    assert.deepEqual(shown(stopped(code, { mr_conflict_turn: true })), [`*${send}`, abort], code);
  }
  assert.deepEqual(shown(stopped('mr_push_failed', { prepared_commit: 'a'.repeat(40) })), ['*approve:Push again', abort]);
  assert.deepEqual(shown(stopped('mr_push_protected')), [abort]);
  // review-mr is never part of a stop row.
  for (const code of STOP_CODES) {
    assert.ok(STOPS[code].actions.every((candidate) => (candidate.id as string) !== 'review-mr'), code);
  }
});

test('availability: every action has an entry, \'\' or its one-line reason, as the page\'s rules said them', () => {
  const all = jobActions(job('working'), { ...NO_FACTS, mrHost: GITHUB }, NOW).availability;
  assert.deepEqual(Object.keys(all).sort(), [...ACTION_IDS].sort());
  assert.deepEqual([reason(job('working'), 'say'), reason(job('working'), 'goon'), reason(job('working'), 'pause'), reason(job('working'), 'abort')], ['', '', '', '']);
  assert.equal(reason(job('working'), 'approve'), 'not available while the job is working.');
  assert.equal(reason(job('awaiting_review'), 'approve'), 'the reviewers have not reached Clean yet.');
  assert.equal(reason(job('preparing_mr'), 'approve'), 'the branch is being prepared.');
  assert.equal(reason(stopped('gate_rounds'), 'approve'), 'approve pushes a branch prepared at Clean; this job has none yet.');
  assert.equal(reason(job('preparing_mr'), 'pause'), 'the MR is being prepared (commit, rebase); it cannot be paused now.');
  assert.equal(reason(job('preparing_mr'), 'pause', { engine: 'classic' }), 'the MR is being prepared (commit, rebase); it cannot be paused now.');
  assert.equal(reason(job('preparing_mr'), 'pause', { engine: 'workflow' }), '');
  assert.equal(reason(job('paused'), 'pause'), 'only while the Implementer works or the reviewers review.');
  assert.equal(reason(job('working'), 'resume'), 'only for a paused job, or one waiting for limits.');
  assert.equal(reason(job('working'), 'restart'), 'only for a paused, waiting for limits, aborted, failed or needs_human job.');
  assert.equal(reason(job('pushed'), 'abort'), 'the job is already pushed.');
  assert.equal(reason(job('working'), 'archive'), 'only a finished job is archived.');
  assert.equal(reason(job('working'), 'review'), 'only after a failed review.');
  assert.equal(reason(stopped('fetch_failed', { mr_conflict_turn: true }), 'retry'), 'only after a transient MR preparation failure.');
  assert.equal(reason(stopped('guard_failed'), 'retry'), '');
  assert.equal(reason(stopped('odd_code'), 'retry'), 'only after a transient MR preparation failure.');
  assert.equal(reason(stopped('fetch_failed'), 'retry'), '');
  assert.equal(reason(stopped('gate_rounds'), 'simplify'), 'only when the simplification pass offers suggestions (simplify_offered).');
  assert.equal(reason(stopped('simplify_offered'), 'simplify'), '');
  assert.match(reason(stopped('gate_rounds'), 'accept'), /^only at the Fix round limit, or after the gate or the ledger stopped the job/);
  // Skip on simplify_offered is shown always; it is available with a clean review, as before.
  assert.equal(reason(stopped('simplify_offered'), 'accept', { review: CLEAN }), '');
  assert.notEqual(reason(stopped('simplify_offered'), 'accept', { review: FIX }), '');
  assert.equal(reason(job('working'), 'handover'), 'only when the job is ready_for_human_review; it is working.');
  assert.equal(reason(job('working'), 'takeback'), 'only when the job is handed_over; it is working.');
  // Merged — archive: a job ready for review, handed over or pushed only.
  for (const state of ['ready_for_human_review', 'handed_over', 'pushed'] as const) {
    assert.equal(reason(job(state), 'merged-archive'), '', state);
  }
  for (const state of ['starting', 'working', 'awaiting_review', 'preparing_mr', 'needs_human', 'paused', 'waiting_limit', 'aborted', 'failed'] as const) {
    assert.equal(reason(job(state), 'merged-archive'), `only for a job ready for review, handed over or pushed; it is ${state}.`, state);
  }
  // The automatic landing's fence of Archive and Merged — archive: free (absent or null) lets them
  // through; owned and unresolved give the ownership reason; another state keeps its own reason.
  const owned = 'the automatic landing owns this ticket; wait for it to finish.';
  const unresolved = 'a record of the automatic landing cannot be read, so whether it owns this ticket is not known.';
  for (const [subject, action] of [[job('pushed'), 'archive'], [job('aborted'), 'archive'], [job('failed'), 'archive'], [job('pushed'), 'merged-archive'], [job('handed_over'), 'merged-archive'], [job('ready_for_human_review'), 'merged-archive']] as const) {
    assert.equal(reason(subject, action, { landing: null }), '', `${subject.state} ${action} free`);
    assert.equal(reason(subject, action, { landing: 'owned' }), owned, `${subject.state} ${action} owned`);
    assert.equal(reason(subject, action, { landing: 'unresolved' }), unresolved, `${subject.state} ${action} unresolved`);
  }
  assert.equal(reason(job('working'), 'archive', { landing: 'owned' }), 'only a finished job is archived.');
  assert.equal(reason(job('working'), 'merged-archive', { landing: 'unresolved' }), 'only for a job ready for review, handed over or pushed; it is working.');
  // The fence touches nothing else: Abort of a handed-over job, Refresh MR status.
  assert.equal(reason(job('handed_over'), 'abort', { landing: 'owned' }), '');
  assert.equal(reason(job('pushed'), 'mr-status', { landing: 'unresolved' }), '');
  assert.equal(reason(job('paused', { paused: { from: 'working', step: 'turn', at: T0 } }), 'say'), 'the job is paused: Resume sends the message.');
  assert.equal(reason(job('waiting_limit', { paused: { from: 'awaiting_review', step: 'review', at: T0 } }), 'say'), 'the job waits for limits: Resume now, then send the message.');
  assert.equal(reason(job('pushed'), 'say'), 'messages need working, awaiting_review, needs_human, ready_for_human_review or handed_over; the job is pushed.');
  // The merge request actions: the host's reason, or why not for the job.
  const ready = job('ready_for_human_review', { prepared_commit: 'a'.repeat(40) });
  assert.equal(reason(ready, 'mr-create'), '');
  assert.equal(reason(ready, 'mr-create', { mrHost: { host: null, reason: 'the origin URL names no GitHub or GitLab repository' } }), 'the origin URL names no GitHub or GitLab repository.');
  assert.equal(reason(ready, 'mr-create', { mrHost: null }), 'the Git host is not known yet.');
  assert.equal(reason(job('working'), 'mr-create'), 'a merge request needs a pushed branch, or one ready to approve.');
  assert.equal(reason(job('pushed', { mr: { host: 'github', number: 3, url: 'u', state: 'merged' } }), 'mr-create'), 'the merge request #3 is merged.');
  assert.equal(reason(job('pushed'), 'mr-merge'), 'only an open merge request of a pushed job is merged.');
  // Refresh MR status without a record: on in exactly handed_over, ready_for_human_review and pushed
  // (a lookup by the branch, SF-200); a recorded one in any state.
  for (const state of ['handed_over', 'ready_for_human_review', 'pushed'] as const) {
    assert.equal(reason(job(state), 'mr-status'), '', state);
    assert.equal(reason(job(state), 'mr-status', { mrHost: null }), 'the Git host is not known yet.', state);
  }
  for (const state of ['starting', 'working', 'awaiting_review', 'preparing_mr', 'needs_human', 'paused', 'aborted', 'failed'] as const) {
    assert.equal(reason(job(state), 'mr-status'), 'no merge request yet.', state);
  }
  assert.equal(reason(job('aborted', { mr: { host: 'github', number: 3, url: 'u', state: 'open' } }), 'mr-status'), '');
  // settle: '' at a stop whose row is settled in, one entry at a time or in one batch, a reason everywhere else.
  for (const code of ['escalated', 'review_disputed', 'review_churn', 'gate_rounds', 'gate_budget', 'iteration_limit']) {
    assert.equal(reason(stopped(code), 'settle'), '', code);
  }
  for (const subject of [stopped('gate_failed'), stopped('tests_failed'), job('working'), job('ready_for_human_review')]) {
    assert.equal(reason(subject, 'settle'), 'only while a stop waits for you to settle findings (escalated, gate_rounds, gate_budget, review_churn, review_disputed, iteration_limit).');
  }
  // SF-313-2: a quick fix by the state alone; a ready job without the commit to measure from is
  // left to the action (quick_fix_unavailable).
  for (const subject of [ready, job('ready_for_human_review', { prepared_commit: null }), job('handed_over')]) {
    assert.equal(reason(subject, 'quickfix'), '', subject.state);
  }
  for (const state of ['working', 'pushed'] as const) {
    assert.equal(reason(job(state), 'quickfix'), `a quick fix needs a job ready for review or handed over; it is ${state}.`, state);
  }
});

test('the derived lists: settleCodes, codesWith and the Execution\'s constants are the table\'s, as the hand-kept lists were', () => {
  assert.deepEqual(settleCodes({ resumes: true }), ['escalated', 'review_disputed']);
  assert.deepEqual(settleCodes({ resumes: false }), ['review_churn']);
  // The batch Fix rows; a churn stop is settled one entry at a time and only recorded.
  assert.deepEqual(fixCodes(), ['escalated', 'gate_rounds', 'gate_budget', 'review_disputed', 'iteration_limit']);
  for (const code of STOP_CODES) {
    assert.equal(settles(stopped(code), NOW, true), fixCodes().includes(code), code);
    assert.equal(settles(stopped(code), NOW, false), STOPS[code].settle !== null, code);
  }
  assert.equal(settles(job('working'), NOW, true), false);
  assert.deepEqual(GATE_OVERRIDE_CODES, ['gate_rounds', 'gate_budget', 'gate_failed']);
  assert.deepEqual(LEDGER_ACCEPT_CODES, ['review_churn', 'review_disputed']);
  assert.deepEqual(codesWith('ledger'), ['review_churn', 'review_disputed']);
  assert.deepEqual(codesWith('tests'), ['tests_failed', 'e2e_failed', 'tests_unavailable', 'e2e_unavailable']);
  assert.deepEqual(codesWith('limit'), ['iteration_limit']);
  assert.deepEqual(codesWithAction('accept'), ['gate_rounds', 'gate_budget', 'gate_failed', 'review_churn', 'review_disputed', 'iteration_limit', 'simplify_offered', 'tests_failed', 'e2e_failed', 'tests_unavailable', 'e2e_unavailable']);
  // sf retry takes every code of a row with Retry, aliases included, and only those, in the order
  // it has always named them. e2e_unavailable is not in errors.ts's RETRY_ORDER, so it goes last,
  // after last_review_failed and dashboard_screenshots_missing, the aliases of mr_failed that come
  // last in their row's order.
  assert.deepEqual(MR_RETRY_CODES, ['fetch_failed', 'mr_serve_restarted', 'mr_interrupted', 'mr_commit_failed', 'mr_rebase_failed', 'mr_failed', 'guard_hit', 'guard_terms_invalid', 'guard_failed', 'tests_unavailable', 'builds_on_not_ready', 'last_review_failed', 'dashboard_screenshots_missing', 'e2e_unavailable']);
  // Every Retry row's codes but the guarded workflow stops, whose Retry is the workflow's own.
  assert.deepEqual([...MR_RETRY_CODES].sort(), STOP_CODES.filter((code) => STOPS[code].actions.some((candidate) => candidate.id === 'retry')).flatMap((code) => [code, ...STOPS[code].aliases]).filter((code) => !GUARDED_RETRY_STOPS.includes(code)).sort());
  assert.deepEqual([...GUARDED_RETRY_STOPS], ['workflow_sandbox_unavailable', 'sandbox_integrity_changed', 'command_unavailable', 'builtin_unavailable']);
  for (const code of GUARDED_RETRY_STOPS) {
    assert.ok(!MR_RETRY_CODES.includes(code), code);
    assert.deepEqual(STOPS[code as keyof typeof STOPS].actions.map((each) => each.id), ['retry', 'abort'], code);
  }
  for (const code of MR_RETRY_CODES) {
    assert.equal(reason(stopped(code), 'retry'), '', code);
  }
  // settleEntries: the escalated and contested entries, on a row the user settles in only.
  const ledger = [entry('R1', 'open'), entry('R2', 'contested'), entry('R3', 'escalated'), entry('R4', 'accepted_risk')];
  for (const code of ['escalated', 'review_disputed', 'review_churn']) {
    assert.deepEqual(settleEntries(stopped(code), ledger, NOW).map((item) => item.id), ['R2', 'R3'], code);
  }
  assert.deepEqual(settleEntries(stopped('gate_rounds'), ledger, NOW), []);
  assert.deepEqual(settleEntries(job('working'), ledger, NOW), []);
});

const ITEM = { path: 'README.md', problem: 'It greets the world.', expected: 'It greets the reader.', severity: 'major' };

test('flow: a settlement at a churn stop (review_churn, settle resumes false) is recorded and the job stays needs_human', async () => {
  const env = await newEnv('stops-churn-settle', { SF_REVIEW: 'on' });
  const repo = await newRepo(env, 'stops-churn-settle-repo', false);
  await putTask(env, repo, 'S-1', 'Churn with a contest');
  await script(env, [
    { write: { 'README.md': 'hello world\n' } },
    { write: { 'README.md': 'hello reader\n' }, text: '| R1 | fixed | Done. |\n| R2 | contested | Already right at README.md:1 |' },
  ]);
  const second = { ...ITEM, path: 'a.txt', problem: 'a is empty.', expected: 'A line.' };
  const caused = { path: 'b.txt', problem: 'The fix broke b.', expected: 'b works.', severity: 'major', caused_by: 'R1' };
  await reviewScript(env, [
    { output: { verdict: 'fix', summary: 'Two things.', items: [ITEM, second], accepted_sensitive: [] } },
    { output: { verdict: 'fix', summary: 'The fix broke b.', items: [caused], accepted_sensitive: [] } },
  ]);
  const served = await serve(env);
  try {
    await call(served, 'start', { workspace: 'app', ticket: 'S-1' });
    const churn = await waitFor(served, 'S-1', 'needs_human', 2);
    assert.equal(churn.error.code, 'review_churn');
    const jobs = new JobStore(env.state);
    assert.deepEqual((await jobs.readLedger('app', 'S-1')).map((item) => [item.id, item.status]), [['R1', 'fixed'], ['R2', 'contested']]);
    const settled = await runCli(env, ['settle', 'app', 'S-1', 'R2', 'accept', 'Fine as it is.']);
    assert.equal(settled.code, 0, settled.stderr);
    // Recorded, and the job waits as it did: churn is not one of settleCodes({ resumes: true }).
    const after = await waitFor(served, 'S-1', 'needs_human', 2);
    assert.equal(after.error.code, 'review_churn');
    const r2 = (await jobs.readLedger('app', 'S-1')).find((item) => item.id === 'R2');
    assert.deepEqual([r2?.status, r2?.settled?.note], ['accepted_risk', 'Fine as it is.']);
  } finally {
    await stop(served);
  }
});
