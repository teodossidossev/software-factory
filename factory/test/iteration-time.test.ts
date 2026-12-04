// An iteration's time from events.jsonl (src/iteration-time.ts, SF-342): the asked iteration's
// Implementer results summed, its first prompt's ts, MR preparation's MR text turns left out and its
// conflict turn counted, reviewers' records, other messages and broken lines ignored, no value
// without a file or a result.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { iterationTime } from '../src/iteration-time.js';
import { conflictPrompt } from '../src/prompts.js';
import { temp } from './support/harness.js';

const result = (ms: number): { type: 'result'; subtype: 'success'; duration_ms: number } => ({ type: 'result', subtype: 'success', duration_ms: ms });

// events.jsonl of the lines given (objects as JSON, strings as they are) in a folder of its own.
async function events(name: string, lines: Array<object | string>): Promise<string> {
  const dir = join(temp, 'iteration-time', name);
  await mkdir(dir, { recursive: true });
  const path = join(dir, 'events.jsonl');
  await writeFile(path, lines.map((line) => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n') + '\n');
  return path;
}

test('iterationTime: the results of the asked iteration only, interleaved with another\'s, and the first prompt\'s ts', async () => {
  const path = await events('interleaved', [
    { ts: 't0', iteration: 0, state: { from: null, to: 'starting' } },
    { ts: 't1', iteration: 1, prompt: '/implement' },
    { ts: 't2', iteration: 1, message: { type: 'system', subtype: 'init' } },
    { ts: 't3', iteration: 1, message: result(1000) },
    { ts: 't4', iteration: 1, state: { from: 'working', to: 'waiting_limit' } },
    { ts: 't5', iteration: 1, state: { from: 'waiting_limit', to: 'working' } },
    { ts: 't6', iteration: 1, prompt: 'Continue where you stopped.' },
    { ts: 't7', iteration: 1, message: result(250) },
    { ts: 't8', iteration: 1, state: { from: 'working', to: 'awaiting_review' } },
    { ts: 't9', iteration: 2, prompt: 'Fix 1' },
    { ts: 't10', iteration: 2, message: result(4000) },
    // A turn of iteration 1 between iteration 2's turns: summed for 1 only.
    { ts: 't11', iteration: 1, prompt: 'Again.' },
    { ts: 't12', iteration: 1, message: result(5) },
    { ts: 't13', iteration: 2, prompt: 'sf say' },
    { ts: 't14', iteration: 2, message: result(500) },
  ]);
  assert.deepEqual(await iterationTime(path, 1), { startedAt: 't1', durationMs: 1255 });
  assert.deepEqual(await iterationTime(path, 2), { startedAt: 't9', durationMs: 4500 });
  // An iteration with no result: no value.
  assert.equal(await iterationTime(path, 3), undefined);
});

test('iterationTime: one turn keeps its result\'s duration; review_message, gate_event and non-result messages are ignored; an unreadable line is skipped', async () => {
  const path = await events('ignored', [
    'not json at all',
    { ts: 'a', iteration: 1, prompt: '/implement' },
    { ts: 'b', iteration: 1, message: { type: 'assistant', duration_ms: 99 } },
    '{"ts":"c","iteration":1,"message":{"type":"result","duration_',
    { ts: 'd', iteration: 1, type: 'review_message', reviewer: 'claude', message: result(7000) },
    { ts: 'e', iteration: 1, type: 'gate_event', reviewer: 'codex', event: result(8000) },
    { ts: 'f', iteration: 1, message: result(1234) },
    'null',
    { ts: 'g', iteration: 1, message: { type: 'result', duration_ms: 'soon' } },
  ]);
  assert.deepEqual(await iterationTime(path, 1), { startedAt: 'a', durationMs: 1234 });
});

test('iterationTime: turns prompted while the job was preparing_mr do not count, a conflict turn does', async () => {
  const path = await events('mr', [
    { ts: 'a', iteration: 1, prompt: '/implement' },
    { ts: 'b', iteration: 1, message: result(100) },
    { ts: 'c', iteration: 1, state: { from: 'working', to: 'awaiting_review' } },
    { ts: 'd', iteration: 1, state: { from: 'awaiting_review', to: 'preparing_mr' } },
    // The MR text turn and its guard re-turn, labelled with the next iteration's number.
    { ts: 'e', iteration: 2, prompt: 'Write the MR text.' },
    { ts: 'f', iteration: 2, message: result(3000) },
    { ts: 'g', iteration: 2, prompt: 'Again.' },
    { ts: 'h', iteration: 2, message: result(3000) },
    // The conflict turn, still in preparing_mr.
    { ts: 'i', iteration: 2, prompt: 'Resolve the conflicts.', mr_conflict: true },
    { ts: 'j', iteration: 2, message: result(700) },
    { ts: 'k', iteration: 2, state: { from: 'preparing_mr', to: 'awaiting_review' } },
  ]);
  assert.deepEqual(await iterationTime(path, 2), { startedAt: 'i', durationMs: 700 });
  // Only MR text turns: nothing counts, the caller keeps its own values.
  const text = await events('mr-text-only', [
    { ts: 'd', iteration: 1, state: { from: 'awaiting_review', to: 'preparing_mr' } },
    { ts: 'e', iteration: 2, prompt: 'Write the MR text.' },
    { ts: 'f', iteration: 2, message: result(3000) },
  ]);
  assert.equal(await iterationTime(text, 2), undefined);
  // A Fix round after MR preparation went back to working counts again.
  const back = await events('mr-then-fix', [
    { ts: 'd', iteration: 1, state: { from: 'awaiting_review', to: 'preparing_mr' } },
    { ts: 'e', iteration: 2, prompt: 'Write the MR text.' },
    { ts: 'f', iteration: 2, message: result(3000) },
    { ts: 'g', iteration: 1, state: { from: 'preparing_mr', to: 'working' } },
    { ts: 'h', iteration: 2, prompt: 'Fix the tests.' },
    { ts: 'i', iteration: 2, message: result(40) },
  ]);
  assert.deepEqual(await iterationTime(back, 2), { startedAt: 'h', durationMs: 40 });
});

test('iterationTime: a conflict turn recorded without mr_conflict is known by conflictPrompt\'s wording; its continuations count up to the next state change, a later sf say too', async () => {
  const prompt = conflictPrompt({ ticket: 'T-1', targetRef: 'origin/main', targetCommit: 'b'.repeat(40), files: ['a.txt'] });
  const path = await events('unmarked-conflict', [
    { ts: 'a', iteration: 1, state: { from: 'awaiting_review', to: 'preparing_mr' } },
    { ts: 'b', iteration: 2, prompt: 'Write the MR text.' },
    { ts: 'c', iteration: 2, message: result(3000) },
    // The conflict turn as recorded before the marker, then its turn-limit continuation.
    { ts: 'd', iteration: 2, prompt },
    { ts: 'e', iteration: 2, message: result(600) },
    { ts: 'f', iteration: 2, prompt: 'Continue.' },
    { ts: 'g', iteration: 2, message: result(60) },
    { ts: 'h', iteration: 1, state: { from: 'preparing_mr', to: 'needs_human' } },
    { ts: 'i', iteration: 1, state: { from: 'needs_human', to: 'working' } },
    { ts: 'j', iteration: 2, prompt: 'sf say: go on' },
    { ts: 'k', iteration: 2, message: result(6) },
  ]);
  assert.deepEqual(await iterationTime(path, 2), { startedAt: 'd', durationMs: 666 });
  // A new MR preparation after it: its MR text turn does not count again.
  const again = await events('conflict-then-mr', [
    { ts: 'a', iteration: 1, state: { from: 'awaiting_review', to: 'preparing_mr' } },
    { ts: 'b', iteration: 2, prompt },
    { ts: 'c', iteration: 2, message: result(600) },
    { ts: 'd', iteration: 2, state: { from: 'preparing_mr', to: 'awaiting_review' } },
    { ts: 'e', iteration: 2, state: { from: 'awaiting_review', to: 'preparing_mr' } },
    { ts: 'f', iteration: 3, prompt: 'Write the MR text.' },
    { ts: 'g', iteration: 3, message: result(3000) },
  ]);
  assert.deepEqual(await iterationTime(again, 2), { startedAt: 'b', durationMs: 600 });
  assert.equal(await iterationTime(again, 3), undefined);
});

test('iterationTime: a missing file gives no value', async () => {
  assert.equal(await iterationTime(join(temp, 'iteration-time', 'missing', 'events.jsonl'), 1), undefined);
});
