// New ticket's issue read on the dashboard (POST api/tickets/<ws>/<ticket>/import): the
// route in process against startDashboard with a fake DashboardIssues (the answer, the body, the
// method, each refusal's status, none without the issue read), then end to end through sf serve
// with the fake Claude and real hook scripts (the session's options on its argv, the user's hook run
// for the allowed Atlassian call only, the hook's refusal, the server's sign-in, the checks before
// any session). Then the Jira points of a workspace on the workflow engine: the engine's state
// file, the points_field setting, the estimate's field and value from the approved reads' results
// only, the read end to end, and the estimate through Create, write_task and the page's Save.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { DashboardIssues } from '../src/dashboard.js';
import { startDashboard } from '../src/dashboard.js';
import { FactoryError } from '../src/errors.js';
import type { ExclusiveScope } from '../src/execution.js';
import { type ImportedIssue, importIssue, ISSUE_ALLOWED_TOOLS, issueEstimate, issuePrompt, jiraPointsOf, readResults } from '../src/issue-import.js';
import { type Job, JobStore } from '../src/jobs.js';
import { readJiraPlan } from '../src/jira-plan.js';
import { type IssueImporter, issueImporter, type PlanExpectation } from '../src/planning-source.js';
import { editedEntry, parseRegistry, resolveWorkspace, saveRegistry, workspaceIssueImport } from '../src/registry.js';
import { requestFile, Setup } from '../src/setup.js';
import { TicketHistory } from '../src/ticket-history.js';
import { DRAFT_MARKER, DRAFT_NOTE, draftContent, jiraTaskPoints, MAX_TASK_BYTES, readJiraEstimate, taskSha256, writeTask, writeTaskWithText } from '../src/task-file.js';
import { readWorkspaceEngine } from '../src/workspace-engine.js';
import { act, fakeActions, fakeSetup, fetchRaw, openStream, type Reply } from './support/dashboard-client.js';
import { call, type Env, newEnv, newRepo, probeLog, readyCheck, serve, stop } from './support/harness.js';

const SITE = 'example.atlassian.net';
const PATH = 'api/tickets/app/ABC-123/import';
const IMPORTED: ImportedIssue = {
  ticket: 'ABC-123', title: 'Export the report as CSV', request: 'Imported by the factory from ABC-123.\n',
  images: [{ name: 'mockup.png', url: `https://${SITE}/rest/api/3/attachment/content/10001` }],
};
// Each refusal of the issue read with the status the route answers it with (src/http.ts ERROR_STATUS).
const REFUSALS: Array<[string, number]> = [
  ['issue_import_off', 409], ['issue_key_invalid', 400], ['issue_key_not_allowed', 403], ['issue_import_refused', 403],
  ['issue_import_unavailable', 503], ['issue_not_found', 404], ['issue_import_failed', 502], ['workspace_not_found', 404],
];

const parsed = (reply: Reply): any => JSON.parse(reply.body);
const IMPORT_SHAPE = 'ticket-import expects {} | {"refresh": true, "sha256": <64 lowercase hexadecimal digits>}; no other keys, no null.';

// A DashboardIssues that records its calls and answers IMPORTED, or throws refusal when set.
function fakeIssues(): DashboardIssues & { calls: Array<[string, string]>; refusal: FactoryError | undefined } {
  const fake = {
    calls: [] as Array<[string, string]>,
    refusal: undefined as FactoryError | undefined,
    async import(workspace: string, ticket: string): Promise<ImportedIssue> {
      fake.calls.push([workspace, ticket]);
      if (fake.refusal !== undefined) {
        throw fake.refusal;
      }
      return IMPORTED;
    },
  };
  return fake;
}

test('in process: the route answers the read, refuses a body and a GET, gives each refusal its status, and is an empty 404 without the issue read', async () => {
  const state = await mkdtemp(join(tmpdir(), 'sf-issue-route-'));
  try {
    const issues = fakeIssues();
    const dashboard = await startDashboard(0, state, new JobStore(state), fakeActions(), undefined, { issues });
    try {
      const base = dashboard.url;
      // II2-1: the read's answer, the fake called once with the names of the path.
      const ok = await act(base, PATH, {});
      assert.deepEqual([ok.status, parsed(ok)], [200, { ok: true, result: IMPORTED }]);
      assert.deepEqual(issues.calls, [['app', 'ABC-123']]);
      issues.calls.length = 0;
      // A body with a key: refused before any call.
      const body = await act(base, PATH, { x: 1 });
      assert.deepEqual([body.status, parsed(body)], [400, { ok: false, error: { code: 'invalid_body', message: IMPORT_SHAPE } }]);
      // POST only.
      const get = await fetchRaw(new URL(PATH, base));
      assert.deepEqual([get.status, get.headers.allow], [405, 'POST']);
      assert.deepEqual(issues.calls, []);
      // Names that fail the workspace or ticket pattern: an empty 404, before any call.
      for (const path of ['api/tickets/App/ABC-123/import', 'api/tickets/app/..%2FABC-123/import']) {
        const reply = await act(base, path, {});
        assert.deepEqual([reply.status, reply.body], [404, ''], path);
      }
      assert.deepEqual(issues.calls, []);
      // Each refusal answers its own status with its code and message.
      for (const [code, status] of REFUSALS) {
        issues.refusal = new FactoryError(code, `The read refused: ${code}.`);
        const reply = await act(base, PATH, {});
        assert.deepEqual([reply.status, parsed(reply)], [status, { ok: false, error: { code, message: `The read refused: ${code}.` } }], code);
      }
      assert.equal(issues.calls.length, REFUSALS.length);
    } finally {
      await dashboard.close();
    }
    // Without the issue read: an empty 404.
    const without = await startDashboard(0, state, new JobStore(state), fakeActions());
    try {
      const reply = await act(without.url, PATH, {});
      assert.deepEqual([reply.status, reply.body], [404, '']);
    } finally {
      await without.close();
    }
  } finally {
    await rm(state, { recursive: true, force: true });
  }
});

// A #!/bin/sh hook with mode 0755 under the test's home.
async function hookScript(env: Env, name: string, body: string): Promise<string> {
  const path = join(env.home, name);
  await writeFile(path, `#!/bin/sh\n${body}\n`);
  await chmod(path, 0o755);
  return path;
}

const DENIAL = JSON.stringify({
  hookSpecificOutput: {
    hookEventName: 'PreToolUse', permissionDecision: 'deny',
    permissionDecisionReason: "Atlassian allowlist: issueIdOrKey='ABC-123': project ABC is not allowed. Allowed projects: XYZ.",
  },
});

// What the fake logged of each issue read.
async function issueLog(env: Env): Promise<Array<{ argv: string[]; prompt: string; cwd: string }>> {
  const text = await readFile(join(env.home, 'fake-issue.log'), 'utf8').catch(() => '');
  return text.trim().split('\n').filter((line) => line !== '').map((line) => JSON.parse(line));
}

// An option's value in either form, --name value or --name=value.
function optionOf(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
}

test('end to end through sf serve: the read with the real session options and the user hook, its refusal, the sign-in, and the checks before any session', async () => {
  const env = await newEnv('issue-import-route');
  const hookLog = join(env.home, 'hook.log');
  const allow = await hookScript(env, 'allow.sh', `cat >> '${hookLog}'; echo >> '${hookLog}'`);
  // A quoted here-document: the denial's own single quotes reach the factory as they are.
  const deny = await hookScript(env, 'deny.sh', `cat <<'EOF'\n${DENIAL}\nEOF`);
  const issueImport = (hook: string) => ({ on: true, prefixes: ['ABC'], site: SITE, hook });
  const [app, denied, plain] = [await newRepo(env, 'issue-app', false), await newRepo(env, 'issue-denied', false), await newRepo(env, 'issue-plain', false)];
  await saveRegistry({
    workspaces: {
      app: { read_checkout: app, work_checkout: app, issue_import: issueImport(allow) },
      denied: { read_checkout: denied, work_checkout: denied, issue_import: issueImport(deny) },
      plain: { read_checkout: plain, work_checkout: plain },
    },
  }, env.config);
  const getIssue = { tool: 'mcp__atlassian__getJiraIssue', input: { cloudId: SITE, issueIdOrKey: 'ABC-123' } };
  const imageUrl = `https://${SITE}/rest/api/3/attachment/content/10001`;
  const output = {
    found: true, problem: '', title: 'Export the report as CSV', description: 'Users need the report as CSV.',
    comments: [{ author: 'Reviewer', created: '2026-11-20', body: 'CSV with a header row.' }],
    attachments: [{ filename: 'mockup.png', mime_type: 'image/png', url: imageUrl }],
  };
  await writeFile(join(env.home, 'fake-issue.json'), JSON.stringify({
    issues: [
      {
        output,
        probes: [
          { tool: 'mcp__atlassian__createJiraIssue', input: { cloudId: SITE, projectKey: 'ABC' } },
          { ...getIssue, result: '{"key":"ABC-123"}' },
        ],
      },
      { probes: [getIssue] },
      { mcpStatus: 'needs-auth' },
    ],
  }));
  const served = await serve(env);
  try {
    const base = served.dashboard!;
    // II2-2: the read's answer.
    const ok = await act(base, 'api/tickets/app/ABC-123/import', {});
    assert.equal(ok.status, 200, ok.body);
    const { ok: done, result } = parsed(ok);
    assert.equal(done, true);
    assert.deepEqual([result.ticket, result.title, result.images], ['ABC-123', 'Export the report as CSV', [{ name: 'mockup.png', url: imageUrl }]]);
    assert.ok(result.request.startsWith(`Imported by the factory from ABC-123 (https://${SITE}/browse/ABC-123).`), result.request);
    assert.ok(result.request.includes('<issue key="ABC-123">'), result.request);
    // Every call went through the factory's callback; the one outside the read's tools was denied
    // without the user's hook, which ran for the allowed getJiraIssue only.
    const probes = await probeLog(env);
    assert.deepEqual(probes.map((entry) => [entry.tool, entry.decision, entry.hooks]), [
      ['mcp__atlassian__createJiraIssue', 'deny', 1], ['mcp__atlassian__getJiraIssue', 'allow', 1], ['StructuredOutput', 'allow', 1],
    ]);
    assert.equal(probes[0]!.output, 'The issue read calls getJiraIssue and listJiraIssueComments only; this mcp__atlassian__createJiraIssue call is refused.');
    assert.equal(probes[1]!.output, '{"key":"ABC-123"}');
    const hooked = (await readFile(hookLog, 'utf8')).trim().split('\n');
    assert.equal(hooked.length, 1);
    const call = JSON.parse(hooked[0]!);
    assert.deepEqual([call.tool_name, call.tool_input], [getIssue.tool, getIssue.input]);

    // II2-3: the session's options on the fake's argv, and its folder removed after the answer.
    const [read] = await issueLog(env);
    assert.equal(read!.prompt, issuePrompt('ABC-123', SITE));
    const { argv } = read!;
    assert.equal(optionOf(argv, 'permission-mode'), 'dontAsk');
    assert.equal(optionOf(argv, 'allowedTools'), ISSUE_ALLOWED_TOOLS.join(','));
    assert.ok(argv.includes('--strict-mcp-config'), argv.join(' '));
    assert.equal(optionOf(argv, 'tools'), '');
    assert.deepEqual(JSON.parse(optionOf(argv, 'mcp-config')!), { mcpServers: { atlassian: { type: 'http', url: 'https://mcp.atlassian.com/v2/mcp', alwaysLoad: true } } });
    assert.equal(optionOf(argv, 'setting-sources'), '');
    assert.ok(!argv.includes('--dangerously-skip-permissions'), argv.join(' '));
    assert.equal(existsSync(read!.cwd), false, read!.cwd);

    // II2-4: the user's hook refuses the call.
    const refused = await act(base, 'api/tickets/denied/ABC-123/import', {});
    assert.deepEqual([refused.status, parsed(refused).error], [403, {
      code: 'issue_import_refused', message: "Not allowed by your Atlassian allowlist: issueIdOrKey='ABC-123': project ABC is not allowed.",
    }]);

    // II2-5: the Atlassian server is not signed in.
    const unsigned = await act(base, 'api/tickets/app/ABC-124/import', {});
    assert.deepEqual([unsigned.status, parsed(unsigned).error], [503, {
      code: 'issue_import_unavailable',
      message: 'The Atlassian MCP server is not connected (needs-auth): sign in to it in Claude Code (/mcp, the server "atlassian"), then try again.',
    }]);

    // II2-6: a key of another project and a workspace without the setting, refused before any session.
    const other = await act(base, 'api/tickets/app/XYZ-1/import', {});
    assert.deepEqual([other.status, parsed(other).error], [403, {
      code: 'issue_key_not_allowed', message: 'XYZ-1 is not an issue of workspace "app": its issue_import prefixes are ABC.',
    }]);
    const off = await act(base, 'api/tickets/plain/ABC-1/import', {});
    assert.deepEqual([off.status, parsed(off).error.code], [409, 'issue_import_off']);
    assert.equal((await issueLog(env)).length, 3);
    // The hook ran once in all: the denied workspace's hook writes no log, the sign-in's read made no call.
    assert.equal((await readFile(hookLog, 'utf8')).trim().split('\n').length, 1);
  } finally {
    await stop(served);
  }
});

// ---------- Jira points ----------

const KEY = 'ABC-123';
const SP = 'customfield_10016';
const SPE = 'customfield_10026';
const EFFORT = 'customfield_10050';
const NAMES = { summary: 'Summary', [SP]: 'Story Points', [SPE]: 'Story point estimate', [EFFORT]: 'Effort' };
// An issue as getJiraIssue gives it with fields ["*all"] and expand "names".
const jiraIssue = (fields: Record<string, unknown>, names: Record<string, unknown> = NAMES, key = KEY): Record<string, unknown> => ({ key, fields: { summary: 'Export', ...fields }, names });

// The engine state file of a workspace under a state directory, as written (putEngineText) or in
// the strict schema src/workspace-engine.ts writes (putEngine).
async function putEngineText(root: string, workspace: string, text: string): Promise<void> {
  await mkdir(join(root, 'workspace-engines'), { recursive: true });
  await writeFile(join(root, 'workspace-engines', `${workspace}.json`), text);
}
const engineText = (workspace: string, mode: 'classic' | 'workflow'): string => {
  const at = '2026-12-12T10:00:00.000Z';
  return JSON.stringify(mode === 'classic'
    ? { schema_version: 1, workspace, mode, revision: 0, history: [] }
    : { schema_version: 1, workspace, mode, revision: 1, history: [{ mode, revision: 1, at, actor: 'user', via: 'cli', canaries: [`C-1@${at}`, `C-2@${at}`] }] });
};
const putEngine = (root: string, workspace: string, mode: 'classic' | 'workflow'): Promise<void> => putEngineText(root, workspace, engineText(workspace, mode));

test('readWorkspaceEngine: classic without a usable state file, for settings outside the strict schema (the old {"mode"} shape included) or for an invalid name; workflow from strict settings alone, each workspace its own', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sf-engine-'));
  try {
    assert.equal(await readWorkspaceEngine('app', root), 'classic');
    await mkdir(join(root, 'workspace-engines'));
    assert.equal(await readWorkspaceEngine('app', root), 'classic');
    for (const text of ['', 'not json', '[]', 'null', '"workflow"', '{}', '{"mode":"Workflow"}', '{"mode":1}', '{"mode":["workflow"]}', '{"engine":"workflow"}',
      '{"mode":"workflow"}', '{"mode":"workflow","since":"2026-12-12","approved_by":"user","comparisons":20}', JSON.stringify({ ...JSON.parse(engineText('app', 'workflow')), extra: true }),
      engineText('web', 'workflow')]) {
      await putEngineText(root, 'app', text);
      assert.equal(await readWorkspaceEngine('app', root), 'classic', text);
    }
    await putEngine(root, 'app', 'workflow');
    assert.equal(await readWorkspaceEngine('app', root), 'workflow');
    await putEngine(root, 'web', 'classic');
    assert.deepEqual([await readWorkspaceEngine('web', root), await readWorkspaceEngine('other', root), await readWorkspaceEngine('constructor', root)], ['classic', 'classic', 'classic']);
    // A name that is not a workspace name is classic before any file is read, its file there or not.
    await putEngineText(root, 'App', engineText('App', 'workflow'));
    for (const name of ['App', '', '../workspace-engines/app', 'app/..', '-app']) {
      assert.equal(await readWorkspaceEngine(name, root), 'classic', name);
    }
    // A link (to a workflow file), a folder and a FIFO in place of the file; a link in place of the folder.
    await symlink(join(root, 'workspace-engines', 'app.json'), join(root, 'workspace-engines', 'linked.json'));
    await mkdir(join(root, 'workspace-engines', 'folder.json'));
    const other = await mkdtemp(join(tmpdir(), 'sf-engine-link-'));
    try {
      await symlink(join(root, 'workspace-engines'), join(other, 'workspace-engines'));
      assert.deepEqual([await readWorkspaceEngine('linked', root), await readWorkspaceEngine('folder', root), await readWorkspaceEngine('app', other)], ['classic', 'classic', 'classic']);
    } finally {
      await rm(other, { recursive: true, force: true });
    }
    // Unreadable (not for root, who reads it all the same).
    if (process.getuid?.() !== 0) {
      await chmod(join(root, 'workspace-engines', 'app.json'), 0o000);
      assert.equal(await readWorkspaceEngine('app', root), 'classic');
      await chmod(join(root, 'workspace-engines', 'app.json'), 0o600);
    }
    assert.equal(await readWorkspaceEngine('app', root), 'workflow');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('issue_import.points_field: trimmed, one line of 1 to 200 characters, optional; workspaceIssueImport gives it and the Workspace Edit keeps it', () => {
  const registry = (extra: Record<string, unknown>): string => JSON.stringify({
    workspaces: { app: { read_checkout: '/srv/app', issue_import: { on: true, prefixes: ['ABC'], site: SITE, hook: '/srv/hook', ...extra } } },
  });
  const field = (extra: Record<string, unknown>): unknown => parseRegistry(registry(extra)).workspaces.app!.issue_import!.points_field;
  assert.equal(field({}), undefined);
  assert.equal(field({ points_field: '  Story Points\t' }), 'Story Points');
  assert.equal(field({ points_field: SP }), SP);
  assert.equal(field({ points_field: 'x'.repeat(200) }), 'x'.repeat(200));
  assert.equal(field({ points_field: ` ${'é'.repeat(200)} ` }), 'é'.repeat(200));
  for (const value of ['', '   ', 'x'.repeat(201), 'Story\nPoints', 'Story\rPoints', 5, null, ['Story Points']]) {
    assert.throws(() => parseRegistry(registry({ points_field: value })), (error: unknown) => error instanceof FactoryError && error.code === 'registry_invalid' && error.message.includes('points_field'), JSON.stringify(value));
  }
  const entry = parseRegistry(registry({ points_field: 'Effort' })).workspaces.app!;
  assert.deepEqual(workspaceIssueImport(entry), { prefixes: ['ABC'], site: SITE, hook: '/srv/hook', points_field: 'Effort' });
  assert.deepEqual(workspaceIssueImport(parseRegistry(registry({})).workspaces.app!), { prefixes: ['ABC'], site: SITE, hook: '/srv/hook' });
  const edited = editedEntry(entry, { read_checkout: '/srv/app2', description: 'Changed', app: '', handoff: 'off', color: 'auto', digest: { track: true, my_work: false } });
  assert.deepEqual([edited.read_checkout, edited.issue_import], ['/srv/app2', entry.issue_import]);
});

test('the estimate: points_field as an ID before any name, a name in any case, no fallback when set, else Story Points or Story point estimate; exactly one usable positive number', () => {
  const estimate = (fields: Record<string, unknown>, pointsField?: string, names: Record<string, unknown> = NAMES): unknown => issueEstimate(jiraIssue(fields, names), KEY, pointsField);
  // Both fallbacks, each alone, in any case; both usable is ambiguous, one usable of the two is it.
  assert.deepEqual([estimate({ [SP]: 4 }), estimate({ [SPE]: 2.5 }), estimate({ x: 3 }, undefined, { x: 'STORY POINTS' }), estimate({ x: 3 }, undefined, { x: 'story point ESTIMATE' })], [4, 2.5, 3, 3]);
  assert.deepEqual([estimate({ [SP]: 4, [SPE]: 4 }), estimate({ [SP]: null, [SPE]: 5 }), estimate({ [EFFORT]: 8 })], ['ambiguous', 5, 'none']);
  // An ID: that field only, before a field whose display name is the ID's text, and without fallback; read without a names entry too.
  const tricky = { ...NAMES, customfield_99: SP };
  assert.deepEqual([estimate({ [SP]: 4, customfield_99: 8 }, SP, tricky), estimate({ [SPE]: 4 }, SP), estimate({ customfield_7: 3 }, 'customfield_7', {})], [4, 'none', 3]);
  // A name: in any case, without fallback; two fields of that name are ambiguous.
  assert.deepEqual([estimate({ [EFFORT]: 8, [SP]: 3 }, 'effort'), estimate({ [SP]: 3 }, 'Effort'), estimate({ a: 1, b: 2 }, 'Effort', { a: 'Effort', b: 'EFFORT' })], [8, 'none', 'ambiguous']);
  // A text that only looks like an ID is a name.
  assert.equal(estimate({ x: 5 }, 'customfield_', { x: 'customfield_' }), 5);
  // Values that are not a finite positive JSON number are not usable.
  for (const value of [0, -1, -0.5, '4', '', true, null, [4], { value: 4 }]) {
    assert.equal(estimate({ [SP]: value }), 'none', JSON.stringify(value));
  }
  assert.deepEqual([estimate({ [SP]: 0, [SPE]: 3 }), estimate({ [SP]: 1e-9 }), estimate({ [SP]: 1e21 })], [3, 1e-9, 1e21]);
  // Not the requested issue, or no object fields or names: no estimate at all.
  const shapes: unknown[] = [jiraIssue({ [SP]: 4 }, NAMES, 'ABC-124'), { key: KEY, fields: { [SP]: 4 } }, { key: KEY, fields: { [SP]: 4 }, names: null }, { key: KEY, fields: [4], names: NAMES }, { key: KEY, fields: { [SP]: 4 }, names: [] }, 'ABC-123', null, [jiraIssue({ [SP]: 4 })]];
  for (const value of shapes) {
    assert.equal(issueEstimate(value, KEY, undefined), undefined, JSON.stringify(value));
  }
  // Across results: one value (repeated or beside results without one) counts; different values or an ambiguous one is none.
  assert.deepEqual(jiraPointsOf(KEY, [4]), { issue: KEY, raw: 4, points: 5 });
  assert.deepEqual(jiraPointsOf(KEY, [4, 'none', 4]), { issue: KEY, raw: 4, points: 5 });
  assert.deepEqual(jiraPointsOf(KEY, [21]), { issue: KEY, raw: 21 });
  assert.deepEqual([jiraPointsOf(KEY, [4, 8]), jiraPointsOf(KEY, [4, 'ambiguous']), jiraPointsOf(KEY, ['none']), jiraPointsOf(KEY, [])], [null, null, null, null]);
});

test('jiraTaskPoints: the six points as they are, an off-scale integer and a fraction rounded up, none above 13', () => {
  for (const points of [1, 2, 3, 5, 8, 13]) {
    assert.equal(jiraTaskPoints(points), points);
  }
  for (const [raw, points] of [[4, 5], [6, 8], [7, 8], [9, 13], [10, 13], [12, 13], [0.5, 1], [1e-9, 1], [1.5, 2], [2.01, 3], [3.5, 5], [12.99, 13]] as const) {
    assert.equal(jiraTaskPoints(raw), points, String(raw));
  }
  for (const raw of [13.0001, 14, 21, 100, 1e21]) {
    assert.equal(jiraTaskPoints(raw), undefined, String(raw));
  }
});

test('readResults: approved results without is_error, string content or each text block as JSON, and the tool_use_result of a lone result, direct or MCP-wrapped', () => {
  const approved = new Set(['p1', 'p2']);
  const value = jiraIssue({ [SP]: 4 });
  const json = JSON.stringify(value);
  const user = (content: unknown, extra: Record<string, unknown> = {}): SDKMessage => ({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content }, ...extra }) as unknown as SDKMessage;
  const result = (id: string, content: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ type: 'tool_result', tool_use_id: id, content, ...extra });
  assert.deepEqual(readResults(user([result('p1', json)]), approved), [value]);
  assert.deepEqual(readResults(user([result('p1', json, { is_error: false })]), approved), [value]);
  assert.deepEqual(readResults(user([result('p1', [{ type: 'text', text: json }, { type: 'text', text: 'Story Points: 4' }, { type: 'image', source: {} }, { type: 'text', text: '{"a":1}' }])]), approved), [value, { a: 1 }]);
  // Two results in one message: both read, neither's tool_use_result.
  assert.deepEqual(readResults(user([result('p1', json), result('p2', '{"b":2}')], { tool_use_result: value }), approved), [value, { b: 2 }]);
  // Not approved, an error, prose: nothing.
  assert.deepEqual(readResults(user([result('p3', json)]), approved), []);
  assert.deepEqual(readResults(user([result('p1', json, { is_error: true })]), approved), []);
  assert.deepEqual(readResults(user([result('p1', 'The estimate is 4 Story Points.')]), approved), []);
  // The tool_use_result of the one result, direct or as MCP structuredContent; not with a sibling result, not for an unapproved or failed one.
  assert.deepEqual(readResults(user([result('p1', 'Read.')], { tool_use_result: value }), approved), [value]);
  assert.deepEqual(readResults(user([result('p1', 'Read.')], { tool_use_result: { structuredContent: value } }), approved), [{ structuredContent: value }, value]);
  assert.deepEqual(readResults(user([result('p1', 'Read.'), result('p9', 'other')], { tool_use_result: value }), approved), []);
  assert.deepEqual(readResults(user([result('p9', 'Read.')], { tool_use_result: value }), approved), []);
  assert.deepEqual(readResults(user([result('p1', 'Failed.', { is_error: true })], { tool_use_result: value }), approved), []);
  assert.deepEqual(readResults(user([result('p1', 'Read.')], { tool_use_result: json }), approved), []);
  // Not a user message with blocks.
  assert.deepEqual(readResults(user(json), approved), []);
  assert.deepEqual(readResults({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: json }] } } as unknown as SDKMessage, approved), []);
});

test('end to end through sf serve: a workflow workspace reads the estimate from the approved reads only; a classic workspace keeps its prompt and answer', async () => {
  const env = await newEnv('issue-import-points');
  const allow = await hookScript(env, 'allow.sh', 'cat > /dev/null');
  const deny = await hookScript(env, 'deny.sh', `cat <<'EOF'\n${DENIAL}\nEOF`);
  const settings = (hook: string, extra: Record<string, unknown> = {}) => ({ on: true, prefixes: ['ABC'], site: SITE, hook, ...extra });
  const names = ['app', 'named', 'classic', 'denied'] as const;
  const repos = await Promise.all(names.map((name) => newRepo(env, `points-${name}`, false)));
  await saveRegistry({
    workspaces: {
      app: { read_checkout: repos[0]!, issue_import: settings(allow) },
      named: { read_checkout: repos[1]!, issue_import: settings(allow, { points_field: 'effort' }) },
      classic: { read_checkout: repos[2]!, issue_import: settings(allow) },
      denied: { read_checkout: repos[3]!, issue_import: settings(deny) },
    },
  }, env.config);
  for (const name of ['app', 'named', 'denied']) {
    await putEngine(env.state, name, 'workflow');
  }
  await putEngine(env.state, 'classic', 'classic');
  const get = (key: string) => ({ tool: 'mcp__atlassian__getJiraIssue', input: { cloudId: SITE, issueIdOrKey: key, fields: ['*all'], expand: 'names' } });
  const read = (key: string) => ({ tool: 'mcp__atlassian__executeRead', input: { cloudId: SITE, name: 'getJiraIssue', inputs: { issueIdOrKey: key, fields: ['*all'], expand: 'names' } } });
  const comments = (key: string) => ({ tool: 'mcp__atlassian__listJiraIssueComments', input: { cloudId: SITE, issueIdOrKey: key } });
  const text = (key: string, fields: Record<string, unknown>, names?: Record<string, unknown>): string => JSON.stringify(jiraIssue(fields, names, key));
  const prose = { found: true, problem: '', title: 'Export', description: 'Story Points: 8. Story point estimate: 8.', comments: [], attachments: [] };
  await writeFile(join(env.home, 'fake-issue.json'), JSON.stringify({
    issues: [
      // 1: getJiraIssue's string content; the comments' list (passed by the hook, no issue read) and the answer's prose are not read.
      { output: prose, probes: [{ ...get('ABC-1'), result: text('ABC-1', { [SP]: 4 }) }, { ...comments('ABC-1'), result: text('ABC-1', { [SP]: 8 }) }] },
      // 2: executeRead's text blocks; above 13.
      { probes: [{ ...read('ABC-2'), result: [{ type: 'text', text: 'The issue:' }, { type: 'text', text: text('ABC-2', { [SPE]: 21 }) }] }] },
      // 3: the MCP structuredContent of tool_use_result, a fraction.
      { probes: [{ ...get('ABC-3'), result: 'Read ABC-3.', toolUseResult: { structuredContent: jiraIssue({ [SP]: 0.5 }, NAMES, 'ABC-3') } }] },
      // 4: an error result with an estimate, then a result without names.
      { probes: [{ ...get('ABC-4'), result: text('ABC-4', { [SP]: 3 }), isError: true }, { ...get('ABC-4'), result: JSON.stringify({ key: 'ABC-4', fields: { [SP]: 3 } }) }] },
      // 5: two reads that disagree.
      { probes: [{ ...get('ABC-5'), result: text('ABC-5', { [SP]: 4 }) }, { ...get('ABC-5'), result: text('ABC-5', { [SP]: 8 }) }] },
      // 6: a call for another key, refused without the hook; the read's result names another issue; a direct tool_use_result beside a sibling result.
      {
        probes: [
          { ...get('ABC-99'), result: text('ABC-99', { [SP]: 2 }) },
          { ...get('ABC-6'), result: text('ABC-99', { [SP]: 2 }), toolUseResult: jiraIssue({ [SP]: 2 }, NAMES, 'ABC-6'), siblings: [{ type: 'tool_result', tool_use_id: 'x', content: 'other' }] },
        ],
      },
      // 7: two usable fallback fields.
      { probes: [{ ...get('ABC-7'), result: text('ABC-7', { [SP]: 5, [SPE]: 5 }) }] },
      // 8: points_field "effort" by name, the Story Points field not used; a string value elsewhere.
      { probes: [{ ...get('ABC-8'), result: text('ABC-8', { [SP]: 3, [EFFORT]: 8, customfield_1: '13' }) }] },
      // 9: a classic workspace: its classic prompt, an estimate in its result not read.
      { probes: [{ tool: 'mcp__atlassian__getJiraIssue', input: { cloudId: SITE, issueIdOrKey: 'ABC-9' }, result: text('ABC-9', { [SP]: 4 }) }] },
      // 10: zero and a negative value.
      { probes: [{ ...get('ABC-10'), result: text('ABC-10', { [SP]: 0, [SPE]: -2 }) }] },
      // 11: the hook refuses the read in a workflow workspace (no session entry needed beyond its probe).
      { probes: [get('ABC-11')] },
    ],
  }));
  const served = await serve(env);
  try {
    const base = served.dashboard!;
    const imported = async (workspace: string, key: string): Promise<Record<string, unknown>> => {
      const reply = await act(base, `api/tickets/${workspace}/${key}/import`, {});
      assert.equal(reply.status, 200, reply.body);
      return parsed(reply).result;
    };
    assert.deepEqual((await imported('app', 'ABC-1')).jira_points, { issue: 'ABC-1', raw: 4, points: 5 });
    assert.deepEqual((await imported('app', 'ABC-2')).jira_points, { issue: 'ABC-2', raw: 21 });
    assert.deepEqual((await imported('app', 'ABC-3')).jira_points, { issue: 'ABC-3', raw: 0.5, points: 1 });
    assert.equal((await imported('app', 'ABC-4')).jira_points, null);
    assert.equal((await imported('app', 'ABC-5')).jira_points, null);
    assert.equal((await imported('app', 'ABC-6')).jira_points, null);
    assert.equal((await imported('app', 'ABC-7')).jira_points, null);
    assert.deepEqual((await imported('named', 'ABC-8')).jira_points, { issue: 'ABC-8', raw: 8, points: 8 });
    const classic = await imported('classic', 'ABC-9');
    assert.deepEqual(Object.keys(classic).sort(), ['images', 'request', 'ticket', 'title']);
    assert.equal((await imported('app', 'ABC-10')).jira_points, null);
    const refused = await act(base, 'api/tickets/denied/ABC-11/import', {});
    assert.deepEqual([refused.status, parsed(refused).error.code], [403, 'issue_import_refused']);
    // The prompts: workflow asks for every field and the names; classic as before.
    const reads = await issueLog(env);
    assert.equal(reads.length, 11);
    assert.equal(reads[0]!.prompt, issuePrompt('ABC-1', SITE, true));
    assert.ok(reads[0]!.prompt.includes('fields ["*all"] and expand "names"'), reads[0]!.prompt);
    assert.ok(reads[0]!.prompt.includes(`inputs {"issueIdOrKey": "ABC-1", "fields": ["*all"], "expand": "names"}`), reads[0]!.prompt);
    assert.equal(reads[8]!.prompt, issuePrompt('ABC-9', SITE));
    assert.equal(issuePrompt('ABC-9', SITE), issuePrompt('ABC-9', SITE, false));
    // The call for another key was denied without the hook; every other call passed it.
    const probes = await probeLog(env);
    assert.deepEqual(probes.filter((entry) => entry.decision === 'deny').map((entry) => [entry.tool, (entry.input as { issueIdOrKey?: string }).issueIdOrKey]), [
      ['mcp__atlassian__getJiraIssue', 'ABC-99'], ['mcp__atlassian__getJiraIssue', 'ABC-11'],
    ]);
  } finally {
    await stop(served);
  }
});

// The New ticket body for a ticket of a workspace.
const ticketBody = (workspace: string, ticket: string, extra: Record<string, unknown> = {}) => ({ workspace, ticket, title: 'Export', request: 'Do it.', ...extra });
const skeleton = (ticket: string, frontMatter: string, tail = ''): string => `---\nticket: ${ticket}\ntitle: Export\nbase: main\n${frontMatter}---\n\n# ${ticket}: Export\n\n${DRAFT_MARKER}\n\n${DRAFT_NOTE}\n${tail}`;
const plan = (ticket: string, frontMatter = ''): string => `---\nticket: ${ticket}\ntitle: Plan\nbase: main\n${frontMatter}---\n\n# ${ticket}: Plan\n\nThe plan.\n`;

test('sf serve: Create writes the estimate into a workflow skeleton; write_task and Save keep it across plan rewrites; classic and manual tickets as before', async () => {
  // The automatic checks on (their 60 s never pass here): write_task says what happens to the text written.
  const env = await newEnv('jira-points-writes', { SF_TASK_CHECK_AUTO: 'on' });
  const [app, plain] = [await newRepo(env, 'points-writes-app', false), await newRepo(env, 'points-writes-plain', false)];
  await saveRegistry({ workspaces: { app: { read_checkout: app }, plain: { read_checkout: plain } } }, env.config);
  await putEngine(env.state, 'app', 'workflow');
  const file = (repo: string, ticket: string): string => join(repo, '.software-factory', `${ticket}.md`);
  const saved = (repo: string, ticket: string): Promise<string> => readFile(file(repo, ticket), 'utf8');
  const served = await serve(env);
  try {
    const base = served.dashboard!;
    const create = (body: unknown, raw?: string): Promise<Reply> => act(base, 'api/tickets', body, raw !== undefined ? { body: raw } : {});
    // Manual and imported skeletons; above 13 the comment alone and the split advice.
    assert.equal((await create(ticketBody('app', 'M-1'))).status, 200);
    assert.equal(await saved(app, 'M-1'), draftContent('M-1', 'Export', 'main'));
    assert.equal(await saved(app, 'M-1'), skeleton('M-1', ''));
    assert.equal((await create(ticketBody('app', 'ABC-1', { jira_points: { issue: 'ABC-1', raw: 4 } }))).status, 200);
    assert.equal(await saved(app, 'ABC-1'), skeleton('ABC-1', '# Jira estimate ABC-1: 4\npoints: 5\n'));
    assert.equal(readJiraEstimate(await saved(app, 'ABC-1'), 'ABC-1'), 4);
    assert.equal((await create(ticketBody('app', 'ABC-2', { jira_points: { issue: 'ABC-2', raw: 21 } }))).status, 200);
    assert.equal(await saved(app, 'ABC-2'), skeleton('ABC-2', '# Jira estimate ABC-2: 21\n', '\nSplit this ticket because its Jira estimate of 21 points exceeds 13.\n'));
    assert.equal((await create(ticketBody('app', 'ABC-3', { jira_points: { issue: 'ABC-3', raw: 0.25 } }))).status, 200);
    assert.equal(await saved(app, 'ABC-3'), skeleton('ABC-3', '# Jira estimate ABC-3: 0.25\npoints: 1\n'));
    // Refused before anything is written: a classic workspace, another issue; a body with another key or a raw that is not a finite positive number.
    const classic = await create(ticketBody('plain', 'ABC-4', { jira_points: { issue: 'ABC-4', raw: 4 } }));
    assert.deepEqual([classic.status, parsed(classic).error], [400, { code: 'invalid_content', message: 'Workspace "plain" runs the classic engine, which takes no Jira estimate.' }]);
    const other = await create(ticketBody('app', 'ABC-5', { jira_points: { issue: 'ABC-6', raw: 4 } }));
    assert.deepEqual([other.status, parsed(other).error], [400, { code: 'invalid_content', message: 'The Jira estimate must be a positive number read from ABC-5 itself.' }]);
    const shape = 'ticket-new expects {"workspace": string, "ticket": string, "title": string, "request": string, "owner"?: "chatgpt" | "claude_code", "jira_points"?: {"issue": string, "raw": number}, "planning_source"?: "planner" | "jira"}; no other keys, no null.';
    const bodies: Array<[unknown, string?]> = [
      [ticketBody('app', 'ABC-7', { jira_points: { issue: 'ABC-7', raw: 4, points: 5 } })],
      [ticketBody('app', 'ABC-7', { jira_points: { issue: 'ABC-7' } })],
      [ticketBody('app', 'ABC-7', { jira_points: null })],
      ...[0, -1, '4', null, true].map((raw): [unknown] => [ticketBody('app', 'ABC-7', { jira_points: { issue: 'ABC-7', raw } })]),
      [undefined, JSON.stringify(ticketBody('app', 'ABC-7')).replace(/}$/, ',"jira_points":{"issue":"ABC-7","raw":1e400}}')],
    ];
    for (const [body, raw] of bodies) {
      const reply = await create(body, raw);
      assert.deepEqual([reply.status, parsed(reply).error], [400, { code: 'invalid_body', message: shape }], raw ?? JSON.stringify(body));
    }
    for (const [repo, ticket] of [[plain, 'ABC-4'], [app, 'ABC-5'], [app, 'ABC-7']] as const) {
      assert.equal(existsSync(file(repo, ticket)), false, ticket);
    }

    // write_task over the imported skeleton: the stale comment of the plan goes, the saved one and its points close the front matter.
    const write = (workspace: string, ticket: string, content: string): Promise<Record<string, any>> => call(served, 'write_task', { workspace, ticket, content });
    const first = await write('app', 'ABC-1', plan('ABC-1', 'size: small\n# Jira estimate ABC-1: 99\n# Jira estimate ABC-12: 7\n'));
    const carried = plan('ABC-1', 'size: small\n# Jira estimate ABC-12: 7\n# Jira estimate ABC-1: 4\npoints: 5\n');
    assert.equal(await saved(app, 'ABC-1'), carried);
    assert.deepEqual(Object.keys(first).sort(), ['bytes', 'check', 'check_after_seconds', 'path', 'sha256', 'status']);
    assert.deepEqual([first.path, first.status, first.bytes, first.sha256, first.check], ['.software-factory/ABC-1.md', 'replaced', Buffer.byteLength(carried), taskSha256(carried), 'scheduled']);
    // The same rewrite without points once the text written was checked: already checked, the same bytes.
    await readyCheck(env, app, 'ABC-1');
    const again = await write('app', 'ABC-1', plan('ABC-1', 'size: small\n# Jira estimate ABC-12: 7\n'));
    assert.deepEqual(Object.keys(again).sort(), ['bytes', 'check', 'path', 'sha256', 'status']);
    assert.deepEqual([again.check, again.sha256], ['already_checked', taskSha256(carried)]);
    assert.equal(await saved(app, 'ABC-1'), carried);
    // Explicit points, an empty value included, stay as written; the comment is carried.
    await write('app', 'ABC-1', plan('ABC-1', 'points: 3\n'));
    assert.equal(await saved(app, 'ABC-1'), plan('ABC-1', 'points: 3\n# Jira estimate ABC-1: 4\n'));
    await write('app', 'ABC-1', plan('ABC-1', 'points:\n'));
    assert.equal(await saved(app, 'ABC-1'), plan('ABC-1', 'points:\n# Jira estimate ABC-1: 4\n'));
    // A rewrite without points takes the saved points line, as saved (here the empty one).
    await write('app', 'ABC-1', plan('ABC-1'));
    assert.equal(await saved(app, 'ABC-1'), plan('ABC-1', '# Jira estimate ABC-1: 4\npoints:\n'));
    // Provenance without points (above 13): the comment alone; a skeleton written again is as given.
    await write('app', 'ABC-2', plan('ABC-2'));
    assert.equal(await saved(app, 'ABC-2'), plan('ABC-2', '# Jira estimate ABC-2: 21\n'));
    await write('app', 'ABC-3', skeleton('ABC-3', ''));
    assert.equal(await saved(app, 'ABC-3'), skeleton('ABC-3', ''));
    // Without provenance: as given, in a workflow workspace and in a classic one even over a Jira comment.
    await write('app', 'M-1', plan('M-1'));
    assert.equal(await saved(app, 'M-1'), plan('M-1'));
    await write('plain', 'ABC-8', plan('ABC-8', '# Jira estimate ABC-8: 4\npoints: 5\n'));
    await write('plain', 'ABC-8', plan('ABC-8'));
    assert.equal(await saved(plain, 'ABC-8'), plan('ABC-8'));
    // A new file through write_task: created as given.
    const created = await write('app', 'ABC-9', plan('ABC-9', '# Jira estimate ABC-9: 2\n'));
    assert.deepEqual([created.status, await saved(app, 'ABC-9')], ['created', plan('ABC-9', '# Jira estimate ABC-9: 2\n')]);

    // Save of the ticket page: CRLF lines keep their end; the answer's sha256 is the file's; a stale version is refused.
    const before = await saved(app, 'ABC-2');
    const crlf = '---\r\nticket: ABC-2\r\ntitle: Saved\r\nbase: main\r\n---\r\n\r\nBody\r\n';
    const save = await act(base, 'api/tickets/app/ABC-2/task', { content: crlf, sha256: taskSha256(before) });
    assert.equal(save.status, 200, save.body);
    const savedText = '---\r\nticket: ABC-2\r\ntitle: Saved\r\nbase: main\r\n# Jira estimate ABC-2: 21\r\n---\r\n\r\nBody\r\n';
    assert.equal(await saved(app, 'ABC-2'), savedText);
    assert.deepEqual([parsed(save).result.sha256, parsed(save).result.bytes], [taskSha256(savedText), Buffer.byteLength(savedText)]);
    const stale = await act(base, 'api/tickets/app/ABC-2/task', { content: plan('ABC-2'), sha256: taskSha256(before) });
    assert.deepEqual([stale.status, parsed(stale).error.code], [409, 'task_changed']);
    assert.equal(await saved(app, 'ABC-2'), savedText);
  } finally {
    await stop(served);
  }
});

// These tests retire no job: a call would be a bug.
const NO_RETIREMENT: ExclusiveScope = { retireFinished: async () => assert.fail('no job is retired here') };

test('Create and the writer read the engine under their JobStore\'s state directory, not the environment\'s', async () => {
  const env = await newEnv('jira-points-roots');
  const repo = await newRepo(env, 'points-roots-app', false);
  await saveRegistry({ workspaces: { app: { read_checkout: repo } } }, env.config);
  const [workflowRoot, classicRoot] = [join(env.home, 'workflow-state'), join(env.home, 'classic-state')];
  await putEngine(workflowRoot, 'app', 'workflow');
  await putEngine(classicRoot, 'app', 'classic');
  const saved = process.env.SF_STATE_DIR;
  // The environment's state directory says classic; the JobStore's says workflow.
  process.env.SF_STATE_DIR = classicRoot;
  try {
    const jobs = new JobStore(workflowRoot);
    const setup = new Setup({ configDir: env.config, jobs, exclusive: (work) => work(NO_RETIREMENT) });
    await setup.createTicket({ ...ticketBody('app', 'ABC-1'), jira_points: { issue: 'ABC-1', raw: 6 } });
    const path = join(repo, '.software-factory', 'ABC-1.md');
    assert.equal(await readFile(path, 'utf8'), skeleton('ABC-1', '# Jira estimate ABC-1: 6\npoints: 8\n'));
    const workspace = await resolveWorkspace('app', env.config);
    const { result, text } = await writeTaskWithText(workspace, 'ABC-1', plan('ABC-1'), jobs);
    assert.equal(text, plan('ABC-1', '# Jira estimate ABC-1: 6\npoints: 8\n'));
    assert.deepEqual([await readFile(path, 'utf8'), result.sha256], [text, taskSha256(text)]);
    // The other way round: the JobStore's says classic, the environment's workflow.
    process.env.SF_STATE_DIR = workflowRoot;
    const classicJobs = new JobStore(classicRoot);
    const classic = new Setup({ configDir: env.config, jobs: classicJobs, exclusive: (work) => work(NO_RETIREMENT) });
    await assert.rejects(classic.createTicket({ ...ticketBody('app', 'ABC-2'), jira_points: { issue: 'ABC-2', raw: 6 } }), (error: unknown) => error instanceof FactoryError && error.code === 'invalid_content');
    assert.equal(existsSync(join(repo, '.software-factory', 'ABC-2.md')), false);
    assert.deepEqual(await writeTask(workspace, 'ABC-1', plan('ABC-1'), classicJobs), { path: '.software-factory/ABC-1.md', status: 'replaced', bytes: Buffer.byteLength(plan('ABC-1')), sha256: taskSha256(plan('ABC-1')) });
    assert.equal(await readFile(path, 'utf8'), plan('ABC-1'));
  } finally {
    if (saved === undefined) {
      delete process.env.SF_STATE_DIR;
    } else {
      process.env.SF_STATE_DIR = saved;
    }
  }
});

test('the writer: concurrent plan writes over an estimate are serialized, each carrying the estimate of the file it replaces', async () => {
  const env = await newEnv('jira-points-concurrent');
  const repo = await newRepo(env, 'points-concurrent-app', false);
  await saveRegistry({ workspaces: { app: { read_checkout: repo } } }, env.config);
  await putEngine(env.state, 'app', 'workflow');
  const jobs = new JobStore(env.state);
  const workspace = await resolveWorkspace('app', env.config);
  await writeTask(workspace, 'ABC-1', skeleton('ABC-1', '# Jira estimate ABC-1: 4\npoints: 5\n'), jobs);
  // A plan with its own points and one without, started together, and a guarded save from the skeleton's version.
  const skeletonSha = taskSha256(skeleton('ABC-1', '# Jira estimate ABC-1: 4\npoints: 5\n'));
  const [explicit, omitted, guarded] = await Promise.allSettled([
    writeTaskWithText(workspace, 'ABC-1', plan('ABC-1', 'points: 8\n'), jobs),
    writeTaskWithText(workspace, 'ABC-1', plan('ABC-1'), jobs),
    writeTaskWithText(workspace, 'ABC-1', plan('ABC-1'), jobs, { expectedSha256: skeletonSha }),
  ]);
  assert.equal(explicit.status === 'fulfilled' && explicit.value.text, plan('ABC-1', 'points: 8\n# Jira estimate ABC-1: 4\n'));
  // The second write read the first's file: its points line is the one carried.
  assert.equal(omitted.status === 'fulfilled' && omitted.value.text, plan('ABC-1', '# Jira estimate ABC-1: 4\npoints: 8\n'));
  assert.ok(guarded.status === 'rejected' && guarded.reason instanceof FactoryError && guarded.reason.code === 'task_changed');
  assert.equal(await readFile(join(repo, '.software-factory', 'ABC-1.md'), 'utf8'), plan('ABC-1', '# Jira estimate ABC-1: 4\npoints: 8\n'));
});

test('the writer checks the text it writes: a plan over MAX_TASK_BYTES only through the Jira comments the rewrite removes is written; classic, the same plan is refused', async () => {
  const env = await newEnv('jira-points-final-text');
  const [app, plain] = [await newRepo(env, 'points-final-app', false), await newRepo(env, 'points-final-plain', false)];
  await saveRegistry({ workspaces: { app: { read_checkout: app }, plain: { read_checkout: plain } } }, env.config);
  await putEngine(env.state, 'app', 'workflow');
  const jobs = new JobStore(env.state);
  const estimate = '# Jira estimate ABC-1: 4\npoints: 5\n';
  // Stale comments of the ticket, more than MAX_TASK_BYTES of them in all.
  const stale = '# Jira estimate ABC-1: 99\n'.repeat(Math.ceil((MAX_TASK_BYTES + 1) / 26));
  const incoming = plan('ABC-1', stale);
  assert.ok(Buffer.byteLength(incoming) > MAX_TASK_BYTES);
  for (const name of ['app', 'plain']) {
    const workspace = await resolveWorkspace(name, env.config);
    await writeTask(workspace, 'ABC-1', skeleton('ABC-1', estimate), jobs);
    if (name === 'app') {
      const { result, text } = await writeTaskWithText(workspace, 'ABC-1', incoming, jobs);
      assert.equal(text, plan('ABC-1', estimate));
      assert.deepEqual([await readFile(join(app, '.software-factory', 'ABC-1.md'), 'utf8'), result.bytes], [text, Buffer.byteLength(text)]);
    } else {
      await assert.rejects(writeTask(workspace, 'ABC-1', incoming, jobs), (error: unknown) => error instanceof FactoryError && error.code === 'invalid_content');
      assert.equal(await readFile(join(plain, '.software-factory', 'ABC-1.md'), 'utf8'), skeleton('ABC-1', estimate));
    }
  }
});

test('readJiraEstimate: one comment of the ticket in the leading front matter with a finite positive decimal, exponent notation included', () => {
  const front = (lines: string): string => `---\nticket: ABC-1\ntitle: T\nbase: main\n${lines}---\n\nBody\n`;
  assert.equal(readJiraEstimate(front('# Jira estimate ABC-1: 4\n'), 'ABC-1'), 4);
  assert.equal(readJiraEstimate(front('# Jira estimate ABC-1: 0.5\n'), 'ABC-1'), 0.5);
  assert.equal(readJiraEstimate(front('# Jira estimate ABC-1: 1e+21\n'), 'ABC-1'), 1e21);
  assert.equal(readJiraEstimate(front('# Jira estimate ABC-1: 2.5E-3\n'), 'ABC-1'), 0.0025);
  assert.equal(readJiraEstimate(front('# Jira estimate ABC-1: .5\n'), 'ABC-1'), 0.5);
  assert.equal(readJiraEstimate(front('# Jira estimate ABC-1: 4\n').replaceAll('\n', '\r\n'), 'ABC-1'), 4);
  assert.equal(readJiraEstimate(front('# Jira estimate ABC-12: 4\n# Jira estimate ABC-1: 3\n'), 'ABC-1'), 3);
  const none = [
    front(''), front('# Jira estimate ABC-12: 4\n'), front('# Jira estimate abc-1: 4\n'), front('# Jira estimate ABC-1: 0\n'), front('# Jira estimate ABC-1: -4\n'),
    front('# Jira estimate ABC-1: 1e400\n'), front('# Jira estimate ABC-1: four\n'), front('# Jira estimate ABC-1: 4 points\n'), front('# Jira estimate ABC-1: Infinity\n'),
    front('# Jira estimate ABC-1: 4\n# Jira estimate ABC-1: 4\n'), front('# Jira estimate ABC-1: 4\n# Jira estimate ABC-1: x\n'),
    '---\nticket: ABC-1\n---\n# Jira estimate ABC-1: 4\n', '# Jira estimate ABC-1: 4\n---\nticket: ABC-1\n---\n', '---\nticket: ABC-1\n# Jira estimate ABC-1: 4\n',
  ];
  for (const content of none) {
    assert.equal(readJiraEstimate(content, 'ABC-1'), undefined, content);
  }
});

test('the plan read (issueImporter.plan): the estimate on the classic engine too, from the approved reads; a saved site that differs, or settings other than the caller read, are refused before any session; Fill on the classic engine reads none', async () => {
  const env = await newEnv('plan-read-classic');
  const repo = await newRepo(env, 'plan-read-classic-app', false);
  const allow = await hookScript(env, 'allow.sh', 'cat > /dev/null');
  await saveRegistry({ workspaces: { app: { read_checkout: repo, issue_import: { on: true, prefixes: ['ABC'], site: SITE, hook: allow } } } }, env.config);
  const prompts: string[] = [];
  const session = (async (prompt, options, structured) => {
    prompts.push(prompt);
    const input = { hook_event_name: 'PreToolUse', tool_name: 'mcp__atlassian__getJiraIssue', tool_input: { cloudId: SITE, issueIdOrKey: KEY, fields: ['*all'], expand: 'names' }, tool_use_id: 't1', session_id: 's', transcript_path: '', cwd: '' };
    await structured.hooks!.PreToolUse![0]!.hooks[0]!(input as never, 't1', { signal: new AbortController().signal });
    await options.onMessage?.({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: JSON.stringify(jiraIssue({ [SP]: 4 })) }] } } as never);
    return { ok: true, output: { found: true, problem: '', title: 'Export', description: 'Do it.', comments: [], attachments: [] }, costUsd: null, model: null, startedAt: 'a', endedAt: 'b' };
  }) as NonNullable<Parameters<typeof importIssue>[2]['session']>;
  const read: typeof importIssue = (workspace, key, options) => importIssue(workspace, key, { ...options, session });
  const importer = issueImporter({ configDir: env.config, claudePath: undefined, model: undefined }, read);
  const saved = process.env.SF_STATE_DIR;
  process.env.SF_STATE_DIR = env.state;
  try {
    assert.deepEqual((await importer.plan('app', KEY)).jira_points, { issue: KEY, raw: 4, points: 5 });
    const settings = { prefixes: ['ABC'], site: SITE, hook: allow };
    assert.deepEqual((await importer.plan('app', KEY, { site: SITE, settings })).jira_points, { issue: KEY, raw: 4, points: 5 });
    assert.equal(Object.hasOwn(await importer.import('app', KEY), 'jira_points'), false);
    assert.deepEqual(prompts, [issuePrompt(KEY, SITE, true), issuePrompt(KEY, SITE, true), issuePrompt(KEY, SITE, false)]);
    await assert.rejects(importer.plan('app', KEY, { site: 'other.atlassian.net' }), (error: unknown) => error instanceof FactoryError && error.code === 'issue_import_refused' && error.message === 'The configured Jira site differs from the saved source.');
    // Settings other than the ones the caller read (each of prefixes, site, hook and points_field): refused before any session.
    for (const other of [{ ...settings, prefixes: ['ABC', 'XYZ'] }, { ...settings, site: 'other.atlassian.net' }, { ...settings, hook: '/srv/other-hook' }, { ...settings, points_field: 'customfield_1' }]) {
      await assert.rejects(importer.plan('app', KEY, { settings: other }), (error: unknown) => error instanceof FactoryError && error.code === 'issue_import_refused' && error.message === 'The issue_import settings in workspaces.json changed while the issue was read; try again.', JSON.stringify(other));
    }
    assert.equal(prompts.length, 3);
  } finally {
    if (saved === undefined) {
      delete process.env.SF_STATE_DIR;
    } else {
      process.env.SF_STATE_DIR = saved;
    }
  }
});

// ---------- A Jira issue as the plan: Create and Refresh through the real Setup ----------

// A plan importer that answers each key's issue (by default the key's own), records its calls
// (workspace, key, the expected settings' site) and each call's expectation, and refuses with
// refusal; gate, when set, holds the read until it resolves.
function fakePlans(): IssueImporter & {
  issues: Map<string, ImportedIssue>; calls: Array<[string, string, string | undefined]>; expected: PlanExpectation[]; refusal: FactoryError | undefined; gate: Promise<void> | undefined; reading: (() => void) | undefined;
} {
  const fake = {
    issues: new Map<string, ImportedIssue>(),
    calls: [] as Array<[string, string, string | undefined]>,
    expected: [] as PlanExpectation[],
    refusal: undefined as FactoryError | undefined,
    gate: undefined as Promise<void> | undefined,
    import: async (): Promise<ImportedIssue> => assert.fail('Fill is not a plan read'),
    // Called when a read starts, before the gate.
    reading: undefined as (() => void) | undefined,
    async plan(workspace: string, ticket: string, expected: PlanExpectation = {}): Promise<ImportedIssue> {
      fake.calls.push([workspace, ticket, expected.settings?.site]);
      fake.expected.push(expected);
      fake.reading?.();
      await fake.gate;
      if (fake.refusal !== undefined) {
        throw fake.refusal;
      }
      return fake.issues.get(ticket) ?? { ticket, title: 'Export the report', request: `The issue ${ticket}.\n`, images: [], jira_points: { issue: ticket, raw: 4, points: 5 } };
    },
  };
  return fake;
}

const coded = (code: string, message?: string) => (error: unknown): boolean => error instanceof FactoryError && error.code === code && (message === undefined || error.message === message);
const jiraJob = (workspace: string, ticket: string, state: Job['state']): Job => ({
  workspace, ticket, branch: `${ticket}-x`, base: 'main', continues: null, builds_on: null, builds_on_commit: null, base_commit: null, target_commit: null, worktree: null, prepared_commit: null,
  mr_attempts: 0, mr_conflict_turn: false, fixes: 0, gate_fixes: 0, gate_tokens: 0, state, iteration: 0, session_id: null, mr: null, created_at: '2026-12-14T10:00:00.000Z', updated_at: '2026-12-14T10:00:00.000Z',
});

// Two workspaces whose plans come from Jira, app on the classic engine and flow on the workflow
// engine, through one real Setup with the fake plan importer, the history and a counted queue lock.
async function jiraRig(name: string) {
  const env = await newEnv(name);
  const repos = { app: await newRepo(env, `${name}-app`, false), flow: await newRepo(env, `${name}-flow`, false) };
  const issueImport = { on: true, prefixes: ['ABC'], site: SITE, hook: '/srv/hook' };
  const register = async (extra: Record<string, unknown> = {}): Promise<void> => saveRegistry({
    workspaces: { app: { read_checkout: repos.app, issue_import: issueImport, ...extra }, flow: { read_checkout: repos.flow, issue_import: issueImport } },
  }, env.config);
  await register();
  await mkdir(join(env.config, 'workflows'), { recursive: true });
  const source = async (workspace: string, value: string): Promise<void> => writeFile(join(env.config, 'workflows', `${workspace}.yaml`), `schema_version: 1\nextends: classic\nplanning:\n  request:\n    planning_source: ${value}\n`);
  await source('app', 'jira');
  await source('flow', 'jira');
  await putEngine(env.state, 'flow', 'workflow');
  const jobs = new JobStore(env.state);
  const history = new TicketHistory(env.state);
  const importer = fakePlans();
  const locks: string[] = [];
  // A Create or Refresh calls gate.entered and waits on gate.exclusive (each when set) before it
  // takes the Execution's lock.
  const gate = { exclusive: undefined as Promise<void> | undefined, entered: undefined as (() => void) | undefined };
  const setup = new Setup({
    configDir: env.config, jobs, history, importer,
    exclusive: async (work) => {
      gate.entered?.();
      await gate.exclusive;
      return work(NO_RETIREMENT);
    },
    withTicket: async (workspace, ticket, work) => {
      locks.push(`${workspace}/${ticket}`);
      return work();
    },
  });
  const path = (workspace: 'app' | 'flow', ticket: string): string => join(repos[workspace], '.software-factory', `${ticket}.md`);
  return { env, repos, register, source, jobs, history, importer, locks, gate, setup, path };
}

test('planner Create: a workspace switched to Jira while the Create waits for the Execution\'s lock refuses it (invalid_content), with or without a planner intent, and writes nothing', async () => {
  const r = await jiraRig('planner-create-switch');
  await r.source('app', 'planner');
  for (const intent of [{ planning_source: 'planner' as const }, {}]) {
    let release!: () => void;
    r.gate.exclusive = new Promise((resolve) => {
      release = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      r.gate.entered = resolve;
    });
    const waiting = r.setup.createTicket({ workspace: 'app', ticket: 'ABC-7', title: 'Planned', request: 'By hand.', ...intent });
    // The Create has passed its first source check and waits for the lock when the workspace switches.
    await entered;
    r.gate.entered = undefined;
    await r.source('app', 'jira');
    release();
    await assert.rejects(waiting, coded('invalid_content', 'Workspace "app" takes its plans from a Jira issue, not from a planner session; reload the page.'));
    r.gate.exclusive = undefined;
    assert.equal(existsSync(r.path('app', 'ABC-7')), false);
    assert.equal(existsSync(requestFile(r.env.state, 'app', 'ABC-7')), false);
    assert.equal(existsSync(requestFile(r.env.state, 'app', 'ABC-7', 'owner')), false);
    assert.deepEqual(await r.history.read('app', 'ABC-7'), []);
    await r.source('app', 'planner');
  }
  // Unswitched, the same Create writes the skeleton.
  assert.equal((await r.setup.createTicket({ workspace: 'app', ticket: 'ABC-7', title: 'Planned', request: 'By hand.' })).planning_source, 'planner');
  assert.deepEqual(r.importer.calls, []);
});

test('Jira Create on both engines: the issue read afresh, the form\'s title, request and estimate ignored, the plan written once with its estimate, the owner kept and no request; key precedence, refusals and an invalid workflow', async () => {
  const r = await jiraRig('jira-create');
  for (const workspace of ['app', 'flow'] as const) {
    const created = await r.setup.createTicket({ workspace, ticket: 'ABC-1', title: 'Form title', request: 'Form words.', owner: 'claude_code', jira_points: { issue: 'ABC-1', raw: 99 }, planning_source: 'jira' });
    assert.deepEqual(created, { workspace, ticket: 'ABC-1', path: '.software-factory/ABC-1.md', base: 'main', planning_source: 'jira' });
    const text = await readFile(r.path(workspace, 'ABC-1'), 'utf8');
    const plan = readJiraPlan(text, 'ABC-1')!;
    assert.deepEqual([plan.source, plan.title, plan.estimate, plan.points], [`https://${SITE}/browse/ABC-1`, 'title: "Export the report"', '# Jira estimate ABC-1: 4', 'points: 5']);
    assert.ok(text.includes('The issue ABC-1.') && !text.includes('Form'), text);
    assert.equal(await readFile(requestFile(r.env.state, workspace, 'ABC-1', 'owner'), 'utf8'), 'claude_code');
    assert.equal(existsSync(requestFile(r.env.state, workspace, 'ABC-1')), false);
    assert.deepEqual((await r.history.read(workspace, 'ABC-1')).map((event) => [event.kind, event.by, event.sha256]), [['created', 'you', taskSha256(text)]]);
    // A second Create of the key reads the issue again, then refuses: the file stays.
    await assert.rejects(r.setup.createTicket({ workspace, ticket: 'ABC-1', title: '', request: '' }), coded('ticket_exists'));
    assert.equal(await readFile(r.path(workspace, 'ABC-1'), 'utf8'), text);
  }
  assert.deepEqual(r.importer.calls, [['app', 'ABC-1', SITE], ['app', 'ABC-1', SITE], ['flow', 'ABC-1', SITE], ['flow', 'ABC-1', SITE]]);
  // Without an intent the workspace's source decides; an issue above 13 points gets the split advice, owner chatgpt.
  r.importer.issues.set('ABC-2', { ticket: 'ABC-2', title: 'Big', request: 'Big.\n', images: [], jira_points: { issue: 'ABC-2', raw: 21 } });
  await r.setup.createTicket({ workspace: 'app', ticket: 'ABC-2', title: '', request: '' });
  assert.ok((await readFile(r.path('app', 'ABC-2'), 'utf8')).endsWith(`<!-- /sf:jira-snapshot -->\n\nSplit this ticket because its Jira estimate of 21 points exceeds 13.\n`));
  assert.equal(await readFile(requestFile(r.env.state, 'app', 'ABC-2', 'owner'), 'utf8'), 'chatgpt');
  // Key precedence: the workspace name, then the issue key, before any read; a planner intent is refused.
  r.importer.calls.length = 0;
  await assert.rejects(r.setup.createTicket({ workspace: 'App!', ticket: 'abc', title: '', request: '' }), coded('invalid_name'));
  await assert.rejects(r.setup.createTicket({ workspace: 'app', ticket: 'abc-1', title: 'T', request: 'R' }), coded('issue_key_invalid', '"abc-1" is not an issue key such as ABC-123.'));
  await assert.rejects(r.setup.createTicket({ workspace: 'app', ticket: 'ABC-3', title: 'T', request: 'R', planning_source: 'planner' }), coded('invalid_content'));
  assert.deepEqual(r.importer.calls, []);
  // A refusing importer and a disabled issue read: nothing written.
  r.importer.refusal = new FactoryError('issue_import_refused', 'Not allowed by your Atlassian allowlist: ABC-3.');
  await assert.rejects(r.setup.createTicket({ workspace: 'app', ticket: 'ABC-3', title: '', request: '' }), coded('issue_import_refused'));
  r.importer.refusal = undefined;
  await r.register({ issue_import: { ...{ on: false, prefixes: ['ABC'], site: SITE, hook: '/srv/hook' } } });
  await assert.rejects(r.setup.createTicket({ workspace: 'app', ticket: 'ABC-3', title: '', request: '' }), coded('issue_import_off'));
  assert.equal(existsSync(r.path('app', 'ABC-3')), false);
  await r.register();
  // An invalid workflow: the rows say planner with the diagnostics; a planner Create works, an explicit Jira Create is refused with them.
  await writeFile(join(r.env.config, 'workflows', 'app.yaml'), 'schema_version: 1\nextends: classic\nplanning:\n  request:\n    planning_source: email\n');
  const row = (await r.setup.workspaces()).find((each) => each.name === 'app')!;
  assert.equal(row.planning_source, 'planner');
  assert.match(row.planning_problem!, /^workflows\/app\.yaml:5:5: planning\.request\.planning_source: Expected "planner" or "jira"\.$/);
  assert.equal((await r.setup.workspaces()).find((each) => each.name === 'flow')!.planning_source, 'jira');
  await assert.rejects(r.setup.createTicket({ workspace: 'app', ticket: 'ABC-4', title: 'T', request: 'R', planning_source: 'jira' }), coded('invalid_content', row.planning_problem!));
  assert.deepEqual(await r.setup.createTicket({ workspace: 'app', ticket: 'ABC-4', title: 'Planned', request: 'By hand.' }), { workspace: 'app', ticket: 'ABC-4', path: '.software-factory/ABC-4.md', base: 'main', planning_source: 'planner' });
  assert.equal(readJiraPlan(await readFile(r.path('app', 'ABC-4'), 'utf8'), 'ABC-4'), undefined);
  // Two Creates of one key at once: one writes, the other is ticket_exists.
  const raced = await Promise.allSettled([0, 1].map(() => r.setup.createTicket({ workspace: 'flow', ticket: 'ABC-5', title: '', request: '' })));
  assert.deepEqual(raced.map((outcome) => outcome.status).sort(), ['fulfilled', 'rejected']);
  assert.ok(raced.some((outcome) => outcome.status === 'rejected' && coded('ticket_exists')(outcome.reason)));
});

test('Jira Refresh on both engines: unchanged keeps the bytes and the History; a change is a new revision with local bytes and images kept, recorded as edited, under the queue lock; stale, overlapping, running and paused jobs; source switches, site and refusals', async () => {
  const r = await jiraRig('jira-refresh');
  for (const workspace of ['app', 'flow'] as const) {
    r.importer.issues.clear();
    await r.setup.createTicket({ workspace, ticket: 'ABC-1', title: '', request: '' });
    const created = await readFile(r.path(workspace, 'ABC-1'), 'utf8');
    r.importer.calls.length = 0;
    // Unchanged: the same bytes, no record, the read on the saved site.
    assert.deepEqual(await r.setup.refreshPlan(workspace, 'ABC-1'), { changed: false, sha256: taskSha256(created), jira_points: { issue: 'ABC-1', raw: 4, points: 5 } });
    assert.equal(await readFile(r.path(workspace, 'ABC-1'), 'utf8'), created);
    assert.equal((await r.history.read(workspace, 'ABC-1')).length, 1);
    assert.deepEqual(r.importer.calls, [[workspace, 'ABC-1', SITE]]);
    // A local note and an image, then a changed issue: a new revision, the note and the image kept.
    const noted = `${created}\nMy note.\n`;
    await r.setup.saveTask(workspace, 'ABC-1', noted, taskSha256(created));
    await mkdir(join(r.repos[workspace], '.software-factory', 'ABC-1'), { recursive: true });
    await writeFile(join(r.repos[workspace], '.software-factory', 'ABC-1', '1.png'), 'png');
    r.importer.issues.set('ABC-1', { ticket: 'ABC-1', title: 'Export the report', request: 'Changed.\n', images: [], jira_points: { issue: 'ABC-1', raw: 8, points: 8 } });
    const changed = await r.setup.refreshPlan(workspace, 'ABC-1', taskSha256(noted));
    const text = await readFile(r.path(workspace, 'ABC-1'), 'utf8');
    assert.deepEqual(changed, { changed: true, sha256: taskSha256(text), jira_points: { issue: 'ABC-1', raw: 8, points: 8 } });
    assert.ok(text.endsWith('<!-- sf:jira-snapshot -->\nChanged.\n<!-- /sf:jira-snapshot -->\n\nMy note.\n') && /^points: 8$/m.test(text), text);
    assert.notEqual(readJiraPlan(text, 'ABC-1')!.revision, readJiraPlan(created, 'ABC-1')!.revision);
    assert.equal(existsSync(join(r.repos[workspace], '.software-factory', 'ABC-1', '1.png')), true);
    assert.deepEqual((await r.history.read(workspace, 'ABC-1')).map((event) => event.kind), ['created', 'edited', 'edited']);
    assert.equal(r.locks.at(-1), `${workspace}/ABC-1`);
    // A stale sha256 is refused before any read.
    r.importer.calls.length = 0;
    await assert.rejects(r.setup.refreshPlan(workspace, 'ABC-1', taskSha256(noted)), coded('task_changed'));
    assert.deepEqual(r.importer.calls, []);
    // Two Refreshes of one version at once, the issue changed: one writes, the other is task_changed.
    r.importer.issues.set('ABC-1', { ticket: 'ABC-1', title: 'Export the report', request: 'Again.\n', images: [], jira_points: null });
    const both = await Promise.allSettled([0, 1].map(() => r.setup.refreshPlan(workspace, 'ABC-1', taskSha256(text))));
    assert.deepEqual(both.map((outcome) => outcome.status).sort(), ['fulfilled', 'rejected']);
    assert.ok(both.some((outcome) => outcome.status === 'rejected' && coded('task_changed')(outcome.reason)));
    // The estimate is gone: its lines go; no points are left.
    const after = await readFile(r.path(workspace, 'ABC-1'), 'utf8');
    assert.equal(/^# Jira estimate|^points:/m.test(after), false);
    // A running job refuses even a Refresh that changes nothing; a paused one takes the change.
    await r.jobs.write(jiraJob(workspace, 'ABC-1', 'working'));
    await assert.rejects(r.setup.refreshPlan(workspace, 'ABC-1'), coded('job_active'));
    await r.jobs.write(jiraJob(workspace, 'ABC-1', 'paused'));
    r.importer.issues.set('ABC-1', { ticket: 'ABC-1', title: 'Paused', request: 'Again.\n', images: [], jira_points: null });
    assert.equal((await r.setup.refreshPlan(workspace, 'ABC-1')).changed, true);
    // A Start that claims while the issue is read: the Refresh is refused and the file stays.
    let release!: () => void;
    r.importer.gate = new Promise((resolve) => {
      release = resolve;
    });
    r.importer.issues.set('ABC-1', { ticket: 'ABC-1', title: 'Late', request: 'Late.\n', images: [], jira_points: null });
    await r.jobs.write(jiraJob(workspace, 'ABC-1', 'aborted'));
    const before = await readFile(r.path(workspace, 'ABC-1'), 'utf8');
    const late = r.setup.refreshPlan(workspace, 'ABC-1');
    await new Promise((resolve) => setImmediate(resolve));
    await r.jobs.write(jiraJob(workspace, 'ABC-1', 'starting'));
    release();
    await assert.rejects(late, coded('job_active'));
    r.importer.gate = undefined;
    assert.equal(await readFile(r.path(workspace, 'ABC-1'), 'utf8'), before);
    await r.jobs.write(jiraJob(workspace, 'ABC-1', 'aborted'));
  }
  // The workspace switched to planner: the saved source still refreshes; a planner Task has none.
  await r.source('app', 'planner');
  assert.equal(typeof (await r.setup.refreshPlan('app', 'ABC-1')).changed, 'boolean');
  await r.setup.createTicket({ workspace: 'app', ticket: 'ABC-9', title: 'Planned', request: 'By hand.' });
  await assert.rejects(r.setup.refreshPlan('app', 'ABC-9'), coded('jira_plan_missing', 'This Task has no saved Jira source.'));
  // The configured site differs from the saved source, or the issue read is off: refused before any read.
  r.importer.calls.length = 0;
  await r.register({ issue_import: { on: true, prefixes: ['ABC'], site: 'other.atlassian.net', hook: '/srv/hook' } });
  await assert.rejects(r.setup.refreshPlan('app', 'ABC-1'), coded('issue_import_refused', 'The configured Jira site differs from the saved source.'));
  await r.register({ issue_import: { on: false, prefixes: ['ABC'], site: SITE, hook: '/srv/hook' } });
  await assert.rejects(r.setup.refreshPlan('app', 'ABC-1'), coded('issue_import_off'));
  assert.deepEqual(r.importer.calls, []);
  // An invalid workflow refuses Refresh with its diagnostics; a refusing importer keeps the file.
  await r.register();
  await r.source('app', 'email');
  await assert.rejects(r.setup.refreshPlan('app', 'ABC-1'), coded('invalid_content'));
  await r.source('app', 'jira');
  r.importer.refusal = new FactoryError('issue_not_found', 'ABC-1 could not be read: gone.');
  const kept = await readFile(r.path('app', 'ABC-1'), 'utf8');
  await assert.rejects(r.setup.refreshPlan('app', 'ABC-1'), coded('issue_not_found'));
  assert.equal(await readFile(r.path('app', 'ABC-1'), 'utf8'), kept);
});

test('Jira Create and Refresh: the read gets the issue_import settings read before it; prefixes, hook or points_field changed while it runs refuse the commit (issue_import_refused) and nothing is written; a retry with the settings as they are works', async () => {
  const r = await jiraRig('jira-settings');
  const settings = { prefixes: ['ABC'], site: SITE, hook: '/srv/hook' };
  await r.setup.createTicket({ workspace: 'app', ticket: 'ABC-1', title: '', request: '' });
  assert.deepEqual(r.importer.expected.at(-1), { settings });
  await r.setup.refreshPlan('app', 'ABC-1');
  assert.deepEqual(r.importer.expected.at(-1), { site: SITE, settings });
  // work with workspaces.json changed by change once its issue read has started, before it answers.
  const whileRead = async <T>(work: () => Promise<T>, change: Record<string, unknown>): Promise<T> => {
    let release!: () => void;
    r.importer.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reached = new Promise<void>((resolve) => {
      r.importer.reading = resolve;
    });
    const pending = work();
    await Promise.race([reached, pending]);
    await r.register({ issue_import: { on: true, ...settings, ...change } });
    release();
    try {
      return await pending;
    } finally {
      r.importer.gate = undefined;
      r.importer.reading = undefined;
      await r.register();
    }
  };
  const changed = coded('issue_import_refused', 'The issue_import settings in workspaces.json changed while the issue was read; try again.');
  const saved = await readFile(r.path('app', 'ABC-1'), 'utf8');
  r.importer.issues.set('ABC-1', { ticket: 'ABC-1', title: 'Changed', request: 'Changed.\n', images: [], jira_points: null });
  for (const change of [{ prefixes: ['ABC', 'XYZ'] }, { hook: '/srv/other-hook' }, { points_field: 'customfield_10016' }]) {
    await assert.rejects(whileRead(() => r.setup.createTicket({ workspace: 'app', ticket: 'ABC-2', title: '', request: '' }), change), changed, JSON.stringify(change));
    assert.equal(existsSync(r.path('app', 'ABC-2')), false);
    await assert.rejects(whileRead(() => r.setup.refreshPlan('app', 'ABC-1', taskSha256(saved)), change), changed, JSON.stringify(change));
    assert.equal(await readFile(r.path('app', 'ABC-1'), 'utf8'), saved);
  }
  assert.equal((await r.history.read('app', 'ABC-1')).length, 1);
  await r.setup.createTicket({ workspace: 'app', ticket: 'ABC-2', title: '', request: '' });
  assert.equal((await r.setup.refreshPlan('app', 'ABC-1', taskSha256(saved))).changed, true);
});

test('the import route\'s Refresh: {refresh: true, sha256} calls Setup.refreshPlan with that sha256; the pages hear of a change only; a body of another shape is invalid_body; jira_plan_* answer 409', async () => {
  const state = await mkdtemp(join(tmpdir(), 'sf-refresh-route-'));
  try {
    const setup = fakeSetup();
    const dashboard = await startDashboard(0, state, new JobStore(state), fakeActions(), setup, { issues: fakeIssues() });
    try {
      const base = dashboard.url;
      const sha256 = 'a'.repeat(64);
      const stream = await openStream(new URL('api/stream', base));
      try {
        await stream.next('tickets');
        const ticketEvents = (): number => stream.events.filter((event) => event.event === 'tickets').length;
        const before = ticketEvents();
        const unchanged = await act(base, PATH, { refresh: true, sha256 });
        assert.deepEqual([unchanged.status, parsed(unchanged).result], [200, { changed: false, sha256, jira_points: null }]);
        assert.deepEqual(setup.calls.at(-1), ['refreshPlan', 'app', 'ABC-123', sha256]);
        setup.answer = { changed: true, sha256: 'b'.repeat(64), jira_points: { issue: 'ABC-123', raw: 3, points: 3 } };
        const changed = await act(base, PATH, { refresh: true, sha256 });
        assert.deepEqual(parsed(changed).result, setup.answer);
        await stream.seen('tickets', () => ticketEvents() > before);
        assert.equal(ticketEvents(), before + 1, 'only the change tells the pages');
      } finally {
        stream.close();
      }
      for (const body of [{ refresh: true }, { refresh: false, sha256 }, { refresh: true, sha256: sha256.toUpperCase() }, { refresh: true, sha256, x: 1 }, { sha256 }]) {
        const reply = await act(base, PATH, body);
        assert.deepEqual([reply.status, parsed(reply).error.code], [400, 'invalid_body'], JSON.stringify(body));
      }
      for (const code of ['jira_plan_conflict', 'jira_plan_missing']) {
        setup.answer = new FactoryError(code, 'x');
        const reply = await act(base, PATH, { refresh: true, sha256 });
        assert.deepEqual([reply.status, parsed(reply).error.code], [409, code]);
      }
    } finally {
      await dashboard.close();
    }
  } finally {
    await rm(state, { recursive: true, force: true });
  }
});
