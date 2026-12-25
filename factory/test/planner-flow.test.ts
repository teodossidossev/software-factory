// Back to the planner end to end through sf serve, after SF-427: the dashboard's job payloads carry
// the planner block (owner, chat, Discuss) while the job waits for the user and no suggestion; the
// planner cannot propose a change to the job any more: suggest_changes is not listed and a call of
// it changes nothing, and the suggestion-send and suggestion-dismiss routes are gone (an empty 404).
// The user's own message still reaches the Implementer (on a handed_over job, Ask for changes). The
// fake Claude Code is the Implementer; everything is in temp directories.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { factoryPrompt } from '../src/prompts.js';
import { act, fetchRaw, type Reply } from './support/dashboard-client.js';
import { call, fakeLog, putTask, script, stop, waitFor, wholeFlow } from './support/harness.js';
import { head, job, mrTurn, setup, worktreeOf } from './support/handoff.js';

wholeFlow();

const result = (reply: Reply): Record<string, any> => {
  assert.equal(reply.status, 200, reply.body);
  return JSON.parse(reply.body).result;
};

test('no planner suggestion (SF-427): the payloads\' planner block has Discuss and no suggestion, suggest_changes is gone from MCP, its dashboard routes answer 404 and send nothing; the user\'s own message is Ask for changes on handed_over', async () => {
  const s = await setup('planner-flow');
  await script(s.env, [
    { write: { 'README.md': 'job readme\n' }, text: 'iteration 1' },
    mrTurn('P-1'),
    { write: { 'second.txt': 'second\n' }, text: 'iteration 2 after the message' },
  ]);
  try {
    const base = s.served.dashboard!;
    const detail = async (): Promise<Record<string, any>> => JSON.parse((await fetchRaw(new URL('api/jobs/app/P-1', base))).body).job;
    await putTask(s.env, s.repo, 'P-1', 'Hand it over');
    await call(s.served, 'start', { workspace: 'app', ticket: 'P-1' });
    await waitFor(s.served, 'P-1', 'awaiting_review', 1);
    await call(s.served, 'mark_clean', { workspace: 'app', ticket: 'P-1' });
    await waitFor(s.served, 'P-1', 'handed_over');

    // handed_over at iteration 1: the Discuss link, and no suggestion key in the detail or the list.
    const planner = (await detail()).planner;
    assert.deepEqual(Object.keys(planner).sort(), ['chat', 'discuss', 'owner']);
    assert.equal(planner.chat, null);
    assert.match(planner.discuss.message, /^Use the Software Factory connector\. Call guide\. This conversation is about the result of ticket P-1 in workspace app/);
    assert.ok(!planner.discuss.message.includes('suggest_changes'));
    assert.equal(planner.discuss.url, `https://chatgpt.com/?q=${encodeURIComponent(planner.discuss.message)}`);
    const row = JSON.parse((await fetchRaw(new URL('api/jobs', base))).body).jobs.find((each: { ticket: string }) => each.ticket === 'P-1');
    assert.deepEqual(row.planner, planner);

    // The MCP endpoint lists no suggest_changes, and a call of it is refused.
    const names = (await s.served.client.listTools()).tools.map((tool) => tool.name);
    assert.ok(names.includes('read_job') && !names.includes('suggest_changes'), names.join(', '));
    const turns = (await fakeLog(s.env)).length;
    const called = await s.served.client.callTool({ name: 'suggest_changes', arguments: { workspace: 'app', ticket: 'P-1', note: 'Rename the button' } })
      .then((answer) => answer.isError === true, () => true);
    assert.equal(called, true);
    // The dashboard's suggestion routes are gone: an empty 404 for a job that waits, nothing sent.
    for (const route of ['suggestion-send', 'suggestion-dismiss']) {
      const reply = await act(base, `api/jobs/app/P-1/${route}`, route === 'suggestion-send' ? { sha256: 'a'.repeat(64) } : {});
      assert.deepEqual([reply.status, reply.body], [404, ''], route);
    }
    assert.equal((await fakeLog(s.env)).length, turns);
    assert.equal((await job(s, 'P-1')).state, 'handed_over');

    // The user's own message: Ask for changes, a turn with it as the user's message.
    const note = 'Keep my README line,\nand add second.txt — ünïcödé 🚀';
    assert.deepEqual(result(await act(base, 'api/jobs/app/P-1/say', { message: note })), { state: 'working', queued: false });
    assert.equal(head(s.repo), 'refs/heads/main');
    await waitFor(s.served, 'P-1', 'awaiting_review', 2);
    const log = await fakeLog(s.env);
    assert.equal(log.length, turns + 1);
    // The workspace has a test command, which the prompt's tests line leaves to the factory.
    assert.equal(log.at(-1)!.prompt, factoryPrompt(note, 'P-1', 2, undefined, (await job(s, 'P-1')).base_commit, true));
    assert.equal(log.at(-1)!.cwd, worktreeOf(s.env, 'P-1'));
    const events = (await readFile(s.jobs.eventsPath('app', 'P-1'), 'utf8')).split('\n').filter((line) => line !== '').map((line) => JSON.parse(line));
    assert.ok(events.some((event) => event.state?.from === 'handed_over' && event.state?.to === 'working'), 'the Ask for changes transition');

    // awaiting_review does not wait for the user: no Discuss.
    assert.equal((await detail()).planner.discuss, null);
  } finally {
    await stop(s.served);
  }
});
