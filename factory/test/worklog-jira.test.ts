// Approve's writes to Jira (src/worklog-jira.ts through src/worklog.ts) with the SDK session faked
// at the boundary (a model that makes the prompt's calls, a fake Jira that answers them) and real
// allowlist hooks (sh scripts of the test, and the repository's hook template run with python3):
// the writes once each, the factory's own check of every call, the user's hook on every call, the
// duplicates the read shows, the unconfirmed writes, the read that shows too many, the session's
// failures, the retry, the states and the recovery, the timeSpent and started forms, the updates
// of rows in Jira (the read's verdict, the refused calls, the unsure snapshots, the ids), and their
// deletes and moves (the 0h edit, Jira's ways with it, the read that confirms it, a move's order,
// the retries), and the worklogs' authors (only the user's own worklogs are matched, updated or
// deleted; a colleague's or one without a readable author never is).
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
  ADD_WORKLOG, dayBounds, LIST_WORKLOGS, NOT_A_DELETE, NOT_AN_UPDATE, NOT_OWNED, OWNER_UNREADABLE, READ_TOOL, startedOf, timeSpentOf, TOO_MANY, WORKLOG_ALLOWED_TOOLS, WRITE_MAX_TURNS, WRITE_TOOL, type WorklogSession,
  type WriteOutput, writeWorklogs,
} from '../src/worklog-jira.js';
import { type Day, newDay, type Row } from '../src/worklog-store.js';
import { Worklog } from '../src/worklog.js';

const SITE = 'example.atlassian.net';
// The user's Jira accountId (the jira_account_id setting), and a colleague's.
const ME = '712020:0f1e2d3c-4b5a-6789-abcd-ef0123456789';
const COLLEAGUE = '712020:99887766-5544-3322-1100-ffeeddccbbaa';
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
// A row in Jira with the given worklog id: its snapshot the row's own values, changed by snapshot.
const jiraRow = (id: string, issue: string, minutes: number, comment: string, worklogId: string, snapshot: Partial<NonNullable<Row['jira']>> = {}, over: Partial<Row> = {}): Row =>
  row(id, issue, minutes, comment, { origin: 'jira', result: 'logged', jira: { issue, minutes, comment, worklog_id: worklogId, ...snapshot }, ...over });

// ---------- A fake Jira and a model that makes the prompt's calls ----------

// A worklog as Jira stores it; one without an author key is the user's (the read answers it with
// author.accountId ME), an author given (also undefined) is answered as it is.
interface JiraWorklog { id: string; started: string; timeSpentSeconds: number; comment?: unknown; author?: unknown }
const byColleague = { author: { accountId: COLLEAGUE, displayName: 'A colleague' } };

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
  // Jira's other ways with a 0h edit: it removes the worklog and answers without it, or it refuses 0h.
  removeOnDelete = false;
  refuseZero = false;

  answer(tool: string, input: any): unknown {
    const { issueIdOrKey: issue } = input.inputs;
    if (tool === READ_TOOL) {
      const list = (this.worklogs.get(issue) ?? []).map((worklog) => ({ author: { accountId: ME, displayName: 'Me' }, ...worklog }));
      return [{ type: 'text', text: JSON.stringify({ startAt: 0, maxResults: 100, total: this.readTotal?.(issue) ?? list.length, worklogs: list }) }];
    }
    this.writes += 1;
    const override = this.writeAnswer?.(issue, input.inputs);
    if (override !== undefined) {
      return override;
    }
    if (input.inputs.worklogId !== undefined && input.inputs.timeSpent === '0h') {
      return this.zero(issue, input.inputs.worklogId);
    }
    if (input.inputs.worklogId !== undefined) {
      const updated = this.update(issue, input.inputs);
      return updated === undefined ? { errorMessages: ['Worklog not found.'], errors: {} } : { content: [{ type: 'text', text: JSON.stringify({ ...updated, issueId: '10' }) }] };
    }
    return { content: [{ type: 'text', text: JSON.stringify({ ...this.add(issue, input.inputs), issueId: '10' }) }] };
  }

  // A new worklog of the issue, as Jira stores it.
  add(issue: string, inputs: { timeSpent: string; started: string; comment: string }): JiraWorklog {
    const worklog = { id: String(this.nextId++), started: inputs.started, timeSpentSeconds: secondsOf(inputs.timeSpent), ...(inputs.comment !== '' ? { comment: document(inputs.comment) } : {}) };
    this.worklogs.set(issue, [...(this.worklogs.get(issue) ?? []), worklog]);
    return worklog;
  }

  // An edit of a worklog the issue holds: its seconds and comment set, its start kept; undefined
  // when the issue holds no worklog with that id.
  update(issue: string, inputs: { worklogId: string; timeSpent: string; comment: string }): JiraWorklog | undefined {
    const worklog = (this.worklogs.get(issue) ?? []).find((each) => each.id === inputs.worklogId);
    if (worklog === undefined) {
      return undefined;
    }
    worklog.timeSpentSeconds = secondsOf(inputs.timeSpent);
    if (inputs.comment !== '') {
      worklog.comment = document(inputs.comment);
    } else {
      delete worklog.comment;
    }
    return worklog;
  }

  // A 0h edit of a worklog the issue holds: set to 0 seconds and answered with it (or removed and
  // answered without it, or refused, by the switches).
  zero(issue: string, worklogId: string): unknown {
    if (this.refuseZero) {
      return { errorMessages: ['Worklog time spent must be more than 0.'], errors: {} };
    }
    const list = this.worklogs.get(issue) ?? [];
    const worklog = list.find((each) => each.id === worklogId);
    if (worklog === undefined) {
      return { errorMessages: ['Worklog not found.'], errors: {} };
    }
    if (this.removeOnDelete) {
      this.worklogs.set(issue, list.filter((each) => each !== worklog));
      return [{ type: 'text', text: 'Worklog deleted.' }];
    }
    worklog.timeSpentSeconds = 0;
    return { content: [{ type: 'text', text: JSON.stringify({ ...worklog, issueId: '10' }) }] };
  }
}

// The seconds of a timeSpent such as 1h 30m.
function secondsOf(timeSpent: string): number {
  const [, hours = '0', minutes = '0'] = /^(?:(\d+)h)? ?(?:(\d+)m)?$/.exec(timeSpent) ?? [];
  return (Number(hours) * 60 + Number(minutes)) * 60;
}

interface Call { tool: string; input: unknown }

// The calls of the prompt: the JSON after each read line and each "Row rN:" line; the writes keep
// the read after a delete ("Row rN, the read after its delete:") in its place, without a row.
interface Prompted { reads: Call[]; writes: Array<Call & { row?: string }> }
function promptCalls(prompt: string): Prompted {
  const reads: Call[] = [];
  const writes: Prompted['writes'] = [];
  for (const line of prompt.split('\n')) {
    const write = /^ {3}Row (r\d+): (\{.*\})$/.exec(line);
    const after = /^ {3}Row r\d+, the read after its delete: (\{.*\})$/.exec(line);
    if (write !== null) {
      writes.push({ row: write[1]!, tool: WRITE_TOOL, input: JSON.parse(write[2]!) });
    } else if (after !== null) {
      writes.push({ tool: READ_TOOL, input: JSON.parse(after[1]!) });
    } else if (/^ {3}\{/.test(line)) {
      reads.push({ tool: READ_TOOL, input: JSON.parse(line.trim()) });
    }
  }
  return { reads, writes };
}

interface Script {
  init?: string;
  // The calls the model makes: the prompt's by default; given, they replace them.
  calls?: (prompt: Prompted) => Call[];
  // The calls after the leading reads are made all at once (the reads one by one), not one after another.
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
        // The model's own report: a move's add replaces its delete's.
        const text = JSON.stringify(response);
        const inputs = (call.input as { inputs?: { worklogId?: string; timeSpent?: string } }).inputs;
        const result = inputs?.timeSpent === '0h' ? 'deleted' : inputs?.worklogId !== undefined ? 'updated' : 'written';
        const id = result === 'deleted' ? inputs!.worklogId! : /\\"id\\":\\"(\d+)\\"/.exec(text)?.[1] ?? '';
        output.rows = [...output.rows.filter((entry) => entry.row !== row), { row, result, worklog_id: id, message: '' }];
      }
    };
    if (script.concurrent === true) { // the leading reads one by one, then every other call at once
      const lead = calls.findIndex((call) => call.tool !== READ_TOOL);
      const reads = lead === -1 ? calls.length : lead;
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

// A worklog on, with the site, the given hook and the user's accountId (ME), over the fake session;
// the day written as given.
async function setUp(rows: Row[], options: { hook?: string | null; site?: string | null; accountId?: string | null; jira?: FakeJira; script?: Script; state?: Day['state'] } = {}) {
  const state = await mkdtemp(join(temp, 'state-'));
  const configDir = join(state, 'config');
  const command = await script(`propose-${state.slice(-6)}.sh`, 'exit 0');
  const hook = options.hook === undefined ? hooks.pass : options.hook;
  const site = options.site === undefined ? SITE : options.site;
  const accountId = options.accountId === undefined ? ME : options.accountId;
  await saveRegistry({
    workspaces: {}, worklog: { on: true, command, ...(site !== null ? { site } : {}), ...(hook !== null ? { hook } : {}), ...(accountId !== null ? { jira_account_id: accountId } : {}) },
  }, configDir);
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

test('the hook template accepts the factory\'s writes: adds, an update, a delete and a move', { skip: noPython }, async () => {
  const jira = new FakeJira();
  jira.worklogs.set('ABC-4', [{ id: '20004', started: '2026-11-10T08:00:00.000+0200', timeSpentSeconds: 1800, comment: 'old' }]);
  jira.worklogs.set('ABC-5', [{ id: '20005', started: '2026-11-10T07:00:00.000+0200', timeSpentSeconds: 900 }]);
  jira.worklogs.set('ABC-6', [{ id: '20006', started: '2026-11-10T07:30:00.000+0200', timeSpentSeconds: 1800 }]);
  const update = jiraRow('r4', 'ABC-4', 45, 'changed', '20004', { minutes: 30, comment: 'old' }, { started: '08:00' });
  const deleted = jiraRow('r5', 'ABC-5', 15, '', '20005', {}, { started: '07:00', deleted: true });
  const moved = jiraRow('r6', 'ABC-7', 30, 'moved', '20006', { issue: 'ABC-6' }, { started: '07:30' });
  const t = await setUp([row('r1', 'ABC-1', 15), row('r2', 'ABC-2', 720, 'long day'), row('r3', 'ABC-3', 61), update, deleted, moved], { hook: TEMPLATE, jira });
  const day = await t.worklog.approve(DAY);
  assert.deepEqual([day.state, t.jira.writes, states(day).slice(3)], ['logged', 7, [['r4', null, 'logged', null, '20004'], ['r6', null, 'logged', null, '30004']]]);
  assert.deepEqual(jira.worklogs.get('ABC-4'), [{ id: '20004', started: '2026-11-10T08:00:00.000+0200', timeSpentSeconds: 2700, comment: document('changed') }]);
  assert.deepEqual([jira.worklogs.get('ABC-5')![0]!.timeSpentSeconds, jira.worklogs.get('ABC-6')![0]!.timeSpentSeconds], [0, 0]);
  assert.deepEqual(jira.worklogs.get('ABC-7'), [{ id: '30004', started: '2026-11-10T07:30:00.000+0200', timeSpentSeconds: 1800, comment: document('moved') }]);
});

test('the factory\'s check: a write that differs from its row in any field, a second write of a row, a worklogId that is no update of a row, a visibility, another operation or tool is refused; the hook never sees them', async () => {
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
  assert.match(refused(answers[8]), /the arguments do not equal an update of a row, exactly/);
  assert.match(refused(answers[9]), /this session never sets a worklog's visibility/);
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

test('a duplicate takes the comment Jira has: a different one leaves an update, which the next approve writes with the row\'s comment; one the factory cannot read fails the row', async () => {
  const jira = new FakeJira();
  const unreadable = { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'unknownNode' }] }] };
  jira.worklogs.set('ABC-1', [{ id: '20001', started: '2026-11-10T09:00:00.000+0200', timeSpentSeconds: 3600, comment: document('Code review\nof the login') }]);
  jira.worklogs.set('ABC-2', [{ id: '20002', started: '2026-11-10T10:00:00.000+0200', timeSpentSeconds: 1800, comment: 'by hand' }]);
  jira.worklogs.set('ABC-3', [{ id: '20003', started: '2026-11-10T10:30:00.000+0200', timeSpentSeconds: 900, comment: unreadable }]);
  const t = await setUp([row('r1', 'ABC-1', 60, 'Code review\nof the login'), row('r2', 'ABC-2', 30, 'review'), row('r3', 'ABC-3', 15, 'x')], { jira });
  const day = await t.worklog.approve(DAY);
  assert.equal(jira.writes, 0);
  assert.deepEqual(states(day).slice(0, 2), [['r1', null, 'logged', null, '20001'], ['r2', 'update', 'logged', null, '20002']]);
  assert.deepEqual(day.rows[1]!.jira, { issue: 'ABC-2', minutes: 30, comment: 'by hand', worklog_id: '20002' });
  assert.deepEqual([day.rows[2]!.result, day.rows[2]!.jira], ['failed', null]);
  assert.match(day.rows[2]!.reason!, /^Jira already has this worklog \(20003\), but its comment is not a text of at most 500 characters the factory can read/);
  assert.equal(day.state, 'partly_logged');
  // The session that found it did not list the update; the next approve writes the row's comment over Jira's.
  assert.ok(!/^ {3}Row r\d+: .*"worklogId"/m.test(t.seen.prompt!));
  await writeFile(hookLog, '');
  const retry = await t.worklog.approve(DAY);
  assert.equal(jira.writes, 1);
  assert.deepEqual((await hookCalls()).filter((call) => call.tool_name === WRITE_TOOL).map((call) => call.tool_input), [
    { name: ADD_WORKLOG, cloudId: SITE, inputs: { issueIdOrKey: 'ABC-2', worklogId: '20002', timeSpent: '30m', comment: 'review' } },
  ]);
  assert.deepEqual(states(retry).slice(0, 2), [['r1', null, 'logged', null, '20001'], ['r2', null, 'logged', null, '20002']]);
  assert.deepEqual(retry.rows[1]!.jira, { issue: 'ABC-2', minutes: 30, comment: 'review', worklog_id: '20002' });
  assert.equal(jira.worklogs.get('ABC-2')![0]!.started, '2026-11-10T10:00:00.000+0200');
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

test('an unconfirmed write keeps its row\'s issue, time and start until a retry checks Jira: a change of them, a move of its start by the rows before it, a removal or a delete is refused; its comment may change; the retry finds the write and writes nothing twice, and updates a written row whose time changed', async () => {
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
  await writeFile(hookLog, '');
  const retry = await t.worklog.approve(DAY);
  // One write more: r2's update; r1's add is not written twice.
  assert.equal(jira.writes, writes + 1);
  assert.deepEqual((await hookCalls()).filter((call) => call.tool_name === WRITE_TOOL).map((call) => call.tool_input.inputs), [{ issueIdOrKey: 'ABC-2', worklogId: '30002', timeSpent: '45m', comment: 'work' }]);
  // r1 takes the write the read found; Jira has the comment it was written with, so the new one is an update for the next approve.
  assert.deepEqual(states(retry), [['r1', 'update', 'logged', null, '30001'], ['r2', null, 'logged', null, '30002']]);
  assert.equal(retry.rows[0]!.unconfirmed, undefined);
  assert.equal((await t.worklog.rows(DAY, [{ ...r1, minutes: 45 }, { ...r2, minutes: 45 }])).rows[0]!.minutes, 45);
});

test('an interrupted add is unconfirmed too; a row stays unconfirmed while no retry can read Jira for it, and is free again once a read shows the write is not there', async () => {
  const jira = new FakeJira();
  const t = await setUp([row('r1', 'ABC-2', 60)], { jira, state: 'logging' });
  assert.deepEqual(await t.worklog.recoverInterrupted(), [DAY]);
  const sent = { issue: 'ABC-2', minutes: 60, start: '09:00' };
  assert.deepEqual((await t.worklog.show(DAY)).rows[0]!.unconfirmed, sent);
  const withHook = (hook: string) => saveRegistry({ workspaces: {}, worklog: { on: true, site: SITE, hook, jira_account_id: ME } }, t.configDir);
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
  assert.deepEqual(states(day), [['r1', 'update', 'logged', null, '20001'], ['r2', null, 'logged', null, '20002'], ['r3', 'add', 'failed', day.rows[2]!.reason, null]]);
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

test('adds, updates, moves and deletes are all written and the day ends logged; a day with only updates, only deletes or only moves needs the site and the hook', async () => {
  const old = (id: string, issue: string, over: Partial<Row>) => row(id, issue, 30, 'old', { origin: 'jira', jira: { issue, minutes: 30, comment: 'old', worklog_id: `9${id.slice(1)}` }, ...over });
  const update = old('r2', 'ABC-2', { minutes: 45 });
  const move = old('r3', 'ABC-3', { issue: 'ABC-4' });
  const remove = old('r4', 'ABC-5', { deleted: true });
  const jira = new FakeJira();
  jira.worklogs.set('ABC-2', [{ id: '92', started: '2026-11-10T10:00:00.000+0200', timeSpentSeconds: 1800, comment: document('old') }]);
  jira.worklogs.set('ABC-3', [{ id: '93', started: '2026-11-10T10:30:00.000+0200', timeSpentSeconds: 1800, comment: document('old') }]);
  jira.worklogs.set('ABC-5', [{ id: '94', started: '2026-11-10T11:00:00.000+0200', timeSpentSeconds: 1800, comment: document('old') }]);
  const t = await setUp([row('r1', 'ABC-1', 60), update, move, remove], { jira });
  const day = await t.worklog.approve(DAY);
  assert.deepEqual([day.state, states(day)], ['logged', [['r1', null, 'logged', null, '30001'], ['r2', null, 'logged', null, '92'], ['r3', null, 'logged', null, '30002']]]);
  assert.deepEqual(day.rows[2]!.jira, { issue: 'ABC-4', minutes: 30, comment: 'old', worklog_id: '30002' });
  assert.deepEqual(jira.worklogs.get('ABC-2'), [{ id: '92', started: '2026-11-10T10:00:00.000+0200', timeSpentSeconds: 2700, comment: document('old') }]);
  assert.deepEqual([jira.worklogs.get('ABC-3')![0]!.timeSpentSeconds, jira.worklogs.get('ABC-5')![0]!.timeSpentSeconds], [0, 0]);
  // Only an update, only a delete or only a move, without the site, the hook or the accountId: refused, nothing sent, the day stays pending.
  for (const rows of [[update], [remove], [move]]) {
    for (const unset of [{ site: null }, { hook: null }, { accountId: null }]) {
      const u = await setUp(rows, unset);
      await assert.rejects(u.worklog.approve(DAY), factoryError('worklog_jira_unset', /^Approve writes 1 worklog to Jira and needs/));
      assert.deepEqual([(await u.worklog.show(DAY)).state, u.seen.prompt, u.jira.writes], ['pending', undefined, 0]);
    }
  }
});

// ---------- Updates ----------

const AT_9 = '2026-11-10T09:00:00.000+0200';
const AT_11 = '2026-11-10T11:00:00.000+0200';

test('approve updates each Jira row whose time or comment changed once, with exactly the update\'s inputs (no started): the rows end logged with their values as the snapshot, the day logged, the starts in Jira as they were', async () => {
  const jira = new FakeJira();
  jira.worklogs.set('ABC-1', [{ id: '20001', started: AT_9, timeSpentSeconds: 1800, comment: document('old') }]);
  jira.worklogs.set('ABC-2', [{ id: '20002', started: AT_11, timeSpentSeconds: 3600, comment: 'call' }]);
  const t = await setUp([
    jiraRow('r1', 'ABC-1', 45, 'old', '20001', { minutes: 30 }, { started: '09:00' }),
    jiraRow('r2', 'ABC-2', 60, 'planning call', '20002', { comment: 'call' }, { started: '11:00' }),
  ], { jira });
  const day = await t.worklog.approve(DAY);
  assert.deepEqual([day.state, states(day)], ['logged', [['r1', null, 'logged', null, '20001'], ['r2', null, 'logged', null, '20002']]]);
  assert.deepEqual(day.rows.map((each) => each.jira), [
    { issue: 'ABC-1', minutes: 45, comment: 'old', worklog_id: '20001' }, { issue: 'ABC-2', minutes: 60, comment: 'planning call', worklog_id: '20002' },
  ]);
  assert.equal(jira.writes, 2);
  const bounds = dayBounds(DAY);
  assert.deepEqual((await hookCalls()).map((call) => [call.tool_name, call.tool_input]), [
    [READ_TOOL, { name: LIST_WORKLOGS, cloudId: SITE, inputs: { issueIdOrKey: 'ABC-1', startedAfter: bounds.after, startedBefore: bounds.before, maxResults: 100 } }],
    [READ_TOOL, { name: LIST_WORKLOGS, cloudId: SITE, inputs: { issueIdOrKey: 'ABC-2', startedAfter: bounds.after, startedBefore: bounds.before, maxResults: 100 } }],
    [WRITE_TOOL, { name: ADD_WORKLOG, cloudId: SITE, inputs: { issueIdOrKey: 'ABC-1', worklogId: '20001', timeSpent: '45m', comment: 'old' } }],
    [WRITE_TOOL, { name: ADD_WORKLOG, cloudId: SITE, inputs: { issueIdOrKey: 'ABC-2', worklogId: '20002', timeSpent: '1h', comment: 'planning call' } }],
  ]);
  assert.match(t.seen.prompt!, /^ {3}Row r1: \{"name":"addOrEditJiraIssueWorklog","cloudId":"example\.atlassian\.net","inputs":\{"issueIdOrKey":"ABC-1","worklogId":"20001","timeSpent":"45m","comment":"old"\}\}$/m);
  assert.match(t.seen.prompt!, /; updated with the worklogId of its update when the answer shows that worklog/);
  assert.deepEqual(t.seen.options!.maxTurns, WRITE_MAX_TURNS.base + 2 * WRITE_MAX_TURNS.perRow);
  assert.deepEqual([jira.worklogs.get('ABC-1'), jira.worklogs.get('ABC-2')], [
    [{ id: '20001', started: AT_9, timeSpentSeconds: 2700, comment: document('old') }], [{ id: '20002', started: AT_11, timeSpentSeconds: 3600, comment: document('planning call') }],
  ]);
  await assert.rejects(t.worklog.approve(DAY), factoryError('day_not_open'));
  assert.equal(jira.writes, 2);
});

test('the read decides an update first: a worklog the read does not show fails it with its reason, one Jira already has with the row\'s time and comment is updated, a read with too many worklogs fails it; none of them is sent', async () => {
  const jira = new FakeJira();
  jira.worklogs.set('ABC-1', [{ id: '20009', started: AT_9, timeSpentSeconds: 1800 }]);
  jira.worklogs.set('ABC-2', [{ id: '20002', started: AT_11, timeSpentSeconds: 2700, comment: document('done') }]);
  jira.readTotal = (issue) => (issue === 'ABC-3' ? 150 : undefined);
  const t = await setUp([
    jiraRow('r1', 'ABC-1', 45, 'x', '20001', { minutes: 30 }),
    jiraRow('r2', 'ABC-2', 45, 'done', '20002', { minutes: 30 }),
    jiraRow('r3', 'ABC-3', 45, 'x', '20003', { minutes: 30 }),
  ], { jira });
  const day = await t.worklog.approve(DAY);
  assert.equal(jira.writes, 0);
  const missing = 'worklog 20001 is not in Jira on this day: delete this row, or put the worklog back in Jira and approve again';
  assert.deepEqual(states(day), [['r1', 'update', 'failed', missing, '20001'], ['r2', null, 'logged', null, '20002'], ['r3', 'update', 'failed', TOO_MANY, '20003']]);
  assert.deepEqual(day.rows.map((each) => each.jira?.minutes), [30, 45, 30]);
  assert.equal(day.rows[1]!.jira!.unsure, undefined);
  assert.equal(day.state, 'partly_logged');
  // The factory refused each call, and the hook saw only the reads.
  assert.deepEqual(t.seen.answers.slice(3).map(refused), [
    `The factory refused this call: ${missing}.`,
    'The factory refused this call: Jira already has worklog 20002 with this time and comment: it is not sent again.',
    `The factory refused this call: the worklogs of the day of ABC-3 could not be checked: ${TOO_MANY}.`,
  ]);
  assert.deepEqual((await hookCalls()).map((call) => call.tool_name), [READ_TOOL, READ_TOOL, READ_TOOL]);
});

test('the factory refuses an update with another worklogId, issue, timeSpent or comment, with started or another input, before its issue\'s read, or a second time; the hook never sees them', async () => {
  const jira = new FakeJira();
  jira.worklogs.set('ABC-1', [{ id: '20001', started: AT_9, timeSpentSeconds: 1800, comment: 'old' }]);
  jira.worklogs.set('ABC-2', [{ id: '20002', started: AT_11, timeSpentSeconds: 1800, comment: 'x' }]);
  const mutations: Array<(input: any) => void> = [
    (input) => { input.inputs.worklogId = '20002'; },
    (input) => { input.inputs.worklogId = '20003'; },
    (input) => { input.inputs.worklogId = 20001; },
    (input) => { input.inputs.issueIdOrKey = 'ABC-2'; },
    (input) => { input.inputs.timeSpent = '30m'; },
    (input) => { input.inputs.comment = 'other'; },
    (input) => { delete input.inputs.comment; },
    (input) => { input.inputs.started = AT_9; },
    (input) => { input.inputs.adjustEstimate = 'auto'; },
    (input) => { input.inputs.cloudId = SITE; },
    (input) => { input.notify = false; },
    (input) => { input.name = 'editJiraIssueWorklog'; },
  ];
  const t = await setUp([jiraRow('r1', 'ABC-1', 45, 'new', '20001', { minutes: 30, comment: 'old' }), jiraRow('r2', 'ABC-2', 30, 'y', '20002', { comment: 'x' })], {
    jira,
    script: {
      calls: ({ reads, writes }) => [
        writes[0]!, ...reads,
        ...mutations.map((mutate) => {
          const input = structuredClone(writes[0]!.input);
          mutate(input);
          return { tool: WRITE_TOOL, input };
        }),
        writes[0]!, writes[0]!, writes[1]!,
      ],
    },
  });
  const day = await t.worklog.approve(DAY);
  const answers = t.seen.answers.map(refused);
  assert.equal(answers.length, 3 + mutations.length + 3);
  assert.match(answers[0]!, /read the worklogs of the day of ABC-1 first/);
  assert.deepEqual(answers.slice(1, 3), ['', '']);
  for (const [index, answer] of answers.slice(3, 3 + mutations.length).entries()) {
    assert.equal(answer, 'The factory refused this call: the arguments do not equal an update of a row, exactly.', String(index));
  }
  assert.deepEqual(answers.slice(-3), ['', 'The factory refused this call: this update was already sent in this session.', '']);
  assert.equal(jira.writes, 2);
  assert.deepEqual((await hookCalls()).map((call) => call.tool_name), [READ_TOOL, READ_TOOL, WRITE_TOOL, WRITE_TOOL]);
  assert.deepEqual([day.state, states(day)], ['logged', [['r1', null, 'logged', null, '20001'], ['r2', null, 'logged', null, '20002']]]);
});

test('an update whose answer does not show its worklog fails unconfirmed, its snapshot unsure: changed back to its snapshot the row is still an update; the next approve sends the row\'s values when Jira holds the update, and nothing when it does not', async () => {
  for (const reached of [true, false]) {
    const jira = new FakeJira();
    jira.worklogs.set('ABC-1', [{ id: '20001', started: AT_9, timeSpentSeconds: 1800, comment: document('old') }]);
    const t = await setUp([jiraRow('r1', 'ABC-1', 45, 'old', '20001', { minutes: 30 })], { jira });
    jira.writeAnswer = (issue, inputs) => {
      if (reached) {
        jira.update(issue, inputs);
      }
      return [{ type: 'text', text: 'Worklog updated.' }];
    };
    const first = await t.worklog.approve(DAY);
    jira.writeAnswer = undefined;
    assert.deepEqual([first.state, states(first)], ['partly_logged', [['r1', 'update', 'failed', first.rows[0]!.reason, '20001']]], String(reached));
    assert.equal(first.rows[0]!.reason, 'unconfirmed: the update was sent, but Jira answered: Worklog updated.. Approve again: the retry reads Jira first.');
    assert.deepEqual(first.rows[0]!.jira, { issue: 'ABC-1', minutes: 30, comment: 'old', worklog_id: '20001', unsure: true });
    // Undone: the row equals its snapshot again, and still has an action.
    const back = await t.worklog.rows(DAY, [{ id: 'r1', issue: 'ABC-1', minutes: 30, comment: 'old', kind: 'task' }]);
    assert.equal(back.rows[0]!.action, 'update');
    const writes = jira.writes;
    await writeFile(hookLog, '');
    const retry = await t.worklog.approve(DAY);
    const sent = (await hookCalls()).filter((call) => call.tool_name === WRITE_TOOL).map((call) => call.tool_input.inputs);
    assert.deepEqual([jira.writes - writes, sent], reached ? [1, [{ issueIdOrKey: 'ABC-1', worklogId: '20001', timeSpent: '30m', comment: 'old' }]] : [0, []]);
    assert.deepEqual([retry.state, states(retry), retry.rows[0]!.jira], ['logged', [['r1', null, 'logged', null, '20001']], { issue: 'ABC-1', minutes: 30, comment: 'old', worklog_id: '20001' }]);
    assert.equal(jira.worklogs.get('ABC-1')![0]!.timeSpentSeconds, 1800);
  }
});

test('an update sent without any answer recorded, or refused by the hook after an unsure one, keeps the snapshot unsure; an update of a worklog Jira does not know fails unconfirmed with Jira\'s message', async () => {
  const jira = new FakeJira();
  jira.worklogs.set('ABC-1', [{ id: '20001', started: AT_9, timeSpentSeconds: 1800, comment: 'old' }]);
  const unsure = jiraRow('r1', 'ABC-1', 45, 'old', '20001', { minutes: 30, unsure: true });
  const t = await setUp([unsure], { jira, hook: hooks.deny });
  const refusedDay = await t.worklog.approve(DAY);
  assert.deepEqual([refusedDay.rows[0]!.result, refusedDay.rows[0]!.jira!.unsure], ['failed', true]);
  assert.match(refusedDay.rows[0]!.reason!, /^Not allowed by your Atlassian allowlist/);
  // Jira answers that it has no such worklog (it was removed after the read).
  const gone = await setUp([jiraRow('r1', 'ABC-1', 45, 'old', '20001', { minutes: 30 })], { jira });
  jira.writeAnswer = () => ({ errorMessages: ['Worklog not found.'], errors: {} });
  const day = await gone.worklog.approve(DAY);
  jira.writeAnswer = undefined;
  assert.equal(day.rows[0]!.reason, 'unconfirmed: the update was sent, but Jira answered: Worklog not found.. Approve again: the retry reads Jira first.');
  assert.equal(day.rows[0]!.jira!.unsure, true);
  // An answer that holds another worklog does not confirm it.
  const other = await setUp([jiraRow('r1', 'ABC-1', 45, 'old', '20001', { minutes: 30 })], { jira });
  jira.writeAnswer = () => ({ content: [{ type: 'text', text: JSON.stringify({ id: '20002', timeSpentSeconds: 2700, issueId: '10' }) }] });
  const mismatched = await other.worklog.approve(DAY);
  jira.writeAnswer = undefined;
  assert.equal(mismatched.rows[0]!.reason, 'unconfirmed: the update was sent, but its answer does not show worklog 20001. Approve again: the retry reads Jira first.');
});

test('a logging day found at start with an update: the update is interrupted and its snapshot unsure; the retry reads Jira and reconciles it without a call', async () => {
  const jira = new FakeJira();
  // The update reached Jira before sf serve stopped.
  jira.worklogs.set('ABC-1', [{ id: '20001', started: AT_9, timeSpentSeconds: 2700, comment: 'old' }]);
  const t = await setUp([jiraRow('r1', 'ABC-1', 45, 'old', '20001', { minutes: 30 })], { jira, state: 'logging' });
  assert.deepEqual(await t.worklog.recoverInterrupted(), [DAY]);
  const day = await t.worklog.show(DAY);
  assert.deepEqual([day.state, day.rows[0]!.action, day.rows[0]!.result, day.rows[0]!.jira!.unsure], ['partly_logged', 'update', 'failed', true]);
  assert.match(day.rows[0]!.reason!, /^interrupted/);
  const retry = await t.worklog.approve(DAY);
  assert.equal(jira.writes, 0);
  assert.deepEqual([retry.state, states(retry), retry.rows[0]!.jira], ['logged', [['r1', null, 'logged', null, '20001']], { issue: 'ABC-1', minutes: 45, comment: 'old', worklog_id: '20001' }]);
});

test('an update whose snapshot worklog id is not a Jira id fails before the session with its reason, the id cut to 20 characters; the day\'s add is written; with no other row no session runs', async () => {
  const t = await setUp([row('r1', 'ABC-1', 60), jiraRow('r2', 'ABC-2', 45, 'x', 'wl-1', { minutes: 30 })]);
  const day = await t.worklog.approve(DAY);
  const why = 'worklog id "wl-1" is not a Jira worklog id (digits only), so Approve does not change it: make the change in Jira by hand';
  assert.deepEqual(states(day), [['r1', null, 'logged', null, '30001'], ['r2', 'update', 'failed', why, 'wl-1']]);
  assert.equal(t.jira.writes, 1);
  assert.ok(!t.seen.prompt!.includes('wl-1') && !t.seen.prompt!.includes('ABC-2'));
  assert.equal(day.state, 'partly_logged');
  const long = `wl-${'7'.repeat(30)}\nnext`;
  const u = await setUp([jiraRow('r1', 'ABC-2', 45, 'x', long, { minutes: 30 })]);
  const only = await u.worklog.approve(DAY);
  assert.equal(u.seen.prompt, undefined);
  assert.equal(only.rows[0]!.reason, `worklog id "wl-${'7'.repeat(17)}" is not a Jira worklog id (digits only), so Approve does not change it: make the change in Jira by hand`);
  assert.deepEqual([only.state, only.rows[0]!.jira!.unsure], ['partly_logged', undefined]);
  // Digits with a line end after them are no Jira id either.
  const v = await setUp([jiraRow('r1', 'ABC-2', 45, 'x', '123\n', { minutes: 30 })]);
  const newline = await v.worklog.approve(DAY);
  assert.equal(v.seen.prompt, undefined);
  assert.equal(newline.rows[0]!.reason, 'worklog id "123 " is not a Jira worklog id (digits only), so Approve does not change it: make the change in Jira by hand');
});

test('an update whose worklog another row of the day holds too fails before the session, as does every update of that worklog; the day\'s other rows are written', async () => {
  const jira = new FakeJira();
  jira.worklogs.set('ABC-2', [{ id: '20002', started: AT_11, timeSpentSeconds: 1800, comment: 'x' }, { id: '20003', started: AT_9, timeSpentSeconds: 1800, comment: 'y' }]);
  const t = await setUp([
    row('r1', 'ABC-1', 60),
    jiraRow('r2', 'ABC-2', 45, 'x', '20002', { minutes: 30 }),
    jiraRow('r3', 'ABC-2', 15, 'x', '20002', { minutes: 30 }),
    jiraRow('r4', 'ABC-2', 45, 'y', '20003', { minutes: 30 }),
    jiraRow('r5', 'ABC-2', 30, 'y', '20003'),
  ], { jira });
  const day = await t.worklog.approve(DAY);
  const why = (id: string) => `worklog ${id} is held by more than one row of this day, so Approve does not change it: make the change in Jira by hand`;
  assert.deepEqual(states(day), [
    ['r1', null, 'logged', null, '30001'], ['r2', 'update', 'failed', why('20002'), '20002'], ['r3', 'update', 'failed', why('20002'), '20002'],
    ['r4', 'update', 'failed', why('20003'), '20003'], ['r5', null, 'logged', null, '20003'],
  ]);
  assert.equal(day.state, 'partly_logged');
  assert.equal(jira.writes, 1);
  assert.ok(!t.seen.prompt!.includes('20002') && !t.seen.prompt!.includes('20003'));
  assert.deepEqual(jira.worklogs.get('ABC-2')!.map((each) => each.timeSpentSeconds), [1800, 1800]);
  assert.deepEqual(day.rows.slice(1, 4).map((each) => each.jira!.unsure), [undefined, undefined, undefined]);
});

// ---------- Deletes and moves ----------

const AT_10 = '2026-11-10T10:00:00.000+0200';
const zeroEdit = (issue: string, worklogId: string) => ({ name: ADD_WORKLOG, cloudId: SITE, inputs: { issueIdOrKey: issue, worklogId, timeSpent: '0h' } });
const readOf = (issue: string) => {
  const bounds = dayBounds(DAY);
  return { name: LIST_WORKLOGS, cloudId: SITE, inputs: { issueIdOrKey: issue, startedAfter: bounds.after, startedBefore: bounds.before, maxResults: 100 } };
};
const deletedRow = (id: string, issue: string, worklogId: string, over: Partial<Row> = {}) => jiraRow(id, issue, 30, 'old', worklogId, {}, { deleted: true, ...over });
// A row in Jira moved from one issue to another, 30 minutes.
const movedRow = (id: string, from: string, to: string, worklogId: string, snapshot: Partial<NonNullable<Row['jira']>> = {}, over: Partial<Row> = {}) =>
  jiraRow(id, to, 30, 'old', worklogId, { issue: from, ...snapshot }, over);
const writesOnly = ({ reads, writes }: Prompted): Call[] => [...reads, ...writes.filter((call) => call.row !== undefined)];
const unconfirmedDelete = (detail: string, worklogId: string, issue: string) =>
  `unconfirmed: the delete was sent, but ${detail}. Approve again: the retry reads Jira first. If Jira refuses the 0h edit again, delete worklog ${worklogId} of ${issue} in Jira by hand, then approve again.`;

test('a deleted row is sent once as the 0h edit of its own worklog, with exactly the delete\'s inputs, and leaves the day once confirmed', async () => {
  const jira = new FakeJira();
  jira.worklogs.set('ABC-1', [{ id: '20001', started: AT_9, timeSpentSeconds: 1800, comment: 'old' }]);
  const t = await setUp([deletedRow('r1', 'ABC-1', '20001'), row('r2', 'ABC-2', 60)], { jira });
  const day = await t.worklog.approve(DAY);
  assert.deepEqual([day.state, states(day)], ['logged', [['r2', null, 'logged', null, '30001']]]);
  assert.equal(jira.writes, 2);
  assert.match(t.seen.prompt!, /^ {3}Row r1: \{"name":"addOrEditJiraIssueWorklog","cloudId":"example\.atlassian\.net","inputs":\{"issueIdOrKey":"ABC-1","worklogId":"20001","timeSpent":"0h"\}\}$/m);
  assert.deepEqual((await hookCalls()).map((call) => [call.tool_name, call.tool_input]), [
    [READ_TOOL, readOf('ABC-1')], [READ_TOOL, readOf('ABC-2')], [WRITE_TOOL, zeroEdit('ABC-1', '20001')], [READ_TOOL, readOf('ABC-1')],
    [WRITE_TOOL, { name: ADD_WORKLOG, cloudId: SITE, inputs: { issueIdOrKey: 'ABC-2', timeSpent: '1h', started: AT_9, comment: 'work' } }],
  ]);
  assert.deepEqual(jira.worklogs.get('ABC-1'), [{ id: '20001', started: AT_9, timeSpentSeconds: 0, comment: 'old' }]);
  assert.equal(t.seen.options!.maxTurns, WRITE_MAX_TURNS.base + 2 * WRITE_MAX_TURNS.perRow);
  await assert.rejects(t.worklog.approve(DAY), factoryError('day_not_open'));
  assert.equal(jira.writes, 2);
});

test('a worklog the read shows at 0 seconds, or does not show, needs no call and the row leaves the day; Jira removing the worklog ends the same: the read after the edit confirms it', async () => {
  for (const worklogs of [[{ id: '20001', started: AT_9, timeSpentSeconds: 0 }], []]) {
    const jira = new FakeJira();
    jira.worklogs.set('ABC-1', worklogs);
    const t = await setUp([deletedRow('r1', 'ABC-1', '20001')], { jira });
    const day = await t.worklog.approve(DAY);
    assert.deepEqual([day.state, day.rows, jira.writes], ['logged', [], 0], String(worklogs.length));
    assert.equal(refused(t.seen.answers[1]), 'The factory refused this call: worklog 20001 is no longer in Jira on this day: it is not deleted again.');
  }
  const jira = new FakeJira();
  jira.removeOnDelete = true;
  jira.worklogs.set('ABC-1', [{ id: '20001', started: AT_9, timeSpentSeconds: 1800 }]);
  const t = await setUp([deletedRow('r1', 'ABC-1', '20001')], { jira });
  const day = await t.worklog.approve(DAY);
  assert.deepEqual([day.state, day.rows, jira.writes, jira.worklogs.get('ABC-1')], ['logged', [], 1, []]);
  assert.deepEqual((await hookCalls()).map((call) => call.tool_name), [READ_TOOL, WRITE_TOOL, READ_TOOL]);
});

test('a session that skips the read after the edit leaves the delete unconfirmed with an unsure snapshot; the next approve\'s read removes the row with no call', async () => {
  const jira = new FakeJira();
  jira.removeOnDelete = true;
  jira.worklogs.set('ABC-1', [{ id: '20001', started: AT_9, timeSpentSeconds: 1800 }]);
  const t = await setUp([deletedRow('r1', 'ABC-1', '20001')], { jira, script: { calls: writesOnly } });
  const first = await t.worklog.approve(DAY);
  assert.deepEqual([first.state, states(first)], ['partly_logged', [['r1', 'delete', 'failed', unconfirmedDelete('Jira answered: Worklog deleted.', '20001', 'ABC-1'), '20001']]]);
  assert.equal(first.rows[0]!.jira!.unsure, true);
  const day = await t.worklog.approve(DAY);
  assert.deepEqual([day.state, day.rows, jira.writes], ['logged', [], 1]);
});

test('a 0-second worklog is never a duplicate of an add (the add is written), and an update of one fails as not in Jira', async () => {
  const jira = new FakeJira();
  jira.worklogs.set('ABC-1', [{ id: '20001', started: AT_9, timeSpentSeconds: 0 }]);
  jira.worklogs.set('ABC-2', [{ id: '20002', started: AT_11, timeSpentSeconds: 0, comment: 'x' }]);
  const t = await setUp([row('r1', 'ABC-1', 60), jiraRow('r2', 'ABC-2', 45, 'x', '20002', { minutes: 30 }, { started: '11:00' })], { jira });
  const day = await t.worklog.approve(DAY);
  const missing = 'worklog 20002 is not in Jira on this day: delete this row, or put the worklog back in Jira and approve again';
  assert.deepEqual(states(day), [['r1', null, 'logged', null, '30001'], ['r2', 'update', 'failed', missing, '20002']]);
  assert.equal(jira.writes, 1);
});

test('a deleted row restored after an unconfirmed delete is an update: the next approve fails it as not in Jira when the delete happened, and finds it equal, with no call, when it did not', async () => {
  for (const reached of [true, false]) {
    const jira = new FakeJira();
    jira.worklogs.set('ABC-1', [{ id: '20001', started: AT_9, timeSpentSeconds: 1800, comment: document('old') }]);
    const t = await setUp([deletedRow('r1', 'ABC-1', '20001', { started: '09:00' })], { jira, script: { calls: writesOnly } });
    jira.writeAnswer = () => {
      if (reached) {
        jira.worklogs.get('ABC-1')![0]!.timeSpentSeconds = 0;
      }
      return [{ type: 'text', text: 'Done.' }];
    };
    const first = await t.worklog.approve(DAY);
    jira.writeAnswer = undefined;
    assert.deepEqual([first.rows[0]!.reason, first.rows[0]!.jira!.unsure], [unconfirmedDelete('Jira answered: Done.', '20001', 'ABC-1'), true], String(reached));
    const back = await t.worklog.rows(DAY, [{ id: 'r1', issue: 'ABC-1', minutes: 30, comment: 'old', kind: 'task' }]);
    assert.equal(back.rows[0]!.action, 'update');
    const retry = await t.worklog.approve(DAY);
    assert.equal(jira.writes, 1);
    assert.deepEqual(states(retry), reached
      ? [['r1', 'update', 'failed', 'worklog 20001 is not in Jira on this day: delete this row, or put the worklog back in Jira and approve again', '20001']]
      : [['r1', null, 'logged', null, '20001']]);
    assert.equal(retry.rows[0]!.jira!.unsure, reached ? true : undefined);
  }
});

test('the factory refuses an add with 0h, a 0h edit with comment or started, with another row\'s worklogId or on another issue, a second 0h edit, and a move\'s delete before both its reads; the hook never sees them', async () => {
  const jira = new FakeJira();
  jira.worklogs.set('ABC-1', [{ id: '20001', started: AT_9, timeSpentSeconds: 1800 }]);
  jira.worklogs.set('ABC-2', [{ id: '20002', started: AT_9, timeSpentSeconds: 1800 }]);
  jira.worklogs.set('ABC-4', [{ id: '20004', started: AT_9, timeSpentSeconds: 1800 }]);
  const with0h = (call: Call, change: (inputs: any) => void): Call => {
    const input = structuredClone(call.input) as any;
    change(input.inputs);
    return { tool: WRITE_TOOL, input };
  };
  const t = await setUp([deletedRow('r1', 'ABC-1', '20001'), deletedRow('r2', 'ABC-2', '20002'), row('r3', 'ABC-3', 60), movedRow('r4', 'ABC-4', 'ABC-5', '20004')], {
    jira,
    script: {
      calls: ({ reads, writes }) => {
        const [r1, r3, r4] = ['r1', 'r3', 'r4'].map((id) => writes.find((call) => call.row === id)!);
        const issue = (key: string) => reads.find((call) => (call.input as any).inputs.issueIdOrKey === key)!;
        return [
          // The move's delete before any read, and after only its old issue's read.
          r4!, issue('ABC-4'), r4!,
          ...reads,
          with0h(r3!, (inputs) => { inputs.timeSpent = '0h'; }),
          with0h(r1!, (inputs) => { inputs.comment = ''; }),
          with0h(r1!, (inputs) => { inputs.started = AT_9; }),
          with0h(r1!, (inputs) => { inputs.worklogId = '20002'; }),
          with0h(r1!, (inputs) => { inputs.issueIdOrKey = 'ABC-2'; }),
          with0h(r1!, (inputs) => { inputs.timeSpent = '0m'; }),
          { tool: 'mcp__atlassian__executeDestructive', input: r1!.input },
          r1!, r1!,
        ];
      },
    },
  });
  const day = await t.worklog.approve(DAY);
  const answers = t.seen.answers.map(refused);
  const readCount = 5;
  assert.equal(answers.length, 3 + readCount + 9);
  assert.deepEqual(answers.slice(0, 3), [
    'The factory refused this call: read the worklogs of the day of ABC-4 first (listJiraIssueWorklogs).', '',
    'The factory refused this call: read the worklogs of the day of ABC-5 first (listJiraIssueWorklogs).',
  ]);
  assert.deepEqual(answers.slice(3 + readCount), [
    ...Array.from({ length: 5 }, () => `The factory refused this call: ${NOT_A_DELETE}.`),
    `The factory refused this call: ${NOT_AN_UPDATE}.`,
    'The worklog session calls executeRead and executeWrite only; this mcp__atlassian__executeDestructive call is refused.',
    '', 'The factory refused this call: this delete was already sent in this session.',
  ]);
  assert.equal(jira.writes, 1);
  assert.deepEqual((await hookCalls()).filter((call) => call.tool_name === WRITE_TOOL).map((call) => call.tool_input), [zeroEdit('ABC-1', '20001')]);
  assert.deepEqual(states(day).map((each) => each.slice(0, 3)), [['r2', 'delete', 'failed'], ['r3', 'add', 'failed'], ['r4', 'move', 'failed']]);
  assert.equal(day.rows[2]!.reason, 'The factory refused its write: read the worklogs of the day of ABC-5 first (listJiraIssueWorklogs).');
  assert.deepEqual(day.rows[2]!.jira, { issue: 'ABC-4', minutes: 30, comment: 'old', worklog_id: '20004' });
});

test('a move deletes, then adds, with the exact inputs and the row\'s start as the day shows it (its own, else the computed one), and ends a Jira row on its new issue', async () => {
  const jira = new FakeJira();
  jira.worklogs.set('ABC-1', [{ id: '20001', started: AT_11, timeSpentSeconds: 1800, comment: 'review' }]);
  jira.worklogs.set('ABC-3', [{ id: '20003', started: AT_10, timeSpentSeconds: 3600 }]);
  const t = await setUp([
    jiraRow('r1', 'ABC-2', 30, 'review', '20001', { issue: 'ABC-1' }, { started: '11:00' }),
    jiraRow('r2', 'ABC-4', 60, 'x', '20003', { issue: 'ABC-3', comment: '' }),
  ], { jira });
  const day = await t.worklog.approve(DAY);
  assert.deepEqual([day.state, states(day)], ['logged', [['r1', null, 'logged', null, '30001'], ['r2', null, 'logged', null, '30002']]]);
  assert.deepEqual(day.rows.map((each) => each.jira), [
    { issue: 'ABC-2', minutes: 30, comment: 'review', worklog_id: '30001' }, { issue: 'ABC-4', minutes: 60, comment: 'x', worklog_id: '30002' },
  ]);
  assert.deepEqual((await hookCalls()).map((call) => [call.tool_name, call.tool_input]), [
    [READ_TOOL, readOf('ABC-1')], [READ_TOOL, readOf('ABC-2')], [READ_TOOL, readOf('ABC-3')], [READ_TOOL, readOf('ABC-4')],
    [WRITE_TOOL, zeroEdit('ABC-1', '20001')], [READ_TOOL, readOf('ABC-1')],
    [WRITE_TOOL, { name: ADD_WORKLOG, cloudId: SITE, inputs: { issueIdOrKey: 'ABC-2', timeSpent: '30m', started: AT_11, comment: 'review' } }],
    [WRITE_TOOL, zeroEdit('ABC-3', '20003')], [READ_TOOL, readOf('ABC-3')],
    [WRITE_TOOL, { name: ADD_WORKLOG, cloudId: SITE, inputs: { issueIdOrKey: 'ABC-4', timeSpent: '1h', started: AT_9, comment: 'x' } }],
  ]);
  assert.deepEqual([jira.worklogs.get('ABC-1')![0]!.timeSpentSeconds, jira.worklogs.get('ABC-3')![0]!.timeSpentSeconds], [0, 0]);
  // A move counts as two rows.
  assert.equal(t.seen.options!.maxTurns, WRITE_MAX_TURNS.base + 4 * WRITE_MAX_TURNS.perRow);
});

test('a move\'s add made at once with its delete, before the delete\'s answer, is refused; the hook refusing a move\'s add leaves an add row without a snapshot, with the hook\'s reason', async () => {
  const jira = new FakeJira();
  jira.worklogs.set('ABC-1', [{ id: '20001', started: AT_9, timeSpentSeconds: 1800 }]);
  const t = await setUp([movedRow('r1', 'ABC-1', 'ABC-3', '20001')], { jira, script: { concurrent: true, calls: writesOnly } });
  const day = await t.worklog.approve(DAY);
  assert.match(refused(t.seen.answers[3]), /^The factory refused this call: the add of a moved row follows its delete: worklog 20001 of ABC-1 is not shown deleted yet\.$/);
  assert.equal(jira.writes, 1);
  assert.deepEqual([states(day), day.rows[0]!.jira, day.rows[0]!.unconfirmed], [[['r1', 'add', 'failed', day.rows[0]!.reason, null]], null, undefined]);
  assert.match(day.rows[0]!.reason!, /^The factory refused its write: the add of a moved row follows its delete/);
  // The hook refuses the add on ABC-2: the worklog is deleted, the row is an add with the hook's reason.
  const other = new FakeJira();
  other.worklogs.set('ABC-1', [{ id: '20001', started: AT_9, timeSpentSeconds: 1800 }]);
  const u = await setUp([movedRow('r1', 'ABC-1', 'ABC-2', '20001')], { jira: other, hook: hooks.denyAbc2 });
  const refusedAdd = await u.worklog.approve(DAY);
  assert.deepEqual([refusedAdd.state, states(refusedAdd), refusedAdd.rows[0]!.unconfirmed], ['partly_logged', [['r1', 'add', 'failed', 'Not allowed by your Atlassian allowlist: ABC-2 is closed', null]], undefined]);
  assert.deepEqual([other.writes, other.worklogs.get('ABC-1')![0]!.timeSpentSeconds], [1, 0]);
});

test('a move whose new issue shows too many worklogs sends no delete and keeps its snapshot', async () => {
  const jira = new FakeJira();
  jira.worklogs.set('ABC-1', [{ id: '20001', started: AT_9, timeSpentSeconds: 1800 }]);
  jira.readTotal = (issue) => (issue === 'ABC-2' ? 150 : undefined);
  const t = await setUp([movedRow('r1', 'ABC-1', 'ABC-2', '20001')], { jira });
  const day = await t.worklog.approve(DAY);
  assert.equal(jira.writes, 0);
  assert.equal(refused(t.seen.answers[2]), `The factory refused this call: the worklogs of the day of ABC-2 could not be checked: ${TOO_MANY}.`);
  assert.deepEqual([states(day), day.rows[0]!.jira, day.rows[0]!.unconfirmed], [[['r1', 'move', 'failed', TOO_MANY, '20001']], { issue: 'ABC-1', minutes: 30, comment: 'old', worklog_id: '20001' }, undefined]);
});

test('a refused 0h edit: the delete fails unconfirmed with Jira\'s error and the way forward, its snapshot unsure, and a move sends no add; once the worklogs are removed in Jira, the next approve removes the delete with no call and writes the move\'s add', async () => {
  const jira = new FakeJira();
  jira.refuseZero = true;
  jira.worklogs.set('ABC-1', [{ id: '20001', started: AT_9, timeSpentSeconds: 1800 }]);
  jira.worklogs.set('ABC-2', [{ id: '20002', started: AT_9, timeSpentSeconds: 1800 }]);
  const t = await setUp([deletedRow('r1', 'ABC-1', '20001'), movedRow('r2', 'ABC-2', 'ABC-3', '20002')], { jira });
  const first = await t.worklog.approve(DAY);
  const jiraSays = 'Jira answered: Worklog time spent must be more than 0.';
  assert.deepEqual([first.state, states(first)], ['partly_logged', [
    ['r1', 'delete', 'failed', unconfirmedDelete(jiraSays, '20001', 'ABC-1'), '20001'], ['r2', 'move', 'failed', unconfirmedDelete(jiraSays, '20002', 'ABC-2'), '20002'],
  ]]);
  assert.deepEqual(first.rows.map((each) => each.jira!.unsure), [true, true]);
  assert.deepEqual(first.rows[1]!.unconfirmed, { issue: 'ABC-3', minutes: 30, start: '09:00' });
  assert.deepEqual([jira.writes, jira.worklogs.get('ABC-3')], [2, undefined]);
  // Removed in Jira by hand.
  jira.worklogs.set('ABC-1', []);
  jira.worklogs.set('ABC-2', []);
  await writeFile(hookLog, '');
  const retry = await t.worklog.approve(DAY);
  assert.deepEqual([retry.state, states(retry), retry.rows[0]!.jira, retry.rows[0]!.unconfirmed], [
    'logged', [['r2', null, 'logged', null, '30001']], { issue: 'ABC-3', minutes: 30, comment: 'old', worklog_id: '30001' }, undefined,
  ]);
  assert.deepEqual((await hookCalls()).filter((call) => call.tool_name === WRITE_TOOL).map((call) => call.tool_input.inputs), [
    { issueIdOrKey: 'ABC-3', timeSpent: '30m', started: AT_9, comment: 'old' },
  ]);
});

test('a move whose delete was unconfirmed keeps its issue, time and start and an unsure snapshot; the retry sends the delete again while the old worklog is there, and the add once it is gone', async () => {
  const jira = new FakeJira();
  jira.worklogs.set('ABC-1', [{ id: '20001', started: AT_9, timeSpentSeconds: 1800 }]);
  const t = await setUp([movedRow('r1', 'ABC-1', 'ABC-2', '20001')], { jira });
  jira.writeAnswer = () => [{ type: 'text', text: 'Try later.' }];
  for (const attempt of [1, 2]) {
    const day = await t.worklog.approve(DAY);
    assert.deepEqual([jira.writes, states(day)], [attempt, [['r1', 'move', 'failed', unconfirmedDelete('Jira answered: Try later.', '20001', 'ABC-1'), '20001']]]);
    assert.deepEqual([day.rows[0]!.unconfirmed, day.rows[0]!.jira!.unsure], [{ issue: 'ABC-2', minutes: 30, start: '09:00' }, true]);
  }
  await assert.rejects(t.worklog.rows(DAY, [{ id: 'r1', issue: 'ABC-2', minutes: 45, comment: 'old', kind: 'task' }]), factoryError('invalid_row', /may already be in Jira/));
  jira.writeAnswer = undefined;
  await writeFile(hookLog, '');
  const retry = await t.worklog.approve(DAY);
  assert.deepEqual((await hookCalls()).filter((call) => call.tool_name === WRITE_TOOL).map((call) => call.tool_input.inputs), [
    zeroEdit('ABC-1', '20001').inputs, { issueIdOrKey: 'ABC-2', timeSpent: '30m', started: AT_9, comment: 'old' },
  ]);
  assert.deepEqual([retry.state, states(retry), retry.rows[0]!.unconfirmed], ['logged', [['r1', null, 'logged', null, '30001']], undefined]);
});

test('a logging day found at start with a delete and a move: both interrupted; the retry finds the move\'s add on its new issue as a duplicate, writes nothing twice, and removes the delete', async () => {
  const jira = new FakeJira();
  // Both 0h edits and the move's add reached Jira before sf serve stopped.
  jira.worklogs.set('ABC-1', [{ id: '20001', started: AT_9, timeSpentSeconds: 0 }]);
  jira.worklogs.set('ABC-2', [{ id: '20002', started: AT_10, timeSpentSeconds: 0 }]);
  jira.worklogs.set('ABC-3', [{ id: '20009', started: AT_9, timeSpentSeconds: 1800, comment: document('old') }]);
  const t = await setUp([deletedRow('r1', 'ABC-1', '20001'), movedRow('r2', 'ABC-2', 'ABC-3', '20002')], { jira, state: 'logging' });
  assert.deepEqual(await t.worklog.recoverInterrupted(), [DAY]);
  const day = await t.worklog.show(DAY);
  assert.deepEqual(day.rows.map((each) => [each.action, each.result, each.jira!.unsure, each.unconfirmed]), [
    ['delete', 'failed', true, undefined], ['move', 'failed', true, { issue: 'ABC-3', minutes: 30, start: '09:00' }],
  ]);
  assert.match(day.rows[1]!.reason!, /^interrupted/);
  const retry = await t.worklog.approve(DAY);
  assert.equal(jira.writes, 0);
  assert.deepEqual([retry.state, states(retry), retry.rows[0]!.jira, retry.rows[0]!.unconfirmed], [
    'logged', [['r2', null, 'logged', null, '20009']], { issue: 'ABC-3', minutes: 30, comment: 'old', worklog_id: '20009' }, undefined,
  ]);
});

test('an interrupted move whose old worklog is gone and whose new issue shows too many worklogs becomes an add that keeps unconfirmed; one whose old issue shows too many keeps unconfirmed and its unsure snapshot', async () => {
  const sent = { issue: 'ABC-2', minutes: 30, start: '09:00' };
  for (const tooMany of ['ABC-2', 'ABC-1']) {
    const jira = new FakeJira();
    jira.worklogs.set('ABC-1', tooMany === 'ABC-2' ? [] : [{ id: '20001', started: AT_9, timeSpentSeconds: 1800 }]);
    jira.readTotal = (issue) => (issue === tooMany ? 150 : undefined);
    const t = await setUp([movedRow('r1', 'ABC-1', 'ABC-2', '20001')], { jira, state: 'logging' });
    await t.worklog.recoverInterrupted();
    const day = await t.worklog.approve(DAY);
    assert.equal(jira.writes, 0, tooMany);
    assert.deepEqual([day.state, day.rows[0]!.action, day.rows[0]!.reason, day.rows[0]!.unconfirmed], ['partly_logged', tooMany === 'ABC-2' ? 'add' : 'move', TOO_MANY, sent], tooMany);
    assert.deepEqual(day.rows[0]!.jira, tooMany === 'ABC-2' ? null : { issue: 'ABC-1', minutes: 30, comment: 'old', worklog_id: '20001', unsure: true }, tooMany);
  }
});

test('a move\'s delete the hook refuses: an unconfirmed move whose retry reads the old worklog still there drops unconfirmed and keeps its unsure snapshot; one not unconfirmed before has no unconfirmed and keeps its unsure mark as it was', async () => {
  // The hook refuses every write on ABC-2, the old issue here.
  const cases: Array<[Partial<Row>, boolean]> = [[{ unconfirmed: { issue: 'ABC-1', minutes: 30, start: '09:00' } }, true], [{}, true], [{}, false]];
  for (const [over, unsure] of cases) {
    const jira = new FakeJira();
    jira.worklogs.set('ABC-2', [{ id: '20002', started: AT_9, timeSpentSeconds: 1800 }]);
    const moved = movedRow('r1', 'ABC-2', 'ABC-1', '20002', unsure ? { unsure: true } : {}, { result: 'failed', reason: 'x', ...over });
    const t = await setUp([moved], { jira, hook: hooks.denyAbc2, state: 'partly_logged' });
    const day = await t.worklog.approve(DAY);
    const label = JSON.stringify([over, unsure]);
    assert.equal(jira.writes, 0, label);
    assert.deepEqual([states(day), day.rows[0]!.unconfirmed, day.rows[0]!.jira!.unsure], [
      [['r1', 'move', 'failed', 'Not allowed by your Atlassian allowlist: ABC-2 is closed', '20002']], undefined, unsure ? true : undefined,
    ], label);
  }
});

test('a delete, and a move, whose snapshot worklog id is not digits fail before the session with its reason', async () => {
  const t = await setUp([deletedRow('r1', 'ABC-1', 'wl-1'), movedRow('r2', 'ABC-2', 'ABC-3', 'wl-2')]);
  const day = await t.worklog.approve(DAY);
  const why = (id: string) => `worklog id "${id}" is not a Jira worklog id (digits only), so Approve does not change it: make the change in Jira by hand`;
  assert.deepEqual(states(day), [['r1', 'delete', 'failed', why('wl-1'), 'wl-1'], ['r2', 'move', 'failed', why('wl-2'), 'wl-2']]);
  assert.deepEqual([t.seen.prompt, t.jira.writes, day.state], [undefined, 0, 'partly_logged']);
});

test('a delete, or a move, whose worklog another row of the day holds too fails before the session: no 0h edit and no add is sent', async () => {
  for (const changed of [deletedRow('r2', 'ABC-1', '20001'), movedRow('r2', 'ABC-1', 'ABC-3', '20001')]) {
    const jira = new FakeJira();
    jira.worklogs.set('ABC-1', [{ id: '20001', started: AT_9, timeSpentSeconds: 1800, comment: 'old' }]);
    const t = await setUp([jiraRow('r1', 'ABC-1', 30, 'old', '20001', {}, { started: '09:00' }), changed, row('r3', 'ABC-4', 15)], { jira });
    const day = await t.worklog.approve(DAY);
    const why = 'worklog 20001 is held by more than one row of this day, so Approve does not change it: make the change in Jira by hand';
    assert.deepEqual(states(day).slice(1, 2), [['r2', changed.deleted ? 'delete' : 'move', 'failed', why, '20001']], changed.issue);
    assert.equal(jira.writes, 1);
    assert.ok(!t.seen.prompt!.includes('20001') && !t.seen.prompt!.includes('ABC-3'));
    assert.equal(jira.worklogs.get('ABC-1')![0]!.timeSpentSeconds, 1800);
  }
});

test('the confirming read: a read of a delete\'s issue made before its 0h edit\'s answer is recorded does not confirm the delete; the same read made after it does', async () => {
  for (const readAfter of [false, true]) {
    const jira = new FakeJira();
    jira.removeOnDelete = true;
    jira.worklogs.set('ABC-1', [{ id: '20001', started: AT_9, timeSpentSeconds: 1800 }]);
    const session: WorklogSession = async (prompt, options, structured) => {
      await options.onMessage?.({ type: 'system', subtype: 'init', mcp_servers: [{ name: 'atlassian', status: 'connected' }] } as unknown as SDKMessage);
      const pre = structured.hooks!.PreToolUse![0]!.hooks[0]! as HookCallback;
      const post = structured.hooks!.PostToolUse![0]!.hooks[0]! as HookCallback;
      const read = { tool: READ_TOOL, input: readOf('ABC-1') };
      const edit = { tool: WRITE_TOOL, input: zeroEdit('ABC-1', '20001') };
      let next = 0;
      const before = async (call: Call): Promise<string> => {
        const id = `tool-${next++}`;
        assert.deepEqual(await pre({ hook_event_name: 'PreToolUse', session_id: 's', transcript_path: '', cwd: options.cwd, tool_name: call.tool, tool_input: call.input, tool_use_id: id }, id, { signal: options.signal }), {});
        return id;
      };
      const answered = async (call: Call, id: string): Promise<void> => {
        await post({ hook_event_name: 'PostToolUse', session_id: 's', transcript_path: '', cwd: options.cwd, tool_name: call.tool, tool_input: call.input, tool_use_id: id, tool_response: jira.answer(call.tool, call.input) }, id, { signal: options.signal });
      };
      await answered(read, await before(read));
      // A second read made now; its answer comes after the edit's, when Jira no longer has the worklog.
      const early = await before(read);
      await answered(edit, await before(edit));
      await answered(read, early);
      if (readAfter) {
        await answered(read, await before(read));
      }
      assert.match(prompt, /Row r1, the read after its delete:/);
      return ok({ rows: [{ row: 'r1', result: 'deleted', worklog_id: '20001', message: '' }] });
    };
    const result = await writeWorklogs({
      date: DAY, site: SITE, hook: hooks.pass, accountId: ME, held: ['20001'], claudePath: undefined, model: undefined, session,
      rows: [{ id: 'r1', action: 'delete', issue: 'ABC-1', minutes: 30, comment: 'old', worklogId: '20001', jiraIssue: 'ABC-1' }],
    });
    assert.deepEqual(result.rows, [readAfter
      ? { row: 'r1', result: 'deleted', worklog_id: '20001' }
      : { row: 'r1', result: 'failed', unconfirmed: true, reason: unconfirmedDelete('Jira answered: Worklog deleted.', '20001', 'ABC-1') }], String(readAfter));
  }
});

test('the issue\'s latest list is that of the read made last: an earlier read that answers late does not replace it', async () => {
  const jira = new FakeJira();
  jira.worklogs.set('ABC-1', [{ id: '20001', started: AT_9, timeSpentSeconds: 1800 }]);
  const session: WorklogSession = async (_prompt, options, structured) => {
    await options.onMessage?.({ type: 'system', subtype: 'init', mcp_servers: [{ name: 'atlassian', status: 'connected' }] } as unknown as SDKMessage);
    const pre = structured.hooks!.PreToolUse![0]!.hooks[0]! as HookCallback;
    const post = structured.hooks!.PostToolUse![0]!.hooks[0]! as HookCallback;
    const base = (id: string) => ({ session_id: 's', transcript_path: '', cwd: options.cwd, tool_name: READ_TOOL, tool_input: readOf('ABC-1'), tool_use_id: id });
    for (const id of ['early', 'late']) {
      assert.deepEqual(await pre({ hook_event_name: 'PreToolUse', ...base(id) }, id, { signal: options.signal }), {});
    }
    // The early read's answer still shows the worklog; the worklog is removed by hand before the later read answers.
    const stale = jira.answer(READ_TOOL, readOf('ABC-1'));
    jira.worklogs.set('ABC-1', []);
    await post({ hook_event_name: 'PostToolUse', ...base('late'), tool_response: jira.answer(READ_TOOL, readOf('ABC-1')) }, 'late', { signal: options.signal });
    await post({ hook_event_name: 'PostToolUse', ...base('early'), tool_response: stale }, 'early', { signal: options.signal });
    return ok({ rows: [{ row: 'r1', result: 'deleted', worklog_id: '20001', message: '' }] });
  };
  const result = await writeWorklogs({
    date: DAY, site: SITE, hook: hooks.pass, accountId: ME, held: ['20001'], claudePath: undefined, model: undefined, session,
    rows: [{ id: 'r1', action: 'delete', issue: 'ABC-1', minutes: 30, comment: 'old', worklogId: '20001', jiraIssue: 'ABC-1' }],
  });
  assert.deepEqual(result.rows, [{ row: 'r1', result: 'deleted', worklog_id: '20001' }]);
});

// ---------- The worklogs' authors ----------

test('on a shared meeting issue a colleague\'s worklog, or one without a readable author, with the same start and time is no duplicate: the add, a move\'s add and an unconfirmed add\'s retry are each written once; the user\'s own still deduplicates', async () => {
  const AT_12 = '2026-11-10T12:00:00.000+0200';
  const jira = new FakeJira();
  jira.worklogs.set('MEET-1', [
    { id: '20001', started: AT_9, timeSpentSeconds: 3600, comment: 'standup', ...byColleague },
    { id: '20002', started: AT_9, timeSpentSeconds: 3600, comment: 'standup', author: { displayName: 'No accountId' } },
    { id: '20005', started: AT_11, timeSpentSeconds: 1800, comment: 'old', ...byColleague },
    { id: '20006', started: AT_12, timeSpentSeconds: 900, comment: 'sync', ...byColleague },
  ]);
  jira.worklogs.set('ABC-2', [{ id: '20003', started: AT_10, timeSpentSeconds: 1800, comment: 'mine' }]);
  jira.worklogs.set('ABC-3', [{ id: '20004', started: AT_11, timeSpentSeconds: 1800, comment: 'old' }]);
  const colleagues = structuredClone(jira.worklogs.get('MEET-1'));
  const t = await setUp([
    row('r1', 'MEET-1', 60, 'standup', { kind: 'meeting', started: '09:00' }),
    row('r2', 'ABC-2', 30, 'mine', { started: '10:00' }),
    movedRow('r3', 'ABC-3', 'MEET-1', '20004', {}, { started: '11:00' }),
    row('r4', 'MEET-1', 15, 'sync', { kind: 'meeting', started: '12:00', result: 'failed', reason: 'interrupted', unconfirmed: { issue: 'MEET-1', minutes: 15, start: '12:00' } }),
  ], { jira, state: 'partly_logged' });
  const day = await t.worklog.approve(DAY);
  assert.deepEqual([day.state, states(day)], ['logged', [['r1', null, 'logged', null, '30001'], ['r2', null, 'logged', null, '20003'], ['r3', null, 'logged', null, '30002'], ['r4', null, 'logged', null, '30003']]]);
  assert.deepEqual(t.seen.answers.map(refused).filter((answer) => answer !== ''), ['The factory refused this call: Jira already has this worklog (20003): it is not written again.']);
  // r1's add, r3's 0h edit and add, r4's add; the colleagues' worklogs stay as they were.
  assert.equal(jira.writes, 4);
  assert.deepEqual(jira.worklogs.get('MEET-1')!.slice(0, 4), colleagues);
  assert.equal(jira.worklogs.get('ABC-3')![0]!.timeSpentSeconds, 0);
});

test('an update, a deleted row\'s 0h edit and a move\'s 0h edit of a colleague\'s worklog are refused before the hook or Jira sees them, and the move sends no add; one already equal to the row is not updated, one at 0 seconds not deleted', async () => {
  const jira = new FakeJira();
  for (const issue of ['ABC-1', 'ABC-2', 'ABC-3']) {
    jira.worklogs.set(issue, [{ id: `2000${issue.slice(-1)}`, started: AT_9, timeSpentSeconds: 1800, comment: 'old', ...byColleague }]);
  }
  jira.worklogs.set('ABC-5', [{ id: '20005', started: AT_10, timeSpentSeconds: 2700, comment: 'done', ...byColleague }]);
  jira.worklogs.set('ABC-6', [{ id: '20006', started: AT_11, timeSpentSeconds: 0, ...byColleague }]);
  const before = structuredClone([...jira.worklogs]);
  const t = await setUp([
    jiraRow('r1', 'ABC-1', 45, 'old', '20001', { minutes: 30 }),
    deletedRow('r2', 'ABC-2', '20002'),
    movedRow('r3', 'ABC-3', 'ABC-4', '20003'),
    jiraRow('r4', 'ABC-5', 45, 'done', '20005', { minutes: 30 }),
    deletedRow('r5', 'ABC-6', '20006'),
  ], { jira });
  const day = await t.worklog.approve(DAY);
  const why = (id: string) => `worklog ${id} is not changed: ${NOT_OWNED}`;
  assert.deepEqual([jira.writes, [...jira.worklogs]], [0, before]);
  assert.deepEqual([...new Set((await hookCalls()).map((call) => call.tool_name))], [READ_TOOL]);
  assert.deepEqual(t.seen.answers.map(refused).filter((answer) => answer !== ''), [
    `The factory refused this call: ${why('20001')}.`, `The factory refused this call: ${why('20002')}.`, `The factory refused this call: ${why('20003')}.`,
    'The factory refused this call: the add of a moved row follows its delete: worklog 20003 of ABC-3 is not shown deleted yet.',
    `The factory refused this call: ${why('20005')}.`, `The factory refused this call: ${why('20006')}.`,
  ]);
  assert.deepEqual([day.state, states(day)], ['partly_logged', [
    ['r1', 'update', 'failed', why('20001'), '20001'], ['r2', 'delete', 'failed', why('20002'), '20002'], ['r3', 'move', 'failed', why('20003'), '20003'],
    ['r4', 'update', 'failed', why('20005'), '20005'], ['r5', 'delete', 'failed', why('20006'), '20006'],
  ]]);
  // A refusal makes nothing unsure: the snapshots and the move's issue, time and start stay free.
  assert.deepEqual(day.rows.map((each) => [each.jira!.unsure, each.unconfirmed]), Array.from({ length: 5 }, () => [undefined, undefined]));
});

test('a worklog without a readable author accountId (none, empty, not a string) is neither changed nor taken for gone: its update and its delete (also at 0 seconds) fail with the reason, also when the session makes no write', async () => {
  for (const author of [undefined, {}, { accountId: '' }, { accountId: 42 }, ME]) {
    for (const readsOnly of [false, true]) {
      const label = JSON.stringify({ author, readsOnly });
      const jira = new FakeJira();
      jira.worklogs.set('ABC-1', [{ id: '20001', started: AT_9, timeSpentSeconds: 1800, comment: 'old', author }]);
      jira.worklogs.set('ABC-2', [{ id: '20002', started: AT_10, timeSpentSeconds: 0, author }]);
      const t = await setUp([jiraRow('r1', 'ABC-1', 45, 'old', '20001', { minutes: 30 }), deletedRow('r2', 'ABC-2', '20002')], {
        jira, ...(readsOnly ? { script: { calls: ({ reads }: Prompted) => reads } } : {}),
      });
      const day = await t.worklog.approve(DAY);
      const why = (id: string) => `worklog ${id} is not changed: ${OWNER_UNREADABLE}`;
      assert.deepEqual([jira.writes, day.state, states(day)], [0, 'partly_logged', [['r1', 'update', 'failed', why('20001'), '20001'], ['r2', 'delete', 'failed', why('20002'), '20002']]], label);
      assert.deepEqual([...new Set((await hookCalls()).map((call) => call.tool_name))], [READ_TOOL], label);
    }
  }
});

test('writeWorklogs without an accountId sends nothing: every row fails with the reason and no session runs', async () => {
  let sessions = 0;
  const result = await writeWorklogs({
    date: DAY, site: SITE, hook: hooks.pass, accountId: '', held: [], claudePath: undefined, model: undefined,
    session: async () => {
      sessions += 1;
      return ok({ rows: [] });
    },
    rows: [{ id: 'r1', action: 'add', issue: 'ABC-1', minutes: 60, comment: '', start: '09:00' }],
  });
  const failure = 'The worklog\'s "jira_account_id" is empty; nothing is written without it.';
  assert.deepEqual([result, sessions], [{ failure, rows: [{ row: 'r1', result: 'failed', reason: failure, unconfirmed: false }] }, 0]);
});

test('without site, hook or jira_account_id an approve with writes is refused (worklog_jira_unset) and writes nothing; one without writes closes the day without a session', async () => {
  const unsetMessage = (count: string) => `Approve writes ${count} to Jira and needs the worklog settings "site" (the Jira site's host), "hook" (the absolute path of your allowlist hook) and "jira_account_id" (your Jira accountId). Set all three first.`;
  for (const unset of [{ site: null }, { hook: null }, { accountId: null }, { site: null, hook: null, accountId: null }]) {
    const t = await setUp([row('r1', 'ABC-1', 60), row('r2', 'ABC-2', 30)], unset);
    await assert.rejects(t.worklog.approve(DAY), (error: unknown) => factoryError('worklog_jira_unset')(error) && (error as Error).message === unsetMessage('2 worklogs'));
    assert.equal((await t.worklog.show(DAY)).state, 'pending');
    assert.deepEqual([t.seen.prompt, t.jira.writes], [undefined, 0]);
  }
  const one = await setUp([row('r1', 'ABC-1', 60)], { accountId: null });
  await assert.rejects(one.worklog.approve(DAY), (error: unknown) => factoryError('worklog_jira_unset')(error) && (error as Error).message === unsetMessage('1 worklog'));
  const empty = await setUp([], { site: null, hook: null, accountId: null });
  assert.deepEqual([(await empty.worklog.approve(DAY)).state, empty.seen.prompt], ['logged', undefined]);
  const inJira = await setUp([row('r1', 'ABC-1', 60, 'w', { origin: 'jira', jira: { issue: 'ABC-1', minutes: 60, comment: 'w', worklog_id: '1' } })], { site: null, hook: null, accountId: null });
  assert.deepEqual([(await inJira.worklog.approve(DAY)).state, inJira.seen.prompt], ['logged', undefined]);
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
      date: DAY, site: SITE, hook: hooks.pass, accountId: ME, held: [], claudePath: undefined, model: undefined, session, timeoutMs: 1000,
      rows: [{ id: 'r1', action: 'add', issue: 'ABC-1', minutes: 60, comment: '', start: '09:00' }, { id: 'r2', action: 'add', issue: 'ABC-2', minutes: 30, comment: '', start: '10:00' }],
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
  await saveRegistry({ workspaces: {}, worklog: { on: true, site: SITE, hook: hooks.pass, jira_account_id: ME } }, t.configDir);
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
