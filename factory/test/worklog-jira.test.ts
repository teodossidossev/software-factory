// Approve's writes to Jira (src/worklog-jira.ts through src/worklog.ts) with the SDK session faked
// at the boundary (a model that makes the prompt's calls, a fake Jira that answers them) and real
// allowlist hooks (sh scripts of the test, and the repository's hook template run with python3):
// the writes once each, the factory's own check of every call, the user's hook on every call, the
// duplicates the read shows, the unconfirmed writes, the read that shows too many, the session's
// failures, the retry, the states and the recovery, the timeSpent and started forms.
process.env.TZ = 'Europe/Sofia';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import type { HookCallback, HookJSONOutput, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { FactoryError } from '../src/errors.js';
import { saveRegistry } from '../src/registry.js';
import type { ReviewOptions, StructuredOutcome, StructuredSession } from '../src/review.js';
import {
  ADD_WORKLOG, dayBounds, LIST_WORKLOGS, READ_TOOL, startedOf, timeSpentOf, TOO_MANY, WORKLOG_ALLOWED_TOOLS, WRITE_MAX_TURNS, WRITE_TOOL, type WorklogSession, type WriteOutput,
} from '../src/worklog-jira.js';
import { type Day, NOT_WRITTEN_YET, newDay, type Row } from '../src/worklog-store.js';
import { Worklog } from '../src/worklog.js';

const SITE = 'example.atlassian.net';
const DAY = '2026-11-10';
// Wednesday 2026-11-11, local time (Europe/Sofia, +0200 in November).
const NOW = new Date(2026, 10, 11, 9, 0);
const TEMPLATE = join(fileURLToPath(new URL('../../../', import.meta.url)), 'scripts', 'worklog', 'jira-worklog-hook.py');
const python = spawnSync('python3', ['--version'], { encoding: 'utf8' });
const noPython = python.error !== undefined || python.status !== 0 ? 'python3 is not available: the hook template is not run here' : false;

let temp: string;
const hooks = { pass: '', deny: '', fail: '', denyAbc2: '', noExec: '', missing: '' };
let hookLog: string;

async function script(name: string, body: string, mode = 0o755): Promise<string> {
  const path = join(temp, name);
  await writeFile(path, `#!/bin/sh\n${body}\n`);
  await chmod(path, mode);
  return path;
}

before(async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), 'sf-worklog-jira-')));
  hookLog = join(temp, 'hook.log');
  hooks.pass = await script('pass.sh', `cat >> '${hookLog}'; echo >> '${hookLog}'`);
  hooks.deny = await script('deny.sh', 'echo \'{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"Worklog guard: not today."}}\'');
  hooks.fail = await script('fail.sh', 'exit 1');
  // Refuses the writes of ABC-2 only.
  hooks.denyAbc2 = await script('deny-abc2.sh', 'input=$(cat)\ncase "$input" in *executeWrite*ABC-2*) echo \'{"decision":"block","reason":"ABC-2 is closed"}\';; esac');
  hooks.noExec = await script('no-exec.sh', 'exit 0', 0o644);
  hooks.missing = join(temp, 'nowhere.sh');
});

after(async () => {
  await rm(temp, { recursive: true, force: true });
});

const hookCalls = async (): Promise<Array<{ tool_name: string; tool_input: any }>> =>
  (await readFile(hookLog, 'utf8').catch(() => '')).split('\n').filter((line) => line.startsWith('{')).map((line) => JSON.parse(line));

const row = (id: string, issue: string, minutes: number, comment = 'work', over: Partial<Row> = {}): Row =>
  ({ id, origin: 'proposed', issue, minutes, comment, kind: 'task', edited: false, jira: null, deleted: false, result: null, reason: null, ...over });

// ---------- A fake Jira and a model that makes the prompt's calls ----------

interface JiraWorklog { id: string; started: string; timeSpentSeconds: number; comment?: unknown }

// A comment as Jira's document gives it: one paragraph per line.
const document = (text: string) => ({ type: 'doc', version: 1, content: text.split('\n').map((line) => ({ type: 'paragraph', content: line === '' ? [] : [{ type: 'text', text: line }] })) });

class FakeJira {
  readonly worklogs = new Map<string, JiraWorklog[]>();
  nextId = 30001;
  writes = 0;
  // Overrides of the answers: the write's (no id, an error; undefined: the usual answer) and the
  // read's total (above the list).
  writeAnswer?: ((issue: string, inputs: any) => unknown) | undefined;
  readTotal?: (issue: string) => number | undefined;

  answer(tool: string, input: any): unknown {
    const { issueIdOrKey: issue } = input.inputs;
    if (tool === READ_TOOL) {
      const list = this.worklogs.get(issue) ?? [];
      return [{ type: 'text', text: JSON.stringify({ startAt: 0, maxResults: 100, total: this.readTotal?.(issue) ?? list.length, worklogs: list }) }];
    }
    this.writes += 1;
    const override = this.writeAnswer?.(issue, input.inputs);
    if (override !== undefined) {
      return override;
    }
    return { content: [{ type: 'text', text: JSON.stringify({ ...this.add(issue, input.inputs), issueId: '10' }) }] };
  }

  // A new worklog of the issue, as Jira stores it.
  add(issue: string, inputs: { timeSpent: string; started: string; comment: string }): JiraWorklog {
    const [, hours = '0', minutes = '0'] = /^(?:(\d+)h)? ?(?:(\d+)m)?$/.exec(inputs.timeSpent) ?? [];
    const worklog = { id: String(this.nextId++), started: inputs.started, timeSpentSeconds: (Number(hours) * 60 + Number(minutes)) * 60, ...(inputs.comment !== '' ? { comment: document(inputs.comment) } : {}) };
    this.worklogs.set(issue, [...(this.worklogs.get(issue) ?? []), worklog]);
    return worklog;
  }
}

interface Call { tool: string; input: unknown }

// The calls of the prompt: the JSON after each read line and each "Row rN:" line.
function promptCalls(prompt: string): { reads: Call[]; writes: Array<Call & { row: string }> } {
  const reads: Call[] = [];
  const writes: Array<Call & { row: string }> = [];
  for (const line of prompt.split('\n')) {
    const write = /^ {3}Row (r\d+): (\{.*\})$/.exec(line);
    if (write !== null) {
      writes.push({ row: write[1]!, tool: WRITE_TOOL, input: JSON.parse(write[2]!) });
    } else if (/^ {3}\{/.test(line)) {
      reads.push({ tool: READ_TOOL, input: JSON.parse(line.trim()) });
    }
  }
  return { reads, writes };
}

interface Script {
  init?: string;
  // The calls the model makes: the prompt's by default; given, they replace them.
  calls?: (prompt: { reads: Call[]; writes: Array<Call & { row: string }> }) => Call[];
  // The writes are made all at once (after the reads, one by one), not one after another.
  concurrent?: boolean;
  // The outcome: the model's own result of the calls by default.
  outcome?: (options: ReviewOptions, output: WriteOutput) => Promise<StructuredOutcome<WriteOutput>> | StructuredOutcome<WriteOutput>;
}

interface Seen { prompt?: string; options?: ReviewOptions; session?: StructuredSession<WriteOutput>; answers: HookJSONOutput[] }

const ok = (output: WriteOutput): StructuredOutcome<WriteOutput> => ({ ok: true, output, costUsd: null, model: null, startedAt: '', endedAt: '' });

function fakeSession(jira: FakeJira, script: Script = {}): { session: WorklogSession; seen: Seen } {
  const seen: Seen = { answers: [] };
  const session: WorklogSession = async (prompt, options, structured) => {
    Object.assign(seen, { prompt, options, session: structured });
    await options.onMessage?.({ type: 'system', subtype: 'init', mcp_servers: [{ name: 'atlassian', status: script.init ?? 'connected' }] } as unknown as SDKMessage);
    const pre = structured.hooks!.PreToolUse![0]!.hooks[0]! as HookCallback;
    const post = structured.hooks!.PostToolUse![0]!.hooks[0]! as HookCallback;
    const parsed = promptCalls(prompt);
    const calls = script.calls?.(parsed) ?? [...parsed.reads, ...parsed.writes];
    const output: WriteOutput = { rows: [] };
    const step = async (call: Call, index: number): Promise<void> => {
      const id = `tool-${index}`;
      const base = { session_id: 's', transcript_path: '', cwd: options.cwd, tool_name: call.tool, tool_input: call.input, tool_use_id: id };
      const answer = await pre({ hook_event_name: 'PreToolUse', ...base }, id, { signal: options.signal });
      seen.answers[index] = answer;
      const row = (call as { row?: string }).row;
      if (refused(answer) !== '') {
        if (row !== undefined) {
          output.rows.push({ row, result: 'failed', worklog_id: '', message: refused(answer) });
        }
        return;
      }
      const response = jira.answer(call.tool, call.input);
      await post({ hook_event_name: 'PostToolUse', ...base, tool_response: response }, id, { signal: options.signal });
      if (row !== undefined) {
        const text = JSON.stringify(response);
        output.rows.push({ row, result: 'written', worklog_id: /\\"id\\":\\"(\d+)\\"/.exec(text)?.[1] ?? '', message: '' });
      }
    };
    if (script.concurrent === true) { // the reads one by one, then every write at once
      const reads = calls.filter((call) => call.tool === READ_TOOL).length;
      for (const [index, call] of calls.slice(0, reads).entries()) {
        await step(call, index);
      }
      await Promise.all(calls.slice(reads).map((call, index) => step(call, reads + index)));
    } else {
      for (const [index, call] of calls.entries()) {
        await step(call, index);
      }
    }
    return script.outcome?.(options, output) ?? ok(output);
  };
  return { session, seen };
}

// A worklog on, with the site and the given hook, over the fake session; the day written as given.
async function setUp(rows: Row[], options: { hook?: string | null; site?: string | null; jira?: FakeJira; script?: Script; state?: Day['state'] } = {}) {
  const state = await mkdtemp(join(temp, 'state-'));
  const configDir = join(state, 'config');
  const command = await script(`propose-${state.slice(-6)}.sh`, 'exit 0');
  const hook = options.hook === undefined ? hooks.pass : options.hook;
  const site = options.site === undefined ? SITE : options.site;
  await saveRegistry({ workspaces: {}, worklog: { on: true, command, ...(site !== null ? { site } : {}), ...(hook !== null ? { hook } : {}) } }, configDir);
  const jira = options.jira ?? new FakeJira();
  const fake = fakeSession(jira, options.script);
  const worklog = new Worklog({ stateDir: state, configDir, now: () => NOW, writeSession: fake.session });
  await worklog.store.writeDay({ ...newDay(DAY, NOW), state: options.state ?? 'pending', run_started_at: null, rows, next_id: rows.length + 1 });
  await writeFile(hookLog, '');
  return { worklog, jira, seen: fake.seen, configDir };
}

const states = (day: { rows: Array<Row & { action: unknown }> }) => day.rows.map((each) => [each.id, each.action, each.result, each.reason, each.jira?.worklog_id ?? null]);
// The reason of a denial, "" for a pass.
const refused = (answer: HookJSONOutput | undefined): string =>
  ((answer as { hookSpecificOutput?: { permissionDecisionReason?: string } } | undefined)?.hookSpecificOutput?.permissionDecisionReason) ?? '';
const factoryError = (code: string, message?: RegExp) => (error: unknown): boolean => {
  assert.ok(error instanceof FactoryError, String(error));
  assert.equal(error.code, code);
  if (message !== undefined) {
    assert.match(error.message, message);
  }
  return true;
};

// ---------- The forms ----------

test('timeSpent: 15m, 1h, 1h 30m and 12h; outside 1 to 720 whole minutes is refused', () => {
  assert.deepEqual([15, 60, 90, 720, 1, 61, 719].map(timeSpentOf), ['15m', '1h', '1h 30m', '12h', '1m', '1h 1m', '11h 59m']);
  for (const minutes of [0, 721, 1.5, -5]) {
    assert.throws(() => timeSpentOf(minutes), RangeError, String(minutes));
  }
});

test('started: the exact form with the offset of that local date and time, a 09:00 start on a spring-forward date, a start inside the skipped hour', () => {
  assert.equal(startedOf('2026-11-10', '09:00'), '2026-11-10T09:00:00.000+0200');
  assert.equal(startedOf('2026-07-01', '13:05'), '2026-07-01T13:05:00.000+0300');
  // Sofia springs forward on 2026-03-29 at 03:00 (+0200 to +0300): midnight is +0200, 09:00 is +0300.
  assert.equal(startedOf('2026-03-29', '00:30'), '2026-03-29T00:30:00.000+0200');
  assert.equal(startedOf('2026-03-29', '09:00'), '2026-03-29T09:00:00.000+0300');
  // 03:00 to 03:59 does not exist that day: the first valid minute after it, 04:00.
  assert.equal(startedOf('2026-03-29', '03:30'), '2026-03-29T04:00:00.000+0300');
  assert.equal(startedOf('2026-03-29', '03:00'), '2026-03-29T04:00:00.000+0300');
  assert.equal(startedOf('2026-03-29', '04:00'), '2026-03-29T04:00:00.000+0300');
  // Falling back on 2026-10-25 at 04:00: 03:30 happens twice; the first is taken.
  assert.equal(startedOf('2026-10-25', '03:30'), '2026-10-25T03:30:00.000+0300');
  assert.deepEqual(dayBounds('2026-03-29'), { after: Date.UTC(2026, 2, 28, 22), before: Date.UTC(2026, 2, 29, 21) });
});

// ---------- Approve's writes ----------

test('approve writes each add once through the hook: two worklogs with the exact arguments, the rows become Jira rows, the day is logged; a second approve writes nothing', async () => {
  const t = await setUp([row('r1', 'ABC-1', 60, 'review'), row('r2', 'ABC-2', 90, '')]);
  const day = await t.worklog.approve(DAY);
  assert.equal(day.state, 'logged');
  assert.deepEqual(states(day), [['r1', null, 'logged', null, '30001'], ['r2', null, 'logged', null, '30002']]);
  assert.deepEqual(day.rows[0]!.jira, { issue: 'ABC-1', minutes: 60, comment: 'review', worklog_id: '30001' });
  assert.equal(t.jira.writes, 2);
  const calls = await hookCalls();
  const bounds = dayBounds(DAY);
  assert.deepEqual(calls.map((call) => [call.tool_name, call.tool_input]), [
    [READ_TOOL, { name: LIST_WORKLOGS, cloudId: SITE, inputs: { issueIdOrKey: 'ABC-1', startedAfter: bounds.after, startedBefore: bounds.before, maxResults: 100 } }],
    [READ_TOOL, { name: LIST_WORKLOGS, cloudId: SITE, inputs: { issueIdOrKey: 'ABC-2', startedAfter: bounds.after, startedBefore: bounds.before, maxResults: 100 } }],
    [WRITE_TOOL, { name: ADD_WORKLOG, cloudId: SITE, inputs: { issueIdOrKey: 'ABC-1', timeSpent: '1h', started: '2026-11-10T09:00:00.000+0200', comment: 'review' } }],
    [WRITE_TOOL, { name: ADD_WORKLOG, cloudId: SITE, inputs: { issueIdOrKey: 'ABC-2', timeSpent: '1h 30m', started: '2026-11-10T10:00:00.000+0200', comment: '' } }],
  ]);
  // The session: the Atlassian server alone, no built-in tool, no setting sources, the limits per row.
  const options = t.seen.options!;
  assert.deepEqual([options.tools, options.settingSources, options.maxTurns], [[], [], WRITE_MAX_TURNS.base + 2 * WRITE_MAX_TURNS.perRow]);
  assert.deepEqual(options.mcp!.allowedTools, WORKLOG_ALLOWED_TOOLS);
  assert.deepEqual(Object.keys(options.mcp!.servers), ['atlassian']);
  await assert.rejects(t.worklog.approve(DAY), factoryError('day_not_open'));
  assert.equal(t.jira.writes, 2);
  assert.deepEqual((await t.worklog.list()).history.map((each) => [each.date, each.state]), [[DAY, 'logged']]);
});

test('the hook template accepts the factory\'s writes', { skip: noPython }, async () => {
  const t = await setUp([row('r1', 'ABC-1', 15), row('r2', 'ABC-2', 720, 'long day'), row('r3', 'ABC-3', 61)], { hook: TEMPLATE });
  const day = await t.worklog.approve(DAY);
  assert.deepEqual([day.state, t.jira.writes], ['logged', 3]);
});

test('the factory\'s check: a write that differs from its row in any field, a second write of a row, a worklogId, a visibility, another operation or tool is refused; the hook never sees them', async () => {
  const mutations: Array<(input: any) => void> = [
    (input) => { input.inputs.issueIdOrKey = 'ABC-9'; },
    (input) => { input.inputs.timeSpent = '60m'; },
    (input) => { input.inputs.started = '2026-11-10T09:00:00.000+02:00'; },
    (input) => { input.inputs.comment = 'review!'; },
    (input) => { input.cloudId = 'other.atlassian.net'; },
    (input) => { input.inputs.cloudId = SITE; },
    (input) => { delete input.cloudId; },
    (input) => { input.inputs.worklogId = '1'; },
    (input) => { input.inputs.visibility = { type: 'group', value: 'x' }; },
    (input) => { input.notify = false; },
    (input) => { input.name = 'deleteJiraIssueWorklog'; },
    (input) => { delete input.inputs.comment; },
  ];
  const changed = (input: unknown, mutate: (input: any) => void) => {
    const copy = structuredClone(input);
    mutate(copy);
    return copy;
  };
  const t = await setUp([row('r1', 'ABC-1', 60, 'review')], {
    script: {
      calls: ({ reads, writes }) => [
        ...reads,
        ...mutations.map((mutate) => ({ tool: WRITE_TOOL, input: changed(writes[0]!.input, mutate) })),
        { tool: READ_TOOL, input: { name: 'getJiraIssue', cloudId: SITE, inputs: { issueIdOrKey: 'ABC-1' } } },
        { tool: READ_TOOL, input: changed(reads[0]!.input, (input) => { input.inputs.issueIdOrKey = 'XYZ-1'; }) },
        { tool: READ_TOOL, input: changed(reads[0]!.input, (input) => { input.inputs.maxResults = 1000; }) },
        { tool: 'mcp__atlassian__executeDestructive', input: writes[0]!.input },
        { tool: 'mcp__atlassian__getJiraIssue', input: { cloudId: SITE, issueIdOrKey: 'ABC-1' } },
        writes[0]!,
        writes[0]!,
      ],
    },
  });
  const day = await t.worklog.approve(DAY);
  const answers = t.seen.answers;
  assert.equal(answers.length, 1 + mutations.length + 7);
  assert.deepEqual(answers[0], {});
  for (const [index, answer] of answers.slice(1, -2).entries()) {
    assert.match(refused(answer) ?? '', /refused/, String(index));
  }
  assert.match(refused(answers[1]), /do not equal a row to write/);
  assert.match(refused(answers[8]), /no worklogId and no visibility/);
  assert.match(refused(answers[9]), /no worklogId and no visibility/);
  assert.deepEqual(answers.at(-2), {});
  assert.match(refused(answers.at(-1)), /already written in this session/);
  // One write reached Jira and the hook (and the read); the row is written once.
  assert.equal(t.jira.writes, 1);
  assert.deepEqual((await hookCalls()).map((call) => call.tool_name), [READ_TOOL, WRITE_TOOL]);
  assert.deepEqual([day.state, states(day)], ['logged', [['r1', null, 'logged', null, '30001']]]);
});

test('a row with an empty comment is written with comment "", not without it; a write before its issue\'s read is refused', async () => {
  const t = await setUp([row('r1', 'ABC-1', 30, '')], {
    script: {
      calls: ({ reads, writes }) => {
        const bare = structuredClone(writes[0]!.input) as any;
        delete bare.inputs.comment;
        return [writes[0]!, ...reads, { ...writes[0]!, input: bare }, writes[0]!];
      },
    },
  });
  const day = await t.worklog.approve(DAY);
  assert.match(refused(t.seen.answers[0]), /read the worklogs of the day of ABC-1 first/);
  assert.deepEqual(t.seen.answers[1], {});
  assert.match(refused(t.seen.answers[2]), /do not equal a row to write/);
  assert.deepEqual(t.seen.answers[3], {});
  assert.equal(t.jira.writes, 1);
  assert.equal(day.state, 'logged');
});

test('the user\'s hook decides every call: a refusal or a failure refuses it, and the row ends failed with the hook\'s reason', async () => {
  for (const [hook, reason] of [[hooks.deny, /^Not allowed by your Atlassian allowlist: Worklog guard: not today\.$/], [hooks.fail, /failed \(exit 1\); the call is refused/]] as const) {
    const t = await setUp([row('r1', 'ABC-1', 60)], { hook });
    const day = await t.worklog.approve(DAY);
    assert.equal(t.jira.writes, 0);
    assert.equal(day.state, 'partly_logged');
    assert.equal(day.rows[0]!.result, 'failed');
    assert.match(day.rows[0]!.reason!, reason);
  }
  // A refusal of one row's write: the other row is written.
  const t = await setUp([row('r1', 'ABC-1', 60), row('r2', 'ABC-2', 30)], { hook: hooks.denyAbc2 });
  const day = await t.worklog.approve(DAY);
  assert.deepEqual(states(day), [['r1', null, 'logged', null, '30001'], ['r2', 'add', 'failed', 'Not allowed by your Atlassian allowlist: ABC-2 is closed', null]]);
});

test('a duplicate the read shows (the same instant in Jira\'s form, the same seconds) is not written and becomes a Jira row with the matched id', async () => {
  const jira = new FakeJira();
  jira.worklogs.set('ABC-1', [
    { id: '20000', started: '2026-11-10T07:00:00.000+0000', timeSpentSeconds: 1800 },
    { id: '20001', started: '2026-11-10T07:00:00.000+0000', timeSpentSeconds: 3600, comment: document('review') },
  ]);
  const t = await setUp([row('r1', 'ABC-1', 60, 'review'), row('r2', 'ABC-2', 30)], { jira });
  const day = await t.worklog.approve(DAY);
  assert.match(refused(t.seen.answers[2]), /Jira already has this worklog \(20001\)/);
  assert.equal(jira.writes, 1);
  assert.deepEqual(states(day), [['r1', null, 'logged', null, '20001'], ['r2', null, 'logged', null, '30001']]);
  assert.deepEqual(day.rows[0]!.jira, { issue: 'ABC-1', minutes: 60, comment: 'review', worklog_id: '20001' });
  assert.equal(day.state, 'logged');
});

test('a row that matches a worklog another row already holds is not written either: it ends failed and takes no id; a retry writes nothing', async () => {
  const jira = new FakeJira();
  jira.worklogs.set('ABC-2', [{ id: '20002', started: '2026-11-10T10:00:00.000+0200', timeSpentSeconds: 1800 }]);
  // r2 starts at 10:00 (after r1), as r3, which holds 20002.
  const held = row('r3', 'ABC-2', 30, 'kept', { origin: 'jira', started: '10:00', jira: { issue: 'ABC-2', minutes: 30, comment: 'kept', worklog_id: '20002' } });
  const t = await setUp([row('r1', 'ABC-1', 60, 'review'), row('r2', 'ABC-2', 30), held], { jira });
  const day = await t.worklog.approve(DAY);
  assert.match(refused(t.seen.answers[3]), /Jira already has this worklog \(20002\)/);
  assert.equal(jira.writes, 1);
  assert.equal(day.state, 'partly_logged');
  assert.deepEqual(states(day).map((each) => each.slice(0, 3).concat(each[4])), [['r1', null, 'logged', '30001'], ['r2', 'add', 'failed', null], ['r3', null, null, '20002']]);
  assert.match(day.rows[1]!.reason!, /^held by another row: Jira already has this worklog \(20002\), but another row of the day holds it\./);
  const retry = await t.worklog.approve(DAY);
  assert.equal(jira.writes, 1);
  assert.deepEqual([retry.state, retry.rows[1]!.result, retry.rows[1]!.jira], ['partly_logged', 'failed', null]);
});

test('a duplicate takes the comment Jira has: a different one leaves an update ("needs SF-335"), one the factory cannot read fails the row', async () => {
  const jira = new FakeJira();
  const unreadable = { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'unknownNode' }] }] };
  jira.worklogs.set('ABC-1', [{ id: '20001', started: '2026-11-10T09:00:00.000+0200', timeSpentSeconds: 3600, comment: document('Code review\nof the login') }]);
  jira.worklogs.set('ABC-2', [{ id: '20002', started: '2026-11-10T10:00:00.000+0200', timeSpentSeconds: 1800, comment: 'by hand' }]);
  jira.worklogs.set('ABC-3', [{ id: '20003', started: '2026-11-10T10:30:00.000+0200', timeSpentSeconds: 900, comment: unreadable }]);
  const t = await setUp([row('r1', 'ABC-1', 60, 'Code review\nof the login'), row('r2', 'ABC-2', 30, 'review'), row('r3', 'ABC-3', 15, 'x')], { jira });
  const day = await t.worklog.approve(DAY);
  assert.equal(jira.writes, 0);
  assert.deepEqual(states(day).slice(0, 2), [['r1', null, 'logged', null, '20001'], ['r2', 'update', 'logged', NOT_WRITTEN_YET, '20002']]);
  assert.deepEqual(day.rows[1]!.jira, { issue: 'ABC-2', minutes: 30, comment: 'by hand', worklog_id: '20002' });
  assert.deepEqual([day.rows[2]!.result, day.rows[2]!.jira], ['failed', null]);
  assert.match(day.rows[2]!.reason!, /^Jira already has this worklog \(20003\), but its comment is not a text of at most 500 characters the factory can read/);
  assert.equal(day.state, 'partly_logged');
});

test('two rows that are the same worklog (issue, start and time) in one approval: one write only, the other ends held; also when the writes come at once; a retry writes nothing', async () => {
  // Two meetings of ABC-1 at 14:00 for 30 minutes, with other comments.
  const meetings = () => [
    row('r1', 'ABC-1', 30, 'planning', { kind: 'meeting', started: '14:00' }),
    row('r2', 'ABC-1', 30, 'planning, part 2', { kind: 'meeting', started: '14:00' }),
  ];
  for (const concurrent of [false, true]) {
    const jira = new FakeJira();
    const t = await setUp(meetings(), { jira, script: { concurrent } });
    const day = await t.worklog.approve(DAY);
    assert.equal(jira.writes, 1, `concurrent: ${concurrent}`);
    assert.match(refused(t.seen.answers[2]), /row r1 writes the same worklog \(the same issue, start and time\) in this session/);
    assert.deepEqual(states(day).map((each) => each.slice(0, 3).concat(each[4])), [['r1', null, 'logged', '30001'], ['r2', 'add', 'failed', null]]);
    assert.match(day.rows[1]!.reason!, /^held by another row: row r1 is the same worklog/);
    const retry = await t.worklog.approve(DAY);
    assert.equal(jira.writes, 1);
    assert.deepEqual([retry.state, retry.rows[1]!.result, retry.rows[1]!.jira], ['partly_logged', 'failed', null]);
    assert.match(retry.rows[1]!.reason!, /^held by another row: Jira already has this worklog \(30001\)/);
  }
});

test('a row\'s failure reason comes from the factory, never from the model\'s words', async () => {
  // The model claims its own reasons; the factory refused one write (no read first) and never saw the other.
  const t = await setUp([row('r1', 'ABC-1', 60), row('r2', 'ABC-2', 30)], {
    script: {
      calls: ({ writes }) => [writes[0]!],
      outcome: () => ok({ rows: [
        { row: 'r1', result: 'failed', worklog_id: '', message: 'Jira says: the issue is closed' },
        { row: 'r2', result: 'failed', worklog_id: '', message: 'Jira says: you have no permission' },
      ] }),
    },
  });
  const day = await t.worklog.approve(DAY);
  assert.equal(t.jira.writes, 0);
  assert.deepEqual(day.rows.map((each) => each.reason), [
    'The factory refused its write: read the worklogs of the day of ABC-1 first (listJiraIssueWorklogs).',
    'not written: the session ended without a write of it that passed the checks',
  ]);
});

test('a passed write without a parseable id is failed as unconfirmed; the retry finds it through the read and writes nothing twice', async () => {
  const jira = new FakeJira();
  const t = await setUp([row('r1', 'ABC-1', 60), row('r2', 'ABC-2', 30)], { jira });
  // ABC-1's write reaches Jira, but its answer holds no id.
  jira.writeAnswer = (issue, inputs) => {
    if (issue !== 'ABC-1') {
      return undefined;
    }
    jira.add(issue, inputs);
    return [{ type: 'text', text: 'Worklog added.' }];
  };
  const first = await t.worklog.approve(DAY);
  jira.writeAnswer = undefined;
  assert.equal(first.state, 'partly_logged');
  assert.equal(first.rows[0]!.result, 'failed');
  assert.match(first.rows[0]!.reason!, /^unconfirmed: the write was sent, but Jira answered: Worklog added\./);
  assert.deepEqual(states(first)[1], ['r2', null, 'logged', null, '30002']);
  const writes = jira.writes;
  const retry = await t.worklog.approve(DAY);
  assert.equal(jira.writes, writes);
  assert.deepEqual([retry.state, states(retry)], ['logged', [['r1', null, 'logged', null, '30001'], ['r2', null, 'logged', null, '30002']]]);
});

test('an unconfirmed write keeps its row\'s issue, time and start until a retry checks Jira: a change of them, a move of its start by the rows before it, a removal or a delete is refused; its comment may change; the retry finds the write and writes nothing twice', async () => {
  const jira = new FakeJira();
  const t = await setUp([row('r1', 'ABC-1', 60), row('r2', 'ABC-2', 30)], { jira });
  // ABC-1's write reaches Jira, but its answer holds no id.
  jira.writeAnswer = (issue, inputs) => {
    if (issue !== 'ABC-1') {
      return undefined;
    }
    jira.add(issue, inputs);
    return [{ type: 'text', text: 'Worklog added.' }];
  };
  const first = await t.worklog.approve(DAY);
  jira.writeAnswer = undefined;
  const sent = { issue: 'ABC-1', minutes: 60, start: '09:00' };
  assert.deepEqual([first.rows[0]!.unconfirmed, first.rows[1]!.unconfirmed], [sent, undefined]);
  assert.match(first.rows[0]!.reason!, /until then the row's issue, time and start stay as they are\.$/);
  const r1 = { id: 'r1', issue: 'ABC-1', minutes: 60, comment: 'work', kind: 'task' };
  const r2 = { id: 'r2', issue: 'ABC-2', minutes: 30, comment: 'work', kind: 'task' };
  const kept = (detail: RegExp) => factoryError('invalid_row', detail);
  await assert.rejects(t.worklog.rows(DAY, [{ ...r1, minutes: 45 }, r2]),
    kept(/^Row r1 \(ABC-1\) may already be in Jira: its write was not confirmed\. Until approve runs again and checks Jira for it, the row keeps its issue ABC-1, its time of 60 minutes and its start 09:00\.$/));
  await assert.rejects(t.worklog.rows(DAY, [{ ...r1, issue: 'ABC-3' }, r2]), kept(/^Row r1 \(ABC-1\) may already be in Jira/));
  // A row moved or added before it moves its start.
  await assert.rejects(t.worklog.rows(DAY, [r2, r1]), kept(/its start 09:00, which this list moves to 09:30\.$/));
  await assert.rejects(t.worklog.rows(DAY, [{ issue: 'ABC-3', minutes: 15, comment: 'x', kind: 'task' }, r1, r2]), kept(/which this list moves to 09:15\.$/));
  await assert.rejects(t.worklog.rows(DAY, [r2]), kept(/the row is not left out\.$/));
  await assert.rejects(t.worklog.rows(DAY, [{ ...r1, deleted: true }, r2]), kept(/the row is not deleted\.$/));
  assert.deepEqual((await t.worklog.show(DAY)).rows.map((each) => [each.id, each.minutes, each.start]), [['r1', 60, '09:00'], ['r2', 30, '10:00']]);
  // Its comment, and the rows after it, may change.
  const edited = await t.worklog.rows(DAY, [{ ...r1, comment: 'login review' }, { ...r2, minutes: 45 }]);
  assert.deepEqual(edited.rows[0]!.unconfirmed, sent);
  const writes = jira.writes;
  const retry = await t.worklog.approve(DAY);
  assert.equal(jira.writes, writes);
  // r1 takes the write the read found; Jira has the comment it was written with, so the new one is an update.
  assert.deepEqual(states(retry), [['r1', 'update', 'logged', NOT_WRITTEN_YET, '30001'], ['r2', 'update', 'logged', NOT_WRITTEN_YET, '30002']]);
  assert.equal(retry.rows[0]!.unconfirmed, undefined);
  assert.equal((await t.worklog.rows(DAY, [{ ...r1, minutes: 45 }, { ...r2, minutes: 45 }])).rows[0]!.minutes, 45);
});

test('an interrupted add is unconfirmed too; a row stays unconfirmed while no retry can read Jira for it, and is free again once a read shows the write is not there', async () => {
  const jira = new FakeJira();
  const t = await setUp([row('r1', 'ABC-2', 60)], { jira, state: 'logging' });
  assert.deepEqual(await t.worklog.recoverInterrupted(), [DAY]);
  const sent = { issue: 'ABC-2', minutes: 60, start: '09:00' };
  assert.deepEqual((await t.worklog.show(DAY)).rows[0]!.unconfirmed, sent);
  const withHook = (hook: string) => saveRegistry({ workspaces: {}, worklog: { on: true, site: SITE, hook } }, t.configDir);
  // No hook: nothing is read. A hook that refuses every call: the read is refused too.
  for (const hook of [hooks.missing, hooks.deny]) {
    await withHook(hook);
    const day = await t.worklog.approve(DAY);
    assert.deepEqual([day.state, day.rows[0]!.result, day.rows[0]!.unconfirmed], ['partly_logged', 'failed', sent], hook);
  }
  await assert.rejects(t.worklog.rows(DAY, [{ id: 'r1', issue: 'ABC-2', minutes: 45, comment: 'work', kind: 'task' }]), factoryError('invalid_row', /may already be in Jira/));
  // The read passes and shows no such worklog; the hook refuses the write: the row is free again.
  await withHook(hooks.denyAbc2);
  const day = await t.worklog.approve(DAY);
  assert.equal(jira.writes, 0);
  assert.deepEqual([day.rows[0]!.result, day.rows[0]!.unconfirmed], ['failed', undefined]);
  assert.match(day.rows[0]!.reason!, /ABC-2 is closed/);
  assert.equal((await t.worklog.rows(DAY, [{ id: 'r1', issue: 'ABC-2', minutes: 45, comment: 'work', kind: 'task' }])).rows[0]!.minutes, 45);
});

test('an unconfirmed row is checked with the issue, time and start its write was sent with; a worklog found there whose comment it cannot take keeps it unconfirmed', async () => {
  const jira = new FakeJira();
  const unreadable = { type: 'doc', version: 1, content: [{ type: 'unknownNode' }] };
  jira.worklogs.set('ABC-1', [{ id: '20001', started: '2026-11-10T09:00:00.000+0200', timeSpentSeconds: 3600, comment: document('work') }]);
  jira.worklogs.set('ABC-2', [{ id: '20002', started: '2026-11-10T10:30:00.000+0200', timeSpentSeconds: 1800, comment: unreadable }]);
  // A day file whose rows no longer give r2 the start its write was sent with (09:00, not 09:30).
  const r2 = row('r2', 'ABC-1', 60, 'work', { result: 'failed', reason: 'interrupted', unconfirmed: { issue: 'ABC-1', minutes: 60, start: '09:00' } });
  const r3 = row('r3', 'ABC-2', 30, 'work', { result: 'failed', reason: 'interrupted', unconfirmed: { issue: 'ABC-2', minutes: 30, start: '10:30' } });
  const t = await setUp([row('r1', 'ABC-3', 30, 'x', { origin: 'jira', jira: { issue: 'ABC-3', minutes: 30, comment: 'x', worklog_id: '9' } }), r2, r3], { jira, state: 'partly_logged' });
  const day = await t.worklog.approve(DAY);
  assert.equal(jira.writes, 0);
  assert.deepEqual(states(day).slice(1), [['r2', null, 'logged', null, '20001'], ['r3', 'add', 'failed', day.rows[2]!.reason, null]]);
  assert.deepEqual(day.rows[2]!.unconfirmed, { issue: 'ABC-2', minutes: 30, start: '10:30' });
  assert.match(day.rows[2]!.reason!, /\(20002\), but its comment is not a text .* It may be this row's own write, so the row keeps its issue, time and start/);
});

test('Jira\'s comment is redacted before the day keeps it: a different one is kept redacted (an update), the same one as the row\'s stays the row\'s, one equal to the row\'s only once redacted fails the row', async () => {
  const secret = `sk-${'A'.repeat(24)}`;
  const jira = new FakeJira();
  jira.worklogs.set('ABC-1', [{ id: '20001', started: '2026-11-10T09:00:00.000+0200', timeSpentSeconds: 3600, comment: document(`deploy with ${secret}`) }]);
  jira.worklogs.set('ABC-2', [{ id: '20002', started: '2026-11-10T10:00:00.000+0200', timeSpentSeconds: 1800, comment: `key ${secret}` }]);
  jira.worklogs.set('ABC-3', [{ id: '20003', started: '2026-11-10T10:30:00.000+0200', timeSpentSeconds: 900, comment: `token ${secret}` }]);
  const t = await setUp([row('r1', 'ABC-1', 60, 'deploy'), row('r2', 'ABC-2', 30, `key ${secret}`), row('r3', 'ABC-3', 15, 'token [redacted]')], { jira });
  const day = await t.worklog.approve(DAY);
  assert.equal(jira.writes, 0);
  assert.deepEqual(states(day), [['r1', 'update', 'logged', NOT_WRITTEN_YET, '20001'], ['r2', null, 'logged', null, '20002'], ['r3', 'add', 'failed', day.rows[2]!.reason, null]]);
  assert.deepEqual(day.rows[0]!.jira, { issue: 'ABC-1', minutes: 60, comment: 'deploy with [redacted]', worklog_id: '20001' });
  assert.match(day.rows[2]!.reason!, /^Jira already has this worklog \(20003\), but its comment is not a text of at most 500 characters the factory can read and keep/);
  // The secret is only where the row's own comment already held it.
  const shown = JSON.stringify(await t.worklog.show(DAY));
  assert.equal(shown.split(secret).length - 1, JSON.stringify(day.rows[1]).split(secret).length - 1);
  assert.ok(!shown.includes(`deploy with ${secret}`) && !shown.includes(`token ${secret}`));
});

test('a read that shows more worklogs than it returned fails that issue\'s rows without a write', async () => {
  const jira = new FakeJira();
  jira.readTotal = (issue) => (issue === 'ABC-1' ? 150 : undefined);
  const t = await setUp([row('r1', 'ABC-1', 60), row('r2', 'ABC-1', 30), row('r3', 'ABC-2', 30)], { jira });
  const day = await t.worklog.approve(DAY);
  assert.equal(jira.writes, 1);
  assert.deepEqual(states(day), [['r1', 'add', 'failed', TOO_MANY, null], ['r2', 'add', 'failed', TOO_MANY, null], ['r3', null, 'logged', null, '30001']]);
  assert.equal(day.state, 'partly_logged');
});

test('a failed write ends partly_logged with Jira\'s message; the retry writes only what is left', async () => {
  const jira = new FakeJira();
  const t = await setUp([row('r1', 'ABC-1', 60), row('r2', 'ABC-2', 30)], { jira });
  jira.writeAnswer = (issue) => (issue === 'ABC-2' ? { errorMessages: ['Issue is closed.'], errors: {} } : undefined);
  const first = await t.worklog.approve(DAY);
  assert.equal(first.state, 'partly_logged');
  assert.deepEqual(states(first)[0], ['r1', null, 'logged', null, '30001']);
  assert.match(first.rows[1]!.reason!, /^unconfirmed: the write was sent, but Jira answered: Issue is closed\./);
  assert.deepEqual((await t.worklog.list()).open.map((each) => [each.date, each.state]), [[DAY, 'partly_logged']]);
  jira.writeAnswer = undefined;
  await writeFile(hookLog, '');
  const retry = await t.worklog.approve(DAY);
  assert.deepEqual((await hookCalls()).map((call) => [call.tool_name, call.tool_input.inputs.issueIdOrKey]), [[READ_TOOL, 'ABC-2'], [WRITE_TOOL, 'ABC-2']]);
  assert.deepEqual([retry.state, states(retry)], ['logged', [['r1', null, 'logged', null, '30001'], ['r2', null, 'logged', null, '30002']]]);
});

test('update, move and delete rows stay unwritten with "needs SF-335": with adds the day ends partly_logged; without adds it needs no site or hook', async () => {
  const jiraRow = (id: string, issue: string, over: Partial<Row>) => row(id, issue, 30, 'old', { origin: 'jira', jira: { issue, minutes: 30, comment: 'old', worklog_id: `9${id.slice(1)}` }, ...over });
  const others = [jiraRow('r2', 'ABC-2', { minutes: 45 }), jiraRow('r3', 'ABC-3', { issue: 'ABC-4' }), jiraRow('r4', 'ABC-5', { deleted: true })];
  const t = await setUp([row('r1', 'ABC-1', 60), ...others]);
  const day = await t.worklog.approve(DAY);
  assert.deepEqual(states(day), [
    ['r1', null, 'logged', null, '30001'], ['r2', 'update', null, NOT_WRITTEN_YET, '92'], ['r3', 'move', null, NOT_WRITTEN_YET, '93'], ['r4', 'delete', null, NOT_WRITTEN_YET, '94'],
  ]);
  assert.equal(day.state, 'partly_logged');
  // Only update, move or delete rows, no site and no hook: no session, partly_logged.
  const u = await setUp(others, { site: null, hook: null });
  const only = await u.worklog.approve(DAY);
  assert.deepEqual([only.state, u.seen.prompt, only.rows.map((each) => each.reason)], ['partly_logged', undefined, [NOT_WRITTEN_YET, NOT_WRITTEN_YET, NOT_WRITTEN_YET]]);
});

test('without site or hook an approve with writes is refused (worklog_jira_unset) and writes nothing; one without writes closes the day', async () => {
  for (const unset of [{ site: null }, { hook: null }]) {
    const t = await setUp([row('r1', 'ABC-1', 60)], unset);
    await assert.rejects(t.worklog.approve(DAY), factoryError('worklog_jira_unset', /"site" .*and "hook"/));
    assert.equal((await t.worklog.show(DAY)).state, 'pending');
    assert.equal(t.seen.prompt, undefined);
  }
  const empty = await setUp([], { site: null, hook: null });
  assert.equal((await empty.worklog.approve(DAY)).state, 'logged');
  const inJira = await setUp([row('r1', 'ABC-1', 60, 'w', { origin: 'jira', jira: { issue: 'ABC-1', minutes: 60, comment: 'w', worklog_id: '1' } })], { site: null, hook: null });
  assert.equal((await inJira.worklog.approve(DAY)).state, 'logged');
});

test('one write at a time per day: while the day is logging a second approve, the rows, dismiss and a run are day_busy; close stops the session', async () => {
  let entered!: () => void;
  const inside = new Promise<void>((resolve) => { entered = resolve; });
  const t = await setUp([row('r1', 'ABC-1', 60)], {
    script: {
      outcome: async (options) => {
        entered();
        await new Promise((resolve) => options.signal.addEventListener('abort', resolve, { once: true }));
        return { ok: false, message: 'The worklog session failed: aborted', model: null, startedAt: '', endedAt: '' };
      },
    },
  });
  const approving = t.worklog.approve(DAY);
  await inside;
  assert.equal((await t.worklog.show(DAY)).state, 'logging');
  await assert.rejects(t.worklog.approve(DAY), factoryError('day_busy', /being written to Jira; one write at a time\. Wait for them to end\./));
  await assert.rejects(t.worklog.rows(DAY, []), factoryError('day_busy'));
  await assert.rejects(t.worklog.dismiss(DAY, 'other'), factoryError('day_busy'));
  await assert.rejects(t.worklog.start(DAY), factoryError('day_busy'));
  // A tick's recovery leaves the running writes alone.
  assert.deepEqual(await t.worklog.recoverInterrupted(), []);
  t.worklog.close();
  const day = await approving;
  // The write was sent and confirmed before the stop: it counts.
  assert.deepEqual([day.state, states(day)], ['logged', [['r1', null, 'logged', null, '30001']]]);
});

test('a session failure ends partly_logged with the reason on every add not confirmed: no hook, a hook not executable, no output, the server not connected', async () => {
  const cases: Array<[string, Parameters<typeof setUp>[1], RegExp]> = [
    ['no hook', { hook: hooks.missing }, /^The worklog's "hook" is not an executable file; nothing is written without it\.$/],
    ['not executable', { hook: hooks.noExec }, /not an executable file/],
    ['no output', { script: { calls: () => [], outcome: () => ({ ok: false, message: 'The worklog session returned no structured output.', model: null, startedAt: '', endedAt: '' }) } }, /^The worklog session returned no structured output\.$/],
    ['not connected', { script: { init: 'needs-auth', calls: () => [], outcome: () => ok({ rows: [] }) } }, /^The Atlassian MCP server is not connected \(needs-auth\)/],
  ];
  for (const [name, options, reason] of cases) {
    const t = await setUp([row('r1', 'ABC-1', 60), row('r2', 'ABC-2', 30)], options);
    const day = await t.worklog.approve(DAY);
    assert.equal(day.state, 'partly_logged', name);
    assert.equal(t.jira.writes, 0, name);
    for (const each of day.rows) {
      assert.deepEqual([each.result, each.jira], ['failed', null], name);
      assert.match(each.reason!, reason, name);
    }
  }
});

test('a timeout stops the session: the writes confirmed before it count, the others fail with the timeout', async () => {
  const { writeWorklogs } = await import('../src/worklog-jira.js');
  const jira = new FakeJira();
  const { session } = fakeSession(jira, {
    calls: ({ reads, writes }) => [...reads, writes[0]!],
    outcome: async (options) => {
      await new Promise((resolve) => options.signal.addEventListener('abort', resolve, { once: true }));
      return { ok: false, message: 'aborted', model: null, startedAt: '', endedAt: '' };
    },
  });
  // The timeout's timer does not hold the process: this one does, until the session ends.
  const alive = setInterval(() => undefined, 100);
  try {
    const result = await writeWorklogs({
      date: DAY, site: SITE, hook: hooks.pass, held: [], claudePath: undefined, model: undefined, session, timeoutMs: 1000,
      rows: [{ id: 'r1', issue: 'ABC-1', minutes: 60, comment: '', start: '09:00' }, { id: 'r2', issue: 'ABC-2', minutes: 30, comment: '', start: '10:00' }],
    });
    assert.deepEqual(result, {
      failure: 'The worklog session took longer than 1 s and was stopped.',
      rows: [{ row: 'r1', result: 'written', worklog_id: '30001' }, { row: 'r2', result: 'failed', reason: 'The worklog session took longer than 1 s and was stopped.', unconfirmed: false }],
    });
  } finally {
    clearInterval(alive);
  }
});

test('a logging day found at start becomes partly_logged, its adds "interrupted"; off, it stays', async () => {
  const t = await setUp([row('r1', 'ABC-1', 60), row('r2', 'ABC-2', 30, 'x', { origin: 'jira', jira: { issue: 'ABC-2', minutes: 30, comment: 'x', worklog_id: '5' }, result: 'logged' })], { state: 'logging' });
  await assert.rejects(t.worklog.approve(DAY), factoryError('day_busy', /interrupted/));
  await saveRegistry({ workspaces: {}, worklog: { on: false } }, t.configDir);
  assert.deepEqual(await t.worklog.recoverInterrupted(), []);
  await saveRegistry({ workspaces: {}, worklog: { on: true, site: SITE, hook: hooks.pass } }, t.configDir);
  assert.deepEqual(await t.worklog.recoverInterrupted(), [DAY]);
  const day = await t.worklog.show(DAY);
  assert.equal(day.state, 'partly_logged');
  assert.equal(day.rows[0]!.result, 'failed');
  assert.match(day.rows[0]!.reason!, /^interrupted/);
  assert.deepEqual([day.rows[1]!.result, day.rows[1]!.reason], ['logged', null]);
  // The retry reads first and writes the add.
  const retry = await t.worklog.approve(DAY);
  assert.deepEqual([retry.state, states(retry)[0]], ['logged', ['r1', null, 'logged', null, '30001']]);
});

test('Generate now does not take a partly_logged day; the rows and dismiss do; an approved day stays approved and closed', async () => {
  const t = await setUp([row('r1', 'ABC-1', 60)], { state: 'partly_logged' });
  await assert.rejects(t.worklog.start(DAY), factoryError('day_not_open', /is partly_logged; a run takes only a day that is pending or failed/));
  const edited = await t.worklog.rows(DAY, [{ id: 'r1', issue: 'ABC-1', minutes: 45, comment: 'work', kind: 'task' }]);
  assert.equal(edited.rows[0]!.minutes, 45);
  assert.equal((await t.worklog.dismiss(DAY, 'by_hand')).state, 'dismissed');
  const old = await setUp([row('r1', 'ABC-1', 60)], { state: 'approved' });
  await assert.rejects(old.worklog.approve(DAY), factoryError('day_not_open'));
  assert.equal((await old.worklog.show(DAY)).state, 'approved');
});
