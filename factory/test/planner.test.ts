// SF-208: back to the planner while a job waits for the user. The conversation about the result
// and the planning chat link (src/conversation.ts), read_job (src/planner.ts) served as an MCP tool
// in process (src/server.ts), the planner's suggest_changes gone (SF-427), and the ticket's planning
// chat link in the start screen's data (src/setup.ts). Everything in temp directories.
import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { conversationUrl, MAX_CONVERSATION_URL, planningChatUrl, resultConversation } from '../src/conversation.js';
import { FactoryError } from '../src/errors.js';
import type { ExclusiveScope } from '../src/execution.js';
import { type Job, type JobState, JobStore } from '../src/jobs.js';
import { MAX_REPORT_BYTES } from '../src/planner.js';
import { ensureMcpToken, mcpUrl, readMcpToken, startServer } from '../src/server.js';
import { Setup } from '../src/setup.js';
import { newEnv, newRepo, putTask } from './support/harness.js';

const T0 = '2026-11-14T10:00:00.000Z';

function jobOf(ticket: string, state: JobState, extra: Partial<Job> = {}): Job {
  return {
    workspace: 'app', ticket, branch: `${ticket}-x`, base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, target_commit: null, worktree: null, prepared_commit: null,
    mr_attempts: 0, mr_conflict_turn: false, fixes: 0, gate_fixes: 0, gate_tokens: 0, state, iteration: 0, session_id: null, mr: null, created_at: T0, updated_at: T0, ...extra,
  };
}

async function refusedWith(work: Promise<unknown>, code: string): Promise<string> {
  try {
    await work;
  } catch (error) {
    assert.ok(error instanceof FactoryError, String(error));
    assert.equal(error.code, code, error.message);
    return error.message;
  }
  assert.fail(`expected ${code}`);
}

test('resultConversation names the workspace, the ticket and the tools, as the user would ask; its link of the longest names fits', () => {
  const message = resultConversation('app', 'T-1');
  assert.ok(message.startsWith('Use the Software Factory connector. Call guide. This conversation is about the result of ticket T-1 in workspace app: its job waits for me. '));
  assert.ok(message.includes('Read the Task file with read_file (workspace "app", path ".software-factory/T-1.md"), then the job\'s latest Report and reviews with read_job (workspace "app", ticket "T-1").'));
  // No proposal through the factory any more (SF-427): the user gives the Implementer the change.
  assert.ok(message.includes('then discuss with me what should change. When we agree, I give the Implementer the change myself. '));
  assert.ok(!message.includes('suggest_changes') && !message.includes('dismiss'));
  assert.ok(message.endsWith('The Task file cannot be rewritten while the job is live. You do not start, review or approve jobs.'));
  assert.ok(resultConversation('app', 'T-1', 'claude_code').startsWith('Use the software-factory MCP server. Call guide. '));
  const long = resultConversation('w'.repeat(64), `${'T'.repeat(60)}-123`);
  assert.ok(conversationUrl(long).length < MAX_CONVERSATION_URL, String(conversationUrl(long).length));
});

test('planningChatUrl takes a https://chatgpt.com/ link (no other scheme, host, subdomain, port or credentials, at most 2048 characters) or exactly a https://claude.ai/code/<session> link', () => {
  assert.equal(planningChatUrl('https://chatgpt.com/c/6735-abcd'), 'https://chatgpt.com/c/6735-abcd');
  assert.equal(planningChatUrl('  https://chatgpt.com/g/g-p-x/c/6735-abcd \n'), 'https://chatgpt.com/g/g-p-x/c/6735-abcd');
  assert.equal(planningChatUrl('https://claude.ai/code/session_01Ab'), 'https://claude.ai/code/session_01Ab');
  assert.equal(planningChatUrl(' https://claude.ai/code/x-Y_9 '), 'https://claude.ai/code/x-Y_9');
  assert.equal(planningChatUrl(`https://claude.ai/code/${'a'.repeat(128)}`), `https://claude.ai/code/${'a'.repeat(128)}`);
  const refused = ['http://chatgpt.com/', 'https://chat.openai.com/', 'https://evil.chatgpt.com/', 'https://chatgpt.com.evil.com/', 'https://u:p@chatgpt.com/', 'https://chatgpt.com:444/',
    'javascript:alert(1)', `https://chatgpt.com/c/${'a'.repeat(2049 - 'https://chatgpt.com/c/'.length)}`, 'not a link', '',
    'http://claude.ai/code/x', 'https://claude.ai/chat/x', 'https://claude.ai/code/', 'https://claude.ai/code/a/b', 'https://claude.ai/code/x?y=1', 'https://claude.ai/code/x#y',
    'https://claude.ai/code/x?', 'https://claude.ai/code/x#', 'https://CLAUDE.ai/code/x', 'https://evil.claude.ai/code/x', 'https://claude.ai.evil.com/code/x',
    'https://u:p@claude.ai/code/x', 'https://claude.ai:444/code/x', `https://claude.ai/code/${'a'.repeat(129)}`, 'https://claude.ai/'];
  for (const text of refused) {
    assert.throws(() => planningChatUrl(text), (error: unknown) => error instanceof FactoryError && error.code === 'invalid_chat_link'
      && error.message === 'Only a https://chatgpt.com/ conversation link or a https://claude.ai/code/<session> link can be saved.', text);
  }
});

// The MCP endpoint in process, on a temp state and config directory: the client.
async function mcpWorld(name: string) {
  const env = await newEnv(name);
  const repo = await newRepo(env, `${name}-repo`, false);
  process.env.SF_CONFIG_DIR = env.config;
  process.env.SF_STATE_DIR = env.state;
  delete process.env.SF_WORKTREE_ROOT;
  await ensureMcpToken(env.state);
  const jobs = new JobStore(env.state);
  const server = await startServer(0, env.state, { text: '# H\n', quickStart: '## Quick start\n', planSkill: undefined }, '0.0.0', { jobs });
  const client = new Client({ name: 'sf-208', version: '0.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(mcpUrl(server.port, (await readMcpToken(env.state))!))));
  const callTool = async (tool: string, args: Record<string, unknown>) => client.callTool({ name: tool, arguments: args });
  const ok = async (tool: string, args: Record<string, unknown>): Promise<Record<string, any>> => {
    const result = await callTool(tool, args);
    assert.notEqual(result.isError, true, JSON.stringify(result.content));
    return result.structuredContent as Record<string, any>;
  };
  const refused = async (tool: string, args: Record<string, unknown>): Promise<{ code: string; message: string }> => {
    const result = await callTool(tool, args);
    assert.equal(result.isError, true, `expected ${tool} to be refused`);
    return JSON.parse((result.content as Array<{ text: string }>)[0]!.text);
  };
  const close = async (): Promise<void> => {
    await client.close();
    await server.close();
  };
  return { env, repo, jobs, ok, refused, callTool, listTools: () => client.listTools(), close };
}

test('read_job (MCP): the job\'s state, stop, Report and reviews with the worktree and checkout paths replaced; a long Report cut and flagged; no job and a bad iteration refused', async () => {
  const w = await mcpWorld('planner-read');
  try {
    const worktree = join(w.env.state, 'worktrees', 'app', 'R-1');
    assert.deepEqual(await w.refused('read_job', { workspace: 'app', ticket: 'R-1' }), { code: 'job_not_found', message: 'There is no job for app/R-1.' });
    assert.equal((await w.refused('read_job', { workspace: 'nope', ticket: 'R-1' })).code, 'workspace_not_found');
    // No iteration yet: shown_iteration 0, nothing to read; any iteration refused.
    await w.jobs.write(jobOf('R-1', 'working', { worktree }));
    assert.deepEqual(await w.ok('read_job', { workspace: 'app', ticket: 'R-1' }), {
      state: 'working', iteration: 0, shown_iteration: 0, stop: null, report: null, report_truncated: false, review: null, gate: null,
    });
    assert.equal((await w.refused('read_job', { workspace: 'app', ticket: 'R-1', iteration: 1 })).code, 'invalid_iteration');

    await w.jobs.write(jobOf('R-1', 'needs_human', { worktree, iteration: 2, error: { code: 'gate_rounds', message: `Stopped in ${worktree}/src.` } }));
    for (const number of [1, 2]) {
      await mkdir(w.jobs.iterationDir('app', 'R-1', number), { recursive: true });
    }
    await writeFile(join(w.jobs.iterationDir('app', 'R-1', 1), 'report.md'), `# Report 1\nin ${worktree}/a.ts and ${w.repo}/b.ts\n`);
    const long = `${worktree}/x\n${'é'.repeat(36 * 1024)}`;
    await writeFile(join(w.jobs.iterationDir('app', 'R-1', 2), 'report.md'), long);
    const item = { path: `${worktree}/a.ts`, problem: `Spec: ${w.repo} is read`, expected: 'e', severity: 'major' as const, reopens: '', caused_by: '' };
    await w.jobs.writeReview('app', 'R-1', 1, { reviewer: 'claude', verdict: 'fix', summary: `See ${worktree}.`, items: [item], accepted_sensitive: [], cost_usd: 1, started_at: T0, ended_at: T0 });
    await w.jobs.writeGate('app', 'R-1', 1, { reviewer: 'codex', error: `failed in ${worktree}`, tokens: { input: 0, cached_input: 0, output: 0 }, started_at: T0, ended_at: T0 });

    const last = await w.ok('read_job', { workspace: 'app', ticket: 'R-1' });
    assert.deepEqual([last.state, last.iteration, last.shown_iteration, last.stop, last.review, last.gate, last.report_truncated],
      ['needs_human', 2, 2, { code: 'gate_rounds', message: 'Stopped in <worktree>/src.' }, null, null, true]);
    assert.ok(last.report.startsWith('<worktree>/x\n'));
    assert.ok(Buffer.byteLength(last.report) <= MAX_REPORT_BYTES && Buffer.byteLength(last.report) > MAX_REPORT_BYTES - 2);
    assert.ok(!last.report.includes('�'));

    const first = await w.ok('read_job', { workspace: 'app', ticket: 'R-1', iteration: 1 });
    assert.deepEqual(first, {
      state: 'needs_human', iteration: 2, shown_iteration: 1, stop: { code: 'gate_rounds', message: 'Stopped in <worktree>/src.' },
      report: '# Report 1\nin <worktree>/a.ts and <checkout>/b.ts\n', report_truncated: false,
      review: { verdict: 'fix', summary: 'See <worktree>.', items: [{ path: '<worktree>/a.ts', problem: 'Spec: <checkout> is read', expected: 'e', severity: 'major' }] },
      gate: { error: 'failed in <worktree>' },
    });
    for (const iteration of [0, 3, -1]) {
      assert.equal((await w.refused('read_job', { workspace: 'app', ticket: 'R-1', iteration })).code, 'invalid_iteration', String(iteration));
    }
    // After Clean the record has no worktree: the path the factory gives it is still replaced; no stop outside needs_human.
    await w.jobs.write(jobOf('R-1', 'ready_for_human_review', { iteration: 2 }));
    const ready = await w.ok('read_job', { workspace: 'app', ticket: 'R-1', iteration: 1 });
    assert.deepEqual([ready.stop, ready.report], [null, '# Report 1\nin <worktree>/a.ts and <checkout>/b.ts\n']);
    // No answer of any call carries a real path.
    for (const answer of [last, first, ready]) {
      assert.ok(!JSON.stringify(answer).includes(w.env.state) && !JSON.stringify(answer).includes(w.repo));
    }
  } finally {
    await w.close();
  }
});

test('no suggest_changes (MCP, SF-427): the tool is not listed, read_job is; a call of it is refused and writes nothing in the job directory, whose legacy suggestion files stay as they are', async () => {
  const w = await mcpWorld('planner-suggest');
  try {
    const names = (await w.listTools()).tools.map((tool) => tool.name);
    assert.ok(names.includes('read_job'), names.join(', '));
    assert.ok(!names.includes('suggest_changes'), names.join(', '));
    await w.jobs.write(jobOf('G-1', 'needs_human', { iteration: 1 }));
    // A legacy note an older factory stored, and its Send marker: never read, never removed.
    const dir = w.jobs.dir('app', 'G-1');
    const legacy = JSON.stringify({ note: 'Rename it', sha256: 'a'.repeat(64), at: T0, iteration: 1 });
    await writeFile(join(dir, 'planner-suggestion.json'), legacy);
    await writeFile(join(dir, 'planner-send.json'), '{}');
    const call = await w.callTool('suggest_changes', { workspace: 'app', ticket: 'G-1', note: 'n' }).then((result) => result, (error: unknown) => ({ isError: true, error }));
    assert.equal(call.isError, true);
    assert.deepEqual([await readFile(join(dir, 'planner-suggestion.json'), 'utf8'), await readFile(join(dir, 'planner-send.json'), 'utf8')], [legacy, '{}']);
    assert.equal((await w.jobs.read('app', 'G-1'))!.state, 'needs_human');
  } finally {
    await w.close();
  }
});

// These tests retire no job: a call would be a bug.
const NO_RETIREMENT: ExclusiveScope = { retireFinished: async () => assert.fail('no job is retired here') };

test('Setup: the planning chat link saved, replaced and removed in <ticket>.chat, with a live job too; a bad link and a missing Task file refused; tickets() and planningOf read it; deleteTicket removes it', async () => {
  const env = await newEnv('planner-chat');
  const repo = await newRepo(env, 'planner-chat-repo', false);
  const jobs = new JobStore(env.state);
  const setup = new Setup({ configDir: env.config, jobs, exclusive: (work) => work(NO_RETIREMENT), handoffDefault: 'off' });
  await putTask(env, repo, 'C-1', 'Chat');
  const file = join(env.state, 'requests', 'app', 'C-1.chat');
  assert.deepEqual(await setup.planningOf('app', 'C-1'), { owner: 'chatgpt', planning_chat: null });
  assert.equal((await setup.tickets())[0]!.planning_chat, null);

  assert.deepEqual(await setup.setPlanningChat('app', 'C-1', ' https://chatgpt.com/c/one '), { workspace: 'app', ticket: 'C-1', planning_chat: 'https://chatgpt.com/c/one' });
  assert.equal(await readFile(file, 'utf8'), 'https://chatgpt.com/c/one');
  assert.equal((await setup.tickets())[0]!.planning_chat, 'https://chatgpt.com/c/one');
  // A live job of the ticket: still allowed (the job's card shows the link).
  await jobs.write(jobOf('C-1', 'working'));
  assert.equal((await setup.setPlanningChat('app', 'C-1', 'https://chatgpt.com/g/g-p-x/c/two')).planning_chat, 'https://chatgpt.com/g/g-p-x/c/two');
  assert.deepEqual(await setup.planningOf('app', 'C-1'), { owner: 'chatgpt', planning_chat: 'https://chatgpt.com/g/g-p-x/c/two' });
  await refusedWith(setup.setPlanningChat('app', 'C-1', 'https://evil.chatgpt.com/c/x'), 'invalid_chat_link');
  await refusedWith(setup.setPlanningChat('app', 'C-9', 'https://chatgpt.com/c/x'), 'task_not_found');
  await refusedWith(setup.setPlanningChat('app', 'bad ticket', null), 'invalid_ticket');
  await refusedWith(setup.setPlanningChat('nope', 'C-1', null), 'workspace_not_found');
  assert.equal(await readFile(file, 'utf8'), 'https://chatgpt.com/g/g-p-x/c/two');
  // A stored value that is no longer a link reads as none.
  await writeFile(file, 'http://chatgpt.com/c/x');
  assert.equal((await setup.planningOf('app', 'C-1')).planning_chat, null);
  assert.deepEqual(await setup.setPlanningChat('app', 'C-1', null), { workspace: 'app', ticket: 'C-1', planning_chat: null });
  await assert.rejects(readFile(file), { code: 'ENOENT' });
  // Removing what is not there is fine.
  assert.equal((await setup.setPlanningChat('app', 'C-1', null)).planning_chat, null);

  await rm(jobs.dir('app', 'C-1'), { recursive: true });
  // A Claude planner session link: saved trimmed, read back by tickets() and planningOf.
  assert.equal((await setup.setPlanningChat('app', 'C-1', ' https://claude.ai/code/session_01Ab ')).planning_chat, 'https://claude.ai/code/session_01Ab');
  assert.equal(await readFile(file, 'utf8'), 'https://claude.ai/code/session_01Ab');
  assert.equal((await setup.tickets())[0]!.planning_chat, 'https://claude.ai/code/session_01Ab');
  assert.deepEqual(await setup.planningOf('app', 'C-1'), { owner: 'chatgpt', planning_chat: 'https://claude.ai/code/session_01Ab' });
  await refusedWith(setup.setPlanningChat('app', 'C-1', 'https://claude.ai/code/x?y=1'), 'invalid_chat_link');
  assert.equal(await readFile(file, 'utf8'), 'https://claude.ai/code/session_01Ab');
  await setup.setPlanningChat('app', 'C-1', 'https://chatgpt.com/c/three');
  await setup.deleteTicket('app', 'C-1');
  await assert.rejects(readFile(file), { code: 'ENOENT' });
});
